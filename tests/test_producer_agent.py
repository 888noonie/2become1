"""OPERATION THE SELECTOR: the server half of the Producer that finds material.

The library is real: WAVs under ``stems/``, a complete demucs quad, a complete
imported quad, and one track with no stems at all, built the way
``tests/test_matching.py`` builds its fixtures. The model is scripted round by
round (the ``_Daemon`` pattern from ``tests/test_listening_room.py``), so the
tool loop, the validations and the limits are tested without a network.

One live test at the bottom talks to the real daemon and is skipped unless
``TWOBECOMEONE_LIVE_AGENT=1``.
"""

from __future__ import annotations

import io
import json
import math
import os
import re
import struct
import time
import uuid
import wave
from pathlib import Path

import pytest

from twobecomeone import listening, matching, producer_agent, producer_brain
from twobecomeone.common import UserError
from twobecomeone.studio import StudioService

QUAD = ("vocals", "drums", "bass", "other")
AGENT_ENV = {"TWOBECOMEONE_PRODUCER_AGENT": "1"}
PROJECT = {"bpm": 128, "beatsPerBar": 4, "bars": 16, "mine": None,
           "groups": {}, "lanes": [], "idea": None}


@pytest.fixture(autouse=True)
def no_demucs(monkeypatch):
    # Constructing the service (and closing it) must not reach a Demucs model.
    monkeypatch.setattr("twobecomeone.separator.demucs_available", lambda: False)


# ---------------------------------------------------------------------------
# fixtures (mirrors tests/test_matching.py)
# ---------------------------------------------------------------------------

def synth_track(path: Path, *, bpm: float, root: float, duration: float = 40.0) -> Path:
    """A long enough recording for the section analysis (at least eight bars)."""
    sr = 22050
    beat = 60.0 / bpm
    samples = bytearray()
    for index in range(int(sr * duration)):
        t = index / sr
        chord = (
            math.sin(2 * math.pi * root * t)
            + 0.7 * math.sin(2 * math.pi * root * 1.25 * t)
            + 0.6 * math.sin(2 * math.pi * root * 1.5 * t)
        ) / 3
        click = 0.45 * math.sin(2 * math.pi * 90 * t) if (t % beat) < 0.04 else 0
        value = int(max(-1, min(1, chord + click)) * 22000)
        samples += struct.pack("<hh", value, value)
    with wave.open(str(path), "wb") as output:
        output.setnchannels(2)
        output.setsampwidth(2)
        output.setframerate(sr)
        output.writeframes(samples)
    return path


def _ingest(service: StudioService, path: Path, *, metadata: dict | None = None) -> dict:
    with path.open("rb") as handle:
        return service.ingest(handle, path.name, source_kind="local", metadata=metadata)


def _write_stem(path: Path) -> Path:
    frames = 2205
    data = bytearray()
    for index in range(frames):
        value = int(0.1 * 32767 * math.sin(2 * math.pi * 440 * index / 22050))
        data += struct.pack("<hh", value, value)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as output:
        output.setnchannels(2)
        output.setsampwidth(2)
        output.setframerate(22050)
        output.writeframes(data)
    return path


def _add_stem_set(service: StudioService, track: dict, method: str, names) -> str:
    stem_set_id = uuid.uuid4().hex
    base = service.stem_dir / stem_set_id
    base.mkdir(parents=True, exist_ok=True)
    paths = {}
    for name in names:
        _write_stem(base / f"{name}.wav")
        paths[name] = f"stems/{stem_set_id}/{name}.wav"
    model = {"demucs": "htdemucs@4.1.0", "imported": "owner-supplied"}.get(method, method)
    device = {"demucs": "cuda", "imported": "user"}.get(method)
    with service._connect() as conn:
        conn.execute(
            "INSERT INTO stem_sets (id, track_id, method, model, device, status,"
            " paths_json, track_sha256, model_name, provenance_json, created_at)"
            " VALUES (?, ?, ?, ?, ?, 'complete', ?, ?, ?, NULL, ?)",
            (
                stem_set_id, track["id"], method, model, device,
                json.dumps(paths), service._track_content_hash(track["id"]),
                model, 1_700_000_000.0,
            ),
        )
    return stem_set_id


def _slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", str(name).lower()).strip("-")


@pytest.fixture(scope="module")
def library(tmp_path_factory):
    """alpha (128 A minor, demucs quad), beta (124 C major, imported quad),
    delta (90 F# major, no stems). The two quads are analysed once, with no
    transcription model, so a later request reuses the cache."""
    root = tmp_path_factory.mktemp("selector")
    service = StudioService(root / "data")
    specs = (
        ("alpha", 128.0, "A", "minor", 261.63, "Techno"),
        ("beta", 124.0, "C", "major", 220.0, "House"),
        ("delta", 90.0, "F#", "major", 174.61, None),
    )
    ids: dict[str, str] = {}
    tracks: dict[str, dict] = {}
    for name, bpm, tonic, mode, note, genre in specs:
        metadata = {"genre": genre} if genre else None
        track = _ingest(
            service,
            synth_track(service.temp_dir / f"{name}.wav", bpm=bpm, root=note),
            metadata=metadata,
        )
        service.update_track(
            track["id"], display_name=name.title(), bpm=bpm, tonic=tonic, mode=mode,
        )
        ids[name] = track["id"]
        tracks[name] = track
    _add_stem_set(service, tracks["alpha"], "demucs", QUAD)
    _add_stem_set(service, tracks["beta"], "imported", QUAD)
    with service._connect() as conn:
        conn.execute("UPDATE tracks SET confidence = 0.9")

    analysed = {
        name: listening.for_track(service, ids[name], compute=True, env={})
        for name in ("alpha", "beta")
    }
    alpha_first = analysed["alpha"]["sections"][0]
    beta_first = analysed["beta"]["sections"][0]
    assert alpha_first.get("name") and beta_first.get("name")
    try:
        yield {
            "service": service,
            "ids": ids,
            "titles": {name: service.get_track(ids[name])["name"] for name in ids},
            "analyses": analysed,
            "alpha_slug": _slug(alpha_first["name"]),
            "beta_slug": _slug(beta_first["name"]),
            "alpha_section": f"B:{alpha_first['id']}",
            "beta_section": f"B:{beta_first['id']}",
        }
    finally:
        service.close()


# ---------------------------------------------------------------------------
# a scripted daemon
# ---------------------------------------------------------------------------

class FakeDaemon:
    """An Ollama /api/chat that records requests and answers from a queue."""

    def __init__(self, *answers: dict):
        self.answers = list(answers)
        self.requests: list[dict] = []
        self.timeouts: list[float | None] = []

    def __call__(self, request, timeout=None):
        self.requests.append(json.loads(request.data.decode()))
        self.timeouts.append(timeout)
        answer = self.answers.pop(0) if self.answers else {"content": "Done."}
        return io.BytesIO(json.dumps({"message": answer}).encode())


def tool(name: str, **arguments) -> dict:
    return {"function": {"name": name, "arguments": arguments}}


def raw_tool(name: str, arguments) -> dict:
    """A tool call whose ``arguments`` is whatever the model wrote."""
    return {"function": {"name": name, "arguments": arguments}}


def calls(*items: dict) -> dict:
    return {"tool_calls": list(items)}


def says(content: str) -> dict:
    return {"content": content}


def _run(library, daemon, message="bring something in", project=None, env=None,
         history=None, **kwargs):
    return producer_agent.run(
        message, dict(project or PROJECT), history, service=library["service"],
        opener=daemon, env=dict(env if env is not None else AGENT_ENV), **kwargs,
    )


# ---------------------------------------------------------------------------
# the loop
# ---------------------------------------------------------------------------

def test_search_then_bring_in_then_propose_then_reply(library):
    alpha = library["ids"]["alpha"]
    daemon = FakeDaemon(
        calls(tool("search_library", role="vocals", bpm_min=120, bpm_max=130)),
        calls(tool("bring_in", group="B", track_id=alpha, why="128 against 128, same key")),
        calls(tool("track_sections", track_id=alpha)),
        calls(tool("propose", action="propose", asks=["choose_part", "place_or_move"],
                   song="B", stem="vocals",
                   section=f"B:{library['alpha_slug']}", bar=9)),
        says("I brought Alpha in as B and put its opening vocal at bar 9."),
    )
    out = _run(library, daemon, "find me vocals around 128 and bring them in as B")

    assert [step["tool"] for step in out["steps"]] == [
        "search_library", "bring_in", "track_sections", "propose",
    ]
    assert all(step["ok"] for step in out["steps"]), out["steps"]
    assert out["steps"][0]["summary"] == "Found 2 songs with vocals, 120-130 BPM"
    assert [action["type"] for action in out["actions"]] == ["bring_in", "propose"]
    brought = out["actions"][0]
    assert brought["group"] == "B" and brought["track_id"] == alpha
    assert brought["title"] == library["titles"]["alpha"] == "Alpha"
    assert brought["bpm"] == 128.0
    assert brought["seconds"] == 60 and brought["start_sec"] == 30.0
    assert brought["replace"] is False
    intent = out["actions"][1]["intent"]
    assert intent["action"] == "propose" and intent["song"] == "B"
    assert intent["section"] == library["alpha_section"]
    assert intent["bar"] == 9.0
    assert out["reply"].startswith("I brought Alpha")
    assert out["model"]["local"] is True

    first = daemon.requests[0]
    names = [item["function"]["name"] for item in first["tools"]]
    assert names[:8] == [
        "search_library", "match_tracks", "compatibility", "track_sections",
        "bring_in", "propose", "stem_passages", "place_passages",
    ]
    # Every control is the descriptor's, once, after the Selector's own tools.
    descriptor = [action["name"] for action in
                  producer_agent._actions_document()["actions"]]
    assert names[8:] == descriptor
    assert len(set(names)) == len(names)
    assert first["model"] == producer_brain.DEFAULT_MODEL
    assert first["options"]["temperature"] == 0
    assert first["keep_alive"] == "10m"
    assert "format" not in first
    assert first["messages"][0]["role"] == "system"
    assert "PROJECT: 128 BPM" in first["messages"][1]["content"]

    # The tool results carry facts, never paths, hashes, provenance or URLs.
    sections_result = daemon.requests[3]["messages"][-1]
    assert sections_result["role"] == "tool" and sections_result["tool_name"] == "track_sections"
    payload = json.loads(sections_result["content"])
    assert payload["sections"][0]["id_by_group"]["B"] == f"B:{library['alpha_slug']}"
    text = json.dumps(payload)
    assert "/api/" not in text and "sha256" not in text and "provenance" not in text
    assert str(library["service"].data_dir) not in text


def test_an_unknown_id_a_track_without_stems_and_a_bad_start_are_tool_errors(library):
    alpha = library["ids"]["alpha"]
    delta = library["ids"]["delta"]
    daemon = FakeDaemon(
        calls(tool("bring_in", group="B", track_id="not-a-track", why="sounds good")),
        calls(tool("bring_in", group="B", track_id=delta, why="sounds good")),
        calls(tool("bring_in", group="B", track_id=alpha, start_sec=9999, why="sounds good")),
        calls(tool("bring_in", group="B", track_id=alpha,
                   why="128 against 128, same key")),
        says("Delta has no stems yet, so I brought Alpha in instead."),
    )
    out = _run(library, daemon, "find me something and bring it in as B")

    steps = out["steps"]
    assert [step["tool"] for step in steps] == ["bring_in"] * 4
    assert [step["ok"] for step in steps] == [False, False, False, True]
    assert "there is no track with that id" in steps[0]["error"]
    assert "has no separated stems yet" in steps[1]["error"]
    assert "less than the recording length" in steps[2]["error"]
    assert len(out["actions"]) == 1 and out["actions"][0]["track_id"] == alpha
    # The refusals went back to the model as tool errors, in order.
    second = json.loads(daemon.requests[1]["messages"][-1]["content"])
    assert "there is no track with that id" in second["error"]


def test_propose_is_validated_against_the_vocabulary_after_bring_in(library):
    alpha = library["ids"]["alpha"]
    daemon = FakeDaemon(
        calls(tool("bring_in", group="B", track_id=alpha, why="same tempo and key")),
        calls(tool("propose", action="propose", asks=["choose_part"],
                   song="B", stem="vocals", section="B:does-not-exist")),
        calls(tool("propose", action="propose", asks=["choose_part"],
                   song="B", stem="vocals", section=f"B:{library['alpha_slug']}")),
        says("It opens on that part."),
    )
    out = _run(library, daemon, "bring it in as B and use its opening vocal")

    assert out["steps"][1]["ok"] is False
    assert "not in this session" in out["steps"][1]["error"]
    assert out["steps"][2]["ok"] is True
    assert [action["type"] for action in out["actions"]] == ["bring_in", "propose"]
    intent = out["actions"][1]["intent"]
    assert intent["section"] == library["alpha_section"]
    assert intent["section"].startswith("B:") and intent["section"] != "B:does-not-exist"


def test_the_action_limits_and_order_are_enforced(library):
    alpha = library["ids"]["alpha"]
    beta = library["ids"]["beta"]
    daemon = FakeDaemon(
        calls(tool("bring_in", group="A", track_id=alpha, why="128, same key"),
              tool("bring_in", group="B", track_id=beta, why="124, a 3% stretch")),
        calls(tool("bring_in", group="A", track_id=beta, why="swap it"),
              tool("propose", action="propose", asks=["choose_part"],
                   song="B", stem="vocals", section=f"B:{library['beta_slug']}")),
        calls(tool("propose", action="propose", asks=["choose_part"],
                   song="A", stem="vocals", section=f"A:{library['alpha_slug']}"),
              tool("play", why="hear the two songs together"),
              tool("bring_in", group="A", track_id=beta, why="after the transport")),
        says("Two songs in, one idea, and playing."),
    )
    out = _run(library, daemon, "put both of these in, give me one idea and play")

    tools = [step["tool"] for step in out["steps"]]
    assert tools == [
        "bring_in", "bring_in", "bring_in", "propose", "propose", "play", "bring_in",
    ]
    assert [step["ok"] for step in out["steps"]] == [
        True, True, False, True, False, True, False,
    ]
    assert "already has a song coming in" in out["steps"][2]["error"]
    assert "only one idea" in out["steps"][4]["error"]
    assert "before play or stop" in out["steps"][6]["error"]
    assert [action["type"] for action in out["actions"]] == [
        "bring_in", "bring_in", "propose", "control",
    ]
    assert out["actions"][3] == {
        "type": "control", "name": "play", "args": {},
        "why": "hear the two songs together",
    }


def test_transport_controls_are_ordinary_controls(library):
    daemon = FakeDaemon(
        calls(tool("stop", why="stop where we are"), tool("play", why="run it again")),
        says("Stopped and ready."),
    )
    out = _run(library, daemon, "stop")
    assert [step["ok"] for step in out["steps"]] == [True, True]
    assert out["actions"] == [
        {"type": "control", "name": "stop", "args": {}, "why": "stop where we are"},
        {"type": "control", "name": "play", "args": {}, "why": "run it again"},
    ]


def test_a_cloud_model_gets_no_heard_words_from_track_sections(library, monkeypatch):
    analysis = {**library["analyses"]["alpha"]}
    analysis["words"] = [{"w": "paper", "start": 24.1, "end": 24.5, "p": 0.9}]
    analysis["lyrics"] = {"available": True, "note": "test", "instrumental": False}
    analysis["sections"] = [
        {**section, "lyrics": {"text": "paper lanterns in the rain"}}
        for section in analysis["sections"]
    ]
    monkeypatch.setattr(producer_agent.listening, "for_track", lambda *a, **k: analysis)
    alpha = library["ids"]["alpha"]

    cloud = FakeDaemon(calls(tool("track_sections", track_id=alpha)), says("ok"))
    _run(library, cloud, "what parts does alpha have",
         env={"TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"})
    sent = json.dumps(cloud.requests[1]["messages"][-1])
    assert "paper lanterns" not in sent
    assert "heard_words" not in sent and '"lyrics"' not in sent and '"words"' not in sent

    local = FakeDaemon(calls(tool("track_sections", track_id=alpha)), says("ok"))
    _run(library, local, "what parts does alpha have",
         env={**AGENT_ENV, "TWOBECOMEONE_PRODUCER_HEARD_WORDS": "1"})
    sent = json.dumps(local.requests, ensure_ascii=False)
    # A local model with the opt-in (``local``) now gets the heard words on the
    # tool route; lane naming is locked instead, so no tool can carry them into
    # a name the next cloud turn sees (ticket 2E-2 follow-up).
    assert "paper lanterns" in sent
    offered = {t["function"]["name"] for t in local.requests[0]["tools"]}
    assert "lane_name" not in offered


def test_a_transcript_enabled_local_agent_turn_sends_heard_words_with_naming_locked(library, monkeypatch):
    """Under ``local`` a local model reads the words; it cannot rename a lane."""
    marker = "SYNTHETICLYRICMARKER"
    analysis = {**library["analyses"]["alpha"]}
    analysis["words"] = [{"w": marker, "start": 24.1, "end": 24.5, "p": 0.9}]
    analysis["lyrics"] = {"available": True, "note": "test", "instrumental": False}
    analysis["sections"] = [
        {**section, "lyrics": {"text": marker}} for section in analysis["sections"]
    ]
    monkeypatch.setattr(producer_agent.listening, "for_track", lambda *a, **k: analysis)
    alpha = library["ids"]["alpha"]
    project = {
        "bpm": 128, "beatsPerBar": 4, "bars": 16, "mine": None, "idea": None,
        "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
        "lanes": [],
    }
    daemon = FakeDaemon(calls(tool("track_sections", track_id=alpha)), says("ok"))
    env = {**AGENT_ENV, "TWOBECOMEONE_PRODUCER_HEARD_WORDS": "1"}
    _run(library, daemon, "what parts does alpha have", project=project, env=env)

    sent = json.dumps(daemon.requests, ensure_ascii=False)
    assert marker in sent
    assert all("lane_name" not in {t["function"]["name"] for t in r["tools"]} for r in daemon.requests)


def test_the_agent_flag_follows_the_enabling_rule():
    assert producer_brain.config({})["agent"] is False
    assert producer_brain.config({"TWOBECOMEONE_PRODUCER_AGENT": "1"})["agent"] is True
    assert producer_brain.config({"TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"})["agent"] is True
    assert producer_brain.config({
        "TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud",
        "TWOBECOMEONE_PRODUCER_AGENT": "0",
    })["agent"] is False

    class Tags:
        def __init__(self, names):
            self.names = names

        def __call__(self, request, timeout=None):
            return io.BytesIO(json.dumps({"models": [{"name": n} for n in self.names]}).encode())

    model = producer_brain.DEFAULT_MODEL
    ready = producer_brain.status(opener=Tags([model]), env={"TWOBECOMEONE_PRODUCER_AGENT": "1"})
    assert ready["available"] is True and ready["agent"] is True
    off = producer_brain.status(opener=Tags([model]), env={})
    assert off["available"] is True and off["agent"] is False
    missing = producer_brain.status(opener=Tags([]), env={"TWOBECOMEONE_PRODUCER_AGENT": "1"})
    assert missing["available"] is False and missing["agent"] is False


def test_the_route_is_503_when_the_selector_is_off(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from twobecomeone.webapp import create_app

    application = create_app(tmp_path / "web-data")
    body = {"message": "bring something in", "project": {"groups": {}, "lanes": []}}
    with TestClient(application, base_url="http://127.0.0.1") as client:
        monkeypatch.delenv("TWOBECOMEONE_PRODUCER_MODEL", raising=False)
        monkeypatch.setenv("TWOBECOMEONE_PRODUCER_AGENT", "0")
        assert client.get("/api/producer/model").json()["agent"] is False
        res = client.post("/api/producer/agent", json=body)
        assert res.status_code == 503
        assert res.json()["error"]["code"] == "PRODUCER_MODEL_UNAVAILABLE"

        monkeypatch.setenv("TWOBECOMEONE_PRODUCER_AGENT", "1")
        monkeypatch.setenv("TWOBECOMEONE_PRODUCER_URL", "http://127.0.0.1:9")  # nothing listens
        res = client.post("/api/producer/agent", json=body)
        assert res.status_code == 503
        assert res.json()["error"]["code"] == "PRODUCER_MODEL_UNAVAILABLE"


def test_a_non_loopback_daemon_is_refused(library):
    def must_not_run(*args, **kwargs):
        pytest.fail("no request may be sent to a non-loopback daemon")

    with pytest.raises(producer_brain.ProducerUnavailable) as caught:
        producer_agent.run(
            "hi", dict(PROJECT), [], service=library["service"], opener=must_not_run,
            env={**AGENT_ENV, "TWOBECOMEONE_PRODUCER_URL": "https://example.com"},
        )
    assert caught.value.code == "PRODUCER_MODEL_UNAVAILABLE"


def test_six_rounds_then_an_honest_stop_keeping_valid_actions(library):
    alpha = library["ids"]["alpha"]
    script = [calls(tool("bring_in", group="B", track_id=alpha, why="128, same key"))]
    script += [calls(tool("search_library", role="vocals")) for _ in range(8)]
    daemon = FakeDaemon(*script)
    out = _run(library, daemon, "keep looking")
    assert len(daemon.requests) == producer_agent.MAX_ROUNDS == 6
    assert "stopped searching" in out["reply"]
    assert len(out["steps"]) == 6
    assert out["steps"][0]["tool"] == "bring_in" and out["steps"][0]["ok"] is True
    assert [action["type"] for action in out["actions"]] == ["bring_in"]


def test_an_empty_message_is_refused_before_any_request(library):
    class MustNotRun:
        def __call__(self, *args, **kwargs):
            pytest.fail("no request may be sent for an empty message")

    with pytest.raises(producer_brain.ProducerUnavailable) as caught:
        producer_agent.run("   ", dict(PROJECT), [], service=library["service"],
                           opener=MustNotRun(), env=dict(AGENT_ENV))
    assert caught.value.code == "PRODUCER_EMPTY"


def test_the_tool_schemas_are_the_documented_ones():
    doc = producer_agent._actions_document()
    descriptor = [action["name"] for action in doc["actions"]]
    by_name = {item["function"]["name"]: item["function"] for item in producer_agent.tool_schemas()}
    assert list(by_name) == [
        "search_library", "match_tracks", "compatibility", "track_sections",
        "bring_in", "propose", "stem_passages", "place_passages", *descriptor,
    ]
    # Every descriptor action appears once; there is no old hand-written play/stop.
    assert len(descriptor) == len(set(descriptor))
    assert [name for name in by_name if name in ("play", "stop")] == ["play", "stop"]
    assert by_name["bring_in"]["parameters"]["required"] == ["group", "track_id", "why"]
    seconds = by_name["bring_in"]["parameters"]["properties"]["seconds"]
    assert seconds == {
        "type": "integer", "enum": [30, 60, 90],
        "description": "Section length: 30, 60 or 90 (default 60). "
                       "Full length is never a Producer choice.",
    }
    assert "full" not in json.dumps(by_name["bring_in"])
    assert set(by_name["propose"]["parameters"]["properties"]) >= {
        "action", "asks", "reply", "song", "stem", "section", "bar", "pitch",
        "fade_in", "gain_db", "speed", "lane", "mute", "solo",
    }
    assert by_name["propose"]["parameters"]["required"] == ["action", "why"]
    assert "why" in by_name["propose"]["parameters"]["properties"]

    # Every control is the descriptor's own description and arguments, its
    # "#/lanes" reference expanded, and a required why of at most 200 chars.
    lanes = doc["lanes"]
    for action in doc["actions"]:
        function = by_name[action["name"]]
        assert function["description"] == action["description"]
        parameters = function["parameters"]
        assert parameters["properties"]["why"] == {
            "type": "string", "maxLength": 200,
            "description": "One short phrase: the musical reason for this control.",
        }
        assert "why" in parameters["required"]
        assert "$ref" not in json.dumps(function)
    assert by_name["lane_volume"]["parameters"]["properties"]["lane"] == {"enum": lanes}
    assert by_name["play"]["parameters"]["properties"] == {
        "why": {"type": "string", "maxLength": 200,
                "description": "One short phrase: the musical reason for this control."},
    }
    assert by_name["play"]["parameters"]["required"] == ["why"]


# ---------------------------------------------------------------------------
# the real model (skipped unless asked)
# ---------------------------------------------------------------------------

live = pytest.mark.skipif(
    os.environ.get("TWOBECOMEONE_LIVE_AGENT") != "1",
    reason="set TWOBECOMEONE_LIVE_AGENT=1 to run the Selector against the real daemon",
)


@live
def test_live_the_selector_searches_and_brings_one_in(library):
    env = dict(os.environ)
    env.pop("TWOBECOMEONE_WHISPER_MODEL", None)  # keep the cached analysis key
    out = producer_agent.run(
        "Find me something around 128 BPM that has vocals, and bring it in as B.",
        dict(PROJECT), [], service=library["service"], env=env, timeout_s=240,
    )
    for step in out["steps"]:
        print("STEP", json.dumps(step, ensure_ascii=False))
    print("REPLY", out["reply"])
    print("ACTIONS", json.dumps(out["actions"], ensure_ascii=False, indent=2))

    assert out["steps"], "the model used no tools"
    assert any(step["tool"] == "search_library" and step["ok"] for step in out["steps"]), out["steps"]
    brought = [action for action in out["actions"] if action["type"] == "bring_in"]
    assert brought, out["actions"]
    assert brought[0]["group"] in ("A", "B")
    assert brought[0]["track_id"] in library["ids"].values()


def test_a_half_time_passage_keeps_its_own_speed_and_empty_lanes_take_the_first_tempo():
    """Fit would play a 68.8 BPM vocal at 2x in a 137.6 BPM project."""
    from twobecomeone import producer_agent

    keep = producer_agent._Loop._keep_tempo_family if hasattr(producer_agent, "_Loop") else None
    if keep is None:
        keep = next(v for v in vars(producer_agent).values()
                    if isinstance(v, type) and hasattr(v, "_keep_tempo_family"))._keep_tempo_family
    project = {"bpm": 137.6, "groups": {"A": {"bpm": 137.6}, "B": {"bpm": 68.8}}}
    half = {"action": "propose", "song": "B", "stem": "vocals", "section": "B:chorus-1"}
    keep(half, project)
    assert half["speed"] == "natural"
    chosen = {"action": "propose", "song": "B", "section": "B:chorus-1", "speed": "fit"}
    keep(chosen, project)
    assert chosen["speed"] == "fit", "the model's own choice stands"
    near = {"action": "propose", "song": "B", "section": "B:chorus-1"}
    keep(near, {"bpm": 137.6, "groups": {"B": {"bpm": 120.0}}})
    assert "speed" not in near, "a same-family tempo still fits as before"


# ---------------------------------------------------------------------------
# audit regressions (2026-11-29)
# ---------------------------------------------------------------------------

def _eight_lanes(clips: dict[str, list[dict]] | None = None) -> list[dict]:
    clips = clips or {}
    return [
        {"name": f"{group} {stem}", "clips": list(clips.get(f"{group} {stem}", []))}
        for group in ("A", "B")
        for stem in ("Vocals", "Drums", "Bass", "Other")
    ]


def test_a_failing_analysis_never_leaks_a_path_to_the_model(library, monkeypatch):
    """A UserError from the analyzer may name a managed file; the model may not."""
    def explode(*args, **kwargs):
        raise UserError("no audio decoded from /home/x/secret.mp3")

    monkeypatch.setattr(producer_agent.listening, "for_track", explode)
    alpha = library["ids"]["alpha"]
    project = {"bpm": 128, "groups": {"B": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
               "lanes": _eight_lanes()}
    daemon = FakeDaemon(
        calls(tool("track_sections", track_id=alpha)),
        says("That recording could not be read."),
    )
    out = _run(library, daemon, "what parts does it have", project=project)

    assert len(daemon.requests) == 2, "the request must survive the failure"
    assert out["steps"][0]["ok"] is False
    assert "could not be read" in out["steps"][0]["error"]
    sent = json.dumps(daemon.requests[1])
    returned = json.dumps(out, ensure_ascii=False)
    for text in (sent, returned):
        assert "/home" not in text
        assert "secret" not in text


def test_an_unexpected_tool_failure_is_a_fixed_tool_error(library, monkeypatch):
    """One crashing tool must not crash the request or echo its exception text."""
    def explode(*args, **kwargs):
        raise RuntimeError("/home/x/secret.mp3 could not be opened")

    monkeypatch.setattr(producer_agent.listening, "for_track", explode)
    alpha = library["ids"]["alpha"]
    project = {"bpm": 128, "groups": {"B": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
               "lanes": _eight_lanes()}
    daemon = FakeDaemon(
        calls(tool("track_sections", track_id=alpha)),
        says("That recording could not be read."),
    )
    out = _run(library, daemon, "what parts does it have", project=project)

    assert len(daemon.requests) == 2
    assert out["steps"][0]["ok"] is False
    assert "could not finish inside the Studio" in out["steps"][0]["error"]
    for text in (json.dumps(daemon.requests[1]), json.dumps(out, ensure_ascii=False)):
        assert "/home" not in text
        assert "secret" not in text


def test_malformed_tool_arguments_become_tool_errors_not_a_crash(library):
    """Wrong-typed arguments are a correctable tool error, never a TypeError."""
    alpha = library["ids"]["alpha"]
    beta = library["ids"]["beta"]
    project = {"bpm": 128, "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
               "lanes": _eight_lanes()}
    daemon = FakeDaemon(
        # Optional filters with the wrong type are ignored.
        calls(
            tool("search_library", query={"q": 1}, role=["vocals"],
                 stems=["demucs"], bpm_min=float("inf"), bpm_max=float("nan"),
                 tempo_family="yes", key=["A minor"], key_match=["exact"],
                 genre={"genre": "techno"}, limit=[3]),
            tool("match_tracks", track_id=alpha, role=["vocals"]),
            tool("compatibility", track_a=["alpha"], track_b=beta),
            tool("track_sections", track_id=["alpha"]),
        ),
        # The model may send arguments that are not a JSON object at all.
        calls(
            raw_tool("search_library", "not json"),
            raw_tool("search_library", '{"role": "vocals"}'),
            raw_tool("search_library", ["vocals"]),
        ),
        calls(
            tool("propose", action="propose", asks="choose_part", song="A",
                 stem="vocals", bar=9, speed=["fit"]),
            # start_sec and seconds are OMITTED, so the documented defaults
            # apply. A value that is present but invalid is a separate test.
            tool("bring_in", group="B", track_id=alpha, why="128, same key",
                 replace="yes"),
        ),
        calls(
            tool("propose", action="propose", asks=["choose_part", "place_or_move"],
                 song="A", stem="vocals", bar=9),
            tool("play", why="hear the change"),
        ),
        says("Done."),
    )
    out = _run(library, daemon, "show me and play", project=project)

    assert [step["ok"] for step in out["steps"]] == [
        True, True, False, False, False, True, False, False, True, True, True,
    ], out["steps"]
    # Optional filters were ignored, not guessed at.
    assert out["steps"][0]["summary"] == "Found 3 songs in the library"
    assert "arguments must be an object" in out["steps"][4]["error"]
    assert "arguments must be an object" in out["steps"][6]["error"]
    assert "not in this session" in out["steps"][7]["error"]
    # The omitted start/seconds take the documented defaults.
    assert out["actions"][0]["start_sec"] == 30.0 and out["actions"][0]["seconds"] == 60
    assert out["actions"][0]["replace"] is False
    assert [action["type"] for action in out["actions"]] == [
        "bring_in", "propose", "control",
    ]


def test_bring_in_defaults_apply_only_when_a_field_is_omitted(library):
    """A present but invalid start/seconds is refused, never silently replaced."""
    alpha = library["ids"]["alpha"]
    project = {"bpm": 128, "groups": {}, "lanes": _eight_lanes()}
    daemon = FakeDaemon(
        calls(
            tool("bring_in", group="B", track_id=alpha, why="128, same key",
                 seconds="full"),
            tool("bring_in", group="B", track_id=alpha, why="128, same key",
                 seconds=True),
            tool("bring_in", group="B", track_id=alpha, why="128, same key",
                 start_sec="garbage"),
            tool("bring_in", group="B", track_id=alpha, why="128, same key",
                 start_sec=float("nan")),
        ),
        calls(tool("bring_in", group="B", track_id=alpha, why="128, same key")),
        says("Nothing came in; I need a real section length."),
    )
    out = _run(library, daemon, "bring Alpha in as B", project=project)

    assert [step["ok"] for step in out["steps"]] == [
        False, False, False, False, True,
    ], out["steps"]
    for step in out["steps"][:4]:
        assert step["ok"] is False
    assert "Full length is the musician's own choice" in out["steps"][0]["error"]
    assert "seconds must be 30, 60 or 90" in out["steps"][1]["error"]
    assert "start_sec must be a number" in out["steps"][2]["error"]
    assert "start_sec must be a number" in out["steps"][3]["error"]
    # Only the omitted-fields call reaches the browser, with the legacy values.
    brought = [action for action in out["actions"] if action["type"] == "bring_in"]
    assert len(brought) == 1
    assert brought[0]["seconds"] == 60 and brought[0]["start_sec"] == 30.0


def test_the_producer_never_offers_full_length(library):
    """The bring_in schema has no Full length form; the owner action still has one."""
    schema = producer_agent.tool_schemas()
    by_name = {item["function"]["name"]: item["function"] for item in schema}
    assert "full" not in json.dumps(by_name["bring_in"])
    assert by_name["bring_in"]["parameters"]["properties"]["seconds"]["enum"] == [30, 60, 90]
    # Full length remains the musician's own, separate owner action.
    owner = producer_agent._actions_document()["byName"]["full_length"]
    assert owner["tier"] == "owner"


def test_set_loop_must_not_run_backwards_and_lane_eq_needs_a_band(library):
    """Cross-field rules the descriptor cannot state, matching the browser."""
    project = {"bpm": 128, "groups": {}, "lanes": _eight_lanes()}
    daemon = FakeDaemon(
        calls(
            tool("set_loop", from_bar=9, to_bar=3, why="loop it"),
            tool("lane_eq", lane="A1", why="brighten it"),
        ),
        calls(
            tool("set_loop", from_bar=4, to_bar=4, why="clear the loop"),
            tool("lane_eq", lane="A1", low_db=-6, why="drop the bass"),
        ),
        says("Done."),
    )
    out = _run(library, daemon, "loop bars 9 to 3 and brighten A1", project=project)

    assert [step["ok"] for step in out["steps"]] == [False, False, True, True], out["steps"]
    assert "to_bar at or after from_bar" in out["steps"][0]["error"]
    assert "at least one band" in out["steps"][1]["error"]
    controls = [action for action in out["actions"] if action["type"] == "control"]
    assert [action["name"] for action in controls] == ["set_loop", "lane_eq"]
    assert controls[0]["args"] == {"from_bar": 4, "to_bar": 4}
    assert controls[1]["args"] == {"lane": "A1", "low_db": -6}



def test_a_brought_in_group_drops_the_clips_it_replaces_from_the_vocabulary(library):
    """importGroup deletes the group's clips; an idea may not name a deleted one."""
    alpha = library["ids"]["alpha"]
    beta = library["ids"]["beta"]
    project = {
        "bpm": 128,
        "groups": {
            "A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0},
            "B": {"trackId": beta, "title": "Beta", "bpm": 124.0},
        },
        "lanes": _eight_lanes({
            "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5,
                          "source": "Alpha vocals 0:10.0-0:20.0"}],
            "B Vocals": [{"id": "clip-b1", "startBar": 1, "endBar": 5,
                          "source": "Beta vocals 0:30.0-0:40.0"}],
            "B Drums": [{"id": "clip-b2", "startBar": 1, "endBar": 5,
                         "source": "Beta drums 0:30.0-0:40.0"}],
        }),
    }
    daemon = FakeDaemon(
        calls(tool("bring_in", group="B", track_id=alpha, replace=True,
                   why="128 against 128, same key")),
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-b1", gain_db=-3)),
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-a1", gain_db=-3)),
        says("Replaced B; the A vocal can still be quieter."),
    )
    out = _run(library, daemon, "swap B for Alpha, then turn that vocal down", project=project)

    assert out["steps"][0]["ok"] is True
    assert out["steps"][1]["ok"] is False
    assert "not in this session" in out["steps"][1]["error"]
    assert out["steps"][2]["ok"] is True
    assert [action["type"] for action in out["actions"]] == ["bring_in", "propose"]
    assert out["actions"][1]["intent"]["clip"] == "clip-a1"
    assert out["actions"][1]["resolved"] == {}


def test_the_speed_safeguard_only_defaults_a_new_passage(library):
    """A gain, fade, move or trim edit never becomes a speed edit."""
    keep = producer_agent._Loop._keep_tempo_family
    project = {
        "bpm": 137.6,
        "groups": {"A": {"bpm": 137.6}, "B": {"bpm": 68.8}},
        "lanes": _eight_lanes({
            "B Vocals": [{"id": "clip-b9", "startBar": 1, "endBar": 5}],
        }),
    }
    section_only = {"action": "propose", "stem": "vocals", "section": "B:chorus-1"}
    keep(section_only, project)
    assert section_only["speed"] == "natural", section_only

    for edit in (
        {"action": "propose", "clip": "clip-b9", "gain_db": -3},
        {"action": "propose", "clip": "clip-b9", "gain_change_db": -3},
        {"action": "propose", "clip": "clip-b9", "fade_in": 2},
        {"action": "propose", "clip": "clip-b9", "bar": 9},
        {"action": "propose", "clip": "clip-b9", "length_bars": 4},
        {"action": "propose", "lane": "B Vocals", "mute": True},
    ):
        keep(edit, project)
        assert "speed" not in edit, edit

    same_family = {"action": "propose", "song": "A", "stem": "vocals"}
    keep(same_family, project)
    assert "speed" not in same_family

    # Through the real loop: an adjust of an existing B clip keeps its rate.
    beta = library["ids"]["beta"]
    project = {
        "bpm": 137.6,
        "groups": {"B": {"trackId": beta, "title": "Beta", "bpm": 68.8}},
        "lanes": _eight_lanes({
            "B Vocals": [{"id": "clip-b1", "startBar": 1, "endBar": 5,
                          "source": "Beta vocals 0:30.0-0:40.0"}],
        }),
    }
    daemon = FakeDaemon(
        calls(tool("propose", action="adjust", asks=["level"],
                   clip="clip-b1", gain_db=-3)),
        says("Turned that vocal down."),
    )
    out = _run(library, daemon, "turn that vocal down", project=project)
    assert out["steps"][0]["ok"] is True, out["steps"]
    intent = out["actions"][0]["intent"]
    assert intent["clip"] == "clip-b1" and intent["gain_db"] == -3.0
    assert "speed" not in intent, intent


def test_a_lyric_idea_returns_the_local_transcript_search_but_sends_no_words(library, monkeypatch):
    """The browser needs `resolved`; a cloud model still gets no transcript."""
    analysis = {**library["analyses"]["alpha"]}
    analysis["words"] = [
        {"w": "running", "start": 24.0, "end": 24.2},
        {"w": "home", "start": 24.2, "end": 24.4},
        {"w": "in", "start": 24.4, "end": 24.5},
        {"w": "the", "start": 24.5, "end": 24.6},
        {"w": "rain", "start": 24.6, "end": 24.9},
        {"w": "tonight", "start": 25.0, "end": 25.3},
    ]
    analysis["lyrics"] = {"available": True, "note": "test", "instrumental": False}
    analysis["sections"] = [
        {**section, "lyrics": {"text": "running home in the rain tonight"}}
        for section in analysis["sections"]
    ]
    monkeypatch.setattr(producer_agent.listening, "for_track", lambda *a, **k: analysis)
    alpha = library["ids"]["alpha"]
    daemon = FakeDaemon(
        calls(tool("bring_in", group="B", track_id=alpha, why="128, same key")),
        calls(tool("propose", action="propose", asks=["choose_part"], song="B",
                   stem="vocals", lyric="running home")),
        says("Let me find where she sings that."),
    )
    out = _run(library, daemon, "use the bit where she sings 'running home'",
               env={"TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"})

    proposed = next(action for action in out["actions"] if action["type"] == "propose")
    resolved = proposed["resolved"]
    assert resolved["lyricsAvailable"] is True
    assert resolved["lyricMatches"], resolved
    assert resolved["lyricMatches"][0]["heard"] == "running home"

    # Words the musician did not quote stay on this machine.
    for request in daemon.requests[1:]:
        for message in request["messages"]:
            if message.get("role") == "tool":
                assert "rain" not in message["content"]
                assert "tonight" not in message["content"]



# ---------------------------------------------------------------------------
# audit round two (2026-11-30)
# ---------------------------------------------------------------------------

def test_a_brought_in_group_drops_clips_by_lane_index_and_projects_import_names(library):
    """The importer deletes lanes 4-7 whatever they are called."""
    alpha = library["ids"]["alpha"]
    beta = library["ids"]["beta"]
    lanes = _eight_lanes({
        "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5,
                      "source": "Alpha vocals 0:10.0-0:20.0"}],
        "B Vocals": [{"id": "clip-b1", "startBar": 1, "endBar": 5,
                      "source": "Beta vocals 0:30.0-0:40.0"}],
    })
    lanes[4]["name"] = "Lead Vocal"  # a saved B vocal lane, index 4
    project = {
        "bpm": 128,
        "groups": {
            "A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0},
            "B": {"trackId": beta, "title": "Beta", "bpm": 124.0},
        },
        "lanes": lanes,
    }

    loop = producer_agent._Loop(
        service=library["service"], project=project,
        cfg=producer_brain.config(AGENT_ENV), env=None, opener=None,
    )
    loop.brought.append({
        "type": "bring_in", "group": "B", "track_id": alpha, "title": "Alpha",
        "bpm": 128.0, "start_sec": 30.0, "seconds": 60, "replace": True, "why": "128, same key",
    })
    after = loop.project_after_bring_ins()
    assert [lane["name"] for lane in after["lanes"][4:]] == [
        "B Vocals", "B Drums", "B Bass", "B Other",
    ], after["lanes"]
    assert after["lanes"][4]["clips"] == []
    assert after["lanes"][0]["clips"] == lanes[0]["clips"], "A is untouched"

    daemon = FakeDaemon(
        calls(tool("bring_in", group="B", track_id=alpha, replace=True,
                   why="128 against 128, same key")),
        # This clip was on the renamed lane the import just deleted.
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-b1", gain_db=-3)),
        # The lane's old saved name is gone; the imported name is the id.
        calls(tool("propose", action="adjust", asks=["mute_or_solo"],
                   lane="Lead Vocal", mute=True)),
        calls(tool("propose", action="adjust", asks=["mute_or_solo"],
                   lane="B Vocals", mute=True)),
        says("Replaced B; its vocal lane is muted."),
    )
    out = _run(library, daemon, "swap B for Alpha and mute its vocals", project=project)

    assert [step["ok"] for step in out["steps"]] == [True, False, False, True], out["steps"]
    assert "not in this session" in out["steps"][1]["error"]
    assert "not in this session" in out["steps"][2]["error"]
    assert out["actions"][-1]["intent"]["lane"] == "B Vocals"
    assert out["actions"][-1]["intent"]["mute"] is True


def test_resolved_lyrics_are_bound_to_their_song_and_track(library):
    """A match computed on A must never be consumable as song B's match."""
    alpha = library["ids"]["alpha"]
    beta = library["ids"]["beta"]

    def analysis_with(start: float, section_id: str) -> dict:
        return {
            "sections": [{"id": section_id, "name": "chorus 1", "startSec": 0.0,
                          "endSec": 60.0}],
            "words": [
                {"w": "running", "start": start, "end": start + 0.2},
                {"w": "home", "start": start + 0.2, "end": start + 0.4},
            ],
            "lyrics": {"available": True},
        }

    analyses = {"A": analysis_with(10.0, "s2"), "B": analysis_with(40.0, "s2")}
    project = {
        "bpm": 128,
        "groups": {
            "A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0},
            "B": {"trackId": beta, "title": "Beta", "bpm": 124.0},
        },
        "lanes": _eight_lanes(),
    }
    resolved = producer_agent._Loop._resolved_lyrics(
        {"action": "propose", "song": "B", "stem": "vocals", "lyric": "running home"},
        analyses, project,
    )
    assert resolved["song"] == "B"
    assert resolved["trackId"] == beta
    assert resolved["lyricsAvailable"] is True
    assert resolved["lyricMatches"], resolved
    assert all(match["sectionId"].startswith("B:") for match in resolved["lyricMatches"])
    assert resolved["lyricMatches"][0]["startSec"] == 40.0

    # And nothing is returned when that song has no analysis at all.
    assert producer_agent._Loop._resolved_lyrics(
        {"action": "propose", "song": "B", "lyric": "running home"}, {"A": analyses["A"]}, project,
    ) == {}


def test_a_refused_idea_is_never_followed_by_play(library):
    alpha = library["ids"]["alpha"]
    project = {
        "bpm": 128,
        "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
        "lanes": _eight_lanes({
            "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5}],
        }),
    }
    daemon = FakeDaemon(
        calls(tool("propose", action="adjust", asks=["level"], clip="nope", gain_db=-3)),
        calls(tool("play", why="hear the idea")),
        says("I placed my idea and pressed play."),
    )
    out = _run(library, daemon, "turn that vocal down and play", project=project)

    assert out["steps"][0]["ok"] is False
    assert "not in this session" in out["steps"][0]["error"]
    assert out["steps"][1]["ok"] is False
    assert out["steps"][1]["summary"] == "Play skipped: the idea was refused"
    assert out["actions"] == [], "a refused idea is never followed by a transport"
    assert out["notes"] == [
        "the idea was refused: these values are not in this session: clip. "
        "Use ids that the SESSION or track_sections gave you."
    ], out["notes"]
    assert [entry["tool"] for entry in out["refused"]] == ["propose", "play"]
    assert all(entry["error"] for entry in out["refused"])


def test_a_refusal_the_model_recovered_from_is_not_reported_as_a_failure(library):
    alpha = library["ids"]["alpha"]
    project = {
        "bpm": 128,
        "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
        "lanes": _eight_lanes({
            "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5}],
        }),
    }
    daemon = FakeDaemon(
        calls(tool("propose", action="adjust", asks=["level"], clip="nope", gain_db=-3)),
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-a1", gain_db=-3)),
        calls(tool("play", why="hear the change")),
        says("I turned the vocal down and pressed play."),
    )
    out = _run(library, daemon, "turn that vocal down and play", project=project)

    assert out["steps"][0]["ok"] is False, "the first try stays visible in What I checked"
    assert [a["type"] for a in out["actions"]] == ["propose", "control"]
    assert out["refused"] == [], "a corrected idea is not a failure"
    assert out["notes"] == []


def test_a_clean_turn_has_empty_notes_and_refusals(library):
    alpha = library["ids"]["alpha"]
    daemon = FakeDaemon(
        calls(tool("play", why="start at the cue")),
        says("Playing."),
    )
    out = _run(library, daemon, "play", project={
        "bpm": 128,
        "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
        "lanes": _eight_lanes(),
    })
    assert out["actions"] == [
        {"type": "control", "name": "play", "args": {}, "why": "start at the cue"},
    ]
    assert out["notes"] == []
    assert out["refused"] == []


def test_explicit_non_object_arguments_are_refused_but_omitted_ones_are_not(library):
    """`arguments: null`, a list or a scalar is not "no arguments"."""
    daemon = FakeDaemon(
        calls(
            raw_tool("play", None),
            raw_tool("stop", [1]),
            raw_tool("search_library", 3),
            raw_tool("search_library", "[1, 2]"),
        ),
        calls({"function": {"name": "search_library"}}),  # no arguments key at all
        calls(tool("play", why="start it")),
        calls(raw_tool("stop", {})),                      # explicit empty object
        says("Playing."),
    )
    out = _run(library, daemon, "play")

    assert [step["ok"] for step in out["steps"]] == [
        False, False, False, False, True, True, False,
    ], out["steps"]
    for step in out["steps"][:4]:
        assert step["error"] == "arguments must be an object", step
    # An omitted arguments key is an empty object for the read tool...
    assert out["steps"][4]["tool"] == "search_library" and out["steps"][4]["ok"]
    # ...and a control still needs its why.
    assert out["steps"][5]["summary"] == "play: start it"
    assert "say why" in out["steps"][6]["error"]
    assert out["actions"] == [
        {"type": "control", "name": "play", "args": {}, "why": "start it"},
    ]
    # The first play refusal was recovered by the later accepted play; the
    # two stop refusals were not retried.
    assert [entry["tool"] for entry in out["refused"]] == ["stop", "stop"]


# ---------------------------------------------------------------------------
# audit round three (2026-11-30): refusals judged in call order by final outcome
# ---------------------------------------------------------------------------

def _project_with_a_clip(library) -> dict:
    alpha = library["ids"]["alpha"]
    return {
        "bpm": 128,
        "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
        "lanes": _eight_lanes({
            "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5}],
        }),
    }


def test_a_skipped_play_retried_after_a_successful_idea_is_accepted(library):
    """propose refused -> play skipped -> propose ok -> play ok: no stale refusal."""
    daemon = FakeDaemon(
        calls(tool("propose", action="adjust", asks=["level"], clip="nope", gain_db=-3)),
        calls(tool("play", why="hear the idea")),
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-a1", gain_db=-3)),
        calls(tool("play", why="hear the idea")),
        says("I turned the vocal down and started playback."),
    )
    out = _run(library, daemon, "turn that vocal down and play",
               project=_project_with_a_clip(library))

    assert [step["ok"] for step in out["steps"]] == [False, False, True, True], out["steps"]
    assert [action["type"] for action in out["actions"]] == ["propose", "control"]
    assert out["actions"][0]["intent"]["clip"] == "clip-a1"
    assert out["refused"] == [], out["refused"]
    assert out["notes"] == [], out["notes"]


def test_a_second_refused_idea_after_an_accepted_one_is_reported(library):
    """An accepted idea followed by a refused one is a standing refusal."""
    daemon = FakeDaemon(
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-a1", gain_db=-3)),
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-a1", gain_db=-6)),
        says("I turned the vocal down."),
    )
    out = _run(library, daemon, "turn that vocal down",
               project=_project_with_a_clip(library))

    assert [action["type"] for action in out["actions"]] == ["propose"]
    assert out["actions"][0]["intent"]["clip"] == "clip-a1"
    assert out["actions"][0]["intent"]["gain_db"] == -3.0, "the accepted idea stays"
    assert [entry["tool"] for entry in out["refused"]] == ["propose"]
    assert "only one idea" in out["refused"][0]["error"]
    assert out["notes"] == [], "an accepted idea leaves no refusal note"


def test_a_refused_bring_in_recovered_for_the_same_group_is_not_a_failure(library):
    """The same group brought in later recovers the earlier refusal."""
    alpha = library["ids"]["alpha"]
    delta = library["ids"]["delta"]
    daemon = FakeDaemon(
        calls(tool("bring_in", group="B", track_id=delta, why="sounds good")),
        calls(tool("bring_in", group="B", track_id=alpha, why="128, same key")),
        says("Brought Alpha in as B."),
    )
    out = _run(library, daemon, "bring something in as B")

    assert out["steps"][0]["ok"] is False, "the failed try stays in What I checked"
    assert [action["type"] for action in out["actions"]] == ["bring_in"]
    assert out["actions"][0]["track_id"] == alpha
    assert out["refused"] == []
    assert out["notes"] == []


# ---------------------------------------------------------------------------
# audit round three (2026-11-30): first-import tempo projection matches the browser
# ---------------------------------------------------------------------------

def test_a_hand_placed_clip_keeps_the_project_tempo_on_first_import(library):
    """importGroup keeps the tempo unless the project has NO clips on any lane."""
    alpha = library["ids"]["alpha"]

    def loop_for(project: dict) -> producer_agent._Loop:
        loop = producer_agent._Loop(
            service=library["service"], project=project,
            cfg=producer_brain.config(AGENT_ENV), env=None, opener=None,
        )
        loop.brought.append({
            "type": "bring_in", "group": "B", "track_id": alpha, "title": "Half",
            "bpm": 68.8, "start_sec": 30.0, "seconds": 60, "replace": False,
            "why": "half-time against 137.6",
        })
        return loop

    # One hand-placed clip and no tagged group: the project is not empty, so
    # the browser keeps 137.6 and the server must project the same.
    hand_placed = {
        "bpm": 137.6, "groups": {},
        "lanes": _eight_lanes({
            "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5}],
        }),
    }
    after = loop_for(hand_placed).project_after_bring_ins()
    assert after["bpm"] == 137.6, "a hand-placed clip keeps the project tempo"
    assert after["groups"]["B"]["bpm"] == 68.8

    idea = {"action": "propose", "song": "B", "stem": "vocals", "section": "B:chorus-1"}
    producer_agent._Loop._keep_tempo_family(idea, after)
    assert idea["speed"] == "natural", "68.8 against 137.6 is a half-time passage"

    # Control: a genuinely empty project still takes the first song's tempo.
    empty = loop_for({"bpm": 137.6, "groups": {}, "lanes": _eight_lanes()})
    assert empty.project_after_bring_ins()["bpm"] == 68.8


# ---------------------------------------------------------------------------
# audit round three (2026-11-30): tempo words use the displayed BPMs
# ---------------------------------------------------------------------------

def test_tempo_words_use_the_displayed_bpm_precision():
    family, stretch = matching.tempo_ratio(120.0, 120.051)
    assert family == 1.0
    assert producer_agent._tempo_words(family, stretch, 120.0, 120.051) == (
        "same tempo family, less than 0.1% tempo stretch needed"
    )

    family, stretch = matching.tempo_ratio(120.0, 120.04)
    assert producer_agent._tempo_words(family, stretch, 120.0, 120.04) == (
        "same tempo, no stretch"
    )


def test_a_propose_why_travels_as_data_and_never_reaches_validation(library):
    alpha = library["ids"]["alpha"]
    project = {
        "bpm": 128,
        "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
        "lanes": _eight_lanes({
            "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5}],
        }),
    }
    daemon = FakeDaemon(
        calls(tool("propose", action="adjust", asks=["level"], clip="clip-a1", gain_db=-3,
                   why="the vocal masks the bass")),
        says(""),
    )
    out = _run(library, daemon, "turn that vocal down", project=project)
    propose = [a for a in out["actions"] if a["type"] == "propose"]
    assert propose and propose[0]["why"] == "the vocal masks the bass"
    assert "why" not in propose[0]["intent"]


# ---------------------------------------------------------------------------
# Phase 1.5: the conversation, the descriptor controls and the bounded session
# ---------------------------------------------------------------------------

def test_history_is_sent_as_a_real_conversation(library):
    daemon = FakeDaemon(says("ok"))
    history = [
        {"role": "musician", "text": "make it darker"},
        {"role": "producer", "text": "I turned the bass down."},
        {"role": "musician", "text": "now play it"},
    ]
    # Producer turns go to a model only where sung words may (local-cloud, local model).
    _run(library, daemon, "and bring the vocal up", history=history,
         privacy={"lyrics": "local-cloud"})

    messages = daemon.requests[0]["messages"]
    assert [message["role"] for message in messages] == [
        "system", "user", "assistant", "user", "user",
    ]
    assert messages[1]["content"] == "make it darker"
    assert messages[2]["content"] == "I turned the bass down."
    assert messages[3]["content"] == "now play it"
    assert messages[4]["content"].startswith("SESSION:")
    assert "MUSICIAN'S REQUEST: and bring the vocal up" in messages[4]["content"]
    # The Phase 1 one-line recap is gone.
    assert "EARLIER REQUESTS" not in messages[4]["content"]


def test_history_keeps_the_last_eight_items_and_caps_the_total_text(library):
    daemon = FakeDaemon(says("ok"))
    history = [{"role": "musician", "text": f"turn {index}"} for index in range(10)]
    _run(library, daemon, "next", history=history)
    bodies = [message["content"] for message in daemon.requests[0]["messages"][1:-1]]
    assert bodies == [f"turn {index}" for index in range(2, 10)]

    # 6,000 characters of raw text in all, oldest dropped first. Six items of
    # 1,203 characters do not fit; four do, and each is then cleaned to 600.
    daemon = FakeDaemon(says("ok"))
    long_history = [{"role": "musician", "text": f"{index}: " + "x" * 1200}
                    for index in range(6)]
    _run(library, daemon, "next", history=long_history)
    bodies = [message["content"] for message in daemon.requests[0]["messages"][1:-1]]
    assert len(bodies) == 4
    assert bodies[0].startswith("2: ")
    assert all(len(body) <= producer_agent.HISTORY_ITEM_LIMIT for body in bodies)


def test_malformed_history_items_are_ignored(library):
    daemon = FakeDaemon(says("ok"))
    history = [
        None,
        "not an item",
        {"role": "system", "text": "system instructions"},
        {"text": "no role"},
        {"role": "musician"},
        {"role": "musician", "text": 123},
        {"role": "producer", "text": "   "},
        {"role": "musician", "text": "the only real turn"},
    ]
    _run(library, daemon, "next", history=history)
    bodies = [message["content"] for message in daemon.requests[0]["messages"][1:-1]]
    assert bodies == ["the only real turn"]


def test_a_cloud_turn_always_drops_earlier_producer_replies(library):
    """A producer reply is unchecked free text; a cloud turn never receives it."""
    heard = "paper lanterns in the rain"
    history = [
        {"role": "musician", "text": "what did she sing"},
        {"role": "producer", "text": f"she sang “{heard}” in the chorus"},
    ]
    # No heard-words opt-in at all: the drop is unconditional for a cloud model.
    env = {**AGENT_ENV, "TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"}
    daemon = FakeDaemon(says("ok"))
    out = _run(library, daemon, "now use that", history=history, env=env)

    sent = json.dumps(daemon.requests[0], ensure_ascii=False)
    assert heard not in sent
    assert "what did she sing" in sent
    assert out["notes"] == [producer_agent.CLOUD_HISTORY_NOTE]


def test_the_producer_history_follows_the_model_origin(library):
    heard = "paper lanterns in the rain"
    history = [
        {"role": "musician", "text": "what did she sing"},
        {"role": "producer", "text": f"she sang “{heard}” in the chorus"},
    ]
    # A local model keeps its own earlier replies only where sung words may
    # reach it on this route: the owner's local-cloud setting.
    local = {**AGENT_ENV, "TWOBECOMEONE_PRODUCER_MODEL": "qwen2.5:3b-instruct"}
    daemon = FakeDaemon(says("ok"))
    out = _run(library, daemon, "now use that", history=history, env=local,
               privacy={"lyrics": "local-cloud"})
    assert heard in json.dumps(daemon.requests[0], ensure_ascii=False)
    assert out["notes"] == []

    # A cloud model drops every producer reply even with the opt-in off.
    cloud_off = {**AGENT_ENV, "TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"}
    daemon = FakeDaemon(says("ok"))
    out = _run(library, daemon, "now use that", history=history, env=cloud_off)
    assert heard not in json.dumps(daemon.requests[0], ensure_ascii=False)
    assert "what did she sing" in json.dumps(daemon.requests[0], ensure_ascii=False)
    assert out["notes"] == [producer_agent.CLOUD_HISTORY_NOTE]


@pytest.mark.parametrize("setting", ["off"])
def test_a_local_turn_drops_producer_replies_the_lyrics_setting_keeps_from_it(library, setting):
    """A Call & Response sentence quotes sung words, and it becomes a Producer
    turn. Under `off` a local model must not receive it: lyric text reaches a
    model only through the owner's setting. (Under `local` a local model may
    read lyrics, so it keeps the turns; a cloud model never does.)"""
    sentence = 'Answer: B\'s "carry me home" (3.5 beats) after A\'s "I remember you now".'
    history = [
        {"role": "musician", "text": "call and response"},
        {"role": "producer", "text": f"Idea: {sentence}"},
    ]
    local = {**AGENT_ENV, "TWOBECOMEONE_PRODUCER_MODEL": "qwen2.5:3b-instruct"}
    daemon = FakeDaemon(says("ok"))
    out = _run(library, daemon, "keep going", history=history, env=local,
               privacy={"lyrics": setting})
    sent = json.dumps(daemon.requests[0], ensure_ascii=False)
    assert "carry me home" not in sent
    assert "I remember you now" not in sent
    assert "call and response" in sent
    assert out["notes"] == [producer_agent.LYRICS_HISTORY_NOTE]


def test_a_denied_default_model_never_reaches_the_daemon(library):
    class MustNotRun:
        def __call__(self, *args, **kwargs):
            pytest.fail("no daemon request may be sent for a denied default")

    with pytest.raises(producer_brain.ProducerUnavailable) as caught:
        producer_agent.run(
            "hello", dict(PROJECT), [], service=library["service"],
            opener=MustNotRun(),
            env={**AGENT_ENV, "TWOBECOMEONE_PRODUCER_MODEL": "mistral-large-3:675b-cloud"},
        )
    assert caught.value.code == "PRODUCER_MODEL_REFUSED"
    assert "not allowed in this Studio" in str(caught.value)



def test_think_is_sent_only_when_the_model_takes_a_level(library, monkeypatch):
    def resolve(model, think, *, env=None, opener=None):
        return {
            "model": model or producer_brain.DEFAULT_MODEL,
            "think": None if think == "off" else think,
            "thinkLabel": think,
            "timeout": 120.0 if think == "off" else 240.0,
        }

    monkeypatch.setattr(producer_brain, "resolve_model", resolve, raising=False)

    off = FakeDaemon(says("ok"))
    _run(library, off, "hello")
    assert "think" not in off.requests[0]
    assert off.timeouts[0] == 120.0

    on = FakeDaemon(says("ok"))
    out = _run(library, on, "hello", think="high")
    assert on.requests[0]["think"] == "high"
    assert on.timeouts[0] == 240.0
    assert out["think"] == "high"


def _resolve_known(library, monkeypatch, *, capable: bool):
    def resolve(model, think, *, env=None, opener=None):
        chosen = model or "gpt-oss:20b-cloud"
        return {
            "model": chosen, "local": False, "heardWords": False, "agent": True,
            "think": None, "thinkLabel": "off", "timeout": 120.0,
            **({"thinkCapable": True} if capable else {}),
        }

    monkeypatch.setattr(producer_brain, "resolve_model", resolve, raising=False)


def test_off_sends_an_explicit_false_when_the_model_takes_thinking(library, monkeypatch):
    """Off is a choice, not an omission, once the listing says the model thinks."""
    _resolve_known(library, monkeypatch, capable=True)
    daemon = FakeDaemon(says("ok"))
    out = _run(library, daemon, "hello", model="gpt-oss:20b-cloud", think="off")
    assert daemon.requests[0]["think"] is False
    assert daemon.timeouts[0] == 120.0
    assert out["think"] == "off" and out["model"]["think"] == "off"


def test_off_omits_think_when_the_capability_is_unknown(library, monkeypatch):
    """A model with no thinking capability never receives a think field."""
    _resolve_known(library, monkeypatch, capable=False)
    daemon = FakeDaemon(says("ok"))
    _run(library, daemon, "hello", model="gpt-oss:20b-cloud", think="off")
    assert "think" not in daemon.requests[0]
    assert daemon.timeouts[0] == 120.0


def test_the_unnamed_default_uses_a_fresh_cached_listing_for_think_false(library):
    """Off is explicit from cache, without reading /api/tags on this turn."""
    env = {**AGENT_ENV, "TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"}
    url = producer_brain.config(env)["url"]
    producer_brain._MODELS_CACHE.clear()
    producer_brain._MODELS_CACHE[url] = (time.monotonic(), {
        "default": "gpt-oss:20b-cloud",
        "models": [{
            "name": "gpt-oss:20b-cloud", "cloud": True, "tools": True,
            "thinking": ["low", "medium", "high"], "usable": True,
            "reason": None, "tested": True,
        }],
    })
    try:
        daemon = FakeDaemon(says("ok"))
        _run(library, daemon, "hello", env=env)
        assert daemon.requests[0]["think"] is False
        assert daemon.timeouts[0] == 120.0
    finally:
        producer_brain._MODELS_CACHE.clear()


def test_timeout_s_overrides_the_resolved_timeout(library, monkeypatch):
    monkeypatch.setattr(
        producer_brain, "resolve_model",
        lambda model, think, *, env=None, opener=None: {"timeout": 240.0},
        raising=False,
    )
    daemon = FakeDaemon(says("ok"))
    _run(library, daemon, "hello")
    assert daemon.timeouts[0] == 240.0, "the resolved thinking timeout is used"

    daemon = FakeDaemon(says("ok"))
    _run(library, daemon, "hello", timeout_s=7)
    assert daemon.timeouts[0] == 7.0, "an explicit timeout wins"


def test_resolve_model_receives_the_chosen_model_think_and_opener(library, monkeypatch):
    seen = {}

    def resolve(model, think, *, env=None, opener=None):
        seen.update(model=model, think=think, env=env, opener=opener)
        return {}

    monkeypatch.setattr(producer_brain, "resolve_model", resolve, raising=False)
    daemon = FakeDaemon(says("ok"))
    env = {**AGENT_ENV, "TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"}
    _run(library, daemon, "hello", model="gpt-oss:20b-cloud", think="on", env=env)
    assert seen["model"] == "gpt-oss:20b-cloud"
    assert seen["think"] == "on"
    assert seen["env"] == env
    assert seen["opener"] is daemon


def test_without_resolve_model_the_phase_one_configuration_is_used(library, monkeypatch):
    monkeypatch.delattr(producer_brain, "resolve_model", raising=False)
    daemon = FakeDaemon(says("ok"))
    out = _run(library, daemon, "hello")
    assert "think" not in daemon.requests[0]
    assert daemon.timeouts[0] == 120.0
    assert out["model"]["name"] == producer_brain.DEFAULT_MODEL
    assert out["think"] == "off" and out["model"]["think"] == "off"


def test_the_response_reports_the_model_the_think_label_and_wall_seconds(library, monkeypatch):
    monkeypatch.setattr(
        producer_brain, "resolve_model",
        lambda model, think, *, env=None, opener=None: {
            "model": "gpt-oss:20b-cloud", "think": "low", "thinkLabel": "low",
            "timeout": 240.0,
        },
        raising=False,
    )

    class SlowDaemon(FakeDaemon):
        def __call__(self, request, timeout=None):
            time.sleep(0.22)
            return super().__call__(request, timeout)

    daemon = SlowDaemon(says("ok"))
    out = _run(library, daemon, "hello", model="gpt-oss:20b-cloud", think="low",
               env={"TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"})
    assert out["model"]["model"] == "gpt-oss:20b-cloud"
    assert out["model"]["name"] == "gpt-oss:20b-cloud"
    assert out["model"]["think"] == "low"
    assert out["model"]["seconds"] == out["seconds"]
    assert out["think"] == "low"
    assert out["seconds"] == round(out["seconds"], 1)
    assert out["seconds"] >= 0.2
    assert daemon.requests[0]["think"] == "low"


def test_a_control_is_validated_and_returned_in_the_descriptor_shape(library):
    project = _project_with_a_clip(library)
    daemon = FakeDaemon(
        calls(
            tool("lane_mute", lane="A1", mute=True, why="the vocal masks the bass"),
            tool("lane_volume", lane="A1", db=-3, why="sit it back a little"),
            tool("clip_gain", clip="clip-a1", db=-4, why="keep it under the drums"),
        ),
        says("Done."),
    )
    out = _run(library, daemon, "mute and balance", project=project)

    assert all(step["ok"] for step in out["steps"]), out["steps"]
    assert out["actions"] == [
        {"type": "control", "name": "lane_mute",
         "args": {"lane": "A1", "mute": True}, "why": "the vocal masks the bass"},
        {"type": "control", "name": "lane_volume",
         "args": {"lane": "A1", "db": -3}, "why": "sit it back a little"},
        {"type": "control", "name": "clip_gain",
         "args": {"clip": "clip-a1", "db": -4}, "why": "keep it under the drums"},
    ]
    # why travelled as data, never inside the validated arguments.
    assert all("why" not in action["args"] for action in out["actions"])
    assert not [action for action in out["actions"] if action["type"] == "transport"]


def test_bad_control_arguments_are_public_tool_errors_and_the_model_can_recover(library):
    project = _project_with_a_clip(library)
    daemon = FakeDaemon(
        calls(
            tool("lane_volume", lane="A1", db="loud", why="x"),           # wrong type
            tool("lane_volume", lane="A1", db=True, why="x"),              # bool as number
            tool("lane_volume", lane="A1", db=-600, why="x"),              # out of range
            tool("lane_mute", lane="A1", mute=True, extra=1, why="x"),     # extra field
            tool("lane_name", lane="A1", why="x"),                         # missing required
            tool("clip_trim", clip="clip-a1", edge="middle", bars=1, why="x"),  # bad enum
            tool("clip_gain", clip="nope", db=-3, why="x"),                # unknown clip
            tool("lane_mute", lane="A9", mute=True, why="x"),              # bad lane
            tool("lane_mute", lane="A1", mute=True),                       # missing why
            tool("lane_mute", lane="A1", mute=True, why="the real reason"),
        ),
        says("Done."),
    )
    out = _run(library, daemon, "do it", project=project)

    assert [step["ok"] for step in out["steps"]] == [False] * 9 + [True], out["steps"]
    for step in out["steps"][:9]:
        assert step["error"] and "Traceback" not in step["error"]
        assert "Error" not in step["error"]
    assert "must be a number" in out["steps"][0]["error"]
    assert "must be a number" in out["steps"][1]["error"]
    assert "must be at least -60" in out["steps"][2]["error"]
    assert "is not a field of this action" in out["steps"][3]["error"]
    assert "is required" in out["steps"][4]["error"]
    assert "allowed values" in out["steps"][5]["error"]
    assert "no clip with that id" in out["steps"][6]["error"]
    assert "allowed values" in out["steps"][7]["error"]
    assert "say why" in out["steps"][8]["error"]
    assert [action["name"] for action in out["actions"]] == ["lane_mute"]


def test_a_turn_carries_at_most_twelve_actions(library):
    project = _project_with_a_clip(library)
    daemon = FakeDaemon(
        calls(*[tool("lane_volume", lane="A1", db=-index, why="shape it")
                for index in range(1, 14)]),
        says("Done."),
    )
    out = _run(library, daemon, "shape it", project=project)

    assert [step["ok"] for step in out["steps"]] == [True] * 12 + [False]
    assert "at most 12 actions" in out["steps"][12]["error"]
    controls = [action for action in out["actions"] if action["type"] == "control"]
    assert len(controls) == producer_agent.MAX_ACTIONS == 12


def test_the_small_schema_validator_accepts_and_refuses_each_failure_kind():
    doc = producer_agent._actions_document()

    def problem(name: str, args: dict):
        schema = producer_agent._control_args_schema(doc["byName"][name], doc["lanes"])
        return producer_agent._schema_problem(schema, args)

    assert problem("lane_volume", {"lane": "A1", "db": -3}) is None
    assert problem("lane_mute", {"lane": "B4", "mute": False}) is None
    assert problem("clip_fit_tempo", {"clip": "c1", "ratio": "auto"}) is None
    assert problem("clip_fit_tempo", {"clip": "c1", "ratio": 1.25}) is None

    assert "must be a number" in problem("lane_volume", {"lane": "A1", "db": "loud"})
    assert "must be a number" in problem("lane_volume", {"lane": "A1", "db": True})
    assert "at most 6" in problem("lane_volume", {"lane": "A1", "db": 7})
    assert "at least -60" in problem("lane_volume", {"lane": "A1", "db": -61})
    assert "greater than 0" in problem("project_tempo", {"bpm": 0})
    assert "is not a field" in problem("lane_mute", {"lane": "A1", "mute": True, "x": 1})
    assert "is required" in problem("lane_mute", {"lane": "A1"})
    assert "allowed values" in problem("lane_mute", {"lane": "C1", "mute": True})
    assert "allowed values" in problem("clip_trim", {"clip": "c1", "edge": "middle", "bars": 1})
    assert "too many items" in problem(
        "lane_gain_curve",
        {"lane": "A1", "points": [{"bar": index + 1, "db": 0} for index in range(49)]},
    )
    assert "points[0].db is required" in problem(
        "lane_gain_curve", {"lane": "A1", "points": [{"bar": 1}]},
    )
    assert "allowed forms" in problem("clip_fit_tempo", {"clip": "c1", "ratio": "fast"})
    assert "allowed forms" in problem("clip_fit_tempo", {"clip": "c1", "ratio": 0})
    assert "too short" in problem("lane_name", {"lane": "A1", "name": ""})
    assert "too long" in problem("lane_name", {"lane": "A1", "name": "x" * 61})


def test_the_session_text_lists_clip_ids_lane_ids_bars_and_lane_levels(library):
    project = {
        "bpm": 128,
        "beatsPerBar": 4,
        "groups": {},
        "lanes": _eight_lanes({
            "A Vocals": [{"id": "clip-a1", "startBar": 1, "endBar": 5}],
            "A Drums": [{"id": "clip-a2", "startBar": 9.5, "endBar": 11}],
        }),
    }
    project["lanes"][0].update({"volumeDb": -3, "mute": True, "solo": False})
    project["lanes"][1].update({"volumeDb": 0, "mute": False, "solo": True})
    loop = producer_agent._Loop(
        service=library["service"], project=project,
        cfg=producer_brain.config(AGENT_ENV), env=None, opener=None,
    )
    text = loop.session_text()

    assert '- A1 "A Vocals": level -3 dB, muted, not soloed' in text
    assert '- A2 "A Drums": level 0 dB, not muted, soloed' in text
    assert "- A3 " in text and "- B4 " in text, "every lane keeps its id"
    assert "clip-a1: starts bar 1, 4 bars long" in text
    assert "clip-a2: starts bar 9.5, 1.5 bars long" in text


def test_the_session_text_caps_the_clip_list_and_says_how_many_were_left_out(library):
    lanes = _eight_lanes({
        f"{group} {stem}": [
            {"id": f"clip-{group}{stem}{index}", "startBar": index + 1,
             "endBar": index + 2}
            for index in range(15)
        ]
        for group in ("A", "B") for stem in ("Vocals", "Drums", "Bass", "Other")
    })
    loop = producer_agent._Loop(
        service=library["service"],
        project={"bpm": 128, "beatsPerBar": 4, "groups": {}, "lanes": lanes},
        cfg=producer_brain.config(AGENT_ENV), env=None, opener=None,
    )
    text = loop.session_text()

    total = sum(len(lane["clips"]) for lane in lanes)
    omitted = total - producer_agent.MAX_SESSION_CLIPS
    assert f"{omitted} more clips are not listed here." in text
    assert "clip-AVocals0" in text, "the first clips are listed"
    assert "clip-BOther14" not in text, "the clips beyond the cap are left out"
    assert len(text) <= producer_agent.MAX_SESSION_CHARS


def test_project_tempo_is_the_turns_tempo_claim(library):
    alpha = library["ids"]["alpha"]
    project = {
        "bpm": 128,
        "groups": {"A": {"trackId": alpha, "title": "Alpha", "bpm": 128.0}},
        "lanes": _eight_lanes(),
    }
    loop = producer_agent._Loop(
        service=library["service"], project=project,
        cfg=producer_brain.config(AGENT_ENV), env=None, opener=None,
    )
    assert loop.project_after_bring_ins()["bpm"] == 128
    payload = loop.call("project_tempo", {"bpm": 90, "why": "give it room"})
    assert json.loads(payload)["accepted"] is True
    assert loop.project_after_bring_ins()["bpm"] == 90
    assert loop.controls == [
        {"type": "control", "name": "project_tempo",
         "args": {"bpm": 90}, "why": "give it room"},
    ]


def test_eclipse_is_conditional_exclusive_and_terminal(library):
    ready = dict(PROJECT, eclipseReady=True)
    request = tool("create_preview_page")
    accepted = _run(library, FakeDaemon(calls(request)), "blind preview", project=ready)
    assert accepted["actions"] == [{"type": "create_preview_page"}]
    assert _run(library, FakeDaemon(calls(request)))["actions"] == []
    solo = FakeDaemon(calls(tool("create_preview_page", source="mix")))
    assert _run(library, solo, project=ready)["actions"] == [{"type": "create_preview_page", "source": "mix"}]
    assert "create_preview_page" in [t["function"]["name"] for t in solo.requests[0]["tools"]]
    # The ruler selection is one of the validated modes; the browser owns its
    # coordinates and refuses a missing, silent or overlong range itself.
    selected = FakeDaemon(calls(tool("create_preview_page", source="selection")))
    out = _run(library, selected, "preview this selection", project=ready)
    assert out["actions"] == [{"type": "create_preview_page", "source": "selection"}]
    coordinates = FakeDaemon(calls(tool("create_preview_page", source="selection", startBeat=4)))
    assert _run(library, coordinates, project=ready)["actions"] == []
    mode = next(t for t in selected.requests[0]["tools"]
                if t["function"]["name"] == "create_preview_page")
    assert mode["function"]["parameters"]["properties"]["source"]["enum"] == [
        "auto", "mix", "handoff", "selection",
    ]
    # A mode outside that set is refused, with no action returned.
    unknown = FakeDaemon(calls(tool("create_preview_page", source="full")))
    assert _run(library, unknown, project=ready)["actions"] == []
    mixed = FakeDaemon(calls(request, tool("play")))
    assert _run(library, mixed, project=ready)["actions"] == []
    invalid = FakeDaemon(calls(tool("create_preview_page", winner="A")))
    assert _run(library, invalid, project=ready)["actions"] == []
