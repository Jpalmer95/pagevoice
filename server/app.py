"""pagevoice local TTS server (FastAPI).

Serves the Brave extension with:
  GET  /health            -> status + GPU info
  GET  /voices            -> grouped voice list (kokoro / qwen3 / custom)
  POST /synthesize        -> {text, voice} -> audio/wav
  POST /voices/clone      -> multipart {name, audio(wav), ref_text?}
  POST /voices/design     -> {name, instruct}
  DELETE /voices/{name}   -> remove a custom voice

Voice id format: "<engine>/<voice>" e.g. "kokoro/af_heart", "qwen3/Aiden", "custom/my-voice".
"""
from __future__ import annotations

import io
import threading

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

from manager import EngineManager
import voices as registry

app = FastAPI(title="pagevoice", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

manager = EngineManager()
_synth_lock = threading.Lock()

# Voices exposed to the extension for the fast / quality preset modes.
KOKORO_VOICES = [
    "af_heart", "af_bella", "af_sky", "af_nicole", "af_sarah",
    "am_adam", "am_michael", "am_eric",
    "bf_emma", "bf_isabella", "bm_george", "bm_lewis",
    "af_dora", "af_lily", "af_sadie", "am_liam", "am_onyx", "am_patrik",
    "bf_alice", "bf_lily", "bm_fable",
]
QWEN3_SPEAKERS = [
    "Aiden", "Ryan", "Vivian", "Serena", "Uncle_Fu",
    "Dylan", "Eric", "Ono_Anna", "Sohee",
]

SEED_TEXT = (
    "Hello, this is my voice. I enjoy reading stories, articles, and everything in between."
)


def _to_wav_bytes(audio: np.ndarray, sr: int) -> bytes:
    if audio.dtype != np.float32:
        audio = audio.astype(np.float32)
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


def _parse_voice(voice_id: str) -> tuple[str, str]:
    if "/" in voice_id:
        engine, name = voice_id.split("/", 1)
        return engine, name
    # legacy shorthand: bare kokoro voice
    return "kokoro", voice_id


@app.get("/health")
def health():
    return {"status": "ok", **manager.status()}


@app.get("/voices")
def list_voices():
    custom = [
        {"id": f"custom/{v['name']}", "label": v["name"], "kind": v["kind"]}
        for v in registry.list_voices()
    ]
    return {
        "kokoro": [{"id": f"kokoro/{v}", "label": v} for v in KOKORO_VOICES],
        "qwen3": [{"id": f"qwen3/{s}", "label": s} for s in QWEN3_SPEAKERS],
        "custom": custom,
    }


class SynthesizeRequest(BaseModel):
    text: str
    voice: str = "kokoro/af_heart"


@app.post("/synthesize")
def synthesize(req: SynthesizeRequest):
    text = req.text.strip()
    if not text:
        raise HTTPException(400, "empty text")

    engine, name = _parse_voice(req.voice)

    if engine == "custom":
        rec = registry.get_voice(name)
        if not rec:
            raise HTTPException(404, f"unknown custom voice: {name}")
        ref_audio = rec["ref_audio"]
        ref_text = rec.get("ref_text", "")
        with _synth_lock:
            audio, sr = manager.synthesize(
                "clone", text, ref_audio=ref_audio, ref_text=ref_text
            )
    elif engine in ("kokoro", "qwen3"):
        with _synth_lock:
            audio, sr = manager.synthesize(engine, text, voice=name)
    else:
        raise HTTPException(400, f"unknown voice engine: {engine}")

    return Response(
        content=_to_wav_bytes(audio, sr),
        media_type="audio/wav",
        headers={"X-Voice": req.voice, "X-Sample-Rate": str(sr)},
    )


@app.post("/voices/clone")
async def clone_voice(
    name: str = Form(...),
    audio: UploadFile = File(...),
    ref_text: str = Form(""),
):
    if not name.strip():
        raise HTTPException(400, "name is required")
    data = await audio.read()
    if not data:
        raise HTTPException(400, "empty audio upload")
    rec = registry.add_cloned_voice(name, data, ref_text)
    return {"ok": True, "id": f"custom/{rec['name']}", "name": rec["name"]}


class DesignRequest(BaseModel):
    name: str
    instruct: str


@app.post("/voices/design")
def design_voice(req: DesignRequest):
    if not req.name.strip():
        raise HTTPException(400, "name is required")
    if not req.instruct.strip():
        raise HTTPException(400, "instruct (voice description) is required")
    with _synth_lock:
        audio, sr = manager.synthesize("design", SEED_TEXT, instruct=req.instruct)
    wav = _to_wav_bytes(audio, sr)
    rec = registry.add_designed_voice(req.name, req.instruct, wav, SEED_TEXT)
    return {"ok": True, "id": f"custom/{rec['name']}", "name": rec["name"]}


@app.delete("/voices/{name}")
def remove_voice(name: str):
    if registry.delete_voice(name):
        return {"ok": True}
    raise HTTPException(404, f"unknown custom voice: {name}")
