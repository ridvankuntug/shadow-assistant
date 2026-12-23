"""WAV container for raw PCM."""

from __future__ import annotations

import io
import wave
from collections.abc import Iterable


def pcm_to_wav(pcm_chunks: Iterable[bytes], sample_rate: int, channels: int = 1, sample_width: int = 2) -> bytes:
    """Wrap raw PCM chunks in a WAV container. No chunks -> valid zero-length WAV."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(sample_width)
        wav.setframerate(sample_rate)
        for chunk in pcm_chunks:
            wav.writeframes(chunk)
    return buf.getvalue()
