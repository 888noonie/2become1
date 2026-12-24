"""Saved Studio arrangements (OPERATION FULL HOUSE): save, list, reopen, guards."""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from twobecomeone.webapp import create_app


def _project(reference: str = "/api/stems/abc123/audio?name=vocals&start=30&duration=60") -> dict:
    return {
        "schemaVersion": 1,
        "transport": {"masterBpm": 96.8, "timeSignature": [4, 4], "sampleRate": 48000,
                      "playheadBeat": 0, "isPlaying": False, "loopRange": [8, 16]},
        "assets": {"asset-1": {"id": "asset-1", "name": "A Vocals", "durationSec": 60.0,
                               "nativeBpm": 96.8, "detectedKey": None, "bufferReference": reference}},
        "tracks": [],
        "clips": [{"id": "clip-1", "trackIndex": 0, "assetId": "asset-1"}],
        "master": {"volumeDb": -1.5},
    }


def _client(tmp_path):
    return TestClient(create_app(tmp_path), base_url="http://127.0.0.1")


def test_save_list_and_reopen_round_trip(tmp_path):
    client = _client(tmp_path)
    project = _project()
    saved = client.put("/api/arrangements/full-house-demo", json={"name": "Full House demo", "project": project})
    assert saved.status_code == 200, saved.text
    assert saved.json()["name"] == "Full House demo"
    listed = client.get("/api/arrangements").json()["items"]
    assert [(i["id"], i["clipCount"]) for i in listed] == [("full-house-demo", 1)]
    reopened = client.get("/api/arrangements/full-house-demo").json()
    assert reopened["project"] == project
    # Saving again replaces the document atomically, no stray temp files.
    project["master"]["volumeDb"] = -3
    client.put("/api/arrangements/full-house-demo", json={"name": "Full House demo", "project": project})
    assert client.get("/api/arrangements/full-house-demo").json()["project"]["master"]["volumeDb"] == -3
    assert sorted(p.name for p in (tmp_path / "arrangements").iterdir()) == ["full-house-demo.json"]


def test_identifier_and_reference_guards(tmp_path):
    client = _client(tmp_path)
    for bad in ("../escape", "UPPER", "a" * 70, "dot.json"):
        response = client.put(f"/api/arrangements/{bad}", json={"project": _project()})
        assert response.status_code in (404, 422), (bad, response.status_code)
    for reference in ("/etc/passwd", "http://example.com/a.wav", "/api/stems/x/audio?name=../../x",
                      "file:///home/a.wav", "/api/jobs/1/audio"):
        response = client.put("/api/arrangements/ok", json={"project": _project(reference)})
        assert response.status_code == 422, reference
        assert response.json()["error"]["code"] == "ARRANGEMENT_REFERENCE_INVALID"
    assert not (tmp_path / "arrangements" / "ok.json").exists()


def test_schema_and_missing_documents(tmp_path):
    client = _client(tmp_path)
    future = _project()
    future["schemaVersion"] = 2
    response = client.put("/api/arrangements/future", json={"project": future})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "ARRANGEMENT_SCHEMA_UNSUPPORTED"
    missing = client.get("/api/arrangements/nothing-here")
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "ARRANGEMENT_NOT_FOUND"


def test_size_limit(tmp_path):
    client = _client(tmp_path)
    project = _project()
    project["assets"]["asset-1"]["name"] = "x" * (1024 * 1024)
    response = client.put("/api/arrangements/big", json={"project": project})
    assert response.status_code == 413


def test_failed_replacement_leaves_only_the_previous_save_visible(tmp_path, monkeypatch):
    from twobecomeone import arrangements

    store = arrangements.ArrangementStore(tmp_path)
    store.save("mix", "Original", _project())
    original = store.get("mix")
    visible_during_save = []

    def fail_replace(source, destination):
        visible_during_save.extend(item["id"] for item in store.list()["items"])
        raise OSError("simulated failed replace")

    monkeypatch.setattr(arrangements.os, "replace", fail_replace)
    with pytest.raises(OSError, match="simulated failed replace"):
        store.save("mix", "New version", _project())

    assert visible_during_save == ["mix"]
    assert store.get("mix") == original
    assert [p.name for p in store.root.iterdir()] == ["mix.json"]


def test_snapshots_are_project_local_and_use_the_same_reference_guards(tmp_path):
    client = _client(tmp_path)
    base = "/api/arrangements/"
    body = {"name": "Dry", "project": _project()}
    slots = base + "song/snapshots"
    assert client.put(slots + "/1", json=body).status_code == 404
    for key in ("song", "other"):
        assert client.put(base + key, json=body).is_success
    for slot in ("1", "2"):
        assert client.put(slots + "/" + slot, json=body).is_success
    assert not client.put(slots + "/3", json=body).is_success
    assert not client.put(slots + "/1", json={"project": _project("file:///abc")}).is_success
    assert client.get(slots + "/1").json()["project"] == body["project"]
    assert len(client.get(slots).json()["items"]) == 2
    assert len(client.get(base.rstrip("/")).json()["items"]) == 2
    assert client.get(base + "other/snapshots").json()["items"] == []
    assert client.delete(slots + "/1").status_code == 204
    assert client.get(slots + "/1").status_code == 404


def test_private_audition_measures_whole_wav_and_leaves_saves_alone(tmp_path):
    import io
    import json
    import wave

    client = _client(tmp_path)
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as out:
        out.setparams((2, 3, 48000, 0, 'NONE', ''))
        out.writeframes(bytes(288000) + (b'\x00\x00\xc0' * 2))
    data = buf.getvalue()

    def send(audio, project):
        return client.post('/api/auditions', data={'project': json.dumps(project), 'name': 'Take'},
                           files={'audio': ('test.wav', audio)})

    for bad in [b'', data[:-1], data + b'extra']:
        assert send(bad, _project()).status_code >= 400
    assert send(data, _project('/etc/passwd')).status_code >= 400
    assert not list((tmp_path / 'soundcheck').glob('*.wav'))
    draft = send(data, _project())
    assert draft.status_code == 201, draft.text
    item = draft.json()
    assert item['measures']['samplePeakDbfs'] == -6.02
    path = '/api/auditions/' + item['id']
    assert client.get(path).json()['project'] == _project()
    assert client.get(path + '/audio').content == data
    assert client.get('/api/arrangements').json()['items'] == []
    assert send(data, _project()).json()['id'] != item['id']
    assert len(client.get('/api/auditions').json()['items']) == 2
    peaks = client.get(path + '/waveform').json()['peaks']
    assert peaks == [0] * 95 + [0.5]
    memory = '/api/auditions/memory'
    def set_choice(key, value):
        return client.put(memory, json={'key': key, 'value': value})

    assert set_choice('vocals', 1).json()['levels'] == {'vocals': 1}
    assert set_choice('vocals', True).status_code >= 400
    assert set_choice('vocals', 2).status_code >= 400
    assert set_choice('missing', 1).status_code == 404
    assert set_choice(item['id'], 1).json()['keepers'] == [item['id']]
    assert client.get(memory).json() == {'keepers': [item['id']], 'levels': {'vocals': 1}}
    assert set_choice('vocals', 0).json()['levels'] == {}
    assert set_choice(item['id'], 0).json()['keepers'] == []
    assert client.get('/api/arrangements').json()['items'] == []
    saved = client.post(path + '/promote').json()
    assert client.get('/api/arrangements/' + saved['id']).json()['project'] == _project()
    assert client.post(path + '/promote').json()['id'] != saved['id']
    assert client.get(path + '/audio').content == data


def test_transition_report_checks_late_edges_on_rendered_pcm(tmp_path):
    import io
    import json
    import wave

    import numpy as np

    client = _client(tmp_path)
    project = _project()
    project["transport"]["masterBpm"] = 120
    project["tracks"] = [{"name": "Bed"}, {"name": "Piano"}, {"name": "Quiet", "mute": True}]
    project["clips"] = [
        dict(id=key, trackIndex=lane, timelineStartBeat=beat, durationBeats=length, assetId="asset-1")
        for key, lane, beat, length in [("bed", 0, 0, 96), ("keys", 1, 90, 4), ("skip", 2, 12, 8)]
    ]
    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setparams((2, 3, 48000, 0, "NONE", ""))
        # Signed 24-bit stereo with full silence, a 12 dB bass step and a brief gap.
        x = np.sin(np.arange(48000) * (2 * np.pi * 100 / 48000))
        def pcm(s):
            return np.repeat((s * 8388608).astype("<i4"), 2).view("u1").reshape(-1, 4)[:, :3].tobytes()
        out.writeframes(bytes(44 * 288000) + pcm(x / 16) + pcm(x / 4))
        y = np.tile(x / 4, 2)
        y[45000:51000] = 0
        out.writeframes(pcm(y))
    res = client.post("/api/auditions", data={"project": json.dumps(project), "name": "Late"},
                      files={"audio": ("test.wav", buf.getvalue())})
    assert res.status_code == 201
    path = "/api/auditions/" + res.json()["id"]
    enter, leave = client.get(path + "/transitions").json()["items"]
    assert (enter["at"], enter["edge"], enter["overlaps"]) == (45, "in", ["Bed"])
    assert enter["jump"] == pytest.approx(12, abs=.15)
    assert enter["flags"] == ["Level step", "Low end rises"]
    assert leave["flags"] == ["Brief dip"]
    assert client.get(path).json()["project"] == project
    assert client.get("/api/arrangements").json()["items"] == []
