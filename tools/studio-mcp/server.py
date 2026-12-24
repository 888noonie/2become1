# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp==1.30.0"]
# ///
"""Local Studio collaborator. One private draft per stdio connection."""
import json
import os
from pathlib import Path
import re
import subprocess
from uuid import uuid4

import httpx
from mcp.server.fastmcp import FastMCP

mcp = FastMCP("2 Become 1")
port = int(os.environ.get("STUDIO_PORT", "8765"))
api = httpx.Client(base_url=f"http://127.0.0.1:{port}/api/", trust_env=False)
drafts = {}


def read(path, **params):
    return api.get(path, params=params).raise_for_status().json()


def identifier(value):
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", value):
        raise ValueError("Invalid Studio ID")
    return value


@mcp.tool()
def library(query: str = "", offset: int = 0) -> dict[str, object]:
    """Search recordings and stem labels. Returns tempo, key and recording IDs."""
    page = read("tracks", q=query, offset=offset, limit=25)
    fields = ("id", "name", "bpm", "key", "duration", "match")
    page["items"] = [{k: row[k] for k in fields if k in row} for row in page["items"]]
    return page


@mcp.tool()
def stems(track_id: str) -> dict[str, object]:
    """Inspect available stem sets and roles for a Library recording."""
    return read(f"tracks/{identifier(track_id)}/stems")


def memory_path():
    root = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    return root / "2become1-mcp" / f"passages-{port}.sqlite3"


@mcp.tool()
def find_passages(query: str = "", bpm: float | None = None, role: str = "",
                  reference: str = "", tolerance: float = .05, limit: int = 3) -> dict[str, object]:
    """Retrieve local evidence for the Producer. Use short keywords, not lyrics.
    Role drums includes percussion. Other roles are bass, vocals, percussion, other.
    BPM includes half/double hypotheses. Pass a previous passage_id as reference
    to find similar activity in other stems. No playback, cloud call or edits.
    """
    from recall import search

    return search(memory_path(), read, query, bpm, role, reference, tolerance, limit)


@mcp.tool()
def remember_passage(passage_id: str, note: str) -> dict[str, object]:
    """Only on request, keep a local musical cue for a retrieved passage.
    Replaces the cue. Empty text deletes it. Never store lyrics or private details.
    """
    from recall import remember

    return remember(memory_path(), passage_id, note)


@mcp.tool()
def spotlight(stem_set_id: str, focus: str, receding: str) -> dict[str, object]:
    """Find up to three times focus rises as receding falls in one set.
    Estimates from median waveform peaks, not perceived loudness or listening.
    Use stems to choose two roles. No audio or lyrics returned.
    """
    from spotlight import exchanges

    key = identifier(stem_set_id)
    card = read(f"stem-sets/{key}")
    roles = {stem["name"] for stem in card["stems"]} - {"full"}
    if focus == receding or not {focus, receding} <= roles:
        raise ValueError("Choose two distinct available stem roles")
    waves = {}
    for role in (focus, receding):
        response = api.get(f"stems/{key}/waveform", params={"name": role}, timeout=45)
        waves[role] = response.raise_for_status().json()
    return {
        "track": card["track_name"], "stemSetId": key, "method": card["method"],
        "rising": focus, "falling": receding,
        **exchanges(waves, key, focus, receding),
    }


@mcp.tool()
def arrangements() -> dict[str, object]:
    """List saved songs. Unsaved browser edits are private to that tab."""
    return read("arrangements")


@mcp.tool()
def inspect_song(song_id: str) -> dict[str, object]:
    """Read saved project including clips, source timing, lanes, EQ and automation."""
    return read(f"arrangements/{identifier(song_id)}")


@mcp.tool()
def try_take(commands: list[dict], song_id: str = "", draft_id: str = "",
             audition_id: str = "") -> dict[str, object]:
    """Preview a batch on a saved song, previous draft, private audition or blank song if neither.
    Commands use EditEngine syntax, e.g. [{"name":"setTrackVolume","args":{"trackIndex":0,"volumeDb":-3}}].
    Supports clip edits, fades, tempo, EQ, automation and loadStemToTrack.
    Successful preview replaces the previous private draft. No playback or save.
    """
    if sum(map(bool, (song_id, draft_id, audition_id))) > 1:
        raise ValueError("Choose one starting point")
    project = drafts[draft_id] if draft_id else inspect_song(song_id)["project"] if song_id else None
    if audition_id:
        project = read(f"auditions/{identifier(audition_id)}")["project"]
    result = subprocess.run(
        ["node", Path(__file__).with_name("edit.mjs")],
        input=json.dumps(dict(project=project, commands=commands)),
        capture_output=True, text=True, timeout=15,
    )
    if result.returncode:
        raise ValueError(result.stderr[:1500])
    take = json.loads(result.stdout)
    token = uuid4().hex
    drafts.clear()
    drafts[token] = take
    return {"draft_id": token, "project": take}


@mcp.tool()
def auditions() -> dict[str, object]:
    """List private bounces, keeper IDs and explicit role preferences in dB."""
    return {**read("auditions"), **read("auditions/memory")}


@mcp.tool()
def review_audition(audition_id: str) -> dict[str, object]:
    """Measure handoffs and read the project for refinement. No playback."""
    path = f"auditions/{identifier(audition_id)}"
    return {**read(path), "transitions": api.get(path + "/transitions", timeout=60).raise_for_status().json()}


@mcp.tool()
def render_audition(draft_id: str, name: str, use_memory: bool = False) -> dict[str, object]:
    """Bounce a try_take draft privately in Soundcheck. No playback or Open saved write.
    Set use_memory to apply the musician's explicit role gain choices once.
    """
    project = drafts[draft_id]
    for asset in project["assets"].values():
        if not re.fullmatch(r"/api/(?:stems/[A-Za-z0-9_-]{1,80}/audio\?name=[a-z]+(?:&[a-z]+=[0-9.]+)*|tracks/[A-Za-z0-9_-]{1,80}/audio)",
                            asset["bufferReference"]):
            raise ValueError("Expected local Studio audio")
    memory = read("auditions/memory")["levels"] if use_memory else {}
    result = subprocess.run(
        ["node", Path(__file__).with_name("render.mjs")],
        input=json.dumps(dict(project=project, name=name, port=port, memory=memory)),
        capture_output=True, text=True, timeout=600,
    )
    if result.returncode:
        raise ValueError(result.stderr[:1500])
    return json.loads(result.stdout)


@mcp.tool()
def save_copy(draft_id: str, name: str) -> dict[str, object]:
    """On the musician's request, save the preview under a fresh ID. Open in Arrangement."""
    song_id = "take-" + uuid4().hex
    body = {"name": name, "project": drafts[draft_id]}
    api.put(f"arrangements/{song_id}", json=body).raise_for_status()
    return {"id": song_id, "name": inspect_song(song_id)["name"]}


if __name__ == "__main__":
    mcp.run()
