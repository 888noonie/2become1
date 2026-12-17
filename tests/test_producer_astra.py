import json
from pathlib import Path
import subprocess

import pytest

from twobecomeone import producer_astra, producer_brain


def test_cli_boundary_and_timeout_recovery(monkeypatch):
    monkeypatch.setenv("OLLAMA_API_KEY", "never-forward")
    prompt = "A literal question with $variables and | punctuation"
    calls = []

    def run(args, **kwargs):
        folder = Path(kwargs["cwd"])
        calls.append(folder)
        assert folder != Path.cwd()
        assert "OLLAMA_API_KEY" not in kwargs["env"]
        assert not kwargs.get("shell")
        assert prompt in kwargs["input"] and prompt not in " ".join(args)
        assert "--ignore-user-config" in args and "--ephemeral" in args
        assert args[args.index("--sandbox") + 1] == "read-only"
        for feature in ("shell_tool", "unified_exec", "apps", "hooks"):
            assert args[args.index(feature) - 1] == "--disable"
        assert json.loads((folder / "schema.json").read_text()) == {"type": "object"}
        if len(calls) == 1:
            raise subprocess.TimeoutExpired(args, kwargs["timeout"])
        (folder / "answer.json").write_text("{}")

    monkeypatch.setattr(producer_astra.subprocess, "run", run)
    with pytest.raises(producer_brain.ProducerUnavailable):
        producer_astra.decide(prompt, {"type": "object"})
    assert producer_astra.decide(prompt, {"type": "object"}) == "{}"
    assert all(not path.exists() for path in calls)


def test_junior_advice_requires_explicit_second_opinion(monkeypatch):
    monkeypatch.delenv("TWOBECOMEONE_PRODUCER_MODEL", raising=False)
    reply = {"advice": "Leave a gap."}

    def post(opener, url, payload, timeout):
        assert "secondOpinion" in payload["messages"][0]["content"]
        return {"message": {"content": json.dumps(reply)}}

    monkeypatch.setattr(producer_brain, "_post", post)
    with pytest.raises(producer_brain.ProducerUnavailable):
        producer_brain.advice("Any ideas?", "No score available.")
    reply["secondOpinion"] = True
    assert producer_brain.advice("Any ideas?", "No score available.")["secondOpinion"] is True
