"""Supertonic 3: engine, HTTP fallback to Piper, speed/quality parameters, resumable download.

No network, no supertonic package, no model files: the model is a fake.
"""

from __future__ import annotations

import hashlib
import io
import logging
import threading
import time
import urllib.error
import wave
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import tts_svc.download as dl
import tts_svc.voices as voices
from tts_svc.app import create_app
from tts_svc.config import DEFAULT_VOICE, Settings
from tts_svc.engine import PiperEngine, TtsEngine
from tts_svc.supertonic_engine import SupertonicEngine, SynthesisTooSlow, split_text
from tts_svc.voices import SUPERTONIC_FILES, SUPERTONIC_VOICES, VOICE_ID_RE, RemoteFile, VoiceError, main

F2 = "tr_TR-f2-supertonic"


class FakeModel:
    """One 'sample' per character, so the audio length shows what was rendered."""

    def __init__(self, unsupported: str = "", fail: Exception | None = None) -> None:
        self.bad = unsupported
        self.fail = fail
        self.calls: list[tuple[str, str, float, int]] = []

    def unsupported(self, text: str) -> list[str]:
        return [c for c in self.bad if c in text]

    def render(self, text: str, style: str, *, speed: float, steps: int) -> bytes:
        self.calls.append((text, style, speed, steps))
        if self.fail and text != "Merhaba.":  # the warm-up works
            raise self.fail
        return b"\x01\x00" * len(text)


class FakePiperVoice:
    class config:
        sample_rate = 22050
        length_scale = 1.0

    class _Chunk:
        audio_int16_bytes = b"\x02\x00" * 50

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def synthesize(self, text: str, **options: object):
        self.calls.append((text, options))
        return [self._Chunk()]


def model_on_disk(voice_dir: Path) -> None:
    for path in SUPERTONIC_FILES:
        target = voices.supertonic_dir(voice_dir) / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"x")


def make(tmp_path: Path, model: FakeModel | None = None, factory=None, **settings):
    s = Settings(voice_dir=tmp_path, **settings)
    piper_voice = FakePiperVoice()
    model = model or FakeModel()
    engine = TtsEngine(
        PiperEngine({DEFAULT_VOICE: piper_voice}, DEFAULT_VOICE, s),
        SupertonicEngine(s, factory or (lambda _dir, _threads: model)),
        s.voice,
    )
    return TestClient(create_app(s, engine_loader=lambda _s: engine)), piper_voice, model


def wait_ready(c: TestClient) -> None:
    deadline = time.monotonic() + 5
    while c.get("/health").status_code != 200:
        assert time.monotonic() < deadline
        time.sleep(0.01)


def wav_info(data: bytes) -> tuple[int, int]:
    with wave.open(io.BytesIO(data)) as w:
        assert (w.getnchannels(), w.getsampwidth()) == (1, 2)
        return w.getframerate(), w.getnframes()


# --- catalogue ---------------------------------------------------------------


def test_catalogue() -> None:
    assert list(SUPERTONIC_VOICES) == [f"tr_TR-f{n}-supertonic" for n in (2, 1, 3, 4, 5)]
    assert all(VOICE_ID_RE.match(v) for v in SUPERTONIC_VOICES)
    for path, f in SUPERTONIC_FILES.items():
        assert f.url.startswith("https://huggingface.co/") and "/resolve/724fb5abb" in f.url and f.url.endswith(path)
        assert len(f.sha256) == 64 and f.size > 0


# --- engine --------------------------------------------------------------------


def test_one_model_serves_all_voices(tmp_path: Path) -> None:
    model_on_disk(tmp_path)
    built: list[tuple[Path, int]] = []
    model = FakeModel()

    def factory(model_dir: Path, threads: int) -> FakeModel:
        built.append((model_dir, threads))
        return model

    engine = SupertonicEngine(Settings(voice_dir=tmp_path, supertonic_threads=3), factory)
    assert engine.voices == []
    engine.load_voice(F2)
    engine.load_voice("tr_TR-f5-supertonic")
    assert built == [(tmp_path / "supertonic-3", 3)]
    assert engine.voices == list(SUPERTONIC_VOICES)
    engine.synthesize("Selam.", "tr_TR-f5-supertonic", speed=1.2, steps=5)
    text, style, speed, steps = model.calls[-1]
    assert (text, style, steps) == ("Selam.", "F5", 5)
    assert speed == pytest.approx(1.05 * 1.2)


def test_unsupported_characters_are_dropped_and_silence_is_a_valid_wav(tmp_path: Path) -> None:
    model_on_disk(tmp_path)
    model = FakeModel(unsupported="漢")
    engine = SupertonicEngine(Settings(voice_dir=tmp_path), lambda *_: model)
    engine.load_voice(F2)
    engine.synthesize("Selam 漢.", F2)
    assert model.calls[-1][0] == "Selam  ."
    count = len(model.calls)
    assert wav_info(engine.synthesize("?! 漢", F2)) == (44100, 0)
    assert len(model.calls) == count


def test_long_text_is_split_and_joined_with_pauses(tmp_path: Path) -> None:
    model_on_disk(tmp_path)
    model = FakeModel()
    engine = SupertonicEngine(Settings(voice_dir=tmp_path), lambda *_: model)
    engine.load_voice(F2)
    model.calls.clear()
    _, frames = wav_info(engine.synthesize("A" * 200 + ". " + "B" * 200 + ".", F2))
    assert [len(c[0]) for c in model.calls] == [201, 201]
    assert frames == 402 + int(0.3 * 44100)


def test_split_text() -> None:
    assert split_text("Bir. İki! Üç?") == ["Bir. İki! Üç?"]
    assert split_text("Bir. İki! Üç?", 9) == ["Bir. İki!", "Üç?"]
    assert split_text("kelime kelime kelime", 14) == ["kelime kelime", "kelime"]
    assert split_text("x" * 25, 10) == ["x" * 10, "x" * 10, "x" * 5]
    assert split_text("Kısa. " + "uzun " * 5, 12) == ["Kısa.", "uzun uzun", "uzun uzun", "uzun"]


def test_text_over_the_time_budget_is_given_up_early(tmp_path: Path) -> None:
    model_on_disk(tmp_path)
    clock = [0.0]

    class Slow(FakeModel):
        def render(self, text: str, style: str, **options) -> bytes:
            clock[0] += 5.0
            return super().render(text, style, **options)

    model = Slow()
    engine = SupertonicEngine(Settings(voice_dir=tmp_path), lambda *_: model, now=lambda: clock[0])
    engine.load_voice(F2)
    engine.synthesize("A" * 299 + ". " + "B" * 299 + ".", F2)  # 10 s: fine
    model.calls.clear()
    with pytest.raises(SynthesisTooSlow, match="1500 characters"):
        engine.synthesize(" ".join("A" * 299 + "." for _ in range(5)), F2)
    assert len(model.calls) == 1


def test_waiting_counts_towards_the_time_budget(tmp_path: Path) -> None:
    model_on_disk(tmp_path)
    clock = [0.0]
    model = FakeModel()
    engine = SupertonicEngine(Settings(voice_dir=tmp_path), lambda *_: model, now=lambda: clock[0])
    engine.load_voice(F2)
    model.calls.clear()
    text = "A" * 299 + "."  # one piece, up to ~8.4 s at 8 steps
    engine.synthesize(text, F2, waited_s=11)
    assert len(model.calls) == 1
    with pytest.raises(SynthesisTooSlow):  # waited for the model load
        engine.synthesize(text, F2, waited_s=12)

    class BusyLock:  # the previous request ends just before the wait limit
        def acquire(self, timeout: float) -> bool:
            assert timeout == pytest.approx(20 - 8.4)
            clock[0] += 11.7
            return True

        def release(self) -> None:
            released.append(1)

    released: list[int] = []
    engine._lock = BusyLock()  # type: ignore[assignment]
    with pytest.raises(SynthesisTooSlow):
        engine.synthesize(text, F2)
    assert len(model.calls) == 1 and released == [1]


def test_slow_model_load_over_http_speaks_with_piper(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import tts_svc.supertonic_engine as engine_module

    monkeypatch.setattr(engine_module, "TIME_BUDGET_S", 0.3)
    model_on_disk(tmp_path)

    def slow(_dir: Path, _threads: int) -> FakeModel:
        time.sleep(0.4)
        return FakeModel()

    c, _, _ = make(tmp_path, factory=slow)
    with c:
        wait_ready(c)
        assert c.post("/synthesize", json={"text": "Selam.", "voice": F2}).headers["x-voice"] == DEFAULT_VOICE
        assert c.post("/synthesize", json={"text": "Selam.", "voice": F2}).headers["x-voice"] == F2


def test_piper_speed_uses_length_scale_and_normal_is_unchanged(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    import tts_svc.engine as engine_module

    voice = FakePiperVoice()
    monkeypatch.setattr(engine_module, "_speed_config", lambda v, speed: ("length", v.config.length_scale / speed))
    engine = PiperEngine({DEFAULT_VOICE: voice}, DEFAULT_VOICE, Settings(voice_dir=tmp_path))
    engine.synthesize("a", DEFAULT_VOICE)
    engine.synthesize("b", DEFAULT_VOICE, speed=1.25, steps=12)
    assert voice.calls == [("a", {}), ("b", {"syn_config": ("length", 0.8)})]


# --- HTTP --------------------------------------------------------------------------


def test_supertonic_over_http_at_its_own_sample_rate(tmp_path: Path) -> None:
    model_on_disk(tmp_path)
    c, _, model = make(tmp_path)
    with c:
        wait_ready(c)
        r = c.post("/synthesize", json={"text": "Selam.", "voice": F2, "speed": 1.2, "steps": 6})
        assert r.status_code == 200 and r.headers["x-voice"] == F2
        assert wav_info(r.content) == (44100, 6)
        assert model.calls[-1] == ("Selam.", "F2", pytest.approx(1.26), 6)
        assert wav_info(c.post("/synthesize", json={"text": "Selam."}).content) == (22050, 50)
        health = c.get("/health").json()
        assert health["voices"] == [DEFAULT_VOICE, *SUPERTONIC_VOICES]
        assert (health["voice"], health["sample_rate"]) == (DEFAULT_VOICE, 22050)


@pytest.mark.parametrize(
    ("sent", "used"),
    [
        ({}, (1.05, 8)),
        ({"speed": None, "steps": None}, (1.05, 8)),
        ({"speed": 9, "steps": 99}, (1.05 * 1.5, 12)),
        ({"speed": -1, "steps": 0}, (1.05 * 0.7, 5)),
        ({"steps": 7.0}, (1.05, 7)),
    ],
)
def test_speed_and_steps_are_clamped(tmp_path: Path, sent: dict, used: tuple[float, int]) -> None:
    model_on_disk(tmp_path)
    c, _, model = make(tmp_path)
    with c:
        wait_ready(c)
        assert c.post("/synthesize", json={"text": "Selam.", "voice": F2, **sent}).status_code == 200
    assert model.calls[-1][2:] == (pytest.approx(used[0]), used[1])


@pytest.mark.parametrize("body", ['"speed":"1"', '"speed":NaN', '"steps":Infinity', '"steps":true', '"speed":[1]'])
def test_malformed_speed_and_steps_are_400(tmp_path: Path, body: str) -> None:
    c, _, _ = make(tmp_path)
    with c:
        wait_ready(c)
        r = c.post("/synthesize", content='{"text":"Selam.",' + body + "}", headers={"Content-Type": "application/json"})
    assert r.status_code == 400 and r.json()["error"] == "bad_request"


def test_failed_load_speaks_with_piper_and_is_not_retried_per_voice(tmp_path: Path, caplog) -> None:
    model_on_disk(tmp_path)
    attempts: list[int] = []

    def broken(_dir: Path, _threads: int) -> FakeModel:
        attempts.append(1)
        raise RuntimeError("bad model")

    c, piper, _ = make(tmp_path, factory=broken)
    with c, caplog.at_level(logging.WARNING):
        wait_ready(c)
        for voice in (F2, "tr_TR-f1-supertonic", F2):
            r = c.post("/synthesize", json={"text": "Selam.", "voice": voice})
            assert r.status_code == 200 and r.headers["x-voice"] == DEFAULT_VOICE
            assert wav_info(r.content) == (22050, 50)
    assert len(attempts) == 1 and len(piper.calls) == 3
    assert "bad model" in caplog.text and "speaking with tr_TR-dfki-medium" in caplog.text


def test_failed_synthesis_speaks_with_piper_without_logging_text(tmp_path: Path, caplog) -> None:
    model_on_disk(tmp_path)
    c, piper, _ = make(tmp_path, FakeModel(fail=ValueError("unsupported: gizli")))
    with c, caplog.at_level(logging.DEBUG):
        wait_ready(c)
        r = c.post("/synthesize", json={"text": "gizli metin", "voice": F2})
        assert r.status_code == 200 and r.headers["x-voice"] == DEFAULT_VOICE
    assert [t for t, _ in piper.calls] == ["gizli metin"]
    assert "ValueError" in caplog.text and "gizli" not in caplog.text


def test_download_holds_up_neither_the_reply_nor_piper_voices(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    release = threading.Event()
    downloads: list[str] = []

    def slow_download(url: str, target: Path, **_: object) -> None:
        downloads.append(url)
        release.wait(5)
        target.write_bytes(b"x")

    monkeypatch.setattr(voices, "download", slow_download)
    c, _, _ = make(tmp_path)
    (tmp_path / "tr_TR-fettah-medium.onnx").write_bytes(b"x")
    (tmp_path / "tr_TR-fettah-medium.onnx.json").write_bytes(b"x")
    with c:
        wait_ready(c)
        app_engine = c.app.state.tts.engine
        app_engine._piper._voice_factory = lambda *_: FakePiperVoice()
        started = time.monotonic()
        r = c.post("/synthesize", json={"text": "Selam.", "voice": F2})
        assert r.headers["x-voice"] == DEFAULT_VOICE
        r = c.post("/synthesize", json={"text": "Selam.", "voice": "tr_TR-fettah-medium"})
        assert r.headers["x-voice"] == "tr_TR-fettah-medium"
        assert time.monotonic() - started < 3
        release.set()
        deadline = time.monotonic() + 5
        while F2 not in c.get("/health").json()["voices"] and time.monotonic() < deadline:
            time.sleep(0.01)
        assert c.post("/synthesize", json={"text": "Selam.", "voice": F2}).headers["x-voice"] == F2
    assert len(downloads) == len(SUPERTONIC_FILES)


def test_supertonic_as_default_voice_loads_piper_first(tmp_path: Path) -> None:
    s = Settings(voice=F2, extra_voices=("tr_TR-fettah-medium",), voice_dir=tmp_path)
    assert s.piper_voice == DEFAULT_VOICE
    assert s.piper_voices == [DEFAULT_VOICE, "tr_TR-fettah-medium"]
    model_on_disk(tmp_path)
    c, _, _ = make(tmp_path, voice=F2)
    with c:
        wait_ready(c)
        assert c.post("/synthesize", json={"text": "Selam."}).headers["x-voice"] == F2
        health = c.get("/health").json()
        assert health["voice"] == health["voices"][0] == F2 and health["sample_rate"] == 44100


def test_no_download_allowed(tmp_path: Path) -> None:
    c, _, _ = make(tmp_path, auto_download=False)
    with c:
        wait_ready(c)
        assert not set(SUPERTONIC_VOICES) & set(c.get("/health").json()["available"])
        # Asked for anyway (e.g. an old choice): still spoken.
        assert c.post("/synthesize", json={"text": "Selam.", "voice": F2}).headers["x-voice"] == DEFAULT_VOICE
    with pytest.raises(VoiceError, match="TTS_AUTO_DOWNLOAD is off"):
        voices.ensure_supertonic(tmp_path, allow_download=False)


def test_settings_threads() -> None:
    assert Settings.from_env({}).supertonic_threads == 4
    assert Settings.from_env({"TTS_SUPERTONIC_THREADS": "2"}).supertonic_threads == 2
    for bad in ("0", "65", "x"):
        with pytest.raises(ValueError):
            Settings.from_env({"TTS_SUPERTONIC_THREADS": bad})


# --- download ------------------------------------------------------------------------

DATA = bytes(range(256)) * 8
SHA = hashlib.sha256(DATA).hexdigest()


class Server:
    """Scripted urlopen: each step is (bytes to serve, exception afterwards, honour Range?)."""

    def __init__(self, *steps) -> None:
        self.steps = list(steps)
        self.ranges: list[str | None] = []

    def __call__(self, request, timeout: float):
        assert timeout == dl.STALL_TIMEOUT_S
        rng = request.get_header("Range")
        self.ranges.append(rng)
        count, error, partial = self.steps.pop(0)
        if count is None:
            raise error
        start = int(rng[6:-1]) if rng and partial else 0
        body = io.BytesIO(DATA[start:][:count])

        class Resp:
            status = 206 if rng and partial else 200

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read1(self, n: int) -> bytes:
                block = body.read(n)
                if not block and error:
                    raise error
                return block

        return Resp()


def fetch(monkeypatch: pytest.MonkeyPatch, target: Path, server: Server, sha: str = SHA) -> list[float]:
    monkeypatch.setattr(dl.urllib.request, "urlopen", server)
    sleeps: list[float] = []
    dl.download("https://x/f", target, sha256=sha, size=len(DATA), sleep=sleeps.append)
    return sleeps


def test_stalled_download_resumes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server = Server((None, TimeoutError("timed out"), True), (1000, TimeoutError("timed out"), True), (99999, None, True))
    assert len(fetch(monkeypatch, tmp_path / "f", server)) == 2
    assert server.ranges == [None, None, "bytes=1000-"]
    assert (tmp_path / "f").read_bytes() == DATA
    assert [p.name for p in tmp_path.iterdir()] == ["f"]


def test_server_that_ignores_range_restarts_the_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fetch(monkeypatch, tmp_path / "f", Server((1000, None, True), (99999, None, False)))
    assert (tmp_path / "f").read_bytes() == DATA


def test_download_gives_up_keeps_the_part_and_a_later_call_continues(tmp_path: Path, monkeypatch) -> None:
    dead = [(None, TimeoutError("timed out"), True)] * dl.MAX_FAILED_ATTEMPTS
    with pytest.raises(dl.DownloadError, match="no progress"):
        fetch(monkeypatch, tmp_path / "f", Server((500, None, True), *dead[1:]))
    assert (tmp_path / "f.part").stat().st_size == 500 and not (tmp_path / "f").exists()
    server = Server((99999, None, True))
    fetch(monkeypatch, tmp_path / "f", server)
    assert server.ranges == ["bytes=500-"] and (tmp_path / "f").read_bytes() == DATA


def test_only_one_download_per_directory(tmp_path: Path) -> None:
    with dl.exclusive(tmp_path / "lock"):
        with pytest.raises(dl.DownloadError, match="another process"):
            with dl.exclusive(tmp_path / "lock"):
                pass
    with dl.exclusive(tmp_path / "lock"):  # released
        pass


def test_missing_file_is_not_retried(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    gone = urllib.error.HTTPError("https://x/f", 404, "Not Found", None, None)  # type: ignore[arg-type]
    server = Server((None, gone, True))
    with pytest.raises(dl.DownloadError, match="HTTP 404"):
        fetch(monkeypatch, tmp_path / "f", server)
    assert len(server.ranges) == 1


def test_wrong_content_is_deleted(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(dl.DownloadError, match="SHA-256 mismatch"):
        fetch(monkeypatch, tmp_path / "f", Server((99999, None, True)), sha="0" * 64)
    assert list(tmp_path.iterdir()) == []


def test_cli_downloads_and_verifies_the_model(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    files = {p: RemoteFile(f"https://x/{p}", hashlib.sha256(p.encode()).hexdigest(), len(p)) for p in SUPERTONIC_FILES}
    monkeypatch.setattr(voices, "SUPERTONIC_FILES", files)
    monkeypatch.setattr(voices, "download", lambda url, target, **_: target.write_bytes(url[len("https://x/") :].encode()))
    assert main([F2, "--dir", str(tmp_path), "--verify"]) == 0
    (tmp_path / "supertonic-3" / "onnx" / "tts.json").write_bytes(b"other")
    assert main([F2, "--dir", str(tmp_path), "--verify"]) == 1
    assert main(["--list"]) == 0
    assert F2 in capsys.readouterr().out
