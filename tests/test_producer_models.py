"""The Selector's model list, deny list and per-model resolution.

A scripted daemon answers ``/api/tags`` and ``/api/show``: nothing here opens
a socket, runs a model or reads an API key. The HTTP tests monkeypatch the
two functions the routes call, so they check the wiring and the status
mapping only; the listing logic is measured directly.
"""

from __future__ import annotations

import io
import json
import time
import urllib.error
import urllib.request

import pytest

from twobecomeone import producer_agent, producer_brain
from twobecomeone.producer_brain import ProducerUnavailable

URL = "http://127.0.0.1:11434"
URL2 = "http://127.0.0.1:11435"


class _Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeDaemon:
    """One daemon URL: ``GET /api/tags``, then ``POST /api/show`` per model."""

    def __init__(self, models, caps=None, show_errors=None, tags_error=None):
        self.models = list(models)
        self.caps = caps or {}
        self.show_errors = show_errors or {}
        self.tags_error = tags_error
        self.requests: list[tuple[str, str]] = []
        self.bodies: list[dict] = []

    def __call__(self, request, timeout=None):
        self.requests.append((request.get_method(), request.full_url))
        if request.full_url.endswith("/api/tags"):
            if self.tags_error is not None:
                raise self.tags_error
            return _Response(json.dumps({"models": [{"name": n} for n in self.models]}).encode())
        if request.full_url.endswith("/api/show"):
            body = json.loads(request.data.decode("utf-8"))
            self.bodies.append(body)
            name = body["model"]
            if name in self.show_errors:
                raise self.show_errors[name]
            return _Response(json.dumps({"capabilities": list(self.caps.get(name, []))}).encode())
        raise AssertionError(f"unexpected daemon URL {request.full_url}")

    @property
    def shows(self):
        return [url for _method, url in self.requests if url.endswith("/api/show")]


def _http_error(url: str, code: int, reason: str, payload: dict | None = None):
    return urllib.error.HTTPError(
        url, code, reason, {}, io.BytesIO(json.dumps(payload or {}).encode()),
    )


def _env(url: str = URL, model: str | None = None, **extra: str) -> dict:
    env = {"TWOBECOMEONE_PRODUCER_URL": url}
    if model is not None:
        env["TWOBECOMEONE_PRODUCER_MODEL"] = model
    env.update(extra)
    return env


def _by_name(out: dict) -> dict:
    return {item["name"]: item for item in out["models"]}


@pytest.fixture(autouse=True)
def clear_model_cache():
    # The module-level cache is inspectable on purpose; clearing it keeps one
    # test's scripted list out of the next one.
    cache = getattr(producer_brain, "_MODELS_CACHE", None)
    if cache is not None:
        cache.clear()
    yield
    if cache is not None:
        cache.clear()


CAPPED = {
    "gpt-oss:20b-cloud": ["completion", "tools", "thinking"],
    "qwen2.5:3b-instruct": ["completion", "tools"],
    "thinking-only:1b": ["completion", "tools", "thinking"],
    "embeddinggemma-2:270m": ["embedding"],
    "mistral-large-3:675b-cloud": ["completion", "tools", "thinking"],
}


def _daemon():
    return FakeDaemon(list(CAPPED), caps=CAPPED)


# ------------------------------------------------------------------ list_models

def test_list_models_reports_capabilities_and_reasons():
    daemon = _daemon()
    out = producer_brain.list_models(env=_env(model="gpt-oss:20b-cloud"), opener=daemon)
    assert out["default"] == "gpt-oss:20b-cloud"
    assert [item["name"] for item in out["models"]] == list(CAPPED)
    assert all(
        set(item) == {"name", "cloud", "tools", "thinking", "usable", "reason", "tested"}
        for item in out["models"]
    ), out
    by = _by_name(out)
    gpt = by["gpt-oss:20b-cloud"]
    assert (gpt["cloud"], gpt["tools"], gpt["thinking"], gpt["usable"], gpt["reason"], gpt["tested"]) == (
        True, True, ["low", "medium", "high"], True, None, True,
    )
    qwen = by["qwen2.5:3b-instruct"]
    assert (qwen["cloud"], qwen["tools"], qwen["thinking"], qwen["usable"], qwen["tested"]) == (
        False, True, [], True, False,
    )
    embed = by["embeddinggemma-2:270m"]
    assert embed["usable"] is False and embed["reason"] == "cannot call tools"
    assert embed["tools"] is False and embed["thinking"] == []
    denied = by["mistral-large-3:675b-cloud"]
    assert denied["usable"] is False and "not allowed in this Studio" in denied["reason"]
    assert denied["tools"] is True
    # Every model was described, once, and the body named it.
    assert len(daemon.shows) == len(CAPPED)
    assert {body["model"] for body in daemon.bodies} == set(CAPPED)


def test_a_plain_thinking_model_offers_on_only():
    daemon = FakeDaemon(["thinking-only:1b"], caps=CAPPED)
    out = producer_brain.list_models(env=_env(model="thinking-only:1b"), opener=daemon)
    assert _by_name(out)["thinking-only:1b"]["thinking"] == ["on"]


def test_a_mistral_large_model_is_off_by_default_and_the_owner_may_lift_it():
    daemon = FakeDaemon(["mistral-large:123b-cloud"], caps={"mistral-large:123b-cloud": ["completion", "tools"]})
    default = _by_name(producer_brain.list_models(
        env=_env(url=URL, model="mistral-large:123b-cloud"), opener=daemon,
    ))["mistral-large:123b-cloud"]
    assert default["usable"] is False
    assert "off by default" in default["reason"]
    lifted = _by_name(producer_brain.list_models(
        env=_env(url=URL2, model="mistral-large:123b-cloud",
                 TWOBECOMEONE_PRODUCER_ALLOW_MISTRAL="1"),
        opener=daemon,
    ))["mistral-large:123b-cloud"]
    assert lifted["usable"] is True and lifted["reason"] is None


def test_the_exact_675b_model_is_never_lifted():
    daemon = _daemon()
    out = producer_brain.list_models(
        env=_env(model="mistral-large-3:675b-cloud", TWOBECOMEONE_PRODUCER_ALLOW_MISTRAL="1"),
        opener=daemon,
    )
    denied = _by_name(out)["mistral-large-3:675b-cloud"]
    assert denied["usable"] is False
    assert "not allowed in this Studio" in denied["reason"]


def test_the_list_is_cached_for_sixty_seconds_per_url():
    clock = [100.0]
    daemon = FakeDaemon(["a:1"], caps={"a:1": ["completion", "tools"]})
    first = producer_brain.list_models(env=_env(), opener=daemon, now=lambda: clock[0])
    calls = len(daemon.requests)
    assert calls == 2  # tags plus one show

    clock[0] = 159.9
    again = producer_brain.list_models(env=_env(), opener=daemon, now=lambda: clock[0])
    assert len(daemon.requests) == calls, "a cached list makes no request"
    assert again == first

    # The cached value is a copy: a caller cannot poison it.
    again["models"].append({"name": "made-up:1"})
    still = producer_brain.list_models(env=_env(), opener=daemon, now=lambda: clock[0])
    assert [item["name"] for item in still["models"]] == ["a:1"]

    clock[0] = 160.1
    refreshed = producer_brain.list_models(env=_env(), opener=daemon, now=lambda: clock[0])
    assert len(daemon.requests) == calls * 2, "after 60 s the list is read again"
    assert refreshed["models"] == first["models"]


def test_the_cache_is_per_daemon_url():
    daemon = FakeDaemon(["a:1"], caps={"a:1": ["completion", "tools"]})
    producer_brain.list_models(env=_env(url=URL), opener=daemon)
    producer_brain.list_models(env=_env(url=URL2), opener=daemon)
    assert len(daemon.requests) == 4


def test_a_daemon_that_does_not_answer_is_reported_never_guessed():
    daemon = FakeDaemon([], tags_error=ConnectionRefusedError("nothing there"))
    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.list_models(env=_env(), opener=daemon)
    assert caught.value.code == "PRODUCER_MODEL_UNAVAILABLE"
    assert URL in str(caught.value)

    http = FakeDaemon([], tags_error=_http_error(f"{URL}/api/tags", 500, "gone",
                                                 {"error": "the daemon is out of memory"}))
    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.list_models(env=_env(), opener=http)
    assert "out of memory" in str(caught.value)

    def junk(request, timeout=None):
        return _Response(b"this is not json")

    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.list_models(env=_env(), opener=junk)
    assert "not JSON" in str(caught.value)

    def wrong_shape(request, timeout=None):
        return _Response(b'{"models": "not-a-list"}')

    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.list_models(env=_env(), opener=wrong_shape)
    assert "not a list" in str(caught.value)


def test_one_show_failure_marks_only_that_model():
    daemon = FakeDaemon(
        ["good:1", "broken:2", "also-good:3"],
        caps={name: ["completion", "tools"] for name in ("good:1", "broken:2", "also-good:3")},
        show_errors={"broken:2": _http_error(f"{URL}/api/show", 500, "boom",
                                             {"error": "model not found"})},
    )
    out = producer_brain.list_models(env=_env(model="good:1"), opener=daemon)
    by = _by_name(out)
    assert by["good:1"]["usable"] is True and by["also-good:3"]["usable"] is True
    broken = by["broken:2"]
    assert broken["usable"] is False
    assert "model not found" in broken["reason"]
    assert broken["tools"] is False and broken["thinking"] == []
    assert broken["tested"] is False


def test_a_show_failure_never_puts_a_path_in_the_model_list():
    """The reason is a public sentence; a path stays in the server log."""
    daemon = FakeDaemon(
        ["broken:2", "retired:3"],
        caps={},
        show_errors={
            "broken:2": _http_error(
                f"{URL}/api/show", 500, "boom",
                {"error": "open /home/richardn/.ollama/models/blobs/sha256-abc: no such file"},
            ),
            "retired:3": _http_error(
                f"{URL}/api/show", 404, "missing",
                {"error": "model 'retired:3' not found, try pulling it first"},
            ),
        },
    )
    out = producer_brain.list_models(env=_env(model="broken:2"), opener=daemon)
    by = _by_name(out)
    assert by["broken:2"]["usable"] is False
    assert by["broken:2"]["reason"] == "the model daemon could not describe this model"
    assert "/home" not in json.dumps(out)
    # A plain message with no path stays readable.
    assert by["retired:3"]["reason"] == (
        "the model daemon could not describe this model: "
        "model 'retired:3' not found, try pulling it first"
    )



def test_a_non_loopback_daemon_is_refused_before_any_request():
    def must_not_run(*args, **kwargs):
        pytest.fail("no request may be sent to a non-loopback daemon")

    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.list_models(
            env=_env(url="https://example.com", model="qwen2.5:3b-instruct"),
            opener=must_not_run,
        )
    assert caught.value.code == "PRODUCER_MODEL_UNAVAILABLE"
    assert "loopback" in str(caught.value)


# ---------------------------------------------------------------- resolve_model

def test_resolve_model_uses_the_configured_default_without_a_name():
    cfg = producer_brain.resolve_model(None, "off", env=_env(model="qwen2.5:3b-instruct"), opener=_daemon())
    assert cfg["provider"] == "ollama"
    assert cfg["model"] == "qwen2.5:3b-instruct"
    assert cfg["url"] == URL and cfg["urlAllowed"] is True
    assert cfg["local"] is True
    assert cfg["heardWords"] is False
    assert cfg["agent"] is True
    assert cfg["think"] is None and cfg["thinkLabel"] == "off"
    assert cfg["timeout"] == 120.0
    blank = producer_brain.resolve_model("", "off", env=_env(model="qwen2.5:3b-instruct"), opener=_daemon())
    assert blank["model"] == "qwen2.5:3b-instruct"


def test_resolve_model_refuses_a_name_that_cannot_work():
    daemon = _daemon()
    for name, needle in (
        ("embeddinggemma-2:270m", "cannot call tools"),
        ("not-installed:1b", "not registered"),
        ("mistral-large-3:675b-cloud", "not allowed in this Studio"),
    ):
        with pytest.raises(ProducerUnavailable) as caught:
            producer_brain.resolve_model(name, "off", env=_env(model="qwen2.5:3b-instruct"), opener=daemon)
        assert caught.value.code == "PRODUCER_MODEL_REFUSED", name
        assert needle in str(caught.value), name


def test_resolve_model_refuses_a_level_the_model_does_not_take():
    daemon = _daemon()
    env = _env(model="qwen2.5:3b-instruct")
    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.resolve_model("qwen2.5:3b-instruct", "high", env=env, opener=daemon)
    assert caught.value.code == "PRODUCER_THINK_REFUSED"
    assert "none" in str(caught.value)

    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.resolve_model("gpt-oss:20b-cloud", "on", env=env, opener=daemon)
    assert caught.value.code == "PRODUCER_THINK_REFUSED"
    assert "low, medium, high" in str(caught.value)

    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.resolve_model("qwen2.5:3b-instruct", "loud", env=env, opener=daemon)
    assert caught.value.code == "PRODUCER_THINK_REFUSED"
    assert "off, on, low, medium, high" in str(caught.value)


def test_resolve_model_maps_the_choice_and_its_timeout():
    daemon = _daemon()
    env = _env(model="qwen2.5:3b-instruct")
    level = producer_brain.resolve_model("gpt-oss:20b-cloud", "medium", env=env, opener=daemon)
    assert level["think"] == "medium" and level["thinkLabel"] == "medium"
    assert level["timeout"] == 240.0
    on = producer_brain.resolve_model("thinking-only:1b", "on", env=env, opener=daemon)
    assert on["think"] is True and on["thinkLabel"] == "on"
    assert on["timeout"] == 240.0
    off = producer_brain.resolve_model("gpt-oss:20b-cloud", "off", env=env, opener=daemon)
    assert off["think"] is None and off["thinkLabel"] == "off"
    assert off["timeout"] == 120.0


def test_a_cloud_model_never_gets_heard_words():
    daemon = _daemon()
    cloud = producer_brain.resolve_model(
        "gpt-oss:20b-cloud", "off",
        env=_env(model="qwen2.5:3b-instruct", TWOBECOMEONE_PRODUCER_HEARD_WORDS="1"),
        opener=daemon,
    )
    assert cloud["local"] is False and cloud["heardWords"] is False
    local = producer_brain.resolve_model(
        "qwen2.5:3b-instruct", "off",
        env=_env(model="gpt-oss:20b-cloud", TWOBECOMEONE_PRODUCER_HEARD_WORDS="1"),
        opener=daemon,
    )
    assert local["local"] is True and local["heardWords"] is True


def test_resolve_model_can_turn_the_agent_off():
    cfg = producer_brain.resolve_model(
        "qwen2.5:3b-instruct", "off",
        env=_env(model="qwen2.5:3b-instruct", TWOBECOMEONE_PRODUCER_AGENT="0"),
        opener=_daemon(),
    )
    assert cfg["agent"] is False


def _must_not_call_daemon(*_args, **_kwargs):
    pytest.fail("a denied model must never reach the daemon")


def test_the_deny_list_holds_for_the_configured_default_too():
    """The default is the effective model when no name was chosen."""
    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.resolve_model(
            None, "off", env=_env(model="mistral-large-3:675b-cloud"),
            opener=_must_not_call_daemon,
        )
    assert caught.value.code == "PRODUCER_MODEL_REFUSED"
    assert "not allowed in this Studio" in str(caught.value)

    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.resolve_model(
            None, "off", env=_env(model="mistral-large:123b-cloud"),
            opener=_must_not_call_daemon,
        )
    assert caught.value.code == "PRODUCER_MODEL_REFUSED"
    assert "off by default" in str(caught.value)

    lifted = producer_brain.resolve_model(
        None, "off",
        env=_env(model="mistral-large:123b-cloud",
                 TWOBECOMEONE_PRODUCER_ALLOW_MISTRAL="1"),
        opener=_must_not_call_daemon,
    )
    assert lifted["model"] == "mistral-large:123b-cloud"


def test_every_model_route_checks_the_deny_list_on_the_effective_model():
    env = _env(model="mistral-large-3:675b-cloud")
    for route in (
        lambda: producer_brain.converse("hello", {"lanes": []}, {}, env=env,
                                        opener=_must_not_call_daemon),
        lambda: producer_brain.classify_creative("surprise me", env=env,
                                                 opener=_must_not_call_daemon),
    ):
        with pytest.raises(ProducerUnavailable) as caught:
            route()
        assert caught.value.code == "PRODUCER_MODEL_REFUSED"
        assert "not allowed in this Studio" in str(caught.value)

    # Creative does not bypass the family rule for a local-looking name.
    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.classify_creative(
            "surprise me", env=_env(model="mistral-large:123b"),
            opener=_must_not_call_daemon,
        )
    assert caught.value.code == "PRODUCER_MODEL_REFUSED"
    assert "off by default" in str(caught.value)


def test_an_unnamed_request_with_thinking_on_checks_the_defaults_entry():
    """The default is not exempt from being unable to call tools."""
    caps = {"notools:1b": ["completion", "thinking"]}
    daemon = FakeDaemon(["notools:1b"], caps=caps)
    with pytest.raises(ProducerUnavailable) as caught:
        producer_brain.resolve_model(
            None, "on", env=_env(model="notools:1b"), opener=daemon,
        )
    assert caught.value.code == "PRODUCER_MODEL_REFUSED"
    assert "cannot call tools" in str(caught.value)


def test_off_reports_whether_the_models_thinking_capability_is_known():
    daemon = _daemon()
    env = _env(model="qwen2.5:3b-instruct")
    capable = producer_brain.resolve_model("gpt-oss:20b-cloud", "off", env=env, opener=daemon)
    assert capable["think"] is None and capable["thinkCapable"] is True
    plain = producer_brain.resolve_model("qwen2.5:3b-instruct", "off", env=env, opener=daemon)
    assert plain["think"] is None and plain["thinkCapable"] is False

    producer_brain._MODELS_CACHE.clear()
    unknown = producer_brain.resolve_model(
        None, "off", env=_env(model="qwen2.5:3b-instruct"),
        opener=_must_not_call_daemon,
    )
    assert unknown["think"] is None and unknown["thinkCapable"] is False


def test_the_unnamed_default_reads_a_fresh_cached_capability_without_a_request():
    """Item 4: no listing on the turn, but a fresh cache still makes Off explicit."""
    producer_brain._MODELS_CACHE.clear()
    stale = time.monotonic() - (producer_brain.MODELS_CACHE_SECONDS + 1.0)
    entry = {
        "name": "thinking-only:1b", "cloud": False, "tools": True,
        "thinking": ["on"], "usable": True, "reason": None, "tested": True,
    }
    producer_brain._MODELS_CACHE[URL] = (
        time.monotonic(), {"default": "thinking-only:1b", "models": [entry]},
    )
    cfg = producer_brain.resolve_model(
        None, "off", env=_env(model="thinking-only:1b"),
        opener=_must_not_call_daemon,
    )
    assert cfg["think"] is None and cfg["thinkCapable"] is True

    # A stale entry is ignored: the plain turn still reads no listing and sends
    # no think field.
    producer_brain._MODELS_CACHE[URL] = (
        stale, {"default": "thinking-only:1b", "models": [entry]},
    )
    cfg = producer_brain.resolve_model(
        None, "off", env=_env(model="thinking-only:1b"),
        opener=_must_not_call_daemon,
    )
    assert cfg["think"] is None and cfg["thinkCapable"] is False



# --------------------------------------------------------------------- routes

@pytest.fixture()
def client(tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    # Constructing the service (and closing it) must not reach a Demucs model.
    monkeypatch.setattr("twobecomeone.separator.demucs_available", lambda: False)
    from fastapi.testclient import TestClient
    from twobecomeone.webapp import create_app

    application = create_app(tmp_path / "web-data")
    with TestClient(application, base_url="http://127.0.0.1") as opened:
        yield opened


def test_the_models_route_returns_the_list(client, monkeypatch):
    expected = {"default": "m:1", "models": [
        {"name": "m:1", "cloud": False, "tools": True, "thinking": [],
         "usable": True, "reason": None, "tested": True},
    ]}
    monkeypatch.setattr(producer_brain, "list_models", lambda: expected)
    res = client.get("/api/producer/models")
    assert res.status_code == 200
    assert res.json() == expected


def test_the_models_route_reports_the_daemons_reason(client, monkeypatch):
    def down():
        raise ProducerUnavailable("no model daemon answered at http://127.0.0.1:9")

    monkeypatch.setattr(producer_brain, "list_models", down)
    res = client.get("/api/producer/models")
    assert res.status_code == 503
    error = res.json()["error"]
    assert error["code"] == "PRODUCER_MODEL_UNAVAILABLE"
    assert "no model daemon answered" in error["message"]


def _recorder(seen: dict):
    def fake_run(message, project, history, *, service, model=None, think="off", score=None,
                 privacy=None):
        seen.update(message=message, project=project, history=history,
                    service=service, model=model, think=think, score=score)
        return {"reply": "ok", "steps": [], "actions": [], "notes": [], "refused": [],
                "model": {"name": model}}
    return fake_run


def test_the_agent_route_passes_the_model_thinking_and_history(client, monkeypatch):
    seen: dict = {}
    monkeypatch.setattr(producer_agent, "run", _recorder(seen))
    score = {"v": "sm1", "bars": 4, "cellBars": 1, "lanes": []}
    body = {
        "message": "mute B drums",
        "project": {"lanes": []},
        "history": [{"role": "musician", "text": "an earlier request"}],
        "model": "gpt-oss:20b-cloud",
        "think": "high",
        "score": score,
    }
    res = client.post("/api/producer/agent", json=body)
    assert res.status_code == 200, res.text
    assert seen["message"] == "mute B drums"
    assert seen["history"] == [{"role": "musician", "text": "an earlier request"}]
    assert seen["model"] == "gpt-oss:20b-cloud"
    assert seen["think"] == "high"
    assert seen["score"] == score, "the optional Living Score reaches the Selector"
    assert seen["service"] is not None


def test_the_agent_route_defaults_to_off_and_the_configured_model(client, monkeypatch):
    seen: dict = {}
    monkeypatch.setattr(producer_agent, "run", _recorder(seen))
    res = client.post("/api/producer/agent", json={"message": "hi", "project": {}})
    assert res.status_code == 200, res.text
    assert seen["model"] is None
    assert seen["think"] == "off"
    assert seen["history"] == []


def test_the_agent_route_maps_refusals_to_400(client, monkeypatch):
    for code, message in (
        ("PRODUCER_MODEL_REFUSED", "that model is not allowed in this Studio"),
        ("PRODUCER_THINK_REFUSED", "that model does not take that thinking level"),
    ):
        def refuse(*args, _code=code, _message=message, **kwargs):
            raise ProducerUnavailable(_message, code=_code)

        monkeypatch.setattr(producer_agent, "run", refuse)
        res = client.post("/api/producer/agent", json={
            "message": "hi", "project": {}, "model": "gpt-oss:20b-cloud", "think": "on",
        })
        assert res.status_code == 400, res.text
        error = res.json()["error"]
        assert error["code"] == code
        assert error["message"] == message


def test_history_is_validated_on_the_agent_route(client, monkeypatch):
    monkeypatch.setattr(producer_agent, "run", _recorder({}))
    good = {"role": "musician", "text": "x" * 600}
    assert client.post("/api/producer/agent", json={
        "message": "hi", "project": {}, "history": [good] * 16,
    }).status_code == 200

    for history in (
        [{"role": "narrator", "text": "x"}],
        [{"role": "musician", "text": "x", "extra": 1}],
        [{"role": "musician"}],
        [{"role": "musician", "text": "x" * 601}],
        [good] * 17,
    ):
        res = client.post("/api/producer/agent", json={
            "message": "hi", "project": {}, "history": history,
        })
        assert res.status_code == 422, (history, res.text)


def test_the_listening_room_route_still_accepts_its_history(client, monkeypatch):
    seen: dict = {}

    def fake_converse(message, project, analyses, history=None, *, model=None, think="off",
                       score=None, privacy=None):
        seen.update(message=message, history=history, model=model, think=think)
        return {"intent": {"action": "answer", "reply": "OK."}}

    monkeypatch.setattr(producer_brain, "converse", fake_converse)
    res = client.post("/api/producer/converse", json={
        "message": "half a beat earlier",
        "project": {"groups": {}, "lanes": []},
        "history": [{"role": "musician", "text": "an earlier request"}],
    })
    assert res.status_code == 200, res.text
    assert seen["history"] == [{"role": "musician", "text": "an earlier request"}]


def test_the_converse_route_passes_the_chosen_model_and_think(client, monkeypatch):
    seen: dict = {}

    def fake_converse(message, project, analyses, history=None, *, model=None, think="off",
                       score=None, privacy=None):
        seen.update(message=message, model=model, think=think)
        return {"intent": {"action": "answer", "reply": "OK."}}

    monkeypatch.setattr(producer_brain, "converse", fake_converse)
    res = client.post("/api/producer/converse", json={
        "message": "half a beat earlier",
        "project": {"groups": {}, "lanes": []},
        "model": "gpt-oss:20b-cloud",
        "think": "high",
    })
    assert res.status_code == 200, res.text
    assert seen["model"] == "gpt-oss:20b-cloud"
    assert seen["think"] == "high"


def test_the_converse_route_maps_model_and_think_refusals_to_400(client, monkeypatch):
    for code, message in (
        ("PRODUCER_MODEL_REFUSED", "that model is not allowed in this Studio"),
        ("PRODUCER_THINK_REFUSED", "that model does not take that thinking level"),
    ):
        def refuse(*args, _code=code, _message=message, **kwargs):
            raise ProducerUnavailable(_message, code=_code)

        monkeypatch.setattr(producer_brain, "converse", refuse)
        res = client.post("/api/producer/converse", json={
            "message": "hi", "project": {},
            "model": "gpt-oss:20b-cloud", "think": "on",
        })
        assert res.status_code == 400, res.text
        error = res.json()["error"]
        assert error["code"] == code
        assert error["message"] == message


def test_converse_uses_the_resolved_model_and_think_and_drops_producer_history(monkeypatch):
    seen: dict = {}

    def resolve(model, think, *, env=None, opener=None):
        return {
            "provider": "ollama", "model": model or "qwen2.5:3b-instruct",
            "url": URL, "urlAllowed": True, "local": False, "heardWords": False,
            "agent": True, "think": "high" if think == "high" else None,
            "thinkLabel": think, "thinkCapable": True,
            "timeout": 240.0 if think != "off" else 120.0,
        }

    monkeypatch.setattr(producer_brain, "resolve_model", resolve, raising=False)

    def opener(req, timeout=None):
        seen.update(json.loads(req.data.decode()))
        return _Response(json.dumps({
            "message": {"content": json.dumps(
                {"asks": [], "reply": "ok", "action": "answer"}
            )},
        }).encode())

    producer_brain.converse(
        "hi", {"lanes": []}, {},
        history=[{"role": "musician", "text": "my own words"},
                 {"role": "producer", "text": "PRODUCER FREE TEXT"}],
        opener=opener, env=_env(), model="gpt-oss:20b-cloud", think="high",
    )
    assert seen["model"] == "gpt-oss:20b-cloud"
    assert seen["think"] == "high"
    sent = json.dumps(seen)
    assert "my own words" in sent
    assert "PRODUCER FREE TEXT" not in sent


def test_a_chat_failure_keeps_daemon_paths_out_of_the_response_and_status(client, monkeypatch):
    """Item 5: /api/chat detail may name a path; it stays in the server log."""
    leak = "/synthetic/private/model.bin"
    monkeypatch.setenv("TWOBECOMEONE_PRODUCER_MODEL", "qwen2.5:3b-instruct")
    monkeypatch.delenv("TWOBECOMEONE_PRODUCER_AGENT", raising=False)
    monkeypatch.delenv("TWOBECOMEONE_PRODUCER_HEARD_WORDS", raising=False)
    producer_brain._MODELS_CACHE.clear()
    monkeypatch.setattr(producer_brain, "_LAST_CALL", {})

    def fake_urlopen(req, timeout=None):
        if req.full_url.endswith("/api/tags"):
            return _Response(json.dumps(
                {"models": [{"name": "qwen2.5:3b-instruct"}]}
            ).encode())
        raise urllib.error.HTTPError(
            req.full_url, 500, "boom", {},
            io.BytesIO(json.dumps({"error": f"open {leak}: no such file"}).encode()),
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    res = client.post("/api/producer/converse", json={
        "message": "hi", "project": {"groups": {}, "lanes": []},
    })
    assert res.status_code == 503, res.text
    assert leak not in res.text and "model.bin" not in res.text
    assert "the model daemon returned an error" in res.json()["error"]["message"]

    status = client.get("/api/producer/model")
    assert status.status_code == 200
    assert leak not in status.text and "model.bin" not in status.text
    assert "last call failed" in status.json()["note"]


def test_the_default_model_with_thinking_off_reads_no_listing():
    """A plain turn must not depend on /api/tags (Opus, merge review)."""
    from twobecomeone import producer_brain

    producer_brain._MODELS_CACHE.clear()

    def refuse(*_args, **_kwargs):
        raise AssertionError("no daemon call is needed for the default model")

    cfg = producer_brain.resolve_model(
        None, "off",
        env={"TWOBECOMEONE_PRODUCER_MODEL": "deepseek-v4.1-flash:1017-cloud"},
        opener=refuse,
    )
    assert cfg["model"] == "deepseek-v4.1-flash:1017-cloud"
    assert cfg["think"] is None and cfg["timeout"] == 120.0
    assert cfg["heardWords"] is False


def test_status_reports_the_owners_agent_switch():
    """The chat tells the owner's off switch apart from a non-tools default (Opus, fix round 1)."""
    from twobecomeone import producer_brain

    def down(*_a, **_k):
        raise OSError("no daemon")

    off = producer_brain.status(opener=down, env={"TWOBECOMEONE_PRODUCER_AGENT": "0"})
    assert off["agentOff"] is True
    on = producer_brain.status(opener=down, env={})
    assert on["agentOff"] is False


def test_selected_model_recovers_from_cached_show_timeout():
    name = "deepseek-v4.1-flash:1214-cloud"
    env = _env(model=name)
    daemon = FakeDaemon([name, "other"], caps={name: ["tools", "thinking"]},
                        show_errors={name: TimeoutError()})
    assert not _by_name(producer_brain.list_models(env=env, opener=daemon))[name]["usable"]
    daemon.show_errors.clear()
    resolved = producer_brain.resolve_model(None, "on", env=env, opener=daemon)
    assert resolved["model"] == name and resolved["think"] is True
    assert _by_name(producer_brain.list_models(env=env, opener=daemon))[name]["usable"]
    assert daemon.bodies == [{"model": name}, {"model": "other"}, {"model": name}]
