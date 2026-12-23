"""Synthesis engines, text -> 16-bit mono WAV bytes: Piper voices (loaded at startup or on
demand) and Supertonic 3 (supertonic_engine.py), combined by ``TtsEngine``.

The HTTP layer depends only on the small ``Engine`` protocol, so tests can
swap in a fake without installing the engines or downloading a voice.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

from .config import DEFAULT_STEPS, Settings
from .supertonic_engine import SupertonicEngine
from .voices import ensure_voice, is_supertonic
from .wav import pcm_to_wav

_LOGGER = logging.getLogger(__name__)


class Engine(Protocol):
    default_voice: str

    @property
    def voices(self) -> list[str]:
        """Ids of the voices loaded right now (default first)."""
        ...

    def sample_rate(self, voice: str) -> int: ...

    def synthesize(self, text: str, voice: str, *, speed: float = 1.0, steps: int = DEFAULT_STEPS) -> bytes:
        """Return a complete WAV file (RIFF header + PCM) for ``text``.

        For a Supertonic voice the HTTP layer also passes ``waited_s`` (see SupertonicEngine).

        ``speed`` is relative to the voice's normal pace; ``steps`` (quality)
        only matters to Supertonic voices. Both are within the config limits.
        """
        ...

    def load_voice(self, voice_id: str) -> None:
        """Make ``voice_id`` available (download if needed, load, warm up). Blocking; may raise."""
        ...


VoiceFactory = Callable[[Path, Path], Any]


def _load_piper_voice(model: Path, config: Path) -> Any:
    from piper import PiperVoice  # imported lazily: tests do not need piper-tts

    voice = PiperVoice.load(model, config_path=config, use_cuda=False)
    # Warm-up: initialises espeak-ng and the onnxruntime session so the
    # first real request is not ~10x slower than the rest.
    for _ in voice.synthesize("Merhaba."):
        pass
    return voice


def _speed_config(voice: Any, speed: float) -> Any:
    from piper import SynthesisConfig

    # length_scale stretches the phonemes: larger = slower. Everything else keeps the voice's own settings.
    return SynthesisConfig(length_scale=voice.config.length_scale / speed)


class PiperEngine:
    """Holds one ``PiperVoice`` per loaded voice, CPU only.

    The configured voices are loaded at startup; further voices are added at
    runtime through ``load_voice`` (the HTTP layer serialises those calls).
    """

    def __init__(
        self,
        voices: dict,
        default_voice: str,
        settings: Settings | None = None,
        voice_factory: VoiceFactory = _load_piper_voice,
    ) -> None:
        self._voices = dict(voices)
        self.default_voice = default_voice
        self._settings = settings
        self._voice_factory = voice_factory
        # Synthesis is CPU-bound and onnxruntime already uses all cores per call,
        # so running requests in parallel only adds contention. A single lock
        # serialises them, which also keeps espeak-ng's process-global state
        # (used for phonemisation) safe regardless of piper-tts internals.
        self._lock = threading.Lock()

    @property
    def voices(self) -> list[str]:
        return list(self._voices)

    @classmethod
    def load(cls, settings: Settings, voice_factory: VoiceFactory = _load_piper_voice) -> "PiperEngine":
        engine = cls({}, settings.piper_voice, settings, voice_factory)
        for voice_id in settings.piper_voices:
            engine.load_voice(voice_id)
        return engine

    def load_voice(self, voice_id: str) -> None:
        if voice_id in self._voices:
            return
        if self._settings is None:
            raise RuntimeError("engine has no settings; cannot load voices at runtime")
        model, config = ensure_voice(
            self._settings.voice_dir, voice_id, allow_download=self._settings.auto_download
        )
        started = time.perf_counter()
        voice = self._voice_factory(model, config)
        _LOGGER.info(
            "Loaded voice %s (%d Hz) in %.0f ms",
            voice_id,
            voice.config.sample_rate,
            (time.perf_counter() - started) * 1000,
        )
        # Published only once fully loaded and warmed up; a single dict store is
        # atomic, so concurrent readers see the voice either not at all or ready.
        self._voices[voice_id] = voice

    def sample_rate(self, voice: str) -> int:
        return int(self._voices[voice].config.sample_rate)

    def synthesize(self, text: str, voice: str, *, speed: float = 1.0, steps: int = DEFAULT_STEPS) -> bytes:
        piper_voice = self._voices[voice]
        options = {} if speed == 1.0 else {"syn_config": _speed_config(piper_voice, speed)}
        with self._lock:
            # piper yields one chunk per sentence; all share the voice's format
            # (16-bit mono at config.sample_rate).
            chunks = [chunk.audio_int16_bytes for chunk in piper_voice.synthesize(text, **options)]
        return pcm_to_wav(chunks, self.sample_rate(voice))


class TtsEngine:
    """The service's engine: routes each voice id to Piper or Supertonic.

    Piper loads at startup as before. Supertonic is loaded by the HTTP layer in the
    background, so its download or a failure never delays or breaks the Piper voices.
    """

    def __init__(self, piper: Engine, supertonic: SupertonicEngine, default_voice: str) -> None:
        self._piper = piper
        self._supertonic = supertonic
        self.default_voice = default_voice

    @classmethod
    def load(cls, settings: Settings) -> "TtsEngine":
        return cls(PiperEngine.load(settings), SupertonicEngine(settings), settings.voice)

    def _engine(self, voice: str) -> Engine | SupertonicEngine:
        return self._supertonic if is_supertonic(voice) else self._piper

    @property
    def voices(self) -> list[str]:
        loaded = [*self._piper.voices, *self._supertonic.voices]
        return sorted(loaded, key=lambda v: v != self.default_voice)  # stable: default first

    def sample_rate(self, voice: str) -> int:
        return self._engine(voice).sample_rate(voice)

    def load_voice(self, voice_id: str) -> None:
        self._engine(voice_id).load_voice(voice_id)

    def synthesize(
        self, text: str, voice: str, *, speed: float = 1.0, steps: int = DEFAULT_STEPS, waited_s: float = 0.0
    ) -> bytes:
        if is_supertonic(voice):
            return self._supertonic.synthesize(text, voice, speed=speed, steps=steps, waited_s=waited_s)
        return self._piper.synthesize(text, voice, speed=speed, steps=steps)
