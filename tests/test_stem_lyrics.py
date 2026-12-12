"""Timed words for a stored vocals stem: cache, override, refusals."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from twobecomeone import listening
from twobecomeone.webapp import create_app

from test_stem_names import _file_hashes, _ingest, _quad, _set_dir, _stage_all, _wav

WORDS = [
    {"w": "hello", "start": 0.1, "end": 0.4, "p": 0.9},
    {"w": "world", "start": 0.5, "end": 0.9, "p": 0.8},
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


def test_put_override_persists_and_wins(env):
    client, _s, set_id, tmp_path, monkeypatch = env
    calls = []
    _model(tmp_path, monkeypatch, calls)
    put = client.put(f"/api/stem-sets/{set_id}/lyrics", json={"words": WORDS})
    assert put.status_code == 200 and put.json()["words"] == WORDS
    assert client.get(f"/api/stem-sets/{set_id}/lyrics").json()["words"] == WORDS
    assert client.post(f"/api/stem-sets/{set_id}/lyrics").json()["words"] == WORDS
    assert calls == []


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
