"""Voice registry: persistence for custom (cloned/designed) voices.

Layout on disk (under PAGEVOICE_DATA, default ~/.pagevoice):
  voices/
    index.json                # list of voice records
    <name>.wav                # reference audio for each cloned voice
"""
from __future__ import annotations

import json
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path

DATA_DIR = Path(os.environ.get("PAGEVOICE_DATA", Path.home() / ".pagevoice"))
VOICES_DIR = DATA_DIR / "voices"
INDEX_PATH = VOICES_DIR / "index.json"

_lock = threading.Lock()


def _ensure_dirs() -> None:
    VOICES_DIR.mkdir(parents=True, exist_ok=True)


def _slug(name: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9_-]+", "-", name.strip().lower()).strip("-")
    return s or "voice"


def _load_index() -> list[dict]:
    _ensure_dirs()
    if INDEX_PATH.exists():
        try:
            return json.loads(INDEX_PATH.read_text())
        except Exception:
            return []
    return []


def _save_index(voices: list[dict]) -> None:
    _ensure_dirs()
    INDEX_PATH.write_text(json.dumps(voices, indent=2))


def list_voices() -> list[dict]:
    with _lock:
        return _load_index()


def add_cloned_voice(name: str, audio_bytes: bytes, ref_text: str = "") -> dict:
    """Register a cloned voice from uploaded/recorded reference audio (WAV bytes)."""
    with _lock:
        slug = _slug(name)
        audio_path = VOICES_DIR / f"{slug}.wav"
        audio_path.write_bytes(audio_bytes)
        voices = _load_index()
        # replace existing entry with same slug
        voices = [v for v in voices if v["name"] != slug]
        rec = {
            "name": slug,
            "kind": "clone",
            "ref_audio": str(audio_path),
            "ref_text": ref_text.strip(),
            "instruct": "",
            "created": datetime.now(timezone.utc).isoformat(),
        }
        voices.append(rec)
        _save_index(voices)
        return rec


def add_designed_voice(name: str, instruct: str, audio_bytes: bytes, ref_text: str) -> dict:
    """Register a voice created via VoiceDesign; store generated ref clip + seed text
    so reading can reuse it as a clone prompt on the lighter Base model."""
    with _lock:
        slug = _slug(name)
        audio_path = VOICES_DIR / f"{slug}.wav"
        audio_path.write_bytes(audio_bytes)
        voices = _load_index()
        voices = [v for v in voices if v["name"] != slug]
        rec = {
            "name": slug,
            "kind": "design",
            "ref_audio": str(audio_path),
            "ref_text": ref_text,
            "instruct": instruct,
            "created": datetime.now(timezone.utc).isoformat(),
        }
        voices.append(rec)
        _save_index(voices)
        return rec


def get_voice(name: str) -> dict | None:
    with _lock:
        for v in _load_index():
            if v["name"] == name:
                return v
    return None


def delete_voice(name: str) -> bool:
    with _lock:
        voices = _load_index()
        target = [v for v in voices if v["name"] == name]
        if not target:
            return False
        ref = Path(target[0]["ref_audio"])
        if ref.exists():
            ref.unlink(missing_ok=True)
        _save_index([v for v in voices if v["name"] != name])
        return True
