"""Key/tempo compatibility maths and stem-aware Library filters.

The pure tests pin ``matching.py`` (parsing, Camelot wheel, relations,
shifts, tempo families, score weights). The HTTP tests pin the new query
parameters on ``/api/tracks`` and ``/api/crate`` plus ``/api/match`` and
``/api/tracks/{id}/compat/{other}`` against the real ASGI app.

Stem sets are inserted the same way ``tests/test_crate.py`` does: a completed
row plus real WAV files beneath ``stems/``. A role filter must never accept an
ffmpeg center/sides set as vocals.
"""

from __future__ import annotations

import json
import math
import struct
import uuid
import wave
from pathlib import Path

import pytest

from twobecomeone import assembler, matching, media
from twobecomeone.studio import StudioService

QUAD = ("vocals", "drums", "bass", "other")


# ---------------------------------------------------------------------------
# helpers (mirrors tests/test_crate.py)
# ---------------------------------------------------------------------------

def synth_track(path: Path, *, bpm: float, root: float, duration: float = 3.0) -> Path:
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


def _ingest(
    service: StudioService,
    path: Path,
    *,
    metadata: dict | None = None,
) -> dict:
    with path.open("rb") as handle:
        return service.ingest(
            handle, path.name, source_kind="local",
            source_ref=str(path.resolve()), metadata=metadata,
        )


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


def _add_stem_set(
    service: StudioService, track: dict, method: str, names
) -> str:
    stem_set_id = uuid.uuid4().hex
    base = service.stem_dir / stem_set_id
    base.mkdir(parents=True, exist_ok=True)
    paths = {}
    for name in names:
        _write_stem(base / f"{name}.wav")
        paths[name] = f"stems/{stem_set_id}/{name}.wav"
    model = {
        "demucs": "htdemucs@4.1.0",
        "ffmpeg": "center-side-v1",
        "imported": "owner-supplied",
    }.get(method, method)
    device = {"demucs": "cuda", "ffmpeg": "cpu", "imported": "user"}.get(method)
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


# ---------------------------------------------------------------------------
# pure matching
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("A minor", ("A", "minor")),
        ("A min", ("A", "minor")),
        ("Am", ("A", "minor")),
        ("AM", ("A", "major")),
        ("F# major", ("F#", "major")),
        ("Gb", ("F#", "major")),
        ("Gb major", ("F#", "major")),
        ("D\u266d minor", ("C#", "minor")),
        ("8A", ("A", "minor")),
        ("12b", ("E", "major")),
    ],
)
def test_parse_key_variants(text, expected):
    assert matching.parse_key(text) == expected


def test_parse_key_rejects_nonsense():
    for text in ("", "H major", "13A", "0B", "A dorian", "not a key"):
        with pytest.raises(ValueError):
            matching.parse_key(text)


def test_camelot_wheel_covers_every_code():
    for number in range(1, 13):
        for letter in ("A", "B"):
            code = f"{number}{letter}"
            assert matching.camelot(*matching.parse_key(code)) == code
    assert matching.camelot("C", "major") == "8B"
    assert matching.camelot("A", "minor") == "8A"
    assert matching.camelot("F#", "major") == "2B"


@pytest.mark.parametrize(
    ("key_a", "key_b", "relation"),
    [
        ("A minor", "A minor", "same"),
        ("A minor", "C major", "relative"),
        ("A minor", "E minor", "adjacent"),
        ("A minor", "B minor", "compatible-shift"),
        ("A minor", "D# minor", "clash"),
    ],
)
def test_key_relations(key_a, key_b, relation):
    assert matching.key_relation(key_a, key_b) == relation


def test_shift_matches_assembler_for_normal_keys():
    for key_a, key_b in (
        ("A minor", "E minor"),
        ("C major", "G major"),
        ("F# minor", "A major"),
    ):
        assert matching.shift_to_match(key_a, key_b) == assembler.semitones_to_match(
            key_a, key_b
        )
    # Relative pairs need no transposition.
    assert matching.shift_to_match("A minor", "C major") == 0
    # Parallel major/minor cannot be made identical without changing mode, so
    # the smallest shift lands on the relative key instead.
    assert matching.shift_to_match("C major", "C minor") == -3


def test_shift_is_signed_and_bounded():
    for key_a, key_b in (
        ("A minor", "E minor"), ("A minor", "B minor"), ("C major", "F# major"),
        ("G minor", "C# minor"),
    ):
        shift = matching.shift_to_match(key_a, key_b)
        assert -6 <= shift <= 6


def test_keys_match_exact_and_compatible():
    assert matching.keys_match("A minor", "A minor", "exact")
    assert not matching.keys_match("A minor", "C major", "exact")
    assert matching.keys_match("A minor", "C major", "compatible")
    assert matching.keys_match("A minor", "E minor", "compatible")
    assert not matching.keys_match("A minor", "F# major", "compatible")


@pytest.mark.parametrize(
    ("bpm_a", "bpm_b", "family", "stretch"),
    [
        (128.0, 128.0, 1.0, 0.0),
        (128.0, 64.0, 2.0, 0.0),
        (128.0, 256.0, 0.5, 0.0),
        (128.0, 124.0, 1.0, pytest.approx(3.226, abs=0.001)),
    ],
)
def test_tempo_ratio_picks_least_stretch(bpm_a, bpm_b, family, stretch):
    got_family, got_stretch = matching.tempo_ratio(bpm_a, bpm_b)
    assert got_family == family
    assert got_stretch == stretch


def test_compatibility_rewards_better_tempo_and_key():
    target = {"bpm": 128.0, "key": {"tonic": "A", "mode": "minor", "confidence": 0.9}}
    same = matching.compatibility(
        target, {"bpm": 128.0, "key": {"tonic": "A", "mode": "minor", "confidence": 0.9}}
    )
    relative = matching.compatibility(
        target, {"bpm": 128.0, "key": {"tonic": "C", "mode": "major", "confidence": 0.9}}
    )
    stretched = matching.compatibility(
        target, {"bpm": 118.0, "key": {"tonic": "A", "mode": "minor", "confidence": 0.9}}
    )
    clash = matching.compatibility(
        target, {"bpm": 128.0, "key": {"tonic": "D#", "mode": "minor", "confidence": 0.9}}
    )
    assert same["score"] >= relative["score"] > stretched["score"] > clash["score"]
    assert "beat matched" not in " ".join(same["reasons"]).lower()
    assert any("tempo stretch needed" in reason for reason in stretched["reasons"])


def test_low_key_confidence_reduces_key_weight():
    target = {"bpm": 128.0, "key": {"tonic": "A", "mode": "minor", "confidence": 0.9}}
    confident_clash = matching.compatibility(
        target, {"bpm": 128.0, "key": {"tonic": "D#", "mode": "minor", "confidence": 0.9}}
    )
    unsure_clash = matching.compatibility(
        target, {"bpm": 128.0, "key": {"tonic": "D#", "mode": "minor", "confidence": 0.3}}
    )
    # With an exact tempo and a clashing key, trusting the key less raises the
    # score because tempo now carries more weight.
    assert unsure_clash["score"] > confident_clash["score"]
    assert any("low key confidence" in reason for reason in unsure_clash["reasons"])
    assert unsure_clash["key"]["confidence_a"] == 0.9
    assert unsure_clash["key"]["confidence_b"] == 0.3


def test_compatibility_reports_its_contract_fields():
    result = matching.compatibility(
        {"bpm": 128.0, "key": {"tonic": "A", "mode": "minor", "confidence": 0.8}},
        {"bpm": 64.0, "key": {"tonic": "C", "mode": "major", "confidence": 0.8}},
    )
    assert set(result) == {"score", "tempo", "key", "reasons"}
    assert set(result["tempo"]) == {"a", "b", "family", "stretch_pct"}
    assert set(result["key"]) == {
        "a", "b", "camelot_a", "camelot_b", "relation",
        "shift_semitones", "confidence_a", "confidence_b",
    }
    assert result["tempo"]["family"] == 2.0
    assert result["key"]["relation"] == "relative"


def test_tempo_reasons_name_both_bpms_and_the_family():
    """An exact half/double pair is not "same tempo"; neither claim beat matching."""
    key = {"tonic": "A", "mode": "minor", "confidence": 0.9}
    target = {"bpm": 128.0, "key": key}

    half = matching.compatibility(target, {"bpm": 64.0, "key": key})
    assert any(
        "half-time: 64.0 BPM against 128.0 BPM, no tempo stretch needed" == reason
        for reason in half["reasons"]
    ), half["reasons"]

    double = matching.compatibility(target, {"bpm": 256.0, "key": key})
    assert any(
        "double-time: 256.0 BPM against 128.0 BPM, no tempo stretch needed" == reason
        for reason in double["reasons"]
    ), double["reasons"]

    same = matching.compatibility(target, {"bpm": 128.0, "key": key})
    assert any(
        "same tempo: 128.0 BPM against 128.0 BPM, no tempo stretch needed" == reason
        for reason in same["reasons"]
    ), same["reasons"]

    # A small residual stretch still names both tempos and the family.
    residual = matching.compatibility(
        {"bpm": 137.6, "key": key}, {"bpm": 68.0, "key": key}
    )
    assert any(
        "half-time: 68.0 BPM against 137.6 BPM, +1.2% tempo stretch needed" == reason
        for reason in residual["reasons"]
    ), residual["reasons"]

    for result in (half, double, same, residual):
        assert "beat matched" not in " ".join(result["reasons"]).lower()


def test_a_one_times_match_with_a_stretch_is_a_tempo_family():
    """100 against 120 BPM is one tempo family, but it is not "same tempo"."""
    key = {"tonic": "A", "mode": "minor", "confidence": 0.9}
    stretched = matching.compatibility(
        {"bpm": 120.0, "key": key}, {"bpm": 100.0, "key": key}
    )
    assert any(
        "same tempo family: 100.0 BPM against 120.0 BPM, "
        "+20.0% tempo stretch needed" == reason
        for reason in stretched["reasons"]
    ), stretched["reasons"]
    assert not any(
        reason.startswith("same tempo:") for reason in stretched["reasons"]
    ), stretched["reasons"]

    exact = matching.compatibility(
        {"bpm": 120.0, "key": key}, {"bpm": 120.0, "key": key}
    )
    assert any(
        "same tempo: 120.0 BPM against 120.0 BPM, no tempo stretch needed" == reason
        for reason in exact["reasons"]
    ), exact["reasons"]


def test_near_equal_tempos_are_judged_by_the_displayed_bpm():
    """120.051 reads as 120.1 against 120.0, so it is a family, not "same"."""
    key = {"tonic": "A", "mode": "minor", "confidence": 0.9}

    near = matching.compatibility(
        {"bpm": 120.0, "key": key}, {"bpm": 120.051, "key": key}
    )
    assert any(
        "same tempo family: 120.1 BPM against 120.0 BPM, "
        "less than 0.1% tempo stretch needed" == reason
        for reason in near["reasons"]
    ), near["reasons"]
    assert not any(
        reason.startswith("same tempo:") for reason in near["reasons"]
    ), near["reasons"]

    # 120.04 and 120.0 both display as 120.0: equal at display precision.
    same = matching.compatibility(
        {"bpm": 120.0, "key": key}, {"bpm": 120.04, "key": key}
    )
    assert any(
        "same tempo: 120.0 BPM against 120.0 BPM, no tempo stretch needed" == reason
        for reason in same["reasons"]
    ), same["reasons"]


# ---------------------------------------------------------------------------
# media: genre/tags/categories survive sanitizing
# ---------------------------------------------------------------------------

def test_sanitize_metadata_keeps_genre_and_lists():
    clean = media.sanitize_metadata({
        "genre": " Synth   Wave ",
        "tags": ["a\x00b", "a b", "a\x00b", "", 7, "x" * 100],
        "categories": ["Music"],
    })
    assert clean["genre"] == "Synth Wave"
    assert clean["tags"][:2] == ["ab", "a b"]
    assert len(clean["tags"]) == 3
    assert len(clean["tags"][2]) == media.MAX_METADATA_LIST_ITEM_LEN
    assert clean["categories"] == ["Music"]
    assert isinstance(clean["tags"], list)


def test_sanitize_metadata_caps_and_coerces_lists():
    capped = media.sanitize_metadata({"tags": [f"t{index}" for index in range(40)]})
    assert len(capped["tags"]) == media.MAX_METADATA_LIST_ITEMS
    assert media.sanitize_metadata({"tags": 5})["tags"] == []
    assert media.sanitize_metadata({"categories": "Music"})["categories"] == ["Music"]
    assert json.loads(media.metadata_json({"tags": ["a"]}))["tags"] == ["a"]


# ---------------------------------------------------------------------------
# HTTP: filters, totals and matching
# ---------------------------------------------------------------------------

@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def app(tmp_path):
    pytest.importorskip("fastapi")
    from twobecomeone.webapp import create_app

    application = create_app(tmp_path / "web-data")
    try:
        yield application
    finally:
        application.state.studio.close()


def _build_library(service: StudioService) -> dict[str, str]:
    """Six tracks covering every filter path.

    alpha 128 A minor demucs quad, genre Techno
    beta   64 C major imported quad, genre House
    gamma 124 E minor ffmpeg center/sides, genre Ambient
    delta  90 F# major no stems
    epsilon 128 A minor partial demucs (vocals + drums only)
    zeta  256 G major no stems
    """
    specs = (
        ("alpha", 128.0, "A", "minor", 261.63, "Techno", ["peak time"]),
        ("beta", 64.0, "C", "major", 220.0, "House", ["deep"]),
        ("gamma", 124.0, "E", "minor", 196.0, "Ambient", []),
        ("delta", 90.0, "F#", "major", 174.61, None, []),
        ("epsilon", 128.0, "A", "minor", 293.66, None, []),
        ("zeta", 256.0, "G", "major", 329.63, None, []),
    )
    ids: dict[str, str] = {}
    tracks: dict[str, dict] = {}
    for name, bpm, tonic, mode, root, genre, tags in specs:
        metadata = None
        if genre or tags:
            metadata = {"genre": genre, "tags": tags} if genre else {"tags": tags}
        track = _ingest(
            service,
            synth_track(service.temp_dir / f"{name}.wav", bpm=bpm, root=root),
            metadata=metadata,
        )
        service.update_track(
            track["id"], display_name=name.title(),
            bpm=bpm, tonic=tonic, mode=mode,
        )
        ids[name] = track["id"]
        tracks[name] = track

    _add_stem_set(service, tracks["alpha"], "demucs", QUAD)
    _add_stem_set(service, tracks["beta"], "imported", QUAD)
    _add_stem_set(service, tracks["gamma"], "ffmpeg", ("center", "sides"))
    _add_stem_set(service, tracks["epsilon"], "demucs", ("vocals", "drums"))

    # Deterministic key confidence for score assertions.
    with service._connect() as conn:
        conn.execute("UPDATE tracks SET confidence = 0.9")
    return ids


def _ids(body: dict) -> set[str]:
    return {item["id"] for item in body["items"]}


@pytest.mark.anyio
async def test_library_filters_before_pagination(app):
    import httpx

    service = app.state.studio
    ids = _build_library(service)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
        # Default response shape is unchanged.
        default = (await client.get("/api/tracks")).json()
        assert set(default) == {"items", "total", "limit", "offset"}
        assert default["total"] == 6
        assert "match" not in default["items"][0]
        assert default["items"][0]["id"]

        crate_default = (await client.get("/api/crate")).json()
        assert crate_default["total"] == 6
        assert "match" not in crate_default["items"][0]

        # BPM range, half/double time, and the filtered total.
        ranged = (await client.get(
            "/api/tracks", params={"bpm_min": 120, "bpm_max": 130}
        )).json()
        assert ranged["total"] == 3
        assert _ids(ranged) == {ids["alpha"], ids["gamma"], ids["epsilon"]}

        family = (await client.get(
            "/api/tracks",
            params={"bpm_min": 120, "bpm_max": 130, "tempo_family": "true"},
        )).json()
        assert family["total"] == 5
        assert _ids(family) == {
            ids["alpha"], ids["beta"], ids["gamma"], ids["epsilon"], ids["zeta"],
        }

        paged = (await client.get(
            "/api/tracks",
            params={"bpm_min": 120, "bpm_max": 130, "limit": 1, "offset": 1},
        )).json()
        assert paged["total"] == 3
        assert len(paged["items"]) == 1

        # Key: exact and Camelot-compatible.
        exact = (await client.get("/api/tracks", params={"key": "A minor"})).json()
        assert exact["total"] == 2
        assert _ids(exact) == {ids["alpha"], ids["epsilon"]}

        compatible = (await client.get(
            "/api/tracks", params={"key": "A minor", "key_match": "compatible"}
        )).json()
        assert compatible["total"] == 4
        assert _ids(compatible) == {
            ids["alpha"], ids["beta"], ids["gamma"], ids["epsilon"],
        }

        # Role and stems: ffmpeg center/sides and a partial demucs set never
        # count as a complete vocal set.
        role = (await client.get("/api/tracks", params={"role": "vocals"})).json()
        assert role["total"] == 2
        assert _ids(role) == {ids["alpha"], ids["beta"]}

        demucs = (await client.get("/api/tracks", params={"stems": "demucs"})).json()
        assert demucs["total"] == 1
        assert _ids(demucs) == {ids["alpha"]}

        imported = (await client.get("/api/tracks", params={"stems": "imported"})).json()
        assert imported["total"] == 1
        assert _ids(imported) == {ids["beta"]}

        any_stems = (await client.get("/api/tracks", params={"stems": "any"})).json()
        assert any_stems["total"] == 2
        assert _ids(any_stems) == {ids["alpha"], ids["beta"]}

        demucs_vocals = (await client.get(
            "/api/tracks", params={"role": "vocals", "stems": "demucs"}
        )).json()
        assert _ids(demucs_vocals) == {ids["alpha"]}

        # Genre reads metadata written by the import path.
        assert _ids((await client.get(
            "/api/tracks", params={"genre": "techno"}
        )).json()) == {ids["alpha"]}
        assert _ids((await client.get(
            "/api/tracks", params={"genre": "PEAK"}
        )).json()) == {ids["alpha"]}
        assert _ids((await client.get(
            "/api/tracks", params={"genre": "house"}
        )).json()) == {ids["beta"]}
        assert _ids((await client.get(
            "/api/tracks", params={"genre": "ambient"}
        )).json()) == {ids["gamma"]}

        # The Crate shares the filter and the filtered total.
        crate = (await client.get(
            "/api/crate", params={"bpm_min": 120, "bpm_max": 130}
        )).json()
        assert crate["total"] == 3
        assert {item["track_id"] for item in crate["items"]} == {
            ids["alpha"], ids["gamma"], ids["epsilon"],
        }

        # Validation follows the Library's UserError style.
        bad_bpm = await client.get("/api/tracks", params={"bpm_min": 10})
        assert bad_bpm.status_code == 400
        assert bad_bpm.json()["error"]["code"] == "bad_request"
        assert "between 20 and 300" in bad_bpm.json()["error"]["message"]

        bad_key = await client.get("/api/tracks", params={"key": "H minor"})
        assert bad_key.status_code == 400
        assert "invalid key" in bad_key.json()["error"]["message"]


@pytest.mark.anyio
async def test_match_ranking_role_filter_and_compat_route(app):
    import httpx

    service = app.state.studio
    ids = _build_library(service)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
        body = (await client.get("/api/match", params={"track": ids["alpha"]})).json()
        assert set(body) == {"target", "items"}
        assert body["target"]["track_id"] == ids["alpha"]
        assert body["target"]["camelot"] == "8A"
        assert set(body["target"]) == {"track_id", "name", "bpm", "key", "camelot"}

        order = [item["track_id"] for item in body["items"]]
        assert order == [
            ids["epsilon"], ids["beta"], ids["gamma"], ids["zeta"], ids["delta"],
        ]
        for item in body["items"]:
            assert set(item) == {
                "track_id", "name", "bpm", "key", "compatibility", "stems",
            }
        by_id = {item["track_id"]: item for item in body["items"]}
        assert by_id[ids["beta"]]["compatibility"]["score"] == 0.9
        assert by_id[ids["beta"]]["compatibility"]["tempo"]["family"] == 2.0
        assert by_id[ids["beta"]]["compatibility"]["key"]["relation"] == "relative"
        assert by_id[ids["epsilon"]]["compatibility"]["score"] == 1.0
        assert by_id[ids["zeta"]]["compatibility"]["tempo"]["family"] == 0.5
        assert by_id[ids["delta"]]["compatibility"]["score"] == 0.075
        assert by_id[ids["delta"]]["compatibility"]["key"]["relation"] == "clash"
        assert "tempo stretch needed" in " ".join(
            by_id[ids["gamma"]]["compatibility"]["reasons"]
        )
        assert ids["alpha"] not in order
        assert set(by_id[ids["beta"]]["stems"]) == set(QUAD)

        # Half/double-time candidates can be excluded.
        no_family = (await client.get(
            "/api/match",
            params={"track": ids["alpha"], "tempo_family": "false"},
        )).json()
        assert ids["zeta"] not in [item["track_id"] for item in no_family["items"]]

        # A role filter only keeps complete demucs/imported four-role sets.
        role = (await client.get(
            "/api/match", params={"track": ids["alpha"], "role": "vocals"}
        )).json()
        assert [item["track_id"] for item in role["items"]] == [ids["beta"]]
        assert set(role["items"][0]["stems"]) == set(QUAD)

        assert (await client.get(
            "/api/match", params={"track": ids["alpha"], "limit": 2}
        )).json()["items"][-1]["track_id"] == ids["beta"]

        compat = (await client.get(
            f"/api/tracks/{ids['alpha']}/compat/{ids['beta']}"
        )).json()
        assert compat == by_id[ids["beta"]]["compatibility"]

        missing = await client.get("/api/match", params={"track": "nope"})
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "not_found"

        missing_other = await client.get(
            f"/api/tracks/{ids['alpha']}/compat/nope"
        )
        assert missing_other.status_code == 404


def test_equal_displayed_tempos_with_a_visible_stretch_are_a_tempo_family():
    from twobecomeone.producer_agent import _tempo_words

    a = {"bpm": 63.851, "tonic": "C", "mode": "major", "confidence": 0.9}
    b = {"bpm": 63.949, "tonic": "C", "mode": "major", "confidence": 0.9}
    reasons = matching.compatibility(a, b)["reasons"]
    tempo = next(r for r in reasons if "BPM against" in r)
    assert tempo.startswith("same tempo family"), tempo
    family, stretch = matching.tempo_ratio(63.851, 63.949)
    assert _tempo_words(family, stretch, 63.851, 63.949).startswith("same tempo family")
