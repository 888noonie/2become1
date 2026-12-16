"""Add to Library: a rendered saved arrangement becomes a Library track.

The browser renders the saved arrangement (mix + one render per stem role)
and stages five WAVs. The server stores the mix as a track whose name comes
from the saved arrangement, attaches the four renders as an imported stem
set, never queues a separation, and leaves nothing half-made on a refusal.
"""
from __future__ import annotations

from pathlib import Path

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient

from test_arrangements import _project
from test_stem_import import make_stems, stem_wav
from twobecomeone.webapp import create_app

ROLES = ("vocals", "drums", "bass", "other")


@pytest.fixture(autouse=True)
def _no_demucs(monkeypatch):
    import twobecomeone.separator as separator

    monkeypatch.setattr(separator, "demucs_available", lambda: False)


def _client(tmp_path: Path) -> TestClient:
    return TestClient(create_app(tmp_path / "data"), base_url="http://127.0.0.1")


def _stage(client: TestClient, path: Path) -> str:
    with path.open("rb") as handle:
        res = client.post("/api/stems/stage", files={"file": (path.name, handle, "audio/wav")})
    assert res.status_code == 201, res.text
    return res.json()["staging_key"]


def _save(client: TestClient, arrangement_id: str = "homeward", name: str = "Homeward · Yellow Brick Road"):
    res = client.put(f"/api/arrangements/{arrangement_id}", json={"name": name, "project": _project()})
    assert res.status_code == 200, res.text


def _body(client: TestClient, tmp_path: Path, *, mix_freq: float = 200.0, **overrides) -> dict:
    mix = stem_wav(tmp_path / f"mix-{mix_freq}.wav", freq=mix_freq)
    stems = make_stems(tmp_path / f"stems-{mix_freq}", **overrides)
    return {
        "mix_staging_key": _stage(client, mix),
        "stems": [{"role": r, "staging_key": _stage(client, stems[r]), "original_name": f"{r}.wav"} for r in ROLES],
    }


def _incoming(tmp_path: Path) -> list[str]:
    return sorted(p.name for p in (tmp_path / "data" / "incoming").glob("*") if p.is_file())


def test_a_saved_arrangement_becomes_a_library_track_with_four_stems(tmp_path):
    client = _client(tmp_path)
    _save(client)
    res = client.post("/api/arrangements/homeward/library", json=_body(client, tmp_path))
    assert res.status_code == 201, res.text
    out = res.json()
    track = out["track"]
    assert out["existing"] is False
    assert track["name"] == "Homeward · Yellow Brick Road"

    listed = client.get("/api/tracks", params={"limit": 50}).json()["items"]
    row = next(t for t in listed if t["id"] == track["id"])
    assert row["source"] == {"kind": "arrangement", "reference": "arrangement:homeward"}
    only = client.get("/api/tracks", params={"limit": 50, "source": "arrangement"}).json()["items"]
    assert [t["id"] for t in only] == [track["id"]]

    variants = client.get(f"/api/tracks/{track['id']}/stems").json()["variants"]
    imported = [v for v in variants if v.get("method") == "imported"]
    assert {v["name"] for v in imported} == set(ROLES)
    assert client.get(imported[0]["audio_url"]).status_code == 200

    # Nothing was separated, and no staged input is left behind.
    assert client.get("/api/jobs").json().get("items", []) == []
    assert _incoming(tmp_path) == []


def test_the_name_comes_from_the_saved_arrangement_and_an_unknown_one_is_refused(tmp_path):
    client = _client(tmp_path)
    body = _body(client, tmp_path)
    res = client.post("/api/arrangements/never-saved/library", json=body)
    assert res.status_code == 404, res.text
    assert _incoming(tmp_path) == [], "a refused request removes every staged file it named"
    assert client.get("/api/tracks", params={"limit": 50}).json()["items"] == []


def test_refused_stems_leave_no_half_made_song(tmp_path):
    client = _client(tmp_path)
    _save(client)
    body = _body(client, tmp_path, bass={"rate": 48000})  # mixed sample rates are refused
    res = client.post("/api/arrangements/homeward/library", json=body)
    assert res.status_code == 400, res.text
    assert "sample rates" in res.text
    assert client.get("/api/tracks", params={"limit": 50}).json()["items"] == []
    assert _incoming(tmp_path) == []


def test_adding_the_same_render_twice_keeps_one_track(tmp_path):
    client = _client(tmp_path)
    _save(client)
    first = client.post("/api/arrangements/homeward/library", json=_body(client, tmp_path)).json()
    again = client.post("/api/arrangements/homeward/library", json=_body(client, tmp_path))
    assert again.status_code in (201, 409), again.text
    tracks = client.get("/api/tracks", params={"limit": 50}).json()["items"]
    assert [t["id"] for t in tracks] == [first["track"]["id"]]
    assert _incoming(tmp_path) == []
