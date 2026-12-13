"""Timed words for one stored ``vocals`` stem, by ``(stem_set_id, "vocals")``.

Words come from the stem file alone (never the full mix) through the same
local, optional faster-whisper path the listening analysis uses
(``listening.transcribe_spans``). Nothing is downloaded and no lookup leaves
the machine. Times are absolute seconds in the stem file.

Two stores live under ``<data>/lyrics/stems``:

* a computed cache, keyed by the file's content hash, the stem identity and
  the local model's identity, so a changed file or model recomputes;
* an owner override (PUT), which always wins and is never overwritten by a
  computed result.

Two separate locks keep an owner Save off the transcription path. ``_TRANSCRIBE``
serialises the decode and the local model (one song at a time, for the CPU);
``_LOCK`` guards the short file writes only. A Save therefore never waits behind
a running transcription, and a decode never holds the write lock.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
import threading
from pathlib import Path

from . import listening
from .common import UserError

ROLE = "vocals"
MAX_WORDS = 5000
MAX_WORD_CHARS = 40
MAX_FILE_BYTES = 1_048_576
_LOCK = threading.Lock()
# One transcription at a time: it protects the machine's CPU, not the files.
_TRANSCRIBE = threading.Lock()
# Content hashes, keyed like ``stem_waveform``'s stamp: resolved path, device,
# inode, size, mtime_ns and ctime_ns. Only the hash of an unchanged file is
# reused; the cache-key format itself is untouched.
_HASH_LOCK = threading.Lock()
_HASHES: dict[tuple[str, int, int, int, int, int], str] = {}


def _dir(service) -> Path:
    return Path(service.data_dir) / "lyrics" / "stems"


def _vocals(service, stem_set_id: str, role: str = ROLE) -> Path:
    if role != ROLE:
        raise UserError("lyrics exist only for the vocals stem")
    # Strict set/role lookup: containment, role/filename equality, no symlinks.
    return service.stem_audio_path(stem_set_id, ROLE)


def _file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _content_hash(path: Path) -> str:
    """``_file_hash``, but a read of the same unchanged file is reused.

    The memo is keyed by the resolved path, the device, inode, size, mtime in
    nanoseconds and ctime in nanoseconds, matching ``stem_waveform``'s stamp.
    A rewritten file gets a new ctime even when its size and mtime are
    restored, so a same-length in-place repair is hashed again and a stale
    entry for that path is dropped.
    """
    try:
        resolved = str(path.resolve())
        info = path.stat()
        key = (resolved, info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    except OSError:
        return _file_hash(path)
    with _HASH_LOCK:
        known = _HASHES.get(key)
    if known is not None:
        return known
    digest = _file_hash(path)
    with _HASH_LOCK:
        for stale in [k for k in _HASHES if k[0] == resolved and k != key]:
            del _HASHES[stale]
        _HASHES[key] = digest
    return digest


def _model_identity(model: Path) -> str:
    try:
        stat = (model / "model.bin").stat()
        return f"{model.name}:{stat.st_size}:{stat.st_mtime_ns}"
    except OSError:
        return model.name


def _cache_key(content: str, stem_set_id: str, model: Path) -> str:
    raw = "\0".join((content, stem_set_id, ROLE, _model_identity(model)))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def clean_words(raw, *, duration: float | None = None) -> list[dict]:
    """Validate owner-supplied words; return normalised ``{w,start,end,p}``."""
    if not isinstance(raw, list) or not raw:
        raise UserError("words must be a non-empty list")
    if len(raw) > MAX_WORDS:
        raise UserError(f"at most {MAX_WORDS} words")
    out: list[dict] = []
    previous = 0.0
    for i, item in enumerate(raw):
        if not isinstance(item, dict) or set(item) - {"w", "start", "end", "p"}:
            raise UserError(f"word {i + 1}: expected only w, start, end, p")
        text = item.get("w")
        if not isinstance(text, str):
            raise UserError(f"word {i + 1}: w must be text")
        text = text.strip()
        if not text or len(text) > MAX_WORD_CHARS or any(ord(c) < 32 or ord(c) == 127 for c in text):
            raise UserError(f"word {i + 1}: w must be 1-{MAX_WORD_CHARS} printable characters")
        nums = []
        for key, default in (("start", None), ("end", None), ("p", 1.0)):
            value = item.get(key, default)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
                raise UserError(f"word {i + 1}: {key} must be a finite number")
            nums.append(float(value))
        start, end, p = nums
        if start < 0 or round(end, 3) <= round(start, 3):
            raise UserError(f"word {i + 1}: need 0 <= start < end")
        if not 0.0 <= p <= 1.0:
            raise UserError(f"word {i + 1}: p must be between 0 and 1")
        if duration is not None and end > duration + 0.05:
            raise UserError(f"word {i + 1}: ends after the stem ({duration:.2f}s)")
        if start < previous:
            raise UserError(f"word {i + 1}: words must be in time order")
        previous = start
        out.append({"w": text, "start": round(start, 3), "end": round(end, 3), "p": round(p, 3)})
    return out


def _read(path: Path) -> dict | None:
    try:
        if path.is_symlink():
            return None
        with path.open(encoding="utf-8") as handle:
            data = json.loads(handle.read(MAX_FILE_BYTES + 1))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _write(path: Path, payload: dict) -> None:
    encoded = json.dumps(payload, allow_nan=False)
    if len(encoded) > MAX_FILE_BYTES:
        raise UserError("lyrics are too large to store")
    tmp = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8", delete=False) as handle:
            tmp = Path(handle.name)
            handle.write(encoded)
        os.replace(tmp, path)
    except OSError as exc:
        if tmp is not None:
            tmp.unlink(missing_ok=True)
        raise UserError("lyrics could not be saved") from exc


def _override(service, stem_set_id: str) -> dict | None:
    data = _read(_dir(service) / f"{stem_set_id}.{ROLE}.override.json")
    if data is None or data.get("stem_set_id") != stem_set_id:
        return None
    try:
        return {"words": clean_words(data.get("words")), "note": "words supplied by the owner"}
    except UserError:
        return None


def _cached_result(target: Path, key: str) -> dict | None:
    """The stored words for this exact content and model, when they still apply."""
    cached = _read(target)
    if cached and cached.get("key") == key:
        try:
            return {"words": clean_words(cached.get("words")) if cached.get("words") != [] else [], "note": str(cached.get("note", ""))}
        except UserError:
            return None
    return None


def get_lyrics(service, stem_set_id: str, role: str = ROLE) -> dict:
    """Owner words, else a cached transcription for this exact file and model."""
    path = _vocals(service, stem_set_id, role)
    mine = _override(service, stem_set_id)
    if mine is not None:
        return mine
    model = listening.whisper_model_path()
    if model is None:
        return {"words": [], "note": f"no local transcription model configured ({listening.WHISPER_ENV})"}
    key = _cache_key(_content_hash(path), stem_set_id, model)
    cached = _cached_result(_dir(service) / f"{stem_set_id}.{ROLE}.json", key)
    if cached is not None:
        return cached
    return {"words": [], "note": "Choose Transcribe locally for this vocal."}


def stored_words(service, stem_set_id: str, role: str = ROLE, *, env: dict | None = None) -> tuple[list[dict], str] | None:
    """Words the Lens already has for this vocal, and who supplied them.

    READ-ONLY: it never transcribes, never takes ``_TRANSCRIBE`` and writes
    nothing. ``owner`` is the owner's override, which always wins and needs no
    local model; ``computed`` is the cached transcription of this exact vocal
    file and local model. ``None`` means the Lens holds no words for this
    vocal, including when no local model is configured and the owner has not
    saved any.
    """
    try:
        path = _vocals(service, stem_set_id, role)
    except UserError:
        return None
    mine = _override(service, stem_set_id)
    if mine is not None:
        return mine["words"], "owner"
    model = listening.whisper_model_path(env)
    if model is None:
        return None
    try:
        key = _cache_key(_content_hash(path), stem_set_id, model)
    except OSError:
        return None
    cached = _cached_result(_dir(service) / f"{stem_set_id}.{ROLE}.json", key)
    if cached is not None and cached["words"]:
        return cached["words"], "computed"
    return None


def compute_lyrics(service, stem_set_id: str, role: str = ROLE) -> dict:
    """Transcribe this stem with the local model, cache it and return it."""
    path = _vocals(service, stem_set_id, role)
    mine = _override(service, stem_set_id)
    if mine is not None:
        return mine
    model = listening.whisper_model_path()
    if model is None:
        return {"words": [], "note": f"no local transcription model configured ({listening.WHISPER_ENV})"}
    key = _cache_key(_content_hash(path), stem_set_id, model)
    target = _dir(service) / f"{stem_set_id}.{ROLE}.json"
    cached = _cached_result(target, key)
    if cached is not None:
        return cached
    # A second request for the same set waits here, then reads the first
    # result instead of transcribing the vocal again. Neither this lock nor
    # the wait holds the write lock, so an owner Save is never delayed.
    with _TRANSCRIBE:
        mine = _override(service, stem_set_id)
        if mine is not None:
            return mine
        cached = _cached_result(target, key)
        if cached is not None:
            return cached
        try:
            audio = listening.decode_mono(path, sr=16000)
            seconds = len(audio) / 16000.0
            heard = listening.transcribe_spans(audio, [(0.0, seconds)], model)
            # Whisper may give an isolated token zero duration or overrun
            # the final frame. Keep the remaining usable words.
            usable = [
                {**word, "end": min(word["end"], seconds)}
                for word in heard
                if 0 <= word["start"] < round(min(word["end"], seconds), 3)
            ]
            usable.sort(key=lambda w: w["start"])
            words = clean_words(usable, duration=seconds) if usable else []
        except Exception as exc:  # noqa: BLE001 - lyrics are optional
            return {"words": [], "note": f"transcription unavailable: {type(exc).__name__}"}
        note = (
            f"heard by local {model.name} (rough; words can be wrong)" if words
            else f"no clear words heard by local {model.name}: instrumental or unclear voice"
        )
        with _LOCK:
            _write(target, {"key": key, "stem_set_id": stem_set_id, "role": ROLE, "words": words or [], "note": note})
        # The cache is written even so, but words the owner saved while this
        # ran win the answer.
        mine = _override(service, stem_set_id)
        if mine is not None:
            return mine
        return {"words": words, "note": note}


def put_lyrics(service, stem_set_id: str, words, role: str = ROLE) -> dict:
    """Store owner-supplied timed words; they replace any computed result."""
    path = _vocals(service, stem_set_id, role)
    try:
        duration = float(service._probe_audio_layout(path, input_format="wav")["duration"])
    except (UserError, OSError, KeyError, ValueError) as exc:
        raise UserError("Could not check the vocal duration") from exc
    cleaned = clean_words(words, duration=duration)
    # Only the file write, never the transcription: an owner Save lands at once.
    with _LOCK:
        _write(
            _dir(service) / f"{stem_set_id}.{ROLE}.override.json",
            {"stem_set_id": stem_set_id, "role": ROLE, "words": cleaned},
        )
    return {"words": cleaned, "note": "words supplied by the owner"}
