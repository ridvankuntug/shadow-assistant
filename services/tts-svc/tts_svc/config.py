"""Settings read from environment variables (see README "Configuration")."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

from .voices import is_supertonic

DEFAULT_VOICE = "tr_TR-dfki-medium"
# Limits of the optional /synthesize parameters; the Core clamps to the same ones
# (core/src/protocol.ts). `speed` is relative: 1 = the voice's normal pace.
MIN_SPEED, MAX_SPEED = 0.7, 1.5
MIN_STEPS, MAX_STEPS, DEFAULT_STEPS = 5, 12, 8
# Supertonic intra-op threads. Measured on the target PC: 4 is faster than the
# package default (all cores).
DEFAULT_SUPERTONIC_THREADS = 4
# <service dir>/voices -- git-ignored (services/tts-svc/.gitignore).
DEFAULT_VOICE_DIR = Path(__file__).resolve().parent.parent / "voices"
# Fixed by the service contract (§3): text longer than this -> 413.
MAX_TEXT_CHARS = 2000
# How long /synthesize waits for an on-demand voice load (download + load) before
# answering 503 "voice_loading". Kept below the Core's tts-svc timeout (30 s in
# services.yaml) so the Core gets a clear answer instead of timing out.
DEFAULT_VOICE_LOAD_WAIT_S = 20.0

_FALSE = {"0", "false", "no", "off"}


def _split_voices(raw: str) -> tuple[str, ...]:
    return tuple(v.strip() for v in raw.split(",") if v.strip())


@dataclass(frozen=True)
class Settings:
    host: str = "127.0.0.1"
    port: int = 8702
    voice: str = DEFAULT_VOICE
    extra_voices: tuple[str, ...] = ()
    voice_dir: Path = field(default=DEFAULT_VOICE_DIR)
    auto_download: bool = True
    voice_load_wait_s: float = DEFAULT_VOICE_LOAD_WAIT_S
    supertonic_threads: int = DEFAULT_SUPERTONIC_THREADS

    @property
    def voices(self) -> list[str]:
        """All voices loaded at startup: the default first, then extras (deduplicated)."""
        return list(dict.fromkeys([self.voice, *self.extra_voices]))

    @property
    def piper_voice(self) -> str:
        """The Piper voice that is always loaded: the default voice, or ``DEFAULT_VOICE``
        when the default is a Supertonic voice. It speaks whenever Supertonic cannot."""
        return DEFAULT_VOICE if is_supertonic(self.voice) else self.voice

    @property
    def piper_voices(self) -> list[str]:
        """The Piper part of ``voices``, ``piper_voice`` first."""
        return list(dict.fromkeys([self.piper_voice, *(v for v in self.voices if not is_supertonic(v))]))

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Settings":
        env = os.environ if env is None else env
        port_raw = env.get("PORT", "").strip() or "8702"
        try:
            port = int(port_raw)
        except ValueError as exc:
            raise ValueError(f"PORT must be an integer, got {port_raw!r}") from exc
        if not 0 < port < 65536:
            raise ValueError(f"PORT out of range: {port}")
        voice_dir_raw = env.get("TTS_VOICE_DIR", "").strip()
        wait_raw = env.get("TTS_VOICE_LOAD_WAIT_S", "").strip() or str(DEFAULT_VOICE_LOAD_WAIT_S)
        try:
            voice_load_wait_s = float(wait_raw)
        except ValueError as exc:
            raise ValueError(f"TTS_VOICE_LOAD_WAIT_S must be a number, got {wait_raw!r}") from exc
        if not 0 <= voice_load_wait_s <= 600:
            raise ValueError(f"TTS_VOICE_LOAD_WAIT_S out of range (0..600): {voice_load_wait_s}")
        threads_raw = env.get("TTS_SUPERTONIC_THREADS", "").strip() or str(DEFAULT_SUPERTONIC_THREADS)
        try:
            supertonic_threads = int(threads_raw)
        except ValueError as exc:
            raise ValueError(f"TTS_SUPERTONIC_THREADS must be an integer, got {threads_raw!r}") from exc
        if not 1 <= supertonic_threads <= 64:
            raise ValueError(f"TTS_SUPERTONIC_THREADS out of range (1..64): {supertonic_threads}")
        return cls(
            host=env.get("HOST", "").strip() or "127.0.0.1",
            port=port,
            voice=env.get("TTS_VOICE", "").strip() or DEFAULT_VOICE,
            extra_voices=_split_voices(env.get("TTS_VOICES", "")),
            voice_dir=Path(voice_dir_raw) if voice_dir_raw else DEFAULT_VOICE_DIR,
            auto_download=env.get("TTS_AUTO_DOWNLOAD", "1").strip().lower() not in _FALSE,
            voice_load_wait_s=voice_load_wait_s,
            supertonic_threads=supertonic_threads,
        )
