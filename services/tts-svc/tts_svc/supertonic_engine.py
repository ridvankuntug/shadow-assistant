"""Supertonic 3 engine (PyPI ``supertonic``, ONNX Runtime on the CPU): one loaded model, five voices.

``SupertonicEngine`` depends only on the small ``SupertonicModel`` protocol, so
the unit tests need neither the package nor the model files.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from .config import DEFAULT_STEPS, Settings
from .voices import SUPERTONIC_SAMPLE_RATE, SUPERTONIC_VOICES, ensure_supertonic
from .wav import pcm_to_wav

_LOGGER = logging.getLogger(__name__)

# The model's own normal pace; the request's relative speed is multiplied by it.
BASE_SPEED = 1.05
# The model handles pieces of up to 300 characters; longer texts are joined with a short pause.
MAX_PIECE_CHARS = 300
PAUSE_S = 0.3
TARGET_PEAK = 0.95
SILENCE_PEAK = 0.01  # quieter than this is not speech: left as it is
# A request that would take longer than this is given up: the Core stops waiting after
# 30 s, and audio nobody waits for would only delay the next request. Waiting for the
# model load and for earlier requests counts too.
TIME_BUDGET_S = 27.0
# Rendering cannot be stopped, so a piece only starts when it should fit. Before the
# first piece there is no measurement yet: ~1.5x the time measured on the target PC.
FIRST_PIECE_S_PER_CHAR_STEP = 0.0035


class SynthesisTooSlow(Exception):
    """The text cannot be synthesized within ``TIME_BUDGET_S``."""


class SupertonicModel(Protocol):
    def unsupported(self, text: str) -> list[str]:
        """Characters of ``text`` the model cannot read (it refuses a text that has any)."""
        ...

    def render(self, text: str, style: str, *, speed: float, steps: int) -> bytes:
        """16-bit mono PCM at ``SUPERTONIC_SAMPLE_RATE``."""
        ...


class _OnnxModel:
    def __init__(self, model_dir: Path, threads: int) -> None:
        from supertonic import TTS  # imported lazily: tests do not need the package

        # auto_download=False: files come only from ensure_supertonic (pinned and hashed).
        self._tts = TTS(model="supertonic-3", model_dir=model_dir, auto_download=False, intra_op_num_threads=threads)
        if self._tts.sample_rate != SUPERTONIC_SAMPLE_RATE:
            raise RuntimeError(f"unexpected sample rate {self._tts.sample_rate}")
        self._styles: dict[str, Any] = {name: self._tts.get_voice_style(name) for name in SUPERTONIC_VOICES.values()}

    def unsupported(self, text: str) -> list[str]:
        return self._tts.model.text_processor.validate_text(text)[1]

    def render(self, text: str, style: str, *, speed: float, steps: int) -> bytes:
        import numpy as np

        # lang is always "tr": the package default ("na") guesses, and misreads short Turkish texts.
        wav, _ = self._tts.synthesize(text, voice_style=self._styles[style], total_steps=steps, speed=speed, lang="tr")
        samples = wav.reshape(-1)
        # The model's own level is ~10 dB below Piper's, which scales every sentence to full
        # range; do the same, so that changing the voice does not change the volume.
        peak = float(np.abs(samples).max(initial=0.0))
        if peak > SILENCE_PEAK:
            samples = samples * (TARGET_PEAK / peak)
        return (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()


ModelFactory = Callable[[Path, int], SupertonicModel]


def split_text(text: str, limit: int = MAX_PIECE_CHARS) -> list[str]:
    """Pieces of at most ``limit`` characters: whole sentences where possible, else cut at a space."""
    pieces: list[str] = []
    current = ""
    for sentence in re.split(r"(?<=[.!?…])\s+", text.strip()):
        while len(sentence) > limit:
            cut = sentence.rfind(" ", 1, limit + 1)
            cut = cut if cut > 0 else limit
            if current:
                pieces.append(current)
                current = ""
            pieces.append(sentence[:cut].strip())
            sentence = sentence[cut:].strip()
        if current and len(current) + 1 + len(sentence) > limit:
            pieces.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}".strip()
    if current:
        pieces.append(current)
    return pieces


class SupertonicEngine:
    def __init__(
        self,
        settings: Settings,
        model_factory: ModelFactory = _OnnxModel,
        now: Callable[[], float] = time.monotonic,
    ) -> None:
        self._settings = settings
        self._model_factory = model_factory
        self._now = now
        self._model: SupertonicModel | None = None
        # One synthesis at a time, as for Piper; a separate lock, so neither engine waits for the other.
        self._lock = threading.Lock()

    @property
    def voices(self) -> list[str]:
        return list(SUPERTONIC_VOICES) if self._model is not None else []

    def sample_rate(self, voice: str) -> int:
        return SUPERTONIC_SAMPLE_RATE

    def load_voice(self, voice_id: str) -> None:
        """Load the model, which makes all five voices available. The HTTP layer serialises the calls."""
        if self._model is not None:
            return
        model_dir = ensure_supertonic(self._settings.voice_dir, allow_download=self._settings.auto_download)
        started = time.perf_counter()
        model = self._model_factory(model_dir, self._settings.supertonic_threads)
        model.render("Merhaba.", SUPERTONIC_VOICES[voice_id], speed=BASE_SPEED, steps=DEFAULT_STEPS)  # warm-up
        _LOGGER.info("Loaded Supertonic 3 in %.1f s", time.perf_counter() - started)
        self._model = model  # published only when it works

    def synthesize(
        self, text: str, voice: str, *, speed: float = 1.0, steps: int = DEFAULT_STEPS, waited_s: float = 0.0
    ) -> bytes:
        """``waited_s``: how long the request has already waited; it counts towards ``TIME_BUDGET_S``."""
        model = self._model
        if model is None:
            raise RuntimeError("Supertonic is not loaded")
        deadline = self._now() + TIME_BUDGET_S - waited_s
        for char in model.unsupported(text):
            text = text.replace(char, " ")
        if not any(c.isalnum() for c in text):  # nothing to say: zero-length WAV, like Piper
            return pcm_to_wav([], SUPERTONIC_SAMPLE_RATE)
        pieces = [p for p in split_text(text) if any(c.isalnum() for c in p)]
        pause = bytes(2 * int(PAUSE_S * SUPERTONIC_SAMPLE_RATE))
        chunks: list[bytes] = []
        latest_start = deadline - len(pieces[0]) * steps * FIRST_PIECE_S_PER_CHAR_STEP
        if not self._lock.acquire(timeout=max(0.0, latest_start - self._now())):
            raise SynthesisTooSlow("waited too long for the previous request")
        try:
            render_started = self._now()
            if render_started > latest_start:
                raise SynthesisTooSlow("waited too long for the model or the previous request")
            done = 0
            for i, piece in enumerate(pieces):
                if done:
                    now = self._now()
                    rest = sum(len(p) for p in pieces[i:])
                    if now + (now - render_started) / done * rest > deadline:
                        raise SynthesisTooSlow(f"{done + rest} characters at {steps} steps")
                    chunks.append(pause)
                chunks.append(model.render(piece, SUPERTONIC_VOICES[voice], speed=BASE_SPEED * speed, steps=steps))
                done += len(piece)
        finally:
            self._lock.release()
        return pcm_to_wav(chunks, SUPERTONIC_SAMPLE_RATE)
