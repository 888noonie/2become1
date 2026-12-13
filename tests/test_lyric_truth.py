"""One lyric truth: the Producer reads the words the Lyric Lens already has.

The analysis pipeline and the Lens used to read two transcripts. These tests
pin the merge: ``stem_lyrics.stored_words`` is read-only, ``listening.for_track``
puts the Lens words on the copy it returns (the listening cache keeps its own
words), and a Lens edit is seen on the next read without recomputing.

No audio is analysed: a small stub stands in for ``listening.analyse``, and the
Lens transcription is exercised through the real local path with a fake word
list, so nothing is downloaded.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from twobecomeone import listening, stem_lyrics
from twobecomeone.studio import StudioService

from test_stem_names import _ingest, _quad, _stage_all, _wav

# What the listening analysis heard, and two different Lens truths.
LISTENING_WORDS = [
    {"w": "machine", "start": 0.1, "end": 0.4, "p": 0.7},
    {"w": "guess", "start": 0.5, "end": 0.9, "p": 0.6},
]
OWNER_WORDS = [
    {"w": "paper", "start": 0.1, "end": 0.4, "p": 0.9},
    {"w": "lanterns", "start": 0.5, "end": 0.9, "p": 0.8},
]
LENS_WORDS = [
    {"w": "glass", "start": 0.1, "end": 0.4, "p": 0.9},
    {"w": "harbour", "start": 0.5, "end": 0.9, "p": 0.8},
]


@pytest.fixture
def env(tmp_path):
    """A real Library track with a real imported vocal stem."""
    service = StudioService(tmp_path / "data")
    try:
        track = _ingest(service, _wav(tmp_path / "mix.wav", freq=200.0))
        result = service.import_stem_set(
            track["id"], _stage_all(service, _quad(tmp_path / "stems"))
        )
        yield service, track, result["stem_set_id"]
    finally:
        service.close()


def _stub_analyse(words=LISTENING_WORDS):
    """The document ``listening.analyse`` would have stored, without audio work."""

    def fake(track, mix_path, vocals_path, *, whisper=None):
        spans = [(0.0, 0.5), (0.5, 1.0)]
        sections = []
        for k, (start, end) in enumerate(spans):
            sections.append({
                "id": f"s{k + 1}", "index": k, "letter": "A" if k else "B",
                "startBar": k + 1, "bars": 1,
                "startSec": start, "endSec": end,
                "energyDb": -20.0, "vocalPresence": 0.8,
                "lyrics": listening._lyric_summary(listening._words_between(words, start, end)),
            })
        return {
            "version": listening.ANALYSIS_VERSION,
            "bpm": 120.0, "beatsPerBar": 4, "barSec": 2.0,
            "firstBarSec": 0.0, "durationSec": 1.0, "bars": 1,
            "sections": sections,
            "words": [dict(w) for w in words],
            "lyrics": {"available": len(words) >= 6, "note": "stub", "instrumental": False},
            "method": {},
            "descriptors": {},
        }

    return fake


def _analyse(service, track, monkeypatch):
    monkeypatch.setattr(listening, "analyse", _stub_analyse())
    # One environment for the whole read: the analysis and the Lens see the
    # same model (``analyse`` is stubbed, so nothing transcribes).
    return listening.for_track(service, track["id"], compute=True, env=dict(os.environ))


def _model(tmp_path, monkeypatch, calls, words=LENS_WORDS):
    folder = tmp_path / "whisper"
    folder.mkdir(exist_ok=True)
    (folder / "model.bin").write_bytes(b"x")
    monkeypatch.setenv(listening.WHISPER_ENV, str(folder))

    def fake(audio, spans, model):
        calls.append((len(audio), spans, model))
        return [dict(w) for w in words]

    monkeypatch.setattr(listening, "transcribe_spans", fake)
    return folder


class _NoTranscriptionLock:
    """Stands in for ``_TRANSCRIBE``: a read must never enter it."""

    def __enter__(self):
        raise AssertionError("stored_words must not take the transcription lock")

    def __exit__(self, *exc):
        return False


def _refuse_transcription(monkeypatch):
    def boom(*_args, **_kwargs):
        raise AssertionError("stored_words must not transcribe")

    monkeypatch.setattr(listening, "transcribe_spans", boom)
    monkeypatch.setattr(stem_lyrics, "_TRANSCRIBE", _NoTranscriptionLock())


# ---------------------------------------------------------------- the merge

def test_owner_override_is_one_truth_for_the_producer(env, monkeypatch):
    service, track, set_id = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)
    stem_lyrics.put_lyrics(service, set_id, OWNER_WORDS)

    a = _analyse(service, track, monkeypatch)

    assert [w["w"] for w in a["words"]] == ["paper", "lanterns"]
    assert a["wordsSource"] == "lens-owner"
    # Each section's summary is re-derived from the same words.
    assert [s["lyrics"]["text"] for s in a["sections"]] == ["paper", "lanterns"]
    hits = listening.find_lyric(a, "paper lanterns")
    assert hits and hits[0]["score"] == pytest.approx(1.0)
    # "paper lanterns" exists only in the owner's words.
    assert listening.find_lyric({"words": LISTENING_WORDS}, "paper lanterns") == []


def test_a_cached_lens_transcription_is_used(env, monkeypatch, tmp_path):
    service, track, set_id = env
    calls = []
    _model(tmp_path, monkeypatch, calls)
    stem_lyrics.compute_lyrics(service, set_id)
    assert calls, "the Lens really transcribed once"

    a = _analyse(service, track, monkeypatch)

    assert [w["w"] for w in a["words"]] == ["glass", "harbour"]
    assert a["wordsSource"] == "lens-computed"
    assert [s["lyrics"]["text"] for s in a["sections"]] == ["glass", "harbour"]


def test_without_lens_words_the_listening_transcript_stands(env, monkeypatch):
    service, track, _set_id = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)

    a = _analyse(service, track, monkeypatch)

    assert [w["w"] for w in a["words"]] == ["machine", "guess"]
    assert a["wordsSource"] == "listening"
    assert [s["lyrics"]["text"] for s in a["sections"]] == ["machine", "guess"]


def test_an_override_saved_after_the_analysis_is_seen_without_recomputing(env, monkeypatch):
    service, track, set_id = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)
    first = _analyse(service, track, monkeypatch)
    assert first["wordsSource"] == "listening"

    stem_lyrics.put_lyrics(service, set_id, OWNER_WORDS)

    def boom(*_args, **_kwargs):
        raise AssertionError("the analysis must not be recomputed")

    monkeypatch.setattr(listening, "analyse", boom)
    again = listening.for_track(service, track["id"], compute=True, env={})

    assert again["wordsSource"] == "lens-owner"
    assert [w["w"] for w in again["words"]] == ["paper", "lanterns"]
    # The listening cache file was not rewritten with Lens words.
    docs = [json.loads(p.read_text("utf-8")) for p in Path(service.data_dir).glob("listening/*.json")]
    assert docs, "the analysis was cached"
    for doc in docs:
        assert "wordsSource" not in doc
        assert "paper" not in " ".join(w["w"] for w in doc["words"])


# ---------------------------------------------------------------- the accessor

def test_stored_words_returns_the_owner_override_without_a_model_or_transcription(env, monkeypatch):
    service, _track, set_id = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)
    stem_lyrics.put_lyrics(service, set_id, OWNER_WORDS)
    _refuse_transcription(monkeypatch)

    words, source = stem_lyrics.stored_words(service, set_id)

    assert source == "owner"
    assert [w["w"] for w in words] == ["paper", "lanterns"]


def test_stored_words_reads_the_computed_cache_without_transcribing(env, monkeypatch, tmp_path):
    service, _track, set_id = env
    calls = []
    _model(tmp_path, monkeypatch, calls)
    stem_lyrics.compute_lyrics(service, set_id)
    _refuse_transcription(monkeypatch)

    words, source = stem_lyrics.stored_words(service, set_id)

    assert source == "computed"
    assert [w["w"] for w in words] == ["glass", "harbour"]


def test_stored_words_has_nothing_when_the_lens_is_empty(env, monkeypatch):
    service, _track, set_id = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)
    _refuse_transcription(monkeypatch)

    assert stem_lyrics.stored_words(service, set_id) is None


def test_lens_words_make_lyrics_available_to_the_producer(env, monkeypatch):
    """The Producer gates heard words on lyrics.available; it follows the Lens."""
    service, track, set_id = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)
    six = [{"w": f"word{i}", "start": i * 0.1, "end": i * 0.1 + 0.05, "p": 1.0} for i in range(6)]
    stem_lyrics.put_lyrics(service, set_id, six)

    a = _analyse(service, track, monkeypatch)

    assert a["wordsSource"] == "lens-owner"
    assert a["lyrics"]["available"] is True


@pytest.mark.parametrize("count", [1, 3, 5])
def test_a_short_owner_phrase_is_available_and_searchable(env, monkeypatch, count):
    """Owner words are certain at any length; the six-word floor is for machines."""
    service, track, set_id = env
    monkeypatch.delenv(listening.WHISPER_ENV, raising=False)
    text = ["i", "love", "you", "so", "much"][:count]
    words = [{"w": w, "start": i * 0.2, "end": i * 0.2 + 0.15, "p": 1.0} for i, w in enumerate(text)]
    stem_lyrics.put_lyrics(service, set_id, words)

    a = _analyse(service, track, monkeypatch)

    assert a["wordsSource"] == "lens-owner"
    assert a["lyrics"]["available"] is True
    hits = listening.find_lyric(a, " ".join(text))
    assert hits and hits[0]["certain"]


def test_a_short_machine_transcript_keeps_the_six_word_floor(env, monkeypatch, tmp_path):
    service, track, set_id = env
    three = [{"w": w, "start": i * 0.2, "end": i * 0.2 + 0.15, "p": 0.9} for i, w in enumerate(["a", "b", "c"])]
    _model(tmp_path, monkeypatch, [], words=three)
    stem_lyrics.compute_lyrics(service, set_id)

    a = _analyse(service, track, monkeypatch)

    assert a["wordsSource"] == "lens-computed"
    assert a["lyrics"]["available"] is False


def test_a_short_machine_lens_never_loses_words_the_listening_run_had(env, monkeypatch, tmp_path):
    """QA: 8 heard words, then a 3-word Lens transcript must not hide the line."""
    service, track, set_id = env
    eight = [{"w": w, "start": i * 0.1, "end": i * 0.1 + 0.08, "p": 0.9}
             for i, w in enumerate("down by the water we were young then".split())]
    _model(tmp_path, monkeypatch, [], words=eight[5:])
    stem_lyrics.compute_lyrics(service, set_id)
    monkeypatch.setattr(listening, "analyse", _stub_analyse(words=eight))

    a = listening.for_track(service, track["id"], compute=True, env=dict(os.environ))

    assert a["wordsSource"] == "listening"
    assert a["lyrics"]["available"] is True
    assert listening.find_lyric(a, "down by the water")


def test_one_read_uses_one_environment(env, monkeypatch, tmp_path):
    """QA L1: env={} means no model, so a computed Lens cache is not consulted."""
    service, track, set_id = env
    _model(tmp_path, monkeypatch, [])
    stem_lyrics.compute_lyrics(service, set_id)
    monkeypatch.setattr(listening, "analyse", _stub_analyse())

    a = listening.for_track(service, track["id"], compute=True, env={})

    assert a["wordsSource"] == "listening"
