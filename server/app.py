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
import re
import shutil
import subprocess
import threading
from typing import Optional

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

import extractor
import library
from manager import EngineManager
from tracks import TrackBuilder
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


def _to_mp3_bytes(audio: np.ndarray, sr: int) -> tuple[bytes, str]:
    wav = _to_wav_bytes(audio, sr)
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return wav, "audio/wav"
    proc = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-f", "wav", "-i", "pipe:0",
            "-codec:a", "libmp3lame", "-b:a", "96k",
            "-f", "mp3", "pipe:1",
        ],
        input=wav,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout:
        return wav, "audio/wav"
    return proc.stdout, "audio/mpeg"


def _ensure_wav_upload(data: bytes) -> bytes:
    """Normalize arbitrary uploaded audio (m4a/webm/mp3/ogg from mobile browsers) to PCM WAV."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return data
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return data
    proc = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-loglevel", "error",
            "-i", "pipe:0",
            "-ac", "1", "-ar", "24000",
            "-f", "wav", "-acodec", "pcm_s16le", "pipe:1",
        ],
        input=data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout:
        return proc.stdout
    return data


def _parse_voice(voice_id: str) -> tuple[str, str]:
    if "/" in voice_id:
        engine, name = voice_id.split("/", 1)
        return engine, name
    # legacy shorthand: bare kokoro voice
    return "kokoro", voice_id


def _synthesize_voice(text: str, voice_id: str, high_priority: bool = True) -> tuple[np.ndarray, int]:
    engine, name = _parse_voice(voice_id)
    if engine == "custom":
        rec = registry.get_voice(name)
        if not rec:
            raise HTTPException(404, f"unknown custom voice: {name}")
        with _synth.guard(high_priority=high_priority):
            return manager.synthesize(
                "clone", text,
                ref_audio=rec["ref_audio"], ref_text=rec.get("ref_text", ""),
            )
    if engine in ("kokoro", "qwen3"):
        with _synth.guard(high_priority=high_priority):
            return manager.synthesize(engine, text, voice=name)
    raise HTTPException(400, f"unknown voice engine: {engine}")


track_builder = TrackBuilder(
    lambda text, voice: _synthesize_voice(text, voice, high_priority=False)
)


@app.get("/health")
def health():
    return {"status": "ok", "service": "pagevoice", **manager.status()}


@app.post("/unload")
def unload_models():
    """Release loaded TTS models from GPU VRAM without stopping the HTTP server."""
    with _synth.guard(high_priority=True):
        manager.unload_all()
    return {"ok": True, **manager.status()}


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
    format: str = "wav"     # "wav" (default, zero-latency) or "mp3" (bandwidth-friendly mobile)


@app.post("/synthesize")
def synthesize(req: SynthesizeRequest):
    text = req.text.strip()
    if not text:
        raise HTTPException(400, "empty text")

    try:
        audio, sr = _synthesize_voice(text, req.voice, high_priority=not req.prefetch)
    except HTTPException:
        raise
    except Exception as e:
        # e.g. an unknown Kokoro voice pack (hf_hub_download 404) — surface it
        # as a clean 400 instead of a cryptic 500.
        raise HTTPException(400, f"synthesis failed: {e}")

    fmt = (req.format or "wav").strip().lower()
    if fmt == "mp3":
        content, media_type = _to_mp3_bytes(audio, sr)
    else:
        content, media_type = _to_wav_bytes(audio, sr), "audio/wav"

    return Response(
        content=content,
        media_type=media_type,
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
    wav_data = _ensure_wav_upload(data)
    rec = registry.add_cloned_voice(name, wav_data, ref_text)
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


# ----------------------------------------------------------------------
# Web Page / Text Extraction & Cross-Device Reading Queue (Desktop <-> iPhone)
# ----------------------------------------------------------------------
class ExtractRequest(BaseModel):
    url: str = ""
    text: str = ""
    title: str = ""
    save: bool = False
    voice: str = ""
    speed: float = 1.0


@app.post("/extract")
def extract_content(req: ExtractRequest):
    try:
        if req.url.strip():
            result = extractor.fetch_and_extract_url(req.url.strip())
            if req.title.strip():
                result["title"] = req.title.strip()
        elif req.text.strip():
            result = extractor.extract_paragraphs_from_text(req.text, title=req.title)
        else:
            raise HTTPException(400, "Provide either 'url' or 'text'")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, str(e))

    item_id = None
    if req.save and result["paragraphs"]:
        saved = library.save_item(
            title=result["title"],
            paragraphs=result["paragraphs"],
            url=result.get("url", ""),
            voice=req.voice,
            speed=req.speed,
            source="url" if req.url.strip() else "text",
        )
        item_id = saved["id"]

    return {
        "ok": True,
        "id": item_id,
        "title": result["title"],
        "url": result.get("url", ""),
        "paragraphs": result["paragraphs"],
        "paragraph_count": len(result["paragraphs"]),
    }


class SaveLibraryRequest(BaseModel):
    title: str
    paragraphs: list[str]
    url: str = ""
    current_index: int = 0
    voice: str = ""
    speed: float = 1.0
    source: str = "extension"


class ProgressUpdateRequest(BaseModel):
    current_index: Optional[int] = None
    voice: Optional[str] = None
    speed: Optional[float] = None


@app.get("/library")
def get_library(limit: int = 50):
    return {"items": library.list_items(limit=max(1, min(limit, 100)))}


@app.get("/library/{item_id}")
def get_library_item(item_id: str):
    item = library.get_item(item_id)
    if not item:
        raise HTTPException(404, f"unknown library item: {item_id}")
    return item


@app.post("/library")
def save_library_item(req: SaveLibraryRequest):
    try:
        item = library.save_item(
            title=req.title,
            paragraphs=req.paragraphs,
            url=req.url,
            current_index=req.current_index,
            voice=req.voice,
            speed=req.speed,
            source=req.source,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, "item": item}


@app.patch("/library/{item_id}")
def update_library_progress(item_id: str, req: ProgressUpdateRequest):
    updated = library.update_progress(
        item_id,
        current_index=req.current_index,
        voice=req.voice,
        speed=req.speed,
    )
    if not updated:
        raise HTTPException(404, f"unknown library item: {item_id}")
    return {"ok": True, "item": updated}


@app.delete("/library/{item_id}")
def delete_library_item(item_id: str):
    if library.delete_item(item_id):
        return {"ok": True}
    raise HTTPException(404, f"unknown library item: {item_id}")


# ----------------------------------------------------------------------
# Full-Article Continuous MP3 Track Builder (iOS Lock-Screen / Offline)
# ----------------------------------------------------------------------
class BuildTrackRequest(BaseModel):
    title: str = "PageVoice Track"
    paragraphs: list[str]
    voice: str = "kokoro/af_heart"
    start_index: int = 0
    pause_ms: int = 380


@app.post("/tracks")
def create_track(req: BuildTrackRequest):
    try:
        job = track_builder.start_job(
            title=req.title,
            paragraphs=req.paragraphs,
            voice=req.voice,
            start_index=req.start_index,
            pause_ms=max(0, min(req.pause_ms, 2000)),
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, "track": job}


@app.get("/tracks/{track_id}")
def get_track_status(track_id: str):
    job = track_builder.get_job(track_id)
    if not job:
        raise HTTPException(404, f"unknown track: {track_id}")
    return {"ok": True, "track": job}


@app.get("/tracks/{track_id}/audio")
def get_track_audio(track_id: str):
    info = track_builder.get_audio_file(track_id)
    if not info:
        raise HTTPException(404, "track audio not ready or not found")
    path, mime, title = info
    safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "-", title).strip("-")[:60] or track_id
    ext = "mp3" if mime == "audio/mpeg" else "wav"
    return FileResponse(
        path,
        media_type=mime,
        filename=f"{safe_name}.{ext}",
    )


@app.delete("/tracks/{track_id}")
def cancel_track(track_id: str):
    track_builder.cancel_job(track_id)
    return {"ok": True}
