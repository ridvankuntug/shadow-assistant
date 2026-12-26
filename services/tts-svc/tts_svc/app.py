"""HTTP API (shared contract §3):

- ``GET /health``      -> 200 ok + voice info (``voices`` = loaded, ``available`` = selectable)
  | 503 ``{"status":"loading"}`` (or ``"error"``)
- ``POST /synthesize`` -> JSON ``{"text": "...", "voice": "<optional id>", "speed": <optional>,
  "steps": <optional>}`` -> 200 ``audio/wav`` (sample rate per voice, see the WAV header);
  400 empty text / bad body / unknown voice, 413 text > 2000 chars, 503 while loading.

A voice that is available but not loaded yet is downloaded (if needed) and
loaded on the first request that selects it, in a background thread, one voice
at a time. The request waits up to ``TTS_VOICE_LOAD_WAIT_S`` for it and then
answers 503 ``voice_loading``; the load keeps going, so a later request
succeeds. A failed load answers 503 ``voice_unavailable`` and is not retried
for ``VOICE_RETRY_AFTER_S`` (no download loop on a broken network).

Supertonic voices share one model with its own load queue, so its ~400 MB
download never holds up a Piper voice. No other voice steps in when the chosen
one cannot speak (user decision): the request fails and the client says so.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
import traceback
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Annotated, Optional

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from starlette.datastructures import Headers
from starlette.types import Receive, Scope, Send

from . import SERVICE_NAME, __version__
from .config import (
    DEFAULT_STEPS,
    MAX_SPEED,
    MAX_STEPS,
    MAX_TEXT_CHARS,
    MIN_SPEED,
    MIN_STEPS,
    Settings,
)
from .engine import Engine, TtsEngine
from .supertonic_engine import SynthesisTooSlow
from .voices import SUPERTONIC_VOICES, available_voice_ids, is_supertonic, supertonic_missing

_LOGGER = logging.getLogger(__name__)

EngineLoader = Callable[[Settings], Engine]

# After a failed on-demand load, requests for that voice fail fast for this long.
VOICE_RETRY_AFTER_S = 60.0
# The voice id under which the shared Supertonic model is loaded.
_SUPERTONIC_KEY = next(iter(SUPERTONIC_VOICES))


# How long the end of an answer waits for a "Connection: close" client to close first.
CLOSE_WAIT_S = 1.0

# A JSON number (no numeric strings, no NaN/Infinity); out-of-range values are clamped, not refused.
_Number = Annotated[float, Field(strict=True, allow_inf_nan=False)]


class SynthesizeRequest(BaseModel):
    text: str
    voice: Optional[str] = None
    speed: Optional[_Number] = None
    steps: Optional[_Number] = None


def _clamp(value: float, low: float, high: float) -> float:
    return min(max(value, low), high)


class _State:
    """Loading status shared between the loader thread and request handlers."""

    def __init__(self) -> None:
        self.status = "loading"  # loading | ok | error
        self.engine: Optional[Engine] = None
        self.error: Optional[str] = None


class _VoiceLoader:
    """Loads available-but-not-loaded voices in background threads, one at a time.

    Concurrent requests for the same voice share one load (one ``Event``);
    loads of different voices queue on ``_serial`` so two ~63 MB downloads and
    model loads never run in parallel.
    """

    def __init__(self, retry_after_s: float = VOICE_RETRY_AFTER_S) -> None:
        self._guard = threading.Lock()  # protects _pending and _errors
        self._serial = threading.Lock()  # one download/load at a time
        self._pending: dict[str, threading.Event] = {}
        self._errors: dict[str, tuple[str, float]] = {}
        self._retry_after_s = retry_after_s

    def recent_error(self, voice_id: str) -> Optional[str]:
        """The last load error of ``voice_id`` if it failed less than ``retry_after_s`` ago."""
        with self._guard:
            entry = self._errors.get(voice_id)
        if entry is None or time.monotonic() - entry[1] >= self._retry_after_s:
            return None
        return entry[0]

    def request(self, engine: Engine, voice_id: str) -> threading.Event:
        """Start loading ``voice_id`` unless already in progress; the event is set when the attempt ends."""
        with self._guard:
            done = self._pending.get(voice_id)
            if done is None:
                done = threading.Event()
                self._pending[voice_id] = done
                threading.Thread(
                    target=self._run, args=(engine, voice_id, done), name=f"tts-voice-load-{voice_id}", daemon=True
                ).start()
            return done

    def _run(self, engine: Engine, voice_id: str, done: threading.Event) -> None:
        error: Optional[str] = None
        try:
            with self._serial:
                started = time.perf_counter()
                engine.load_voice(voice_id)
                _LOGGER.info("Voice %s ready on demand in %.1f s", voice_id, time.perf_counter() - started)
        except Exception as exc:
            _LOGGER.exception("Loading voice %s on demand failed", voice_id)
            error = f"{type(exc).__name__}: {exc}"
        finally:
            with self._guard:
                self._pending.pop(voice_id, None)
                if error is None:
                    self._errors.pop(voice_id, None)
                else:
                    self._errors[voice_id] = (error, time.monotonic())
            done.set()


def _error(status_code: int, code: str, detail: str, **extra: object) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"error": code, "detail": detail, **extra})


class _AudioResponse(Response):
    """Audio whose connection is not closed before the client has it.

    When a server closes right after a large answer, Windows loopback sometimes loses the
    last part of it and resets the connection ~20 s later (plain sockets do it too). The
    server closes only for "Connection: close"; such a client knows the length and closes
    itself once it has everything, so wait for that, at most ``CLOSE_WAIT_S``.
    """

    media_type = "audio/wav"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if "close" not in Headers(scope=scope).get("connection", "").lower():
            await super().__call__(scope, receive, send)
            return

        async def client_closed() -> None:
            while (await receive())["type"] != "http.disconnect":
                pass

        await send({"type": "http.response.start", "status": self.status_code, "headers": self.raw_headers})
        await send({"type": "http.response.body", "body": self.body, "more_body": True})
        try:
            await asyncio.wait_for(client_closed(), CLOSE_WAIT_S)
        except asyncio.TimeoutError:
            pass
        await send({"type": "http.response.body", "body": b"", "more_body": False})


def create_app(settings: Settings, engine_loader: EngineLoader = TtsEngine.load) -> FastAPI:
    state = _State()
    piper_loader = _VoiceLoader()
    supertonic_loader = _VoiceLoader()

    def _available(engine: Engine) -> list[str]:
        return available_voice_ids(settings.voice_dir, allow_download=settings.auto_download, loaded=engine.voices)

    def _load() -> None:
        started = time.perf_counter()
        try:
            engine = engine_loader(settings)
        except Exception as exc:  # surfaced via /health; the process keeps running
            _LOGGER.exception("Loading voices failed")
            state.error = f"{type(exc).__name__}: {exc}"
            state.status = "error"
            return
        state.engine = engine
        state.status = "ok"
        _LOGGER.info("tts-svc ready in %.1f s (voices: %s)", time.perf_counter() - started, ", ".join(engine.voices))
        # A configured Supertonic voice loads after the service is ready.
        if any(is_supertonic(v) for v in settings.voices):
            supertonic_loader.request(engine, _SUPERTONIC_KEY)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        # Load in the background so /health can answer 503 "loading" meanwhile
        # (first start may download ~63 MB per voice).
        threading.Thread(target=_load, name="tts-voice-loader", daemon=True).start()
        yield

    app = FastAPI(title=SERVICE_NAME, version=__version__, lifespan=lifespan)
    app.state.tts = state

    @app.exception_handler(RequestValidationError)
    async def _bad_request(_: Request, exc: RequestValidationError) -> JSONResponse:
        # Contract: malformed input is a 400, not FastAPI's default 422.
        return _error(400, "bad_request", "body must be JSON {\"text\": string, \"voice\"?: string, \"speed\"?: number, \"steps\"?: number}",
                      errors=jsonable_errors(exc))

    def _not_ready() -> JSONResponse:
        if state.status == "error":
            return JSONResponse(status_code=503, content={"status": "error", "detail": state.error})
        return JSONResponse(status_code=503, content={"status": "loading"})

    @app.get("/health")
    async def health() -> JSONResponse:  # async: never queued behind synthesis worker threads
        engine = state.engine
        if state.status != "ok" or engine is None:
            return _not_ready()
        return JSONResponse(
            content={
                "status": "ok",
                "service": SERVICE_NAME,
                "version": __version__,
                "voice": engine.default_voice,
                "voices": engine.voices,  # loaded now
                "available": _available(engine),  # selectable via "voice" (loaded + downloadable/local)
                "sample_rate": engine.sample_rate(engine.default_voice),
                "device": "cpu",
            }
        )

    def _ensure_loaded(engine: Engine, voice: str) -> Optional[JSONResponse]:
        """Load an available voice on demand (blocking up to the wait limit); None once it is loaded."""
        available = _available(engine)
        if voice not in available:
            return _error(400, "unknown_voice", f"voice {voice!r} is not available",
                          voices=engine.voices, available=available)
        # The Supertonic voices are one model: one load, one remembered error.
        loader, key = (supertonic_loader, _SUPERTONIC_KEY) if is_supertonic(voice) else (piper_loader, voice)
        failed = loader.recent_error(key)
        if failed is not None:
            return _error(503, "voice_unavailable", f"loading voice {voice!r} failed: {failed}", voice=voice)
        # Missing model files take minutes to download: answer at once instead of waiting.
        downloading = is_supertonic(voice) and bool(supertonic_missing(settings.voice_dir))
        done = loader.request(engine, key)
        if not done.wait(0 if downloading else settings.voice_load_wait_s):
            return _error(503, "voice_loading", f"voice {voice!r} is being downloaded/loaded; retry shortly",
                          status="loading", voice=voice)
        if voice not in engine.voices:
            failed = loader.recent_error(key) or "unknown error"
            return _error(503, "voice_unavailable", f"loading voice {voice!r} failed: {failed}", voice=voice)
        return None

    # Plain ``def``: FastAPI runs it in a worker thread, so CPU-bound synthesis
    # never blocks the event loop (and /health stays responsive).
    @app.post("/synthesize", response_model=None)
    def synthesize(req: SynthesizeRequest) -> Response:
        if not req.text.strip():
            return _error(400, "empty_text", "text must not be empty")
        if len(req.text) > MAX_TEXT_CHARS:
            return _error(413, "text_too_long", f"text exceeds {MAX_TEXT_CHARS} characters")
        engine = state.engine
        if state.status != "ok" or engine is None:
            return _not_ready()
        received = time.monotonic()
        voice = req.voice or engine.default_voice
        if voice not in engine.voices:
            unavailable = _ensure_loaded(engine, voice)
            if unavailable is not None:
                return unavailable
        speed = _clamp(1.0 if req.speed is None else req.speed, MIN_SPEED, MAX_SPEED)
        steps = round(_clamp(DEFAULT_STEPS if req.steps is None else req.steps, MIN_STEPS, MAX_STEPS))
        started = time.perf_counter()
        # Time spent waiting for the model load counts towards Supertonic's time budget.
        waited = {"waited_s": time.monotonic() - received} if is_supertonic(voice) else {}
        try:
            wav = engine.synthesize(req.text, voice, speed=speed, steps=steps, **waited)
        except SynthesisTooSlow as exc:
            _LOGGER.warning("Synthesis given up (voice=%s, chars=%d): %s", voice, len(req.text), exc)
            return _error(503, "synthesis_too_slow", "the text cannot be spoken in time", voice=voice)
        except Exception as exc:
            if not is_supertonic(voice):
                _LOGGER.exception("Synthesis failed (voice=%s, chars=%d)", voice, len(req.text))
                return _error(500, "synthesis_failed", "synthesis failed")
            # Not the message: the Supertonic package puts characters of the text into it.
            _LOGGER.error("Synthesis failed (voice=%s, chars=%d, %s)\n%s", voice, len(req.text),
                          type(exc).__name__, "".join(traceback.format_tb(exc.__traceback__)))
            return _error(500, "synthesis_failed", "synthesis failed")
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        return _AudioResponse(
            content=wav,
            headers={"X-Voice": voice, "X-Processing-Ms": str(elapsed_ms)},
        )

    return app


def jsonable_errors(exc: RequestValidationError) -> list[dict[str, object]]:
    """Validation errors without the raw input echo (keeps responses small)."""
    return [{"loc": list(e.get("loc", ())), "msg": e.get("msg", "")} for e in exc.errors()]
