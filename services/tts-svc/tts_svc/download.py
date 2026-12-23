"""Resumable file download for large model files.

The Hugging Face CDN sometimes accepts a connection and then sends nothing. So
every connect and read has a short timeout, a stalled or broken transfer is
continued where it stopped (HTTP ``Range``), and the file gets its final name
only after its size and SHA-256 match the pinned values.
"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import logging
import os
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import IO, Any

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None  # type: ignore[assignment]
    import msvcrt

_LOGGER = logging.getLogger(__name__)

# No byte for this long = stalled: reconnect.
STALL_TIMEOUT_S = 20.0
# Give up after this many attempts in a row that each brought less than MIN_PROGRESS_BYTES.
MAX_FAILED_ATTEMPTS = 6
MIN_PROGRESS_BYTES = 1 << 20
_BLOCK = 1 << 18


class DownloadError(OSError):
    """The file cannot be fetched, or is not the pinned one."""


@contextlib.contextmanager
def exclusive(lock_path: Path) -> Iterator[None]:
    """One downloading process per directory (service and CLI may share a volume).

    The system releases the lock when its process ends, so a killed download
    never leaves it behind.
    """
    with open(lock_path, "ab") as fh:
        try:
            if fcntl is not None:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise DownloadError(f"another process is downloading into {lock_path.parent}") from exc
        yield


def _fetch(url: str, out: IO[bytes], size: int, stall_timeout_s: float) -> None:
    """One attempt: appends the missing rest of ``url`` to ``out``."""
    start = out.tell()
    request: Any = urllib.request.Request(url, headers={"Range": f"bytes={start}-"} if start else {})
    with urllib.request.urlopen(request, timeout=stall_timeout_s) as resp:
        if start and resp.status != 206:  # the server ignored Range and sends the whole file
            out.seek(0)
            out.truncate()
        # read1: returns what has arrived, so a stall loses nothing already received.
        while block := resp.read1(_BLOCK):
            out.write(block)
            if out.tell() > size:
                return  # not the pinned file; the caller reports it


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while block := fh.read(1 << 20):
            digest.update(block)
    return digest.hexdigest()


def download(
    url: str,
    target: Path,
    *,
    sha256: str,
    size: int,
    stall_timeout_s: float = STALL_TIMEOUT_S,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    """Fetch ``url`` into ``target``. An interrupted ``<target>.part`` is continued, also by a later call."""
    part = target.with_name(target.name + ".part")
    failed = 0
    with open(part, "ab") as out:
        _LOGGER.info("Downloading %s (%.1f MB, %.1f MB already here)", url, size / 1e6, out.tell() / 1e6)
        while out.tell() < size:
            before = out.tell()
            reason = "connection closed early"
            try:
                _fetch(url, out, size, stall_timeout_s)
            except (OSError, http.client.HTTPException) as exc:
                if isinstance(exc, urllib.error.HTTPError) and 400 <= exc.code < 500 and exc.code not in (408, 429):
                    raise DownloadError(f"{url}: HTTP {exc.code}") from exc
                reason = f"{type(exc).__name__}: {exc}"
            if out.tell() >= size:
                break
            failed = 0 if out.tell() - before >= MIN_PROGRESS_BYTES else failed + 1
            if failed >= MAX_FAILED_ATTEMPTS:
                raise DownloadError(f"{url}: no progress after {failed} attempts ({reason})")
            _LOGGER.warning("Download interrupted at %.1f of %.1f MB (%s); continuing", out.tell() / 1e6, size / 1e6, reason)
            sleep(min(2.0**failed, 30.0))
    actual_size = part.stat().st_size
    if actual_size != size:
        part.unlink()
        raise DownloadError(f"size mismatch for {url}: expected {size} bytes, got {actual_size} or more")
    actual = _sha256(part)
    if actual != sha256:
        part.unlink()
        raise DownloadError(f"SHA-256 mismatch for {url}: expected {sha256}, got {actual}")
    os.replace(part, target)
