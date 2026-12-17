"""Ticket 2E-1: the Producer reads the Living Score ("sm1").

The browser builds the compact score and sends it as the optional ``score``
field. These tests pin the server half only: the request budget, the allow-list
sanitizer, the privacy rule (a cloud model never receives phrase text), the
SESSION block, the ``read_score`` tool and the two response summaries.

No audio is read, no model is called for real, and nothing here stores a score.
"""

from __future__ import annotations

import io
import json

import pytest

from twobecomeone import producer_agent, producer_brain, producer_score

AGENT_ENV = {"TWOBECOMEONE_PRODUCER_AGENT": "1"}
CLOUD_ENV = {"TWOBECOMEONE_PRODUCER_MODEL": "gpt-oss:20b-cloud"}


def _score(**overrides) -> dict:
    """A small, honest payload: two lanes, one phrase, one free gap."""
    score = {
        "v": "sm1",
        "mode": "arrangement",
        "bpm": 120,
        "bpb": 4,
        "bars": 16,
        "res": "bar",
        "cellBars": 1,
        "basis": "peaks+state",
        "lanes": [
            {"i": 0, "r": "vocals", "src": "A",
             "c": "0099" + "." * 12, "density": "0088" + "." * 12},
            {"i": 1, "r": "drums", "src": "A",
             "c": "9999" + "." * 12, "density": "8888" + "." * 12, "m": 1},
        ],
        "phrases": [{"l": 0, "from": 2, "to": 5, "t": "harbour lights"}],
        "gaps": [[0, 8, 12]],
        "notes": ["NO_PEAKS@lane3"],
        "reduced": [],
    }
    score.update(overrides)
    return score


class Daemon:
    """A scripted Ollama /api/chat that records every request body."""

    def __init__(self, *answers: dict):
        self.answers = list(answers)
        self.requests: list[dict] = []

    def __call__(self, request, timeout=None):
        self.requests.append(json.loads(request.data.decode()))
        answer = self.answers.pop(0) if self.answers else {"content": "Done."}
        return io.BytesIO(json.dumps({"message": answer}).encode())

    @property
    def sent(self) -> str:
        return json.dumps([body.get("messages") for body in self.requests],
                          ensure_ascii=False)


def _answer(reply: str = "ok") -> dict:
    return {"content": json.dumps({"asks": [], "action": "answer", "reply": reply})}


@pytest.fixture(autouse=True)
def no_demucs(monkeypatch):
    # Constructing and closing the service must never reach a Demucs model.
    monkeypatch.setattr("twobecomeone.separator.demucs_available", lambda: False)


@pytest.fixture
def service(tmp_path):
    from twobecomeone.studio import StudioService

    opened = StudioService(tmp_path / "data")
    try:
        yield opened
    finally:
        opened.close()


@pytest.fixture
def client(tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient
    from twobecomeone.webapp import create_app

    application = create_app(tmp_path / "web-data")
    with TestClient(application, base_url="http://127.0.0.1") as opened:
        yield opened


# ---------------------------------------------------------------------------
# sanitize
# ---------------------------------------------------------------------------

def test_phrase_text_is_kept_only_when_words_are_allowed():
    score = _score()
    without = producer_score.sanitize(score, allow_words=False)
    with_words = producer_score.sanitize(score, allow_words=True)

    assert without is not None and with_words is not None
    assert without["phrases"] == [{"l": 0, "from": 2, "to": 5}], "timing only"
    assert with_words["phrases"] == [{"l": 0, "from": 2, "to": 5, "t": "harbour lights"}]
    # The input is never handed on and never mutated: the text is still there.
    assert without is not score and without["lanes"][0] is not score["lanes"][0]
    assert score["phrases"][0]["t"] == "harbour lights"
    assert "harbour lights" not in json.dumps(without)


def test_unknown_keys_and_smuggled_urls_or_paths_are_dropped():
    score = _score()
    score["evil"] = "http://example.test/drop-me"
    score["lanes"][0]["bufferReference"] = "/home/richardn/secret.wav"
    score["phrases"][0]["t"] = "see http://example.test/x"
    score["phrases"].append({"l": 1, "from": 6, "to": 7, "t": "C:\\private\\a.wav"})
    score["phrases"].append({"l": 1, "from": 8, "to": 9, "t": "ok then"})
    score["notes"] = ["NO_PEAKS@lane3", "http://example.test/note"]
    score["gaps"] = [[0, 8, 12], [9, 1, 2, 3]]

    out = producer_score.sanitize(score, allow_words=True)

    assert out is not None
    assert "evil" not in out
    assert "bufferReference" not in out["lanes"][0]
    # A URL or a path in phrase text leaves the timing and loses the text.
    assert [phrase.get("t") for phrase in out["phrases"]] == [None, None, "ok then"]
    assert out["notes"] == ["NO_PEAKS@lane3"], "a note that is not a code is dropped"
    assert out["gaps"] == [[0, 8, 12]]
    dumped = json.dumps(out)
    for smuggled in ("http", "www.", "/home", "private", "C:"):
        assert smuggled not in dumped


def test_a_malformed_envelope_or_cell_string_returns_none():
    for broken in (
        _score(v="sm2"),
        _score(bars="16"),
        _score(bars=0),
        _score(cellBars=0),
        _score(bpb=None),
        _score(mode=None),
        _score(basis="peaks/state"),
        _score(lanes=[]),
        _score(lanes=[{"i": 8, "r": "vocals", "c": "", "density": ""}]),
        _score(lanes=[{"i": 0, "r": "Vocals", "c": "", "density": ""}]),
        _score(lanes=[{"i": 0, "r": "vocals", "c": "00x9", "density": "0000"}]),
        _score(lanes=[{"i": 0, "r": "vocals", "c": "0000", "density": "00 0"}]),
        _score(lanes=[{"i": 0, "r": "vocals", "c": "9" * 1025, "density": ""}]),
        _score(lanes=[{"i": 0, "r": "vocals", "c": "", "density": "", "m": True}]),
        _score(phrases={}),
        _score(notes="NO_PEAKS"),
    ):
        assert producer_score.sanitize(broken, allow_words=True) is None, broken

    for not_a_score in (None, [], "sm1", {"v": "sm1"}):
        assert producer_score.sanitize(not_a_score, allow_words=True) is None


# ---------------------------------------------------------------------------
# privacy end to end
# ---------------------------------------------------------------------------

def test_a_cloud_model_gets_the_timing_and_never_the_phrase_text():
    daemon = Daemon(_answer())
    out = producer_brain.converse(
        "where is there room", {"groups": {}, "lanes": []}, {},
        opener=daemon, env=dict(CLOUD_ENV), score=_score(),
    )

    sent = daemon.sent
    assert "SCORE (" in sent, "the timing block still reaches the model"
    assert "lane A1 vocals: level 0099" in sent
    assert "harbour lights" not in sent, "phrase text is recording-derived"
    assert "harbour lights" not in json.dumps(out)
    assert out["scoreUsed"] == {
        "bars": 16, "cellBars": 1, "reduced": [], "words": False,
        "wordsReason": "setting-off",
    }


def test_an_oversized_score_is_refused_with_413_and_no_model_is_chosen(client, monkeypatch):
    def must_not_resolve(*args, **kwargs):
        pytest.fail("no model may be chosen for an oversized score")

    monkeypatch.setattr(producer_brain, "resolve_model", must_not_resolve)
    big = _score()
    big["padding"] = "x" * producer_score.MAX_BYTES

    for route in ("/api/producer/converse", "/api/producer/agent"):
        res = client.post(route, json={"message": "hi", "project": {}, "score": big})
        assert res.status_code == 413, (route, res.text)
        assert res.json()["error"]["code"] == "SCORE_TOO_LARGE"

    # One byte over the limit is refused; a payload inside it is not sized out.
    assert producer_score.compact_bytes(_score()) < producer_score.MAX_BYTES
    producer_score.enforce_size(_score())
    # A payload that cannot be measured is not "too large": a bad score must
    # never fail the turn, so only size is refused here.
    assert producer_score.compact_bytes({"t": "\ud800"}) > 0
    producer_score.enforce_size({"t": "\ud800"})


# ---------------------------------------------------------------------------
# render
# ---------------------------------------------------------------------------

def test_render_is_a_compact_one_based_score_block():
    clean = producer_score.sanitize(_score(), allow_words=False)
    text = producer_score.render(clean)

    assert text.startswith(
        "SCORE (estimated from peaks; bars 1..16; cell = 1 bar(s); "
        "digits 0-9 level / density, . = no clip):"
    )
    assert "lane A1 vocals: level 0099" in text
    assert "lane A2 drums: level 9999" in text
    assert "[muted]" in text, "a not-heard lane is marked, not hidden"
    assert "A1 bars 3-5" in text, "the payload's bar 2 is bar 3 for a person"
    assert "free space (vocal lanes): A1 bars 9-12" in text
    assert "notes: NO_PEAKS@lane3" in text
    assert "harbour lights" not in text
    # Words, when the rule allows them, are quoted beside the timing.
    with_words = producer_score.render(producer_score.sanitize(_score(), allow_words=True))
    assert 'A1 bars 3-5 "harbour lights"' in with_words


def test_render_stays_a_summary_for_a_long_song():
    lanes = [{"i": index, "r": ("vocals", "drums", "bass", "other")[index % 4],
              "src": "A" if index < 4 else "B",
              "c": "0123456789" * 51 + "01", "density": "9876543210" * 51 + "98"}
             for index in range(8)]
    score = _score(bars=512, lanes=lanes,
                   phrases=[{"l": index % 8, "from": index, "to": index + 2}
                            for index in range(64)],
                   gaps=[[index % 8, index, index + 3] for index in range(24)])
    text = producer_score.render(producer_score.sanitize(score, allow_words=False))

    assert len(text) <= producer_score.RENDER_LIMIT
    assert "read_score gives a range" in text, "a cut is named, never silent"
    assert "(48 more phrases are not listed)" in text


# ---------------------------------------------------------------------------
# the read_score tool
# ---------------------------------------------------------------------------

def test_read_score_clamps_to_32_bars(service):
    long_score = _score(bars=64)
    clean = producer_score.sanitize(long_score, allow_words=False)

    window = producer_score.window(clean, 1, 64)
    assert (window["fromBar"], window["toBar"]) == (1, 32)
    assert window["phrases"][0] == {"lane": "A1", "fromBar": 3, "toBar": 5}
    assert window["gaps"] == [{"lane": "A1", "fromBar": 9, "toBar": 12}]
    assert {lane["lane"] for lane in window["lanes"]} == {"A1", "A2"}

    loop = producer_agent._Loop(
        service=service, project={"bpm": 120, "lanes": []},
        cfg=producer_brain.config(AGENT_ENV), env=None, opener=None,
    )
    loop.score = clean
    payload = json.loads(loop.call("read_score", {"from_bar": 1, "to_bar": 64}))
    assert payload["toBar"] == 32 and payload["fromBar"] == 1
    assert payload["lanes"][0]["level"].startswith("0099")
    assert payload["notes"] == ["NO_PEAKS@lane3"]


def test_read_score_says_there_is_no_score(service):
    loop = producer_agent._Loop(
        service=service, project={"bpm": 120, "lanes": []},
        cfg=producer_brain.config(AGENT_ENV), env=None, opener=None,
    )
    payload = json.loads(loop.call("read_score", {"from_bar": 1, "to_bar": 4}))
    assert "no score" in payload["error"]
    assert "read_score" in [step["tool"] for step in loop.steps]


# ---------------------------------------------------------------------------
# the responses
# ---------------------------------------------------------------------------

def test_converse_context_and_score_used_show_what_the_model_got():
    daemon = Daemon(_answer())
    out = producer_brain.converse(
        "where is there room", {"groups": {}, "lanes": []}, {},
        opener=daemon, env={}, score=_score(),
    )

    assert "SCORE (" in out["context"]
    assert out["context"] in daemon.requests[0]["messages"][-1]["content"]
    assert out["scoreUsed"] == {
        "bars": 16, "cellBars": 1, "reduced": [], "words": False,
        "wordsReason": "setting-off",
    }

    # A malformed score never fails the turn: it is simply not described.
    broken = Daemon(_answer())
    out = producer_brain.converse(
        "where is there room", {"groups": {}, "lanes": []}, {},
        opener=broken, env={}, score=_score(bars="sixteen"),
    )
    assert "SCORE (" not in out["context"]
    assert out["scoreUsed"] is None
    assert out["intent"]["action"] == "answer"


def test_the_agent_offers_read_score_and_reports_its_score(service):
    daemon = Daemon(
        {"tool_calls": [{"function": {"name": "read_score",
                                      "arguments": {"from_bar": 1, "to_bar": 16}}}]},
        {"content": "Bars 3 to 5 have the vocal."},
    )
    out = producer_agent.run(
        "what is happening in the first bars", {"bpm": 120, "groups": {}, "lanes": []},
        [], service=service, opener=daemon, env=dict(AGENT_ENV), score=_score(),
    )

    offered = [item["function"]["name"] for item in daemon.requests[0]["tools"]]
    assert "read_score" in offered
    assert "SCORE (" in out["context"]
    assert out["context"] in daemon.requests[0]["messages"][-1]["content"]
    assert out["scoreUsed"] == {
        "bars": 16, "cellBars": 1, "reduced": [], "words": False,
        "wordsReason": "setting-off",
    }
    assert out["steps"][0]["tool"] == "read_score" and out["steps"][0]["ok"] is True
    assert "harbour lights" not in daemon.sent, "the tool route never sends words"


def test_the_agent_without_a_score_sends_no_score_block_and_offers_no_tool(service):
    daemon = Daemon({"content": "Nothing to change."})
    out = producer_agent.run(
        "hello", {"bpm": 120, "groups": {}, "lanes": []}, [],
        service=service, opener=daemon, env=dict(AGENT_ENV),
    )

    assert "SCORE (" not in out["context"]
    assert out["scoreUsed"] is None
    offered = [item["function"]["name"] for item in daemon.requests[0]["tools"]]
    assert "read_score" not in offered


@pytest.mark.parametrize("field,value", [
    ("mode", "harbour lights"), ("res", "harbour"), ("basis", "harbour lights"),
])
def test_free_text_header_fields_cannot_carry_words(field, value):
    # Opus review: a pattern field is a channel words could ride in; these are closed sets.
    assert producer_score.sanitize(_score(**{field: value}), allow_words=False) is None


def test_an_unknown_reduction_step_is_dropped():
    clean = producer_score.sanitize(_score(reduced=["cells-2-bar", "harbour-lights"]), allow_words=False)
    assert clean["reduced"] == ["cells-2-bar"]


def test_a_lane_with_no_stem_role_keeps_the_score():
    # A clip placed from a non-stem asset has role null; the whole score must not be lost.
    lanes = _score()["lanes"] + [{"i": 2, "r": None, "src": "B", "c": "0" * 16, "density": "0" * 16}]
    clean = producer_score.sanitize(_score(lanes=lanes), allow_words=False)
    assert clean is not None and clean["lanes"][2]["r"] is None
    assert "lane " in producer_score.render(clean) and "unknown" in producer_score.render(clean)
    assert producer_score.sanitize(_score(lanes=[{**lanes[0], "r": "Harbour Lights"}]), allow_words=False) is None


def test_astra_advice_has_timing_without_lyrics_or_history(client, monkeypatch):
    from twobecomeone import producer_astra

    prompts = []

    def decide(prompt, schema):
        prompts.append(prompt)
        return json.dumps(dict(advice="Leave a gap.", secondOpinion=False))

    monkeypatch.setattr(producer_astra, "decide", decide)
    body = dict(direction="Which bar?", brief="Build tension", score=_score(), astra=True)
    route = "/api/producer/advice"
    assert client.post(route, json=dict(body, history=[])).status_code == 422
    assert not prompts
    response = client.post(route, json=body)
    assert response.status_code == 200
    assert response.json()["scoreUsed"]["words"] is False
    assert "Build tension" in prompts[0] and "harbour lights" not in prompts[0]
    monkeypatch.setattr(producer_astra, "decide", lambda *_: '{"advice":"ok","secondOpinion":true,"edit":1}')
    assert client.post(route, json=body).status_code == 422
    client.app.state.bind_host = "0.0.0.0"
    assert "loopback" in client.post(route, json=body).text
