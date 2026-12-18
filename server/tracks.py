"""Background continuous-audio track builder for hands-off iOS lock-screen / offline listening.

Synthesizes a slice of paragraphs (e.g. from the chosen paragraph to the end)
on the local GPU and stitches them with short natural pauses into a single
gapless MP3 (via ffmpeg) or WAV file, complete with per-paragraph timestamps.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

import numpy as np
import soundfile as sf

DATA_DIR = Path(os.environ.get("PAGEVOICE_DATA", Path.home() / ".pagevoice"))
TRACKS_DIR = DATA_DIR / "tracks"
MAX_TRACKS = 16


class TrackBuilder:
    def __init__(self, synth_fn: Callable[[str, str], tuple[np.ndarray, int]]):
        """synth_fn(text, voice) -> (float32 audio array, sample_rate)."""
        self._synth_fn = synth_fn
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._cancel_flags: dict[str, threading.Event] = {}
        TRACKS_DIR.mkdir(parents=True, exist_ok=True)

    def _prune_old_tracks(self) -> None:
        files = sorted(
            TRACKS_DIR.glob("pv_track_*"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        for stale in files[MAX_TRACKS:]:
            stale.unlink(missing_ok=True)

    def start_job(
        self,
        title: str,
        paragraphs: list[str],
        voice: str,
        start_index: int = 0,
        pause_ms: int = 380,
    ) -> dict[str, Any]:
        clean = [p.strip() for p in paragraphs if p and p.strip()]
        if not clean:
            raise ValueError("No paragraphs to render")
        start_index = max(0, min(start_index, len(clean) - 1))
        subset = clean[start_index:]

        track_id = f"pv_track_{uuid.uuid4().hex[:10]}"
        cancel_ev = threading.Event()
        job: dict[str, Any] = {
            "id": track_id,
            "title": (title or "PageVoice Track").strip()[:160],
            "voice": voice,
            "start_index": start_index,
            "total": len(subset),
            "completed": 0,
            "status": "running",  # running | ready | cancelled | error
            "error": "",
            "duration_s": 0.0,
            "mime": "audio/mpeg",
            "file_path": "",
            "chapters": [],  # [{index, start_s, end_s, preview}]
            "created_at": time.time(),
        }
        with self._lock:
            self._jobs[track_id] = job
            self._cancel_flags[track_id] = cancel_ev

        t = threading.Thread(
            target=self._run_job,
            args=(track_id, subset, voice, start_index, pause_ms, cancel_ev),
            daemon=True,
        )
        t.start()
        return self._public_job(job)

    def _public_job(self, job: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in job.items() if k != "file_path"}

    def get_job(self, track_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(track_id)
            return self._public_job(job) if job else None

    def get_audio_file(self, track_id: str) -> tuple[Path, str, str] | None:
        with self._lock:
            job = self._jobs.get(track_id)
            if not job or job["status"] != "ready" or not job["file_path"]:
                return None
            p = Path(job["file_path"])
            if not p.exists():
                return None
            return p, job["mime"], job["title"]

    def cancel_job(self, track_id: str) -> bool:
        with self._lock:
            ev = self._cancel_flags.get(track_id)
            job = self._jobs.get(track_id)
            if ev:
                ev.set()
            if job and job["status"] == "running":
                job["status"] = "cancelled"
                return True
            return False

    def _run_job(
        self,
        track_id: str,
        paragraphs: list[str],
        voice: str,
        start_index: int,
        pause_ms: int,
        cancel_ev: threading.Event,
    ) -> None:
        try:
            chunks: list[np.ndarray] = []
            chapters: list[dict[str, Any]] = []
            sr_out: int | None = None
            cursor_s = 0.0

            for offset, text in enumerate(paragraphs):
                if cancel_ev.is_set():
                    with self._lock:
                        self._jobs[track_id]["status"] = "cancelled"
                    return
                audio, sr = self._synth_fn(text, voice)
                if audio.dtype != np.float32:
                    audio = audio.astype(np.float32)
                if sr_out is None:
                    sr_out = sr
                dur = len(audio) / float(sr)
                chapters.append({
                    "index": start_index + offset,
                    "start_s": round(cursor_s, 2),
                    "end_s": round(cursor_s + dur, 2),
                    "preview": text[:100],
                })
                chunks.append(audio)
                cursor_s += dur

                if offset < len(paragraphs) - 1 and pause_ms > 0:
                    gap_samples = int(sr * (pause_ms / 1000.0))
                    chunks.append(np.zeros(gap_samples, dtype=np.float32))
                    cursor_s += pause_ms / 1000.0

                with self._lock:
                    self._jobs[track_id]["completed"] = offset + 1
                    self._jobs[track_id]["duration_s"] = round(cursor_s, 2)
                    self._jobs[track_id]["chapters"] = list(chapters)

            if cancel_ev.is_set():
                return

            full_audio = np.concatenate(chunks)
            assert sr_out is not None
            TRACKS_DIR.mkdir(parents=True, exist_ok=True)

            ffmpeg = shutil.which("ffmpeg")
            if ffmpeg:
                out_path = TRACKS_DIR / f"{track_id}.mp3"
                with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
                    tmp_wav = Path(tmp.name)
                try:
                    sf.write(str(tmp_wav), full_audio, sr_out, format="WAV", subtype="PCM_16")
                    res = subprocess.run(
                        [
                            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                            "-i", str(tmp_wav),
                            "-codec:a", "libmp3lame", "-b:a", "96k",
                            str(out_path),
                        ],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        check=False,
                    )
                    if res.returncode != 0 or not out_path.exists():
                        raise RuntimeError(f"ffmpeg encode failed: {res.stdout}")
                    mime = "audio/mpeg"
                finally:
                    tmp_wav.unlink(missing_ok=True)
            else:
                out_path = TRACKS_DIR / f"{track_id}.wav"
                sf.write(str(out_path), full_audio, sr_out, format="WAV", subtype="PCM_16")
                mime = "audio/wav"

            self._prune_old_tracks()
            with self._lock:
                self._jobs[track_id].update({
                    "status": "ready",
                    "file_path": str(out_path),
                    "mime": mime,
                    "duration_s": round(cursor_s, 2),
                    "chapters": chapters,
                })
        except Exception as exc:
            with self._lock:
                self._jobs[track_id]["status"] = "error"
                self._jobs[track_id]["error"] = str(exc)
