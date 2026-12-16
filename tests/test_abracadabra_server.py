"""ABRACADABRA-0, the server half: source handles, passports and one composition.

The wire shapes are the shared fixture ``tests/fixtures/abracadabra-0/contract.json``.
The Library is real: a scratch Studio with WAV media and stem sets written the
way ``tests/test_producer_agent.py`` writes them. The analyses are small,
hand-written cache documents (the same document ``listening.analyse`` produces)
so no audio is ever analysed and no Demucs model is reached. The model is
scripted round by round, so the tool loop is tested without a network.

Everything here reads: no analysis is computed, no separation is started and
no job is created.
"""

from __future__ import annotations

import io
import json
import math
import struct
import uuid
import wave
from pathlib import Path

import pytest

from twobecomeone import listening, producer_agent
from twobecomeone.studio import StudioService

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "abracadabra-0" / "contract.json").read_text("utf-8")
)
AGENT_ENV = {"TWOBECOMEONE_PRODUCER_AGENT": "1"}
QUAD = ("vocals", "drums", "bass", "other")
BAR = 2.0
DURATION = 120.0


@pytest.fixture(autouse=True)
def no_demucs(monkeypatch):
    # Constructing or closing the service must never reach a Demucs model.
    monkeypatch.setattr("twobecomeone.separator.demucs_available", lambda: False)


# ---------------------------------------------------------------------------
# the scratch Library (mirrors tests/test_producer_agent.py, no Demucs)
# ---------------------------------------------------------------------------

def _write_audio(path: Path, *, freq: float, seconds: float = 5.0, sr: int = 22050) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    frames = bytearray()
    for index in range(int(sr * seconds)):
        value = int(0.35 * 32767 * math.sin(2 * math.pi * freq * index / sr))
        frames += struct.pack("<hh", value, value)
    with wave.open(str(path), "wb") as output:
        output.setnchannels(2)
        output.setsampwidth(2)
        output.setframerate(sr)
        output.writeframes(bytes(frames))
    return path


def _write_stem(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    frames = 2205
    data = bytearray()
    for index in range(frames):
        value = int(0.1 * 32767 * math.sin(2 * math.pi * 440 * index / 22050))
        data += struct.pack("<hh", value, value)
    with wave.open(str(path), "wb") as output:
        output.setnchannels(2)
        output.setsampwidth(2)
        output.setframerate(22050)
        output.writeframes(data)
    return path


def _track(service: StudioService, root: Path, name: str, *, bpm: float,
           tonic: str, mode: str, freq: float, entered: bool = False, seconds: float = 5.0) -> dict:
    source = _write_audio(root / f"{name.replace(' ', '-').lower()}.wav", freq=freq, seconds=seconds)
    with source.open("rb") as handle:
        track = service.ingest(handle, source.name, source_kind="local")
    with service._connect() as conn:
        conn.execute(
            "UPDATE tracks SET display_name = ?, bpm = ?, tonic = ?, mode = ?,"
            " bpm_override = ?, confidence = 0.9 WHERE id = ?",
            (name, bpm, tonic, mode, bpm if entered else None, track["id"]),
        )
    return service.get_track(track["id"])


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


def _section(sid: str, name: str, label: str, start: float, bars: int, *,
             confidence: float = 0.6, vocal: float = 0.5) -> dict:
    return {
        "id": sid, "index": int(sid[1:]) - 1, "letter": "A", "name": name,
        "startBar": int(round(start / BAR)) + 1, "bars": bars,
        "startSec": float(start), "endSec": float(start + bars * BAR),
        "energyDb": -12.0, "vocalPresence": vocal, "meanChroma": None,
        "lyrics": None, "label": label, "confidence": confidence,
        "evidence": ["written for the test"], "basis": "estimated",
    }


def _analysis_set(service: StudioService, track: dict) -> str | None:
    """The stem set ``listening.for_track`` reads for the analysis key.

    That key names the *vocals* variant's set (no vocals means no set in the
    key), exactly as ``listening._inputs`` chooses it.
    """
    for variant in service.list_stems(track["id"]).get("variants") or []:
        if isinstance(variant, dict) and variant.get("name") == "vocals":
            return variant.get("stem_set_id")
    return None


def _cache_analysis(service: StudioService, track: dict, stem_set_id: str, *,
                    sections: list[dict], words: list[dict] | None = None,
                    stem_set_id_override: str | None = None) -> str:
    """Write the document ``listening.analyse`` would have stored.

    Nothing is analysed: the Producer's passage tool only ever reads a cached
    document (``compute=False``), so this is the exact input it sees.
    """
    store = listening.ListeningStore(Path(service.data_dir) / "listening")
    row = service.get_track(track["id"])
    sha = service._track_content_hash(track["id"])
    owner = _analysis_set(service, track)
    key = store._key(sha, owner, row, None)
    document = {
        "version": listening.ANALYSIS_VERSION,
        "trackId": track["id"],
        "title": row["name"],
        "bpm": row["bpm"],
        "beatsPerBar": 4,
        "barSec": BAR,
        "firstBarSec": 0.0,
        "durationSec": DURATION,
        "bars": int(DURATION / BAR),
        "sections": [dict(section) for section in sections],
        "words": list(words or []),
        "lyrics": {
            "available": bool(words),
            "note": "written for the test",
            "instrumental": not bool(words),
        },
        "stemSetId": owner if stem_set_id_override is None else stem_set_id_override,
        "stemMethod": "demucs",
        "contentSha256": sha,
    }
    path = store.root / f"{key}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document), "utf-8")
    return key


def _paths_json(service: StudioService, stem_set_id: str) -> dict:
    with service._connect() as conn:
        row = conn.execute("SELECT paths_json FROM stem_sets WHERE id = ?",
                           (stem_set_id,)).fetchone()
    return json.loads(row["paths_json"])


def _set_paths_json(service: StudioService, stem_set_id: str, paths: dict) -> None:
    with service._connect() as conn:
        conn.execute("UPDATE stem_sets SET paths_json = ? WHERE id = ?",
                     (json.dumps(paths), stem_set_id))


@pytest.fixture(scope="module")
def library(tmp_path_factory):
    root = tmp_path_factory.mktemp("abracadabra")
    service = StudioService(root / "data")
    try:
        x = _track(service, root, "Recording X", bpm=120.0, tonic="A", mode="minor", freq=220.0)
        y = _track(service, root, "Recording Y", bpm=124.0, tonic="G", mode="major", freq=247.0)
        z = _track(service, root, "Recording Z", bpm=118.0, tonic="C", mode="major",
                   freq=262.0, entered=True)
        q = _track(service, root, "Recording Q", bpm=100.0, tonic="D", mode="minor", freq=330.0)
        m = _track(service, root, "Recording M", bpm=90.0, tonic="E", mode="minor", freq=392.0)
        sets = {
            "x": _add_stem_set(service, x, "demucs", QUAD),
            "y": _add_stem_set(service, y, "imported", QUAD),
            "z": _add_stem_set(service, z, "imported", ("drums", "bass", "other")),
            "q": _add_stem_set(service, q, "demucs", ("drums", "bass", "other")),
            "m": _add_stem_set(service, m, "demucs", ("drums", "bass", "other")),
        }
        x_sections = [
            _section("s1", "Verse 1", "verse", 0.0, 8, confidence=0.55),
            _section("s2", "Chorus 1", "chorus", 16.0, 8, confidence=0.74, vocal=0.8),
            _section("s3", "Chorus 2", "chorus", 32.0, 8, confidence=0.74, vocal=0.8),
            _section("s4", "Outro", "outro", 48.0, 4, confidence=0.5, vocal=0.1),
        ]
        words = [
            {"w": "paper", "start": 33.0, "end": 33.3, "p": 0.9},
            {"w": "lanterns", "start": 33.3, "end": 33.7, "p": 0.9},
            {"w": "light", "start": 33.7, "end": 34.0, "p": 0.9},
            {"w": "the", "start": 34.0, "end": 34.2, "p": 0.9},
            {"w": "river", "start": 34.2, "end": 34.6, "p": 0.9},
        ]
        _cache_analysis(service, x, sets["x"], sections=x_sections, words=words)
        _cache_analysis(service, y, sets["y"], sections=[
            _section("s1", "Verse 1", "verse", 0.0, 8),
            _section("s2", "Verse 2", "verse", 16.0, 8),
            _section("s3", "Chorus 2", "chorus", 32.0, 8, confidence=0.7, vocal=0.8),
            _section("s4", "Outro", "outro", 48.0, 4, vocal=0.1),
        ])
        _cache_analysis(service, z, sets["z"], sections=[
            _section("s1", "Chorus 1", "chorus", 0.0, 8),
            _section("s2", "Verse 2", "verse", 16.0, 8),
        ])
        # Q is deliberately never analysed: its passage tool must wait (A13).
        # M's document claims a different stem set: ownership must fail (N3).
        _cache_analysis(service, m, sets["m"], sections=[
            _section("s1", "Verse 1", "verse", 0.0, 8),
            _section("s2", "Chorus 1", "chorus", 16.0, 8),
        ], stem_set_id_override="a-different-stem-set")
        tracks = {"x": x, "y": y, "z": z, "q": q, "m": m}
        yield {
            "service": service,
            "root": root,
            "tracks": tracks,
            "ids": {key: track["id"] for key, track in tracks.items()},
            "titles": {key: track["name"] for key, track in tracks.items()},
            "sets": sets,
            "data_dir": str(service.data_dir),
        }
    finally:
        service.close()


# ---------------------------------------------------------------------------
# a scripted daemon and the wire-shape helpers
# ---------------------------------------------------------------------------

class FakeDaemon:
    """An Ollama /api/chat that records requests and answers from a queue."""

    def __init__(self, *answers: dict, before=None):
        self.answers = list(answers)
        self.requests: list[dict] = []
        self.timeouts: list[float | None] = []
        self.before = before

    def __call__(self, request, timeout=None):
        self.requests.append(json.loads(request.data.decode()))
        self.timeouts.append(timeout)
        if self.before is not None:
            self.before(len(self.requests), self)
        answer = self.answers.pop(0) if self.answers else {"content": "Done."}
        return io.BytesIO(json.dumps({"message": answer}).encode())


def tool(name: str, **arguments) -> dict:
    return {"function": {"name": name, "arguments": arguments}}


def calls(*items: dict) -> dict:
    return {"tool_calls": list(items)}


def says(content: str) -> dict:
    return {"content": content}


def _eight_lanes() -> list[dict]:
    return [
        {"name": f"{group} {role.title()}", "clips": []}
        for group in ("A", "B")
        for role in ("vocals", "drums", "bass", "other")
    ]


def _source(handle: str, track: dict, stem_set_id: str, *, bpm: float | None = None,
            bpm_source: str = "measured", key: str | None = None,
            roles: dict | None = None, method: str = "demucs",
            bank: str | None = None) -> dict:
    """The browser's ``source-handle/v1`` record (roles are never trusted)."""
    return {
        "handle": handle, "trackId": track["id"], "stemSetId": stem_set_id,
        "title": track["name"], "bpm": bpm, "bpmSource": bpm_source, "key": key,
        "roles": roles if roles is not None else {role: True for role in QUAD},
        "method": method, "bank": bank,
    }


def _project(sources: list[dict] | None = None, *, groups: dict | None = None,
             bpm: float = 120.0) -> dict:
    return {
        "bpm": bpm, "beatsPerBar": 4, "bars": 16, "mine": None,
        "groups": groups or {}, "lanes": _eight_lanes(), "idea": None,
        "sources": sources if sources is not None else [],
    }


def _run(library, daemon, message: str, project: dict, **kwargs):
    return producer_agent.run(
        message, project, [], service=library["service"], opener=daemon,
        env=dict(AGENT_ENV), **kwargs,
    )


def _type_ok(actual, examples: list) -> bool:
    allowed = [value for value in examples]
    if any(value is None for value in allowed):
        return True
    return any(_one_type_ok(actual, value) for value in allowed)


def _one_type_ok(actual, expected) -> bool:
    if isinstance(expected, bool):
        return isinstance(actual, bool)
    if isinstance(expected, (int, float)):
        return isinstance(actual, (int, float)) and not isinstance(actual, bool)
    if isinstance(expected, str):
        return isinstance(actual, str)
    return isinstance(actual, type(expected))


def assert_shape(actual, examples, path: str = "value") -> None:
    """The emitted record has exactly the fixture's keys and compatible types.

    ``examples`` is every fixture record of this kind, so a field that is a
    string in one example and null in another accepts either.
    """
    if isinstance(examples, dict):
        examples = [examples]
    _assert_value(actual, examples, path)


def assert_list_shape(actual, examples, path: str = "value") -> None:
    """Every emitted record in a list has exactly the fixture's keys and types."""
    assert isinstance(actual, list), path
    for index, item in enumerate(actual):
        assert_shape(item, examples, f"{path}[{index}]")


def _assert_value(actual, values: list, path: str) -> None:
    sample = next((value for value in values if value is not None), None)
    if isinstance(sample, dict):
        assert isinstance(actual, dict), path
        assert set(actual) == set(sample), (path, sorted(set(actual) ^ set(sample)))
        for key in sample:
            nested = [value[key] for value in values
                      if isinstance(value, dict) and key in value]
            _assert_value(actual[key], nested, f"{path}.{key}")
        return
    if isinstance(sample, list):
        assert isinstance(actual, list), path
        if sample:
            for index, item in enumerate(actual):
                _assert_value(item, [sample[0]], f"{path}[{index}]")
        return
    if sample is None:
        return
    others = [value for value in values if value is not None] or [sample]
    if any(value is None for value in values):
        # The fixture itself uses null here (a key, a bank), so null is allowed
        # alongside the type the other examples show.
        assert actual is None or _type_ok(actual, others), (path, actual, values)
        return
    assert _type_ok(actual, others), (path, actual, values)


def _tool_messages(request: dict) -> list[dict]:
    return [message for message in request["messages"] if message.get("role") == "tool"]


def _all_tool_text(daemon: FakeDaemon) -> str:
    return "\n".join(
        message["content"]
        for request in daemon.requests
        for message in _tool_messages(request)
    )


# ---------------------------------------------------------------------------
# §1/§3/§4: the three-recording composition, exactly the fixture's shapes
# ---------------------------------------------------------------------------

def _three_sources(library) -> list[dict]:
    return [
        _source("S1", library["tracks"]["x"], library["sets"]["x"], bpm=120.0,
                key="A minor", bank="A"),
        _source("S2", library["tracks"]["y"], library["sets"]["y"], bpm=124.0),
        _source("S3", library["tracks"]["z"], library["sets"]["z"], bpm=118.0,
                bpm_source="entered", key="C major", method="imported"),
    ]


def _three_passage_calls() -> dict:
    return calls(
        tool("stem_passages", source="S1", role="vocals", section="s3"),
        tool("stem_passages", source="S2", role="drums", section="s2"),
        tool("stem_passages", source="S3", role="bass", section="s1"),
    )


def _three_parts() -> list[dict]:
    return [
        {"passport": "P1", "lane": "A1", "bar": 9, "speed": "fit",
         "gainDb": 0, "fadeIn": 0.05, "fadeOut": 0.2},
        {"passport": "P2", "lane": "B2", "bar": 9, "speed": "fit",
         "gainDb": 0, "fadeIn": 0.0, "fadeOut": 0.2},
        {"passport": "P3", "lane": "A3", "bar": 9, "speed": "natural",
         "gainDb": -2, "fadeIn": 0.0, "fadeOut": 0.2},
    ]


def _compose_turn(library, why: str = "Chorus 2 vocal from X over Y's drums and Z's bass."):
    groups = {"A": {"trackId": library["ids"]["x"], "title": "Recording X", "bpm": 120.0}}
    daemon = FakeDaemon(
        _three_passage_calls(),
        calls(tool("place_passages", parts=_three_parts(), why=why)),
        says("Here is that chorus over the two other recordings."),
    )
    out = _run(library, daemon, "put those three parts together", _project(
        _three_sources(library), groups=groups,
    ))
    return daemon, out


def test_the_three_source_composition_matches_the_fixture(library):
    daemon, out = _compose_turn(library)

    assert [step["ok"] for step in out["steps"]] == [True, True, True, True], out["steps"]
    assert [action["type"] for action in out["actions"]] == ["compose"]
    action = out["actions"][0]
    assert_shape(action, [FIXTURE["composeAction"]], "compose")
    assert action["why"] == "Chorus 2 vocal from X over Y's drums and Z's bass."
    assert len(action["parts"]) == 3

    assert [part["stemSampleRate"] for part in action["parts"]] == [22050] * 3
    first, second, third = action["parts"]
    assert first["trackId"] == library["ids"]["x"]
    assert first["stemSetId"] == library["sets"]["x"]
    assert first["title"] == "Recording X"
    assert first["role"] == "vocals" and first["lane"] == "A1"
    assert first["section"]["id"] == "s3" and first["section"]["name"] == "Chorus 2"
    assert first["section"]["basis"] == "estimate"
    assert first["startSec"] == 32.0 and first["endSec"] == 48.0 and first["bars"] == 8
    assert first["bpm"] == 120.0 and first["bpmSource"] == "measured"
    assert second["trackId"] == library["ids"]["y"] and second["lane"] == "B2"
    assert second["section"]["name"] == "Verse 2"
    assert third["trackId"] == library["ids"]["z"] and third["lane"] == "A3"
    assert third["bpm"] == 118.0 and third["bpmSource"] == "entered"
    assert third["speed"] == "natural" and third["gainDb"] == -2

    # The model sees only modelView.passportKeys, never a fingerprint or an id.
    passports = [json.loads(message["content"])
                 for message in _tool_messages(daemon.requests[1])]
    assert len(passports) == 3
    assert passports[0]["passages"][0]["passport"] == "P1"
    assert set(passports[0]["passages"][0]) == set(FIXTURE["modelView"]["passportKeys"])
    assert passports[2]["passages"][0]["source"] == "S3"
    sent = _all_tool_text(daemon)
    assert "pf_" not in sent
    assert library["sets"]["x"] not in sent and library["ids"]["x"] not in sent

    # The response table is the full table after the turn (contract `response`).
    assert_list_shape(out["sources"], FIXTURE["request"]["sources"], "sources")
    assert_list_shape(out["sources"], FIXTURE["response"]["sourcesExample"], "sources")
    assert [record["handle"] for record in out["sources"]] == ["S1", "S2", "S3"]
    assert out["sources"][0]["bank"] == "A"
    assert out["sources"][1]["bank"] is None
    assert json.dumps(out).count("pf_") == 0


def test_the_response_source_table_is_rederived_from_the_files(library):
    """Roles, method, tempo and key come from the Library, not the browser."""
    wrong = _source(
        "S2", library["tracks"]["z"], library["sets"]["z"], bpm=999.0,
        bpm_source="measured", method="demucs", bank="B",
        roles={"vocals": True, "drums": False, "bass": False, "other": False},
    )
    daemon = FakeDaemon(says("I can see that recording."))
    out = _run(library, daemon, "what do you know about it", _project([wrong]))

    record = out["sources"][0]
    assert record["roles"] == {"vocals": False, "drums": True, "bass": True, "other": True}
    assert record["method"] == "imported"
    assert record["bpm"] == 118.0 and record["bpmSource"] == "entered"
    assert record["key"] == "C major"
    assert record["bank"] is None

    # The session text lists the handle with only the modelView.sourceKeys.
    session = daemon.requests[0]["messages"][-1]["content"]
    assert "LIBRARY SOURCES" in session
    assert 'S2 "Recording Z"' in session
    assert "118 BPM (entered)" in session
    assert "no vocals" in session
    block = session.split("LIBRARY SOURCES", 1)[1]
    assert "demucs" not in block and "imported" not in block, "method is not a sourceKey"
    assert library["sets"]["z"] not in session
    assert library["ids"]["z"] not in session


def test_search_library_rows_gain_a_handle_a_roles_map_and_safe_stem_matches(library):
    daemon = FakeDaemon(
        calls(tool("search_library", query="vocals")),
        says("Two recordings have vocals."),
    )
    out = _run(library, daemon, "which recordings have vocals", _project(
        [_source("S1", library["tracks"]["x"], library["sets"]["x"])],
    ))

    payload = json.loads(_tool_messages(daemon.requests[1])[0]["content"])
    assert payload["total"] == 2 and len(payload["tracks"]) == 2
    rows = {row["track_id"]: row for row in payload["tracks"]}
    assert set(rows) == {library["ids"]["x"], library["ids"]["y"]}
    for row in payload["tracks"]:
        assert isinstance(row["handle"], str) and row["handle"].startswith("S")
        assert set(row["roles"]) == set(QUAD)
        assert all(isinstance(value, bool) for value in row["roles"].values())
        # `match.stems` is the Library's own path-free match, projected.
        assert [set(item) for item in row["match"]["stems"]] == [
            {"role", "display_name", "available"}
        ]
    assert rows[library["ids"]["x"]]["handle"] == "S1"
    assert rows[library["ids"]["y"]]["handle"] == "S2"
    assert [record["handle"] for record in out["sources"]] == ["S1", "S2"]

    sent = json.dumps(payload)
    for secret in (library["sets"]["x"], library["sets"]["y"], "/api/", "sha256",
                   library["data_dir"], "pf_"):
        assert secret not in sent


# ---------------------------------------------------------------------------
# §1/§2/§3: handles, aliases, missing analyses and refusals
# ---------------------------------------------------------------------------

def test_a_stale_handle_is_refused_and_never_repointed(library):
    stale = _source("S1", library["tracks"]["x"], "a-stem-set-that-is-gone")
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S1", role="vocals", section="s3")),
        says("That recording's stems changed."),
    )
    out = _run(library, daemon, "use its second chorus", _project([stale]))

    assert out["steps"][0]["ok"] is False
    assert out["steps"][0]["code"] == "SOURCE_STALE"
    assert out["refused"] == [], "a read tool is not an action refusal"
    assert out["actions"] == []
    assert out["sources"] == [], "a stale handle is not re-pointed or returned"
    assert "pf_" not in _all_tool_text(daemon)


def test_an_unknown_handle_is_refused(library):
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S9", role="vocals", section="s3")),
        says("I do not know that source."),
    )
    out = _run(library, daemon, "use S9", _project([
        _source("S1", library["tracks"]["x"], library["sets"]["x"]),
    ]))

    assert out["steps"][0]["ok"] is False
    assert out["steps"][0]["code"] == "SOURCE_UNKNOWN"
    assert out["actions"] == []


def test_a_and_b_remain_aliases_for_the_banked_song(library):
    groups = {"A": {"trackId": library["ids"]["x"], "title": "Recording X", "bpm": 120.0}}
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="A", role="vocals", section="s3")),
        calls(tool("place_passages", parts=[{
            "passport": "P1", "lane": "A1", "bar": 5, "speed": "natural",
        }], why="the banked vocal, its second chorus")),
        says("Placed the banked recording's chorus."),
    )
    out = _run(library, daemon, "use my A vocal's second chorus", _project(
        [], groups=groups,
    ))

    assert [step["ok"] for step in out["steps"]] == [True, True], out["steps"]
    assert [record["handle"] for record in out["sources"]] == ["S1"]
    assert out["sources"][0]["trackId"] == library["ids"]["x"]
    assert out["sources"][0]["bank"] == "A"
    assert [action["type"] for action in out["actions"]] == ["compose"]
    assert out["actions"][0]["parts"][0]["lane"] == "A1"


def test_an_unanalysed_recording_waits_and_places_nothing(library):
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S1", role="drums", section="s1")),
        says("That one needs listening to first."),
    )
    out = _run(library, daemon, "use Q's drums", _project([
        _source("S1", library["tracks"]["q"], library["sets"]["q"]),
    ]))

    assert out["steps"][0]["ok"] is False
    assert out["steps"][0]["code"] == "ANALYSIS_MISSING"
    assert [action["type"] for action in out["actions"]] == ["await_analysis"]
    assert_shape(out["actions"][0], [FIXTURE["awaitAnalysisAction"]], "await_analysis")
    assert out["actions"][0] == {
        "type": "await_analysis", "source": "S1",
        "trackId": library["ids"]["q"], "title": "Recording Q",
    }
    # The tool never computes an analysis; the cache is still absent.
    assert listening.for_track(library["service"], library["ids"]["q"],
                               compute=False, env={}) is None


def test_a_role_without_a_file_is_role_unavailable(library):
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S1", role="vocals", section="s1")),
        says("That recording has no vocal file."),
    )
    out = _run(library, daemon, "use Z's vocals", _project([
        _source("S1", library["tracks"]["z"], library["sets"]["z"],
                roles={role: True for role in QUAD}),
    ]))

    assert out["steps"][0]["ok"] is False
    assert out["steps"][0]["code"] == "ROLE_UNAVAILABLE"
    assert out["actions"] == []


# ---------------------------------------------------------------------------
# §2: passports, corrections (A3) and ownership (N3)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("old_number", [1, 9999])
def test_retired_handle_is_not_recycled_across_turns(library, old_number):
    old_handle = f"S{old_number}"
    project = _project([_source(old_handle, library["tracks"]["x"], "retired-set")])
    retired = _run(library, FakeDaemon(
        calls(tool("stem_passages", source=old_handle, role="vocals", section="s3")),
        says("Stale"),
    ), "Use X again", project)
    assert retired["steps"][0]["code"] == "SOURCE_STALE"
    assert retired["sources"] == []

    def next_turn(answer):
        return {**_project(answer["sources"]),
                "sourceHandleHighWater": answer.get("sourceHandleHighWater", 0)}

    discovered = _run(library, FakeDaemon(
        calls(tool("search_library", query="Recording Y")), says("Found Y"),
    ), "Find Y", next_turn(retired))
    new_handle = f"S{old_number + 1}"
    assert [(r["handle"], r["trackId"]) for r in discovered["sources"]] == [
        (new_handle, library["ids"]["y"]),
    ]
    followup = _run(library, FakeDaemon(calls(
        tool("stem_passages", source=old_handle, role="vocals", section="s3"),
        tool("stem_passages", source=new_handle, role="vocals", section="s3"),
    ), says("Ready")), "Use the old and new handles", next_turn(discovered))
    assert followup["steps"][0]["code"] == "SOURCE_STALE"
    assert followup["steps"][1]["ok"] is True


@pytest.mark.parametrize("selector", ["section", "label", "lyric"])
def test_rebuilt_analysis_under_same_key_revokes_passport(library, selector):
    track, stem_set = library["tracks"]["x"], library["sets"]["x"]
    service = library["service"]
    store = listening.ListeningStore(Path(service.data_dir) / "listening")
    key = store._key(service._track_content_hash(track["id"]), stem_set,
                     service.get_track(track["id"]), None)
    path = store.root / f"{key}.json"
    original = path.read_bytes()

    def rebuild(request_number, _daemon):
        if request_number != 2:
            return
        doc = json.loads(original)
        section = next(s for s in doc["sections"] if s["id"] == "s3")
        if selector == "section":
            section["startSec"] = 40.0
        elif selector == "label":
            section["endSec"] = 47.0
        else:
            for word in doc["words"]:
                word["start"] += 1
                word["end"] += 1
        path.write_text(json.dumps(doc), "utf-8")

    wanted = {"section": "s3", "label": "Chorus 2", "lyric": "paper lanterns"}[selector]
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S1", role="vocals", **{selector: wanted})),
        calls(tool("place_passages", parts=[{"passport": "P1", "lane": "A1", "bar": 1}],
                   why="Vocal entrance")),
        says("Done"),
        before=rebuild,
    )
    try:
        out = _run(library, daemon, "Use that vocal", _project([_source("S1", track, stem_set)]))
    finally:
        path.write_bytes(original)
    assert out["steps"][0]["ok"] is True
    assert out["steps"][1].get("code") == "PASSAGE_STALE"
    assert out["actions"] == []


def test_steady_passage_uses_the_requested_stem_and_replays_section(library, monkeypatch):
    def waveform(stem_set_id, role):
        assert (stem_set_id, role) == (library["sets"]["y"], "drums")
        # One loud hit, two equally steady verses, then a louder incomplete outro.
        levels = [1] + [0] * 15 + [0.2] * 32 + [0.9] * 4
        return {"duration_sec": 52, "peaks": [[-v, v] for v in levels]}

    monkeypatch.setattr(library["service"], "stem_waveform", waveform)
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S2", role="drums", activity="steady")),
        calls(tool("place_passages", parts=[
            {"passport": "P1", "lane": "B2", "bar": 1, "speed": "natural"},
        ], why="Steady drums")),
        says("Ready."),
    )
    result = _run(library, daemon, "find steady drums", _project(_three_sources(library)))
    assert result["actions"], result["steps"]
    assert result["actions"][0]["parts"][0]["section"]["id"] == "s2"


@pytest.mark.parametrize("peak", [0, 0.001, float("nan")])
def test_steady_passage_refuses_unusable_levels(library, monkeypatch, peak):
    monkeypatch.setattr(library["service"], "stem_waveform", lambda *_: {
        "duration_sec": 56, "peaks": [[-peak, peak]] * 56,
    })
    daemon = FakeDaemon(calls(tool("stem_passages", source="S2", role="drums", activity="steady")))
    result = _run(library, daemon, "find steady drums", _project(_three_sources(library)))
    assert not result["actions"]
    assert len(daemon.requests) == 1
    assert "Which section" in result["reply"]
    reason = "sustained activity" if math.isfinite(peak) else "could not measure"
    assert reason in str(result["steps"])


def test_a_correction_after_resolve_is_stale_and_a_fresh_resolve_wins(library):
    """A3: PASSAGE_STALE after the musician's correction; the correction wins."""
    service = library["service"]
    track_id = library["ids"]["y"]
    correction = [
        {"startSec": 0.0, "endSec": 16.0, "label": "verse"},
        {"startSec": 16.0, "endSec": 30.0, "label": "verse"},
        {"startSec": 30.0, "endSec": 48.0, "label": "chorus"},
        {"startSec": 48.0, "endSec": 56.0, "label": "outro"},
    ]

    def correct(request_number, _daemon):
        if request_number == 2:
            listening.save_corrections(service, track_id, correction, env={})

    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S1", role="drums", section="s3")),
        calls(
            tool("place_passages", parts=[{
                "passport": "P1", "lane": "A2", "bar": 9,
            }], why="the drums under the chorus"),
            tool("stem_passages", source="S1", role="drums", section="s3"),
        ),
        calls(tool("place_passages", parts=[{
            "passport": "P2", "lane": "A2", "bar": 9,
        }], why="the drums under the chorus")),
        says("Placed the drums using your corrected chorus."),
        before=correct,
    )
    out = _run(library, daemon, "put Y's drums under it", _project([
        _source("S1", library["tracks"]["y"], library["sets"]["y"], bpm=124.0),
    ]))

    stale = out["steps"][1]
    assert stale["tool"] == "place_passages" and stale["ok"] is False
    assert stale["code"] == "PASSAGE_STALE"
    assert "part 1" in stale["error"] and "drums" in stale["error"]

    fresh = out["steps"][2]
    assert fresh["ok"] is True, fresh
    assert out["steps"][3]["ok"] is True, out["steps"][3]
    compose = out["actions"][0]
    part = compose["parts"][0]
    assert part["section"]["name"] == "chorus"
    assert part["section"]["basis"] == "corrected"
    assert part["section"]["confidence"] == 1.0
    assert part["startSec"] == 30.0 and part["endSec"] == 48.0
    assert part["bars"] == 9


def test_an_analysis_from_another_stem_set_issues_no_passport(library):
    """N3: the analysis document must own this stem set and these bytes."""
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S1", role="drums", section="s1")),
        says("That analysis belongs to another set of stems."),
    )
    out = _run(library, daemon, "use M's drums", _project([
        _source("S1", library["tracks"]["m"], library["sets"]["m"]),
    ]))

    assert out["steps"][0]["ok"] is False
    assert out["steps"][0]["code"] == "ANALYSIS_MISMATCH"
    assert out["actions"] == []
    assert "pf_" not in _all_tool_text(daemon)


def test_a_renamed_section_breaks_the_name_but_not_the_id(library):
    """N4: after the correction the old name slug no longer resolves."""
    service = library["service"]
    track_id = library["ids"]["z"]
    correction = [
        {"startSec": 0.0, "endSec": 16.0, "label": "hook"},
        {"startSec": 16.0, "endSec": 32.0, "label": "verse"},
    ]

    def rename(request_number, _daemon):
        if request_number == 2:
            listening.save_corrections(service, track_id, correction, env={})

    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S1", role="bass", label="chorus 1")),
        calls(
            tool("stem_passages", source="S1", role="bass", label="chorus 1"),
            tool("stem_passages", source="S1", role="bass", section="s1"),
        ),
        calls(tool("place_passages", parts=[{
            "passport": "P2", "lane": "A3", "bar": 9, "speed": "natural",
        }], why="the bass under the hook")),
        says("The renamed part is the one I placed."),
        before=rename,
    )
    out = _run(library, daemon, "use Z's first part", _project([
        _source("S1", library["tracks"]["z"], library["sets"]["z"], bpm=118.0,
                bpm_source="entered"),
    ]))

    assert out["steps"][0]["ok"] is True
    renamed = out["steps"][1]
    assert renamed["ok"] is False
    assert "no section by that name or id" in renamed["error"]
    assert "code" not in renamed, "an unknown section is not a shared refusal code"
    by_id = out["steps"][2]
    assert by_id["ok"] is True
    assert out["steps"][3]["ok"] is True
    part = out["actions"][0]["parts"][0]
    assert part["section"]["id"] == "s1"
    assert part["section"]["name"] == "hook"
    assert part["section"]["basis"] == "corrected"


def test_corrections_rev_is_stable_and_fixed_when_there_are_none(library):
    service = library["service"]
    track_id = library["ids"]["m"]
    listening.save_corrections(service, track_id, None, env={})
    assert listening.corrections_rev(service, track_id) == listening.NO_CORRECTIONS

    sections = [{"startSec": 0.0, "endSec": 16.0, "label": "verse"}]
    listening.save_corrections(service, track_id, sections, env={})
    first = listening.corrections_rev(service, track_id)
    assert first.startswith("c_") and first != listening.NO_CORRECTIONS
    assert listening.corrections_rev(service, track_id) == first

    listening.save_corrections(
        service, track_id,
        [{"startSec": 0.0, "endSec": 12.0, "label": "verse"}], env={},
    )
    assert listening.corrections_rev(service, track_id) != first
    listening.save_corrections(service, track_id, None, env={})


# ---------------------------------------------------------------------------
# §4: one composition, all or nothing
# ---------------------------------------------------------------------------

def _four_passage_compose(library, parts: list[dict], why: str = "a test idea"):
    daemon = FakeDaemon(
        _three_passage_calls(),
        calls(tool("place_passages", parts=parts, why=why)),
        says("That idea was refused."),
    )
    out = _run(library, daemon, "place these", _project(_three_sources(library)))
    return daemon, out


def test_named_composition_resolves_passports_on_the_server(library):
    daemon = FakeDaemon(calls(tool("propose_requested_mix")))
    request = ("Put the second-chorus vocals of Recording X over the drums from Recording Y "
               "and the bass from Recording Z at bar 17, and make them fit.")
    result = _run(library, daemon, request, _project())
    assert [t["function"]["name"] for t in daemon.requests[0]["tools"]] == ["propose_requested_mix"]
    parts = result["actions"][0]["parts"]
    assert [p["role"] for p in parts] == ["vocals", "drums", "bass"]
    assert [p["trackId"] for p in parts] == [library["ids"][k] for k in "xyz"]
    assert [p["section"]["id"] for p in parts] == ["s3", "s1", "s1"]
    assert all(p["bar"] == 17 and p["speed"] == "fit" for p in parts)


def test_unrecognised_tail_does_not_activate_named_composition(library):
    daemon = FakeDaemon(says("What change do you want?"))
    request = ("Put second chorus vocals of Recording X over drums from Recording Y "
               "and bass from Recording Z then delete a clip")
    result = _run(library, daemon, request, _project())
    assert all(t["function"]["name"] != "propose_requested_mix" for t in daemon.requests[0]["tools"])
    assert result["actions"] == []


def test_a_fourth_part_refuses_the_whole_composition(library):
    parts = _three_parts() + [dict(_three_parts()[0], lane="A4", bar=9)]
    _daemon, out = _four_passage_compose(library, parts)

    assert out["actions"] == []
    assert [entry["tool"] for entry in out["refused"]] == ["place_passages"]
    assert_shape(out["refused"][0], [FIXTURE["refusalShape"]["example"]], "refused")
    assert out["refused"][0]["code"] == "TOO_MANY_PARTS"
    assert "3 parts" in out["refused"][0]["error"]


@pytest.mark.parametrize(("field", "value"), [("gainDb", -30), ("bar", 1.5)])
def test_compose_refuses_values_the_editor_cannot_apply(library, field, value):
    parts = _three_parts()
    parts[1][field] = value
    _, result = _four_passage_compose(library, parts)
    assert result["actions"] == []
    assert result["refused"][0]["tool"] == "place_passages"


def test_the_same_lane_twice_refuses_whole_and_names_the_part(library):
    parts = _three_parts()
    parts[2]["lane"] = "A1"
    _daemon, out = _four_passage_compose(library, parts)

    assert out["actions"] == []
    entry = out["refused"][0]
    assert entry["code"] == "LANE_DUPLICATE"
    assert entry["error"].startswith("part 3 (bass from “Recording Z”)")
    assert "A1" in entry["error"]


def test_a_passage_on_another_role_lane_is_refused(library):
    parts = _three_parts()
    parts[0]["lane"] = "A2"
    _daemon, out = _four_passage_compose(library, parts)

    assert out["actions"] == []
    entry = out["refused"][0]
    assert entry["code"] == "LANE_ROLE_MISMATCH"
    assert entry["error"].startswith("part 1 (vocals from “Recording X”)")
    assert "drums" in entry["error"]


def test_a_passport_from_another_request_is_not_accepted(library):
    daemon = FakeDaemon(
        calls(tool("place_passages", parts=[{
            "passport": "P1", "lane": "A1", "bar": 9,
        }], why="a passage nobody found")),
        says("Find the passage first."),
    )
    out = _run(library, daemon, "place P1", _project(_three_sources(library)))

    assert out["refused"][0]["tool"] == "place_passages"
    assert "code" not in out["refused"][0]
    assert "not issued in this request" in out["refused"][0]["error"]


def test_an_unknown_field_refuses_the_part(library):
    parts = _three_parts()
    parts[0]["playbackRate"] = 1.1
    _daemon, out = _four_passage_compose(library, parts)

    assert out["actions"] == []
    assert "playbackRate" in out["refused"][0]["error"]


# ---------------------------------------------------------------------------
# §3: lyrics
# ---------------------------------------------------------------------------

def test_a_quoted_lyric_places_the_words_and_an_uncertain_one_is_asked(library):
    daemon = FakeDaemon(
        calls(
            tool("stem_passages", source="S1", role="vocals",
                 lyric="paper lanterns light the river"),
            tool("stem_passages", source="S1", role="vocals",
                 lyric="paper lanterns on the sea"),
        ),
        calls(tool("place_passages", parts=[{
            "passport": "P1", "lane": "A1", "bar": 9, "speed": "natural",
        }], why="the line the musician quoted")),
        says("I found that line."),
    )
    out = _run(library, daemon, "use the 'paper lanterns' line", _project([
        _source("S1", library["tracks"]["x"], library["sets"]["x"], bpm=120.0),
    ]))

    assert out["steps"][0]["ok"] is True, out["steps"][0]
    assert out["steps"][1]["ok"] is False
    assert out["steps"][1]["code"] == "LYRIC_UNCERTAIN"
    assert "0.78" in out["steps"][1]["error"]
    assert out["steps"][2]["ok"] is True
    part = out["actions"][0]["parts"][0]
    assert part["startSec"] == 33.0 and part["endSec"] == 34.6
    assert part["section"]["id"] == "s3"
    # The heard words themselves never go back to the model.
    assert "lanterns light" not in _all_tool_text(daemon)


# ---------------------------------------------------------------------------
# A5 and privacy
# ---------------------------------------------------------------------------

def test_no_separation_job_and_no_analysis_is_ever_started(library):
    service = library["service"]
    with service._connect() as conn:
        sets_before = conn.execute("SELECT COUNT(*) FROM stem_sets").fetchone()[0]
    jobs_before = len(service.list_jobs(limit=100))
    analysed_before = listening.for_track(service, library["ids"]["q"],
                                          compute=False, env={})
    assert analysed_before is None, "Q starts without an analysis"

    _daemon, out = _compose_turn(library)
    assert [action["type"] for action in out["actions"]] == ["compose"]

    with service._connect() as conn:
        sets_after = conn.execute("SELECT COUNT(*) FROM stem_sets").fetchone()[0]
    assert sets_after == sets_before, "no separation and no stem set is created"
    assert len(service.list_jobs(limit=100)) == jobs_before
    assert listening.for_track(service, library["ids"]["q"], compute=False,
                               env={}) is None


def test_no_tool_result_carries_an_id_path_url_or_fingerprint(library):
    daemon, out = _compose_turn(library)
    sent = _all_tool_text(daemon)
    for secret in (
        *[library["ids"][key] for key in ("x", "y", "z")],
        *[library["sets"][key] for key in ("x", "y", "z")],
        "pf_", "/api/", "sha256", library["data_dir"], "stems/",
    ):
        assert secret not in sent
    # The session text names the handles, never a track or stem-set id.
    session = daemon.requests[0]["messages"][-1]["content"]
    for secret in (library["ids"]["x"], library["sets"]["x"], library["data_dir"]):
        assert secret not in session
    # The compose action is browser-side and carries real ids, never a fingerprint.
    assert "pf_" not in json.dumps(out)


# ---------------------------------------------------------------------------
# N5: a corrupt stem path
# ---------------------------------------------------------------------------

def test_a_corrupt_stem_path_is_not_listed_and_cannot_be_placed(library):
    """N5: corrupt ``paths_json`` for a role: gone from the table, refused."""
    service = library["service"]
    stem_set_id = library["sets"]["x"]
    original = _paths_json(service, stem_set_id)

    def corrupt(request_number, _daemon):
        if request_number == 2:
            broken = dict(original)
            broken["vocals"] = f"stems/{stem_set_id}/../../etc/passwd"
            _set_paths_json(service, stem_set_id, broken)

    try:
        daemon = FakeDaemon(
            calls(tool("stem_passages", source="S1", role="vocals", section="s3")),
            calls(tool("place_passages", parts=[{
                "passport": "P1", "lane": "A1", "bar": 9,
            }], why="the vocal that was there")),
            says("That vocal file is gone."),
            before=corrupt,
        )
        out = _run(library, daemon, "use X's vocal", _project([
            _source("S1", library["tracks"]["x"], stem_set_id),
        ]))
        assert out["steps"][0]["ok"] is True
        refused = out["steps"][1]
        assert refused["ok"] is False and refused["code"] == "ROLE_UNAVAILABLE"
        assert out["actions"] == []
        assert out["refused"] == [{
            "tool": "place_passages", "code": "ROLE_UNAVAILABLE",
            "error": refused["error"],
        }]

        # A fresh turn: the handle still resolves, but vocals is not listed.
        daemon = FakeDaemon(
            calls(tool("stem_passages", source="S1", role="vocals", section="s3"),
                  tool("search_library", query="drums")),
            says("Only the other parts are available."),
        )
        out = _run(library, daemon, "use X's vocal", _project([
            _source("S1", library["tracks"]["x"], stem_set_id),
        ]))
        assert out["sources"][0]["roles"] == {
            "vocals": False, "drums": True, "bass": True, "other": True,
        }
        assert out["steps"][0]["code"] == "ROLE_UNAVAILABLE"
        payload = json.loads(_tool_messages(daemon.requests[1])[1]["content"])
        row = next(item for item in payload["tracks"]
                   if item["track_id"] == library["ids"]["x"])
        assert row["roles"]["vocals"] is False
    finally:
        _set_paths_json(service, stem_set_id, original)


def test_open_brief_can_recover_with_another_recording(library, monkeypatch):
    def waveform(stem_set_id, role):
        level = 0 if stem_set_id == library["sets"]["y"] else 0.3
        return {"duration_sec": 56, "peaks": [[-level, level]] * 56}

    monkeypatch.setattr(library["service"], "stem_waveform", waveform)
    daemon = FakeDaemon(
        calls(tool("stem_passages", source="S2", role="bass", activity="steady")),
        calls(tool("stem_passages", source="S1", role="bass", activity="steady")),
        calls(tool("place_passages", parts=[
            {"passport": "P1", "lane": "B3", "bar": 1, "speed": "natural"},
        ], why="Active bass")),
        says("Ready."),
    )
    result = _run(library, daemon, "Arrange a deep house masterpiece", _project(_three_sources(library)))
    options = json.loads(daemon.requests[1]["messages"][-1]["content"])["alternatives"]
    assert "S1" in {row["handle"] for row in options}
    assert "S2" not in {row["handle"] for row in options}
    assert result["steps"][1]["tool"] == "search_library"
    assert result["actions"][0]["parts"][0]["trackId"] == library["ids"]["x"]


def test_open_brief_still_respects_named_bass(library, monkeypatch):
    monkeypatch.setattr(library["service"], "stem_waveform", lambda *_: {
        "duration_sec": 56, "peaks": [[0, 0]] * 56,
    })
    daemon = FakeDaemon(calls(tool("stem_passages", source="S2", role="bass", activity="steady")))
    result = _run(library, daemon, "Arrange a track with bass from Recording Y", _project(_three_sources(library)))
    assert not result["actions"]
    assert len(result["steps"]) == 1


def test_song_requires_review_replaces_draft_and_reuses_passports(library):
    first = {"passport": "P2", "lane": "B2", "bar": 1, "lengthBars": 4, "repeat": 4}
    bass = {"passport": "P3", "lane": "A3", "bar": 5, "lengthBars": 4, "repeat": 3}
    daemon = FakeDaemon(
        _three_passage_calls(),
        calls(tool("draft_song", parts=[first], why="Start with drums")),
        calls(tool("draft_song", parts=[first, bass], why="Delay the bass")),
        calls(tool("finish_song", revision=1)),
        calls(tool("finish_song", revision=2)),
    )
    project = dict(_project(_three_sources(library)), production=True)
    result = _run(library, daemon, "Produce the full track", project)
    assert len(result["actions"]) == 1, result["steps"]
    action = result["actions"][0]
    assert action["song"] and action["why"] == "Delay the bass"
    assert [p["bar"] for p in action["parts"]] == [1, 5, 9, 13, 5, 9, 13]
    assert not result["refused"]
    assert all(p["lengthBars"] == 4 for p in action["parts"])
    names = {tool["function"]["name"] for tool in daemon.requests[0]["tools"]}
    assert "place_passages" not in names and "bring_in" not in names


@pytest.mark.parametrize("fault", ["overlap", "export", "long", "unfinished", "same_round", "control"])
def test_song_does_not_publish_an_invalid_or_unreviewed_draft(library, fault):
    part = {"passport": "P2", "lane": "B2", "bar": 1, "lengthBars": 4, "repeat": 4}
    project = dict(_project(_three_sources(library)), production=True)
    project["lanes"][0]["clips"] = [{"id": "mine"}]
    parts = [part]
    if fault == "overlap":
        parts.append(dict(part, bar=8))
    if fault == "export":
        part["repeat"] = 32
    if fault == "long":
        part["lengthBars"] = 100
    draft = tool("draft_song", parts=parts, why="Test")
    finish = tool("finish_song", revision=1)
    rounds = [calls(draft), calls(finish)]
    if fault == "unfinished":
        rounds = [calls(draft)]
    if fault == "same_round":
        rounds = [calls(draft, finish)]
    if fault == "control":
        rounds = [calls(tool("place_passages", parts=_three_parts(), why="Bypass"))]
    daemon = FakeDaemon(_three_passage_calls(), *rounds, says("Done."))
    result = _run(library, daemon, "Create a song", project)
    assert not result["actions"], result["steps"]


def test_song_cannot_replace_an_explicit_source_section(library):
    daemon = FakeDaemon(
        _three_passage_calls(),
        calls(tool("draft_song", parts=[
            {"passport": "P3", "lane": "A3", "bar": 1, "lengthBars": 4},
        ], why="Use a different section")),
        says("Ready"),
    )
    result = _run(library, daemon, "Use S3 verse 1 bass", dict(_project(_three_sources(library)), production=True))
    assert not result["actions"]
    assert "ask before substituting" in result["steps"][-1]["error"]


def test_last_round_passages_get_a_composition_turn(library):
    daemon = FakeDaemon(
        *[calls(tool("search_library", query="Recording")) for _ in range(5)],
        _three_passage_calls(),
        calls(tool("place_passages", parts=_three_parts(), why="Layer the three passages.")),
    )
    out = _run(library, daemon, "arrange these", _project(_three_sources(library)))
    assert out["actions"][0]["type"] == "compose"
    assert [t["function"]["name"] for t in daemon.requests[-1]["tools"]] == ["place_passages"]


def test_song_recovers_previous_revision_with_tempo_and_lane_correction(library):
    drums = {"passport": "P2", "lane": "A4", "bar": 1, "lengthBars": 4}
    daemon = FakeDaemon(
        _three_passage_calls(),
        calls(tool("draft_song", bpm=123, parts=[drums], why="Start with drums")),
        calls(tool("draft_song", bpm=130, parts=[drums, drums], why="Overlap")),
        calls(tool("finish_song", revision=1)),
    )
    project = dict(_project(_three_sources(library)), production=True)
    result = _run(library, daemon, "Produce at 123 BPM", project)
    action, = result["actions"]
    assert action["bpm"] == 123 and action["parts"][0]["lane"] == "A2"
    assert "A4 to A2" in result["steps"][-3]["summary"]
    assert "Revision 1 remains" in result["steps"][-2]["error"]
    assert not result["refused"]


def test_song_routes_around_existing_vocal_on_drum_lane_and_kept_return(library):
    project = dict(_project(_three_sources(library)), production=True)
    project["lanes"][1]["clips"] = [{"id": "vocal", "startBar": 1, "endBar": 75.45}]
    project["lanes"][5]["clips"] = [{"id": "kept", "startBar": 67.61, "endBar": 71.97}]
    drums = {"passport": "P2", "lane": "A4", "bar": 1, "lengthBars": 4}
    daemon = FakeDaemon(
        _three_passage_calls(),
        calls(tool("draft_song", bpm=123, parts=[dict(drums, bar=65)], why="Return")),
        calls(tool("draft_song", bpm=123, parts=[dict(drums, repeat=16)], why="Build")),
        calls(tool("finish_song", revision=1)),
    )
    result = _run(library, daemon, "Produce at 123 BPM", project)
    assert "Both drums lanes" in result["steps"][-3]["error"]
    assert "A4 to B2" in result["steps"][-2]["summary"]
    assert {p["lane"] for p in result["actions"][0]["parts"]} == {"B2"}
