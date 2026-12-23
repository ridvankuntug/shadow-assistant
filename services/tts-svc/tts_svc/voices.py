"""Known Turkish voices (Piper and Supertonic 3), and download with SHA-256 verification.

Voice files are fetched at runtime into ``TTS_VOICE_DIR`` and never committed.
URLs are pinned to a repository commit and every downloaded file is checked
against a pinned SHA-256, so a changed or tampered upstream file fails loudly
instead of being loaded.

CLI::

    python -m tts_svc.voices                         # download the configured voices (TTS_VOICE + TTS_VOICES)
    python -m tts_svc.voices tr_TR-fahrettin-medium  # download specific voices
    python -m tts_svc.voices tr_TR-f2-supertonic     # download the Supertonic 3 model (all five voices)
    python -m tts_svc.voices --list                  # list known voices

The service also downloads a known voice on demand, the first time a
``/synthesize`` request selects it (see app.py).
"""

from __future__ import annotations

import argparse
import hashlib
import logging
import os
import re
import sys
import tempfile
import urllib.request
from dataclasses import dataclass
from pathlib import Path

from .download import download, exclusive

_LOGGER = logging.getLogger(__name__)

# Voice ids become file names; reject anything that could escape TTS_VOICE_DIR.
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9_]+-[A-Za-z0-9_]+-[A-Za-z0-9_]+$")

_OFFICIAL = (
    "https://huggingface.co/rhasspy/piper-voices/resolve/"
    "5041a7a49ae5b3a0f30e6837769eb03fdbb231bd/tr/tr_TR"
)
_MIRROR = "https://huggingface.co/csukuangfj/vits-piper-tr_TR-{name}-medium/resolve/{rev}"
_FAHRETTIN = _MIRROR.format(name="fahrettin", rev="ec73b891c2f4f9b14b1f14dab62b90ea0eb983ad")
_FETTAH = _MIRROR.format(name="fettah", rev="2ebce1b57d884634c3b349670a3971f0ec9440f1")


@dataclass(frozen=True)
class RemoteFile:
    url: str
    sha256: str
    size: int


@dataclass(frozen=True)
class KnownVoice:
    voice_id: str
    model: RemoteFile
    config: RemoteFile
    source: str
    license: str


KNOWN_VOICES: dict[str, KnownVoice] = {
    v.voice_id: v
    for v in (
        KnownVoice(
            voice_id="tr_TR-dfki-medium",
            model=RemoteFile(
                f"{_OFFICIAL}/dfki/medium/tr_TR-dfki-medium.onnx",
                "2844717f524ab965d3fe86e60562cbb601d3e456836efcc2196cc3a14112a8fb",
                63201294,
            ),
            config=RemoteFile(
                f"{_OFFICIAL}/dfki/medium/tr_TR-dfki-medium.onnx.json",
                "13ebd7810f1b61b5027583cf3131a0a233b6ea81c38f2200ebc4ff41c3cca039",
                4960,
            ),
            source="rhasspy/piper-voices (official)",
            license="CC BY-NC-SA 4.0 (MODEL_CARD; training data MaryTTS dfki-ot-data)",
        ),
        KnownVoice(
            voice_id="tr_TR-fahrettin-medium",
            model=RemoteFile(
                f"{_FAHRETTIN}/tr_TR-fahrettin-medium.onnx",
                "5809ca3765979ec7bb419ef67a86e0348bcf605cc70a9818417c62d473059c0c",
                63201422,
            ),
            config=RemoteFile(
                f"{_FAHRETTIN}/tr_TR-fahrettin-medium.onnx.json",
                "93741b234acc5f123430a0e343f619e01cfda6b1dc0970ee80bce7da22b1a09b",
                5022,
            ),
            source="csukuangfj/vits-piper-tr_TR-fahrettin-medium (third-party mirror)",
            license="CC0 per bundled MODEL_CARD (dataset: NabuCasa voice-datasets)",
        ),
        KnownVoice(
            voice_id="tr_TR-fettah-medium",
            model=RemoteFile(
                f"{_FETTAH}/tr_TR-fettah-medium.onnx",
                "31677a00f7927c94a279d210efd11771b9740df24e73c5ebd7a387875b52b2f0",
                63201422,
            ),
            config=RemoteFile(
                f"{_FETTAH}/tr_TR-fettah-medium.onnx.json",
                "0738ecd770d4102fa967a784ae89f64d846b1b5f104076e410c978fefa70b3e7",
                4877,
            ),
            source="csukuangfj/vits-piper-tr_TR-fettah-medium (third-party mirror)",
            license="CC0 per bundled MODEL_CARD (dataset: NabuCasa voice-datasets)",
        ),
    )
}


# --- Supertonic 3: one model, five female voices ("styles"). ---
#
# The revision is the one supertonic==1.3.1 pins itself. The upstream project is
# archived; the same weights are also in `supertone-oss-archive/supertonic-3`.
_SUPERTONIC = "https://huggingface.co/Supertone/supertonic-3/resolve/724fb5abbf5502583fb520898d45929e62f02c0b"
SUPERTONIC_LICENSE = "OpenRAIL-M (use restrictions)"
SUPERTONIC_SOURCE = "Supertone/supertonic-3 (upstream archived)"
SUPERTONIC_SAMPLE_RATE = 44100

# Voice id -> style name in the model; F2 first (the user's choice).
SUPERTONIC_VOICES: dict[str, str] = {f"tr_TR-f{n}-supertonic": f"F{n}" for n in (2, 1, 3, 4, 5)}


def _supertonic_file(path: str, size: int, sha256: str) -> tuple[str, RemoteFile]:
    return path, RemoteFile(f"{_SUPERTONIC}/{path}", sha256, size)


# Path below the model directory -> pinned file. Only what the engine reads.
SUPERTONIC_FILES: dict[str, RemoteFile] = dict(
    (
        _supertonic_file("onnx/tts.json", 8253, "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09"),
        _supertonic_file("onnx/unicode_indexer.json", 277676, "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f"),
        _supertonic_file("onnx/duration_predictor.onnx", 3700147, "c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db"),
        _supertonic_file("onnx/text_encoder.onnx", 36416150, "c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff"),
        _supertonic_file("onnx/vector_estimator.onnx", 256534781, "883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c"),
        _supertonic_file("onnx/vocoder.onnx", 101424195, "085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba"),
        _supertonic_file("voice_styles/F1.json", 292046, "bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2"),
        _supertonic_file("voice_styles/F2.json", 292423, "7c722c6a72707b1a77f035d67f0d1351ba187738e06f7683e8c72b1df3477fc6"),
        _supertonic_file("voice_styles/F3.json", 290794, "12f6ef2573baa2defa1128069cb59f203e3ab67c92af77b42df8a0e3a2f7c6ab"),
        _supertonic_file("voice_styles/F4.json", 291808, "c2fa764c1225a76dfc3e2c73e8aa4f70d9ee48793860eb34c295fff01c2e032b"),
        _supertonic_file("voice_styles/F5.json", 291479, "45966e73316415626cf41a7d1c6f3b4c70dbc1ba2bee5c1978ef0ce33244fc8d"),
    )
)


class VoiceError(Exception):
    """A voice cannot be found, downloaded or verified."""


def validate_voice_id(voice_id: str) -> str:
    if not VOICE_ID_RE.match(voice_id):
        raise VoiceError(f"invalid voice id {voice_id!r} (expected e.g. 'tr_TR-dfki-medium')")
    return voice_id


def voice_paths(voice_dir: Path, voice_id: str) -> tuple[Path, Path]:
    validate_voice_id(voice_id)
    return voice_dir / f"{voice_id}.onnx", voice_dir / f"{voice_id}.onnx.json"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _download(remote: RemoteFile, target: Path) -> None:
    """Download to a unique temp file next to ``target``, verify SHA-256, then atomically rename.

    The temp name is unique per call, so two processes downloading into the same
    directory (e.g. the service and ``python -m tts_svc.voices``) cannot interleave
    writes into one file; the last verified copy wins the rename.
    """
    fd, part_name = tempfile.mkstemp(dir=target.parent, prefix=target.name + ".", suffix=".part")
    part = Path(part_name)
    _LOGGER.info("Downloading %s (%.1f MB) -> %s", remote.url, remote.size / 1e6, target)
    digest = hashlib.sha256()
    try:
        # fdopen first: it takes ownership of fd, so the handle is closed even if urlopen fails.
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(remote.url, timeout=60) as resp:
            for block in iter(lambda: resp.read(1 << 20), b""):
                digest.update(block)
                out.write(block)
        actual = digest.hexdigest()
        if actual != remote.sha256:
            raise VoiceError(
                f"SHA-256 mismatch for {remote.url}: expected {remote.sha256}, got {actual}"
            )
        os.replace(part, target)
    except Exception:
        part.unlink(missing_ok=True)
        raise


def ensure_voice(voice_dir: Path, voice_id: str, *, allow_download: bool) -> tuple[Path, Path]:
    """Return (model, config) paths for ``voice_id``, downloading a known voice if missing.

    Files that already exist are used as-is (not re-hashed on every start; use
    ``verify_voice`` for that). Unknown voice ids must be placed in ``voice_dir`` by hand.
    """
    model, config = voice_paths(voice_dir, voice_id)
    missing = [p for p in (model, config) if not p.is_file()]
    if not missing:
        return model, config
    known = KNOWN_VOICES.get(voice_id)
    if known is None:
        raise VoiceError(
            f"voice {voice_id!r} not found in {voice_dir} and not a known downloadable voice "
            f"(known: {', '.join(KNOWN_VOICES)})"
        )
    if not allow_download:
        raise VoiceError(
            f"voice {voice_id!r} not found in {voice_dir} and TTS_AUTO_DOWNLOAD is off; "
            f"run: python -m tts_svc.voices {voice_id}"
        )
    voice_dir.mkdir(parents=True, exist_ok=True)
    for path in missing:
        _download(known.model if path == model else known.config, path)
    return model, config


def is_supertonic(voice_id: str) -> bool:
    return voice_id in SUPERTONIC_VOICES


def supertonic_dir(voice_dir: Path) -> Path:
    return voice_dir / "supertonic-3"


def supertonic_missing(voice_dir: Path) -> list[str]:
    """Model files not on disk yet (paths below ``supertonic_dir``)."""
    return [path for path in SUPERTONIC_FILES if not (supertonic_dir(voice_dir) / path).is_file()]


def ensure_supertonic(voice_dir: Path, *, allow_download: bool) -> Path:
    """Return the model directory, downloading missing files (~400 MB in total, resumable)."""
    model_dir = supertonic_dir(voice_dir)
    if not supertonic_missing(voice_dir):
        return model_dir
    if not allow_download:
        raise VoiceError(
            f"Supertonic model incomplete in {model_dir} and TTS_AUTO_DOWNLOAD is off; "
            f"run: python -m tts_svc.voices {next(iter(SUPERTONIC_VOICES))}"
        )
    model_dir.mkdir(parents=True, exist_ok=True)
    with exclusive(model_dir / ".download.lock"):
        for path in supertonic_missing(voice_dir):  # again: another process may just have finished
            target = model_dir / path
            target.parent.mkdir(exist_ok=True)
            remote = SUPERTONIC_FILES[path]
            download(remote.url, target, sha256=remote.sha256, size=remote.size)
    return model_dir


def verify_supertonic(voice_dir: Path) -> bool:
    """True if every local model file matches the pinned hash."""
    return all(_sha256(supertonic_dir(voice_dir) / path) == f.sha256 for path, f in SUPERTONIC_FILES.items())


def local_voice_ids(voice_dir: Path) -> list[str]:
    """Voice ids whose two files (``<id>.onnx`` + ``<id>.onnx.json``) are in ``voice_dir``, sorted."""
    try:
        names = {p.name for p in voice_dir.iterdir() if p.is_file()}
    except OSError:  # missing / unreadable directory: nothing local
        return []
    ids = []
    for name in names:
        if not name.endswith(".onnx"):
            continue
        voice_id = name[: -len(".onnx")]
        if VOICE_ID_RE.match(voice_id) and f"{name}.json" in names:
            ids.append(voice_id)
    return sorted(ids)


def available_voice_ids(voice_dir: Path, *, allow_download: bool, loaded: list[str]) -> list[str]:
    """Voices a request may select: loaded ones first, then known voices (downloadable,
    or already on disk when downloads are off), the Supertonic voices under the same
    condition, then any other complete local voice."""
    local = local_voice_ids(voice_dir)
    known = [v for v in KNOWN_VOICES if allow_download or v in local]
    supertonic = SUPERTONIC_VOICES if allow_download or not supertonic_missing(voice_dir) else ()
    return list(dict.fromkeys([*loaded, *known, *supertonic, *local]))


def verify_voice(voice_dir: Path, voice_id: str) -> bool:
    """True if the local files of a known voice match the pinned hashes."""
    known = KNOWN_VOICES[voice_id]
    model, config = voice_paths(voice_dir, voice_id)
    return _sha256(model) == known.model.sha256 and _sha256(config) == known.config.sha256


def main(argv: list[str] | None = None) -> int:
    from .config import Settings

    parser = argparse.ArgumentParser(prog="python -m tts_svc.voices", description="Download voices.")
    parser.add_argument("voice", nargs="*", help="voice ids (default: TTS_VOICE + TTS_VOICES)")
    parser.add_argument("--dir", type=Path, help="target directory (default: TTS_VOICE_DIR)")
    parser.add_argument("--list", action="store_true", help="list known voices and exit")
    parser.add_argument("--verify", action="store_true", help="re-hash existing files of known voices")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    if args.list:
        for v in KNOWN_VOICES.values():
            size_mb = (v.model.size + v.config.size) / 1e6
            print(f"{v.voice_id}\t{size_mb:.1f} MB\t{v.license}\t{v.source}")
        size_mb = sum(f.size for f in SUPERTONIC_FILES.values()) / 1e6
        for voice_id in SUPERTONIC_VOICES:
            print(f"{voice_id}\t{size_mb:.1f} MB (shared)\t{SUPERTONIC_LICENSE}\t{SUPERTONIC_SOURCE}")
        return 0
    settings = Settings.from_env()
    voice_dir = args.dir or settings.voice_dir
    try:
        for voice_id in args.voice or settings.voices:
            if is_supertonic(voice_id):
                model_dir = ensure_supertonic(voice_dir, allow_download=True)
                if args.verify and not verify_supertonic(voice_dir):
                    raise VoiceError(f"{voice_id}: local files do not match the pinned SHA-256")
                print(f"ok {voice_id}: {model_dir}")
                continue
            model, _ = ensure_voice(voice_dir, voice_id, allow_download=True)
            if args.verify and voice_id in KNOWN_VOICES and not verify_voice(voice_dir, voice_id):
                raise VoiceError(f"{voice_id}: local files do not match the pinned SHA-256")
            print(f"ok {voice_id}: {model}")
    except (VoiceError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
