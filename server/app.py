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

import contextlib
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


class _PrioritySynth:
    """Serialize synthesis (one GPU op at a time) while letting interactive
    requests (a user's click) jump ahead of queued prefetch requests."""

    def __init__(self):
        self._cond = threading.Condition()
        self._busy = False
        self._high_waiting = 0

    @contextlib.contextmanager
    def guard(self, high_priority: bool):
        with self._cond:
            if high_priority:
                self._high_waiting += 1
                while self._busy:
                    self._cond.wait()
                self._high_waiting -= 1
            else:
                while self._busy or self._high_waiting > 0:
                    self._cond.wait()
            self._busy = True
        try:
            yield
        finally:
            with self._cond:
                self._busy = False
                self._cond.notify_all()


_synth = _PrioritySynth()

# Voices exposed to the extension for the fast / quality preset modes.
# This is the authoritative list of the 54 voice packs in hexgrad/Kokoro-82M
# (verified against the model repo's voices/ directory).
KOKORO_VOICES = [
    "af_alloy", "af_aoede", "af_bella", "af_heart", "af_jessica", "af_kore",
    "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
    "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael",
    "am_onyx", "am_puck", "am_santa",
    "bf_alice", "bf_emma", "bf_isabella", "bf_lily",
    "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
    "ef_dora", "em_alex", "em_santa", "ff_siwis",
    "hf_alpha", "hf_beta", "hm_omega", "hm_psi",
    "if_sara", "im_nicola",
    "jf_alpha", "jf_gongitsune", "jf_nezumi", "jf_tebukuro", "jm_kumo",
    "pf_dora", "pm_alex", "pm_santa",
    "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi",
    "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang",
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
    prefetch: bool = False  # true for lookahead; false (interactive) gets priority


@app.post("/synthesize")
def synthesize(req: SynthesizeRequest):
    text = req.text.strip()
    if not text:
        raise HTTPException(400, "empty text")

    engine, name = _parse_voice(req.voice)

    try:
        if engine == "custom":
            rec = registry.get_voice(name)
            if not rec:
                raise HTTPException(404, f"unknown custom voice: {name}")
            with _synth.guard(high_priority=not req.prefetch):
                audio, sr = manager.synthesize(
                    "clone", text,
                    ref_audio=rec["ref_audio"], ref_text=rec.get("ref_text", ""),
                )
        elif engine in ("kokoro", "qwen3"):
            with _synth.guard(high_priority=not req.prefetch):
                audio, sr = manager.synthesize(engine, text, voice=name)
        else:
            raise HTTPException(400, f"unknown voice engine: {engine}")
    except HTTPException:
        raise
    except Exception as e:
        # e.g. an unknown Kokoro voice pack (hf_hub_download 404) — surface it
        # as a clean 400 instead of a cryptic 500.
        raise HTTPException(400, f"synthesis failed: {e}")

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
    with _synth.guard(high_priority=True):
        audio, sr = manager.synthesize("design", SEED_TEXT, instruct=req.instruct)
    wav = _to_wav_bytes(audio, sr)
    rec = registry.add_designed_voice(req.name, req.instruct, wav, SEED_TEXT)
    return {"ok": True, "id": f"custom/{rec['name']}", "name": rec["name"]}


@app.delete("/voices/{name}")
def remove_voice(name: str):
    if registry.delete_voice(name):
        return {"ok": True}
    raise HTTPException(404, f"unknown custom voice: {name}")
