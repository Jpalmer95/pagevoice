"""pagevoice TTS engine manager.

Lazily loads and manages the local TTS engines:
  - Kokoro-82M        (fast default, ~1GB VRAM, 29x realtime)
  - Qwen3-TTS CustomVoice 0.6B  (9 preset speakers)
  - Qwen3-TTS Base     0.6B  (voice cloning)
  - Qwen3-TTS VoiceDesign 1.7B (natural-language voice design)

At most one Qwen model is kept resident at a time (Kokoro stays resident),
so peak VRAM stays ~9GB on a 12GB card.
"""
from __future__ import annotations

import gc
import threading
from typing import Optional

import numpy as np

KOKORO_SR = 24000
QWEN_SR = 24000


class KokoroEngine:
    """Fast, lightweight Kokoro-82M synthesis."""

    def __init__(self, lang_code: str = "a"):
        self.lang_code = lang_code
        self._pipeline = None
        self._lock = threading.Lock()

    def ensure(self) -> None:
        if self._pipeline is None:
            from kokoro import KPipeline
            self._pipeline = KPipeline(lang_code=self.lang_code)

    @property
    def loaded(self) -> bool:
        return self._pipeline is not None

    def synthesize(self, text: str, voice: str = "af_heart"):
        self.ensure()
        chunks = [a for (_gs, _ps, a) in self._pipeline(text, voice=voice)]
        if not chunks:
            chunks = [np.zeros(2400, dtype=np.float32)]
        return np.concatenate(chunks), KOKORO_SR

    def unload(self) -> None:
        self._pipeline = None
        gc.collect()
        _free_cuda()


def _free_cuda():
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


class QwenEngine:
    """Qwen3-TTS with three modes: custom speakers, voice clone, voice design."""

    MODELS = {
        "custom": "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
        "clone": "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
        "design": "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign",
    }

    def __init__(self):
        self._model = None
        self._mode: Optional[str] = None
        self._lock = threading.Lock()

    @property
    def loaded(self) -> bool:
        return self._model is not None

    @property
    def mode(self) -> Optional[str]:
        return self._mode

    def _load(self, mode: str):
        import torch
        from qwen_tts import Qwen3TTSModel
        if self._mode == mode and self._model is not None:
            return
        if self._model is not None:
            self.unload()
        self._model = Qwen3TTSModel.from_pretrained(
            self.MODELS[mode],
            device_map="cuda:0",
            dtype=torch.bfloat16,
        )
        self._mode = mode

    def unload(self) -> None:
        self._model = None
        self._mode = None
        gc.collect()
        _free_cuda()

    # ---- custom speaker ----
    def synth_custom(self, text: str, speaker: str = "Aiden", instruct: str = ""):
        self._load("custom")
        wavs, sr = self._model.generate_custom_voice(
            text=text, speaker=speaker, language="English",
            instruct=instruct or None,
        )
        return wavs[0], sr

    # ---- voice clone ----
    def synth_clone(self, text: str, ref_audio: str, ref_text: str = ""):
        self._load("clone")
        xvec = not ref_text.strip()
        wavs, sr = self._model.generate_voice_clone(
            text=text, language="English",
            ref_audio=ref_audio, ref_text=ref_text.strip() or None,
            x_vector_only_mode=xvec,
        )
        return wavs[0], sr

    # ---- voice design ----
    def synth_design(self, text: str, instruct: str):
        self._load("design")
        wavs, sr = self._model.generate_voice_design(
            text=text, instruct=instruct, language="English",
        )
        return wavs[0], sr


class EngineManager:
    """Top-level facade used by the FastAPI app."""

    def __init__(self):
        self.kokoro = KokoroEngine()
        self.qwen = QwenEngine()

    def synthesize(self, engine: str, text: str, voice: str = "",
                   ref_audio: str = "", ref_text: str = "", instruct: str = ""):
        """Return (float32 ndarray, sample_rate)."""
        if engine == "kokoro":
            return self.kokoro.synthesize(text, voice=voice or "af_heart")
        if engine == "qwen3":
            return self.qwen.synth_custom(text, speaker=voice or "Aiden", instruct=instruct)
        if engine == "clone":
            if not ref_audio:
                raise ValueError("clone engine requires ref_audio")
            return self.qwen.synth_clone(text, ref_audio, ref_text)
        if engine == "design":
            return self.qwen.synth_design(text, instruct=instruct or "A warm, engaging narrator voice.")
        raise ValueError(f"unknown engine: {engine}")

    def unload_all(self) -> None:
        self.qwen.unload()
        self.kokoro.unload()

    def status(self) -> dict:
        import torch
        gpu = "cpu"
        if torch.cuda.is_available():
            gpu = torch.cuda.get_device_name(0)
        return {
            "gpu": gpu,
            "kokoro_loaded": self.kokoro.loaded,
            "qwen_loaded": self.qwen.loaded,
            "qwen_mode": self.qwen.mode,
        }
