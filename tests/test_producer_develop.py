import json

import pytest

from twobecomeone import producer_agent, producer_brain
from twobecomeone.webapp import VariationPlan


def test_pickup_before_the_return():
    project = dict(beatsPerBar=4, lanes=[
        dict(clips=[dict(startBar=39, endBar=41)]),
        dict(clips=[dict(startBar=40.84, endBar=49)]),
        dict(clips=[dict(startBar=41, endBar=57)]),
        dict(mute=True, clips=[dict(startBar=40, endBar=50)]),
    ])
    note = producer_agent._moment_context("develop 40 · 4 · 480", project)
    assert "['A2', 'A1']" in note and 'A3 in 0.500 beats' in note and 'A4' not in note


def test_single_model_decision_and_validation(monkeypatch):
    plan = dict(anchor=159.5, bpm=123, bpb=4, slots=[
        dict(start=64, beats=8, choices=[dict(start=80, beats=7, phrases=1, pitch=0, gain=1)])])
    slot = plan["slots"][0]
    slot["density"] = dict(early=None, late=9)
    slot["choices"][0]["density"] = dict(early=4.5, late=0)
    VariationPlan.model_validate(plan)
    for invalid in [dict(early=10, late=0), dict(early=0, late=0, words="private")]:
        with pytest.raises(ValueError):
            VariationPlan.model_validate(dict(plan, slots=[dict(slot, density=invalid)]))
    with pytest.raises(ValueError):
        VariationPlan.model_validate(dict(plan, lyrics="private"))
    calls = []
    fill = dict(slot=0, choice=0, db=-4)

    def reply(opener, url, body, timeout):
        calls.append(body)
        return {"message": {"content": json.dumps({"fills": [fill]})}}

    monkeypatch.setattr(producer_brain, "_post", reply)
    assert producer_brain.develop("sparse", plan, env={})["fills"] == [fill]
    assert len(calls) == 1
    producer_brain.develop("cold", plan, env={"TWOBECOMEONE_PRODUCER_MODEL": "deepseek-v4.1-flash:1214-cloud"})
    assert calls[-1]["think"] is False
    fill["delay"] = 0.5
    assert producer_brain.develop("late", plan, env={})["fills"] == [fill]
    plan["slots"][0]["beats"] = 7
    with pytest.raises(producer_brain.ProducerUnavailable):
        producer_brain.develop("overflow", plan, env={})
    fill["delay"] = 0
    fill["choice"] = 9
    with pytest.raises(producer_brain.ProducerUnavailable):
        producer_brain.develop("sparse", plan, env={})


def test_astra_must_use_the_same_numeric_choices(monkeypatch):
    from twobecomeone import producer_astra

    plan = dict(anchor=0, bpm=120, bpb=4, slots=[
        dict(start=8, beats=4, choices=[dict(start=0, beats=4, phrases=1, pitch=0, gain=0)])])
    fill = dict(slot=0, choice=0, delay=0, db=-3)

    def decide(prompt, schema):
        assert "tension" in prompt
        return json.dumps({"fills": [fill]})

    monkeypatch.setattr(producer_astra, "decide", decide)
    assert producer_brain.develop("go", plan, astra=True, brief="tension")["fills"] == [fill]
    fill["delay"] = 1
    with pytest.raises(producer_brain.ProducerUnavailable):
        producer_brain.develop("go", plan, astra=True, brief="tension")
