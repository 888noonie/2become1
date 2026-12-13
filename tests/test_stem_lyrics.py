"""Timed words for a stored vocals stem: cache, override, refusals."""

from __future__ import annotations

import os
import threading
import time

import pytest
from fastapi.testclient import TestClient

from twobecomeone import listening, stem_lyrics
from twobecomeone.webapp import create_app

from test_stem_names import _file_hashes, _ingest, _quad, _set_dir, _stage_all, _wav

WORDS = [
    {"w": "hello", "start": 0.1, "end": 0.4, "p": 0.9},
    {"w": "world", "start": 0.5, "end": 0.9, "p": 0.8},
]

# The model's words and the owner's words must differ, otherwise a response
# cannot show which one it carries.
MODEL_WORDS = [
    {"w": "machine", "start": 0.1, "end": 0.45, "p": 0.7},
    {"w": "guess", "start": 0.5, "end": 0.95, "p": 0.6},
]
OWNER_WORDS = [
    {"w": "owner", "start": 0.1, "end": 0.4, "p": 0.9},
    {"w": "take", "start": 0.5, "end": 0.9, "p": 0.8},
]


@pytest.fixture
def env(tmp_path, monkeypatch):
    app = create_app(tmp_path / "data")
    service = app.state.studio
    with TestClient(app, base_url="http://localhost") as client:
        track = _ingest(service, _wav(tmp_path / "mix.wav", freq=200.0))
        result = service.import_stem_set(track["id"], _stage_all(service, _quad(tmp_path / "stems")))
        yield client, service, result["stem_set_id"], tmp_path, monkeypatch


def _model(tmp_path, monkeypatch, calls):
    folder = tmp_path / "whisper"
    folder.mkdir(exist_ok=True)
    (folder / "model.bin").write_bytes(b"x")
    monkeypatch.setenv(listening.WHISPER_ENV, str(folder))

    def fake(audio, spans, model):
        calls.append((len(audio), spans, model))
        return [dict(w) for w in WORDS]

    monkeypatch.setattr(listening, "transcribe_spans", fake)
    return folder


def test_no_model_says_so_and_computes_nothing(env):
    client, _s, set_id, _t, monkeypatch = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)
    for call in (client.get, client.post):
        body = call(f"/api/stem-sets/{set_id}/lyrics").json()
        assert body["words"] == [] and "no local transcription model" in body["note"]
        assert set(body) == {"words", "note"}


def test_post_computes_from_vocals_only_and_get_reads_cache(env):
    client, service, set_id, tmp_path, monkeypatch = env
    calls = []
    _model(tmp_path, monkeypatch, calls)
    before = _file_hashes(_set_dir(service, set_id))
    assert client.get(f"/api/stem-sets/{set_id}/lyrics").json()["words"] == []
    first = client.post(f"/api/stem-sets/{set_id}/lyrics").json()
    assert first["words"] == WORDS and len(calls) == 1
    assert calls[0][1][0][0] == 0.0
    assert client.post(f"/api/stem-sets/{set_id}/lyrics").json() == first
    assert client.get(f"/api/stem-sets/{set_id}/lyrics").json() == first
    assert len(calls) == 1
    assert _file_hashes(_set_dir(service, set_id)) == before


def test_cache_follows_file_content_and_model(env):
    client, service, set_id, tmp_path, monkeypatch = env
    calls = []
    folder = _model(tmp_path, monkeypatch, calls)
    client.post(f"/api/stem-sets/{set_id}/lyrics")
    _wav(service.stem_audio_path(set_id, "vocals"), freq=300.0, duration=2.0)
    assert client.get(f"/api/stem-sets/{set_id}/lyrics").json()["words"] == []
    client.post(f"/api/stem-sets/{set_id}/lyrics")
    assert len(calls) == 2
    (folder / "model.bin").write_bytes(b"xyz")
    client.post(f"/api/stem-sets/{set_id}/lyrics")
    assert len(calls) == 3


def test_unchanged_vocal_is_hashed_once_and_a_touched_one_again(env):
    """Reading the Lens must not re-read (and SHA-256) an unchanged 100 MB WAV."""
    client, service, set_id, tmp_path, monkeypatch = env
    calls = []
    _model(tmp_path, monkeypatch, calls)
    hashed = []
    real_hash = stem_lyrics._file_hash

    def counting(path):
        hashed.append(os.fspath(path))
        return real_hash(path)

    monkeypatch.setattr(stem_lyrics, "_file_hash", counting)
    url = f"/api/stem-sets/{set_id}/lyrics"
    assert client.get(url).json()["words"] == []
    assert client.get(url).json()["words"] == []
    client.post(url)
    assert client.get(url).json()["words"] == WORDS
    assert len(hashed) == 1, f"hashed {len(hashed)} times for one unchanged file"

    path = service.stem_audio_path(set_id, "vocals")
    stat = path.stat()
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))
    assert client.get(url).json()["words"] == WORDS
    assert len(hashed) == 2, "a touched vocal must be hashed again"


def test_same_size_rewrite_with_restored_mtime_is_hashed_again(env):
    """A same-length in-place repair cannot hide behind size and mtime."""
    _client, service, set_id, _tmp, _monkeypatch = env
    stem_lyrics._HASHES.clear()
    path = service.stem_audio_path(set_id, "vocals")
    before = stem_lyrics._content_hash(path)

    original = path.read_bytes()
    stat = path.stat()
    rewritten = bytearray(original)
    rewritten[-1] = (rewritten[-1] + 1) % 256
    path.write_bytes(bytes(rewritten))
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))

    after = path.stat()
    assert after.st_size == stat.st_size
    assert after.st_mtime_ns == stat.st_mtime_ns
    assert path.read_bytes() != original
    assert stem_lyrics._content_hash(path) != before


def test_put_override_persists_and_wins(env):
    client, _s, set_id, tmp_path, monkeypatch = env
    calls = []
    _model(tmp_path, monkeypatch, calls)
    put = client.put(f"/api/stem-sets/{set_id}/lyrics", json={"words": WORDS})
    assert put.status_code == 200 and put.json()["words"] == WORDS
    assert client.get(f"/api/stem-sets/{set_id}/lyrics").json()["words"] == WORDS
    assert client.post(f"/api/stem-sets/{set_id}/lyrics").json()["words"] == WORDS
    assert calls == []


def test_save_does_not_wait_for_a_running_transcription(env):
    """An owner Save lands while this set is still transcribing."""
    client, _s, set_id, tmp_path, monkeypatch = env
    entered = threading.Event()
    release = threading.Event()
    _model(tmp_path, monkeypatch, [])
    transcriber_calls = []

    def blocked(audio, spans, model):
        transcriber_calls.append(len(audio))
        entered.set()
        assert release.wait(30), "the transcription was never released"
        return [dict(w) for w in MODEL_WORDS]

    monkeypatch.setattr(listening, "transcribe_spans", blocked)
    url = f"/api/stem-sets/{set_id}/lyrics"

    posting = {}

    def do_post():
        posting["response"] = client.post(url)

    poster = threading.Thread(target=do_post, daemon=True)
    poster.start()
    assert entered.wait(30), "the transcription never started"

    saving = {}

    def do_put():
        started = time.monotonic()
        saving["response"] = client.put(url, json={"words": OWNER_WORDS})
        saving["elapsed"] = time.monotonic() - started

    putter = threading.Thread(target=do_put, daemon=True)
    putter.start()
    putter.join(5)
    try:
        assert not putter.is_alive(), "the Save waited behind the running transcription"
        assert saving["response"].status_code == 200
        assert saving["elapsed"] < 2.0, f"the Save took {saving['elapsed']:.1f}s"
        assert saving["response"].json()["words"] == OWNER_WORDS
    finally:
        release.set()
        poster.join(30)
        putter.join(30)
    assert not poster.is_alive() and not putter.is_alive()
    assert len(transcriber_calls) == 1
    # The computed cache was written anyway, but the owner's words answer.
    answer = posting["response"].json()
    assert answer["words"] == OWNER_WORDS, f"the POST answered {answer['words']!r}"
    assert answer["note"] == "words supplied by the owner"
    assert client.get(url).json()["words"] == OWNER_WORDS


def test_two_concurrent_computes_transcribe_once_while_a_save_lands(env):
    """One transcription for one stem set, and the Save still gets through."""
    client, _s, set_id, tmp_path, monkeypatch = env
    calls = []
    _model(tmp_path, monkeypatch, [])
    entered = threading.Event()
    release = threading.Event()

    def slow(audio, spans, model):
        calls.append(len(audio))
        entered.set()
        assert release.wait(30), "the transcription was never released"
        return [dict(w) for w in MODEL_WORDS]

    monkeypatch.setattr(listening, "transcribe_spans", slow)
    url = f"/api/stem-sets/{set_id}/lyrics"

    answers, errors = [], []
    barrier = threading.Barrier(2)

    def do_post():
        try:
            barrier.wait(10)
            answers.append(client.post(url).json())
        except BaseException as exc:  # noqa: BLE001 - reported below
            errors.append(exc)

    threads = [threading.Thread(target=do_post, daemon=True) for _ in range(2)]
    for thread in threads:
        thread.start()
    assert entered.wait(30), "the transcription never started"

    saving = {}

    def do_put():
        saving["response"] = client.put(url, json={"words": OWNER_WORDS})

    putter = threading.Thread(target=do_put, daemon=True)
    putter.start()
    putter.join(5)
    try:
        assert not putter.is_alive(), "the Save waited behind the running transcription"
        assert saving["response"].status_code == 200
        assert saving["response"].json()["words"] == OWNER_WORDS
    finally:
        release.set()
        for thread in (*threads, putter):
            thread.join(30)
    assert not any(thread.is_alive() for thread in (*threads, putter))
    assert not errors
    assert len(calls) == 1, f"the vocal was transcribed {len(calls)} times"
    assert len(answers) == 2
    for answer in answers:
        assert answer["words"] == OWNER_WORDS, f"a POST answered {answer['words']!r}"
        assert answer["note"] == "words supplied by the owner"
    assert client.get(url).json()["words"] == OWNER_WORDS


class _ObservedTranscribeLock:
    """The module's transcription lock, reporting when a second caller waits.

    ``waiter`` is set by the second ``__enter__`` before it blocks, which is
    exactly the point where that request has passed the outer cache check.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._guard = threading.Lock()
        self._attempts = 0
        self.waiter = threading.Event()

    def __enter__(self):
        with self._guard:
            self._attempts += 1
            attempt = self._attempts
        if attempt > 1:
            self.waiter.set()
        self._lock.acquire()
        return self

    def __exit__(self, *exc):
        self._lock.release()
        return False


def test_two_concurrent_computes_without_a_save_transcribe_once(env):
    """Two tabs asking at once share one transcription, with no Save involved."""
    client, _s, set_id, tmp_path, monkeypatch = env
    calls = []
    _model(tmp_path, monkeypatch, [])
    release = threading.Event()
    transcribing = threading.Event()

    def slow(audio, spans, model):
        calls.append(len(audio))
        transcribing.set()
        assert release.wait(30), "the transcription was never released"
        return [dict(w) for w in MODEL_WORDS]

    monkeypatch.setattr(listening, "transcribe_spans", slow)
    observed = _ObservedTranscribeLock()
    monkeypatch.setattr(stem_lyrics, "_TRANSCRIBE", observed)
    url = f"/api/stem-sets/{set_id}/lyrics"

    answers, errors = [], []
    barrier = threading.Barrier(2)

    def do_post():
        try:
            barrier.wait(10)
            answers.append(client.post(url).json())
        except BaseException as exc:  # noqa: BLE001 - reported below
            errors.append(exc)

    threads = [threading.Thread(target=do_post, daemon=True) for _ in range(2)]
    for thread in threads:
        thread.start()
    try:
        assert transcribing.wait(30), "the transcription never started"
        # The second request has reached the transcription lock, so it has
        # already passed the cache check outside the lock.
        assert observed.waiter.wait(30), "the second POST never reached the transcription lock"
    finally:
        release.set()
        for thread in threads:
            thread.join(30)
    assert not any(thread.is_alive() for thread in threads)
    assert not errors
    assert len(calls) == 1, f"the vocal was transcribed {len(calls)} times"
    assert len(answers) == 2
    assert answers[0] == answers[1]
    assert answers[0]["words"] == MODEL_WORDS


@pytest.mark.parametrize("bad", [
    [],
    [{"w": "", "start": 0.1, "end": 0.2, "p": 1}],
    [{"w": "a", "start": 0.3, "end": 0.2, "p": 1}],
    [{"w": "a", "start": -1, "end": 0.2, "p": 1}],
    [{"w": "a", "start": 0.1, "end": 0.2, "p": 2}],
    [{"w": "a", "start": 0.5, "end": 0.6, "p": 1}, {"w": "b", "start": 0.1, "end": 0.2, "p": 1}],
    [{"w": "a", "start": 0.1, "end": 500, "p": 1}],
    [{"w": "a", "start": 0.1, "end": 0.2, "p": 1, "x": 1}],
    [{"w": "x" * 41, "start": 0.1, "end": 0.2, "p": 1}],
])
def test_put_rejects_invalid_words_and_writes_nothing(env, bad):
    client, _s, set_id, _t, _m = env
    assert client.put(f"/api/stem-sets/{set_id}/lyrics", json={"words": bad}).status_code >= 400
    assert client.get(f"/api/stem-sets/{set_id}/lyrics").json()["words"] == []


def test_only_the_vocals_role_of_a_known_set(env):
    client, service, set_id, _t, _m = env
    assert client.get("/api/stem-sets/missing/lyrics").status_code >= 400
    assert client.put("/api/stem-sets/missing/lyrics", json={"words": WORDS}).status_code >= 400
    from twobecomeone import stem_lyrics
    from twobecomeone.common import UserError
    for role in ("drums", "full", "../vocals"):
        with pytest.raises(UserError):
            stem_lyrics.get_lyrics(service, set_id, role)
