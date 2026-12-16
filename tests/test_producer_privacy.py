"""Ticket 2E-2: the owner's lyrics privacy setting for the Producer.

Lyrics and timing, never audio, may reach the Producer's model, but only through
the owner's explicit three-value setting. These tests pin:

* the storage (default ``off``, the old env fallback, a saved value winning,
  and a corrupt file meaning ``off`` without failing a turn);
* the two HTTP routes and their strict bodies;
* the full matrix of setting x local/cloud model x converse/agent, by capturing
  the real outgoing model payload with a fake opener;
* the tool route's extra rule (words off unless ``local-cloud``), including
  ``read_score`` and ``track_sections``;
* the truthful ``privacy`` and ``scoreUsed.wordsReason`` fields;
* that no model request ever carries audio.

The model is a scripted opener, never a network. Every test that touches the
daemon uses a temporary Studio dir; nothing here reads the owner's data.
"""

from __future__ import annotations

import io
import json
import re

import pytest

from twobecomeone import producer_agent, producer_brain, producer_privacy, producer_score

LOCAL = "qwen2.5:3b-instruct"
CLOUD = "gpt-oss:20b-cloud"
PHRASE = "harbour lights"
HEARD = "paper lanterns"

CHOICES = ("off", "local", "local-cloud")


@pytest.fixture(autouse=True)
def no_demucs(monkeypatch):
    # Constructing or closing a service must never reach a Demucs model.
    monkeypatch.setattr("twobecomeone.separator.demucs_available", lambda: False)


# ---------------------------------------------------------------------------
# fixtures and helpers
# ---------------------------------------------------------------------------

def _env(model: str) -> dict:
    """A default model, so no /api/tags listing is read, and the tool loop on."""
    return {"TWOBECOMEONE_PRODUCER_MODEL": model, "TWOBECOMEONE_PRODUCER_AGENT": "1"}


def _privacy(setting: str) -> dict:
    return {"lyrics": setting, "source": "saved"}


def _analysis() -> dict:
    """One A/B analysis with words heard in its single chorus."""
    return {
        "available": True,
        "sections": [{
            "id": "s1", "name": "chorus", "label": "chorus",
            "startBar": 1, "bars": 4, "startSec": 0.0, "endSec": 8.0,
            "confidence": 0.7, "vocalPresence": 0.8, "basis": "estimate",
            "lyrics": {"text": HEARD},
        }],
        "lyrics": {"available": True, "note": "test"},
        "words": [],
    }


def _project() -> dict:
    return {
        "bpm": 120, "beatsPerBar": 4, "bars": 16, "mine": None, "idea": None,
        "groups": {"A": {"trackId": "track-alpha", "title": "Alpha", "bpm": 120.0}},
        "lanes": [],
    }


def _score() -> dict:
    return {
        "v": "sm1", "mode": "arrangement", "bpm": 120, "bpb": 4, "bars": 16,
        "res": "bar", "cellBars": 1, "basis": "peaks+state",
        "lanes": [{"i": 0, "r": "vocals", "src": "A",
                   "c": "0099" + "." * 12, "density": "0088" + "." * 12}],
        "phrases": [{"l": 0, "from": 2, "to": 5, "t": PHRASE}],
        "gaps": [], "notes": [], "reduced": [],
    }


class Capture:
    """A scripted Ollama /api/chat that records every request body it is sent."""

    def __init__(self, *answers: dict):
        self.answers = list(answers)
        self.bodies: list[dict] = []

    def __call__(self, request, timeout=None):
        self.bodies.append(json.loads(request.data.decode()))
        answer = self.answers.pop(0) if self.answers else {"content": "ok"}
        return io.BytesIO(json.dumps({"message": answer}).encode())

    @property
    def text(self) -> str:
        return json.dumps(self.bodies, ensure_ascii=False)


def _converse(setting: str, model: str, capturer: Capture) -> dict:
    return producer_brain.converse(
        "hi", _project(), {"A": _analysis()}, opener=capturer,
        env=_env(model), score=_score(), privacy=_privacy(setting),
    )


def _agent(setting: str, model: str, capturer: Capture) -> dict:
    return producer_agent.run(
        "hi", _project(), [], service=None, opener=capturer,
        env=_env(model), score=_score(), privacy=_privacy(setting),
    )


@pytest.fixture
def agent_words(monkeypatch):
    """The tool loop reads this analysis for every track it is asked about."""
    monkeypatch.setattr(
        producer_agent.listening, "for_track", lambda *args, **kwargs: _analysis(),
    )


class FakeService:
    """Just enough Studio for ``track_sections``; nothing else is called."""

    def get_track(self, track_id: str) -> dict:
        return {"id": track_id, "name": "Alpha", "bpm": 120.0,
                "key": {"tonic": "A", "mode": "minor", "confidence": 0.8},
                "duration": 60.0}


def _expected(setting: str, model: str, route: str) -> tuple[bool, str]:
    """(words in the messages, privacy reason) for every matrix cell."""
    local = model == LOCAL
    if setting == "off":
        return False, "setting-off"
    if setting == "local" and not local:
        return False, "cloud-not-allowed"
    return True, "allowed"


# ---------------------------------------------------------------------------
# storage
# ---------------------------------------------------------------------------

def test_the_default_setting_is_off_and_lyrics_never_leave(tmp_path):
    data_dir = tmp_path / "data"
    assert producer_privacy.load(data_dir, env={}) == {
        "lyrics": "off", "source": "default",
    }

    captured = Capture({"content": json.dumps({"asks": [], "action": "answer", "reply": "ok"})})
    out = _converse("off", LOCAL, captured)
    assert PHRASE not in captured.text and HEARD not in captured.text
    assert out["privacy"] == {"lyrics": "off", "wordsSent": False, "reason": "setting-off"}
    assert out["scoreUsed"]["wordsReason"] == "setting-off"


def test_the_old_env_opt_in_means_local_only_with_no_saved_file(tmp_path):
    data_dir = tmp_path / "data"
    env = {"TWOBECOMEONE_PRODUCER_HEARD_WORDS": "1"}
    assert producer_privacy.load(data_dir, env=env) == {"lyrics": "local", "source": "env"}
    assert producer_privacy.load(data_dir, env={}) == {"lyrics": "off", "source": "default"}

    # The same env, with a local model, now sends words (setting ``local``).
    captured = Capture({"content": json.dumps({"asks": [], "action": "answer", "reply": "ok"})})
    out = producer_brain.converse(
        "hi", _project(), {"A": _analysis()}, opener=captured,
        env={**_env(LOCAL), **env}, score=_score(),
    )
    assert PHRASE in captured.text and HEARD in captured.text
    assert out["privacy"] == {"lyrics": "local", "wordsSent": True, "reason": "allowed"}


def test_a_saved_value_beats_the_env(tmp_path):
    data_dir = tmp_path / "data"
    assert producer_privacy.save(data_dir, "off") == {"lyrics": "off", "source": "saved"}
    env = {"TWOBECOMEONE_PRODUCER_HEARD_WORDS": "1"}
    assert producer_privacy.load(data_dir, env=env) == {"lyrics": "off", "source": "saved"}

    producer_privacy.save(data_dir, "local-cloud")
    assert producer_privacy.load(data_dir, env=env) == {
        "lyrics": "local-cloud", "source": "saved",
    }


def test_an_unreadable_or_invalid_file_means_off_and_never_fails_the_turn(tmp_path):
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    path = data_dir / producer_privacy.SETTING_FILENAME

    path.write_text("{not json", encoding="utf-8")
    assert producer_privacy.load(data_dir) == {"lyrics": "off", "source": "default"}

    path.write_text(json.dumps({"lyrics": "sometimes"}), encoding="utf-8")
    assert producer_privacy.load(data_dir) == {"lyrics": "off", "source": "default"}

    path.write_text(json.dumps(["local"]), encoding="utf-8")
    assert producer_privacy.load(data_dir) == {"lyrics": "off", "source": "default"}

    # A corrupt file never fails a turn: the setting is simply ``off``.
    captured = Capture({"content": json.dumps({"asks": [], "action": "answer", "reply": "ok"})})
    out = _converse(producer_privacy.load(data_dir)["lyrics"], LOCAL, captured)
    assert out["intent"]["action"] == "answer"
    assert PHRASE not in captured.text and out["privacy"]["reason"] == "setting-off"


def test_save_writes_a_small_json_file_atomically(tmp_path):
    data_dir = tmp_path / "data"
    producer_privacy.save(data_dir, "local")
    path = data_dir / producer_privacy.SETTING_FILENAME
    assert json.loads(path.read_text(encoding="utf-8")) == {"lyrics": "local"}
    assert [item.name for item in data_dir.iterdir()] == [producer_privacy.SETTING_FILENAME], \
        "the temp file is moved, never left behind"

    with pytest.raises(ValueError):
        producer_privacy.save(data_dir, "everything")
    assert producer_privacy.load(data_dir)["lyrics"] == "local"


# ---------------------------------------------------------------------------
# the one decision function
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("setting,local,expected", [
    ("off", True, (False, "setting-off")),
    ("off", False, (False, "setting-off")),
    ("local", True, (True, "allowed")),
    ("local", False, (False, "cloud-not-allowed")),
    ("local-cloud", True, (True, "allowed")),
    ("local-cloud", False, (True, "allowed")),
    ("sometimes", False, (False, "setting-off")),
])
def test_words_allowed_is_the_single_decision(setting, local, expected):
    assert producer_privacy.words_allowed(setting, {"local": local}) == expected


# ---------------------------------------------------------------------------
# matrix: setting x model x route, on the captured payload
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("route", ["converse", "agent"])
@pytest.mark.parametrize("model", [LOCAL, CLOUD], ids=["local", "cloud"])
@pytest.mark.parametrize("setting", CHOICES)
def test_the_matrix_on_the_real_outgoing_payload(setting, model, route, agent_words):
    words, reason = _expected(setting, model, route)
    answer = ({"content": "ok"} if route == "agent"
              else {"content": json.dumps({"asks": [], "action": "answer", "reply": "ok"})})
    captured = Capture(answer)
    out = (_converse(setting, model, captured) if route == "converse"
           else _agent(setting, model, captured))

    sent = captured.text
    assert (PHRASE in sent) is words, (setting, model, route)
    assert (HEARD in sent) is words, (setting, model, route)
    assert out["privacy"] == {"lyrics": setting, "wordsSent": words, "reason": reason}
    expected_score_reason = ("setting-off" if setting == "off"
                             else "cloud-not-allowed" if reason == "cloud-not-allowed"
                             else "tool-route" if reason == "tool-route"
                             else "allowed")
    assert out["scoreUsed"]["wordsReason"] == expected_score_reason
    assert out["scoreUsed"]["words"] is words


# ---------------------------------------------------------------------------
# the tool route: read_score and track_sections
# ---------------------------------------------------------------------------

def _read_score_turn(setting: str, model: str, agent_words) -> tuple[dict, Capture]:
    captured = Capture(
        {"tool_calls": [{"function": {"name": "read_score",
                                      "arguments": {"from_bar": 1, "to_bar": 16}}}]},
        {"content": "bars 3 to 5 have the vocal"},
    )
    out = _agent(setting, model, captured)
    return out, captured


def test_read_score_carries_phrase_text_only_where_the_table_allows(agent_words):
    words, reason = _expected("local-cloud", LOCAL, "agent")
    out, captured = _read_score_turn("local-cloud", LOCAL, agent_words)
    assert words is True
    tool_reply = captured.bodies[1]["messages"][-1]
    assert tool_reply["role"] == "tool" and tool_reply["tool_name"] == "read_score"
    assert PHRASE in tool_reply["content"]
    assert out["privacy"] == {"lyrics": "local-cloud", "wordsSent": True, "reason": reason}
    assert out["scoreUsed"]["wordsReason"] == "allowed"


@pytest.mark.parametrize("setting,model,reason", [
    ("off", LOCAL, "setting-off"),
    ("local", CLOUD, "cloud-not-allowed"),
])
def test_read_score_hides_phrase_text_when_the_setting_does_not_allow_it(
        setting, model, reason, agent_words):
    out, captured = _read_score_turn(setting, model, agent_words)
    tool_reply = captured.bodies[1]["messages"][-1]
    assert tool_reply["tool_name"] == "read_score"
    assert PHRASE not in tool_reply["content"]
    assert out["privacy"]["wordsSent"] is False
    assert out["privacy"]["reason"] == reason
    assert out["scoreUsed"]["wordsReason"] == reason


def _track_sections_turn(setting: str, model: str, agent_words) -> tuple[dict, Capture]:
    captured = Capture(
        {"tool_calls": [{"function": {"name": "track_sections",
                                      "arguments": {"track_id": "track-alpha"}}}]},
        {"content": "ok"},
    )
    out = producer_agent.run(
        "what parts does alpha have", _project(), [], service=FakeService(),
        opener=captured, env=_env(model), privacy=_privacy(setting),
    )
    return out, captured


def test_track_sections_heard_words_follow_the_tool_route_rule(agent_words):
    out, captured = _track_sections_turn("local-cloud", LOCAL, agent_words)
    tool_reply = captured.bodies[1]["messages"][-1]
    assert tool_reply["tool_name"] == "track_sections"
    assert HEARD in tool_reply["content"] and "heard_words" in tool_reply["content"]
    assert out["privacy"] == {"lyrics": "local-cloud", "wordsSent": True,
                              "reason": "allowed"}

    # ``local`` gives a local model the words on this route too (ticket 2E-2
    # follow-up): lane naming is locked instead, so no tool can carry a lyric
    # into a name a later cloud turn reads.
    out, captured = _track_sections_turn("local", LOCAL, agent_words)
    tool_reply = captured.bodies[1]["messages"][-1]
    assert HEARD in tool_reply["content"] and "heard_words" in tool_reply["content"]
    assert out["privacy"] == {"lyrics": "local", "wordsSent": True, "reason": "allowed"}

    # A cloud model under ``local`` still gets none.
    out, captured = _track_sections_turn("local", CLOUD, agent_words)
    tool_reply = captured.bodies[1]["messages"][-1]
    assert HEARD not in tool_reply["content"] and "heard_words" not in tool_reply["content"]
    assert out["privacy"]["reason"] == "cloud-not-allowed"


# ---------------------------------------------------------------------------
# the lane-name lock (ticket 2E-2 follow-up)
# ---------------------------------------------------------------------------

def _offered(captured) -> set[str]:
    return {t["function"]["name"] for t in captured.bodies[0].get("tools") or []}


@pytest.mark.parametrize("setting,model,locked", [
    ("local", LOCAL, True),          # words: a name would outlive the setting
    ("local-cloud", LOCAL, True),    # words: a later switch to off would not unwrite it
    ("local-cloud", CLOUD, True),
    ("off", LOCAL, False),           # no words at all
    ("local", CLOUD, False),         # no words for this model
])
def test_lane_naming_is_locked_on_every_turn_that_has_words(
        setting, model, locked, agent_words):
    captured = Capture({"content": "ok"})
    _agent(setting, model, captured)
    assert ("lane_name" not in _offered(captured)) is locked
    assert "lane_volume" in _offered(captured), "every other control stays"


def test_a_lane_name_call_under_local_is_refused_and_never_becomes_an_action(agent_words):
    captured = Capture(
        {"tool_calls": [{"function": {"name": "lane_name", "arguments": {
            "lane": "A1", "name": "paper lanterns", "why": "her words"}}}]},
        {"content": "ok"},
    )
    out = _agent("local", LOCAL, captured)
    assert not any(a.get("name") == "lane_name" for a in out["actions"])
    tool_reply = captured.bodies[1]["messages"][-1]
    assert tool_reply["role"] == "tool"
    assert "lane renaming is off for this request" in tool_reply["content"]

    # With no words in the turn (off) the same call is an ordinary control.
    captured = Capture(
        {"tool_calls": [{"function": {"name": "lane_name", "arguments": {
            "lane": "A1", "name": "Lead", "why": "clearer"}}}]},
        {"content": "ok"},
    )
    out = _agent("off", LOCAL, captured)
    assert any(a.get("name") == "lane_name" for a in out["actions"])


# ---------------------------------------------------------------------------
# no audio, ever
# ---------------------------------------------------------------------------

_AUDIO_MARKERS = ("/api/stems", "stems/", ".wav", ".mp3", "data:audio", "base64")
_LONG_BLOB = re.compile(r"[A-Za-z0-9+/]{120,}={0,2}")


def test_no_model_request_carries_a_stem_url_path_or_base64_audio(agent_words):
    captured = Capture({"content": "ok"})
    out = _agent("local-cloud", CLOUD, captured)
    assert out["privacy"]["wordsSent"] is True, "this is the permissive cell"
    text = captured.text
    for marker in _AUDIO_MARKERS:
        assert marker not in text, marker
    assert _LONG_BLOB.search(text) is None, "no base64-shaped blob reaches the model"
    # The analysis fixture has words, never audio, and only words were sent.
    assert HEARD in text and PHRASE in text


# ---------------------------------------------------------------------------
# HTTP routes
# ---------------------------------------------------------------------------

@pytest.fixture
def client(tmp_path, monkeypatch):
    # A developer's shell opt-in must not turn the default into ``local/env``.
    monkeypatch.delenv("TWOBECOMEONE_PRODUCER_HEARD_WORDS", raising=False)
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient
    from twobecomeone.webapp import create_app

    application = create_app(tmp_path / "web-data")
    with TestClient(application, base_url="http://127.0.0.1") as opened:
        yield opened


def test_get_reports_the_setting_its_source_and_the_choices(client):
    res = client.get("/api/producer/privacy")
    assert res.status_code == 200
    assert res.json() == {"lyrics": "off", "source": "default", "choices": list(CHOICES)}

    assert client.put("/api/producer/privacy", json={"lyrics": "local"}).status_code == 200
    res = client.get("/api/producer/privacy")
    assert res.json() == {"lyrics": "local", "source": "saved", "choices": list(CHOICES)}


@pytest.mark.parametrize("body", [
    {"lyrics": "everything"},
    {"lyrics": "local", "extra": True},
    {"lyrics": None},
    {},
])
def test_put_refuses_any_other_value_or_field(client, body):
    res = client.put("/api/producer/privacy", json=body)
    assert res.status_code == 422, res.text
    assert client.get("/api/producer/privacy").json()["lyrics"] == "off"


def test_get_reports_the_env_fallback_until_a_value_is_saved(client, monkeypatch):
    monkeypatch.setenv("TWOBECOMEONE_PRODUCER_HEARD_WORDS", "1")
    assert client.get("/api/producer/privacy").json() == {
        "lyrics": "local", "source": "env", "choices": list(CHOICES),
    }
    client.put("/api/producer/privacy", json={"lyrics": "off"})
    assert client.get("/api/producer/privacy").json() == {
        "lyrics": "off", "source": "saved", "choices": list(CHOICES),
    }


def test_the_request_body_cannot_widen_the_setting(client, monkeypatch):
    # A Producer request that names the setting is refused whole.
    for route in ("/api/producer/converse", "/api/producer/agent"):
        res = client.post(route, json={
            "message": "hi", "project": {}, "lyrics": "local-cloud",
        })
        assert res.status_code == 422, (route, res.text)
        res = client.post(route, json={
            "message": "hi", "project": {}, "privacy": {"lyrics": "local-cloud"},
        })
        assert res.status_code == 422, (route, res.text)

    # The route reads the saved file and hands that value to the Producer,
    # whatever the body says.
    client.put("/api/producer/privacy", json={"lyrics": "local-cloud"})
    seen: dict = {}

    def recorder(message, project, analyses, history=None, *, model=None, think="off",
                 score=None, privacy=None):
        seen["privacy"] = privacy
        return {"intent": {"action": "answer", "reply": "ok"}}

    monkeypatch.setattr(producer_brain, "converse", recorder)
    res = client.post("/api/producer/converse", json={
        "message": "hi", "project": {"groups": {}, "lanes": []},
    })
    assert res.status_code == 200, res.text
    assert seen["privacy"] == {"lyrics": "local-cloud", "source": "saved"}


def test_the_agent_route_also_reads_the_saved_setting(client, monkeypatch):
    client.put("/api/producer/privacy", json={"lyrics": "off"})
    seen: dict = {}

    def recorder(message, project, history=None, *, service, model=None, think="off",
                 score=None, privacy=None):
        seen["privacy"] = privacy
        return {"reply": "ok", "steps": [], "actions": [], "notes": [], "refused": []}

    monkeypatch.setattr(producer_agent, "run", recorder)
    res = client.post("/api/producer/agent", json={
        "message": "hi", "project": {"groups": {}, "lanes": []},
    })
    assert res.status_code == 200, res.text
    assert seen["privacy"] == {"lyrics": "off", "source": "saved"}
