"""Local passage retrieval. Studio owns identity, labels and availability."""
from contextlib import closing
import json
import math
import re
import sqlite3

from spotlight import envelope

ROLES = ("drums", "percussion", "bass", "other", "vocals")


def words(text):
    tokens = set(re.findall(r"\w+", text.casefold()))
    if tokens & {"percussionist", "percussion", "shaker", "tambourine", "conga", "maracas"}:
        tokens.add("percussion")
    if tokens & {"drum", "drummer", "drums"}:
        tokens.add("drums")
    return dict.fromkeys(tokens, 1)


def cosine(a, b):
    scale = math.hypot(*a.values()) * math.hypot(*b.values())
    return sum(v * b.get(k, 0) for k, v in a.items()) / scale if scale else 0


def passages(wave, key, role):
    peaks = envelope(wave, key, role)
    duration = wave["duration_sec"]
    if not 0 < duration < math.inf:
        raise ValueError("Invalid duration")
    step = duration / len(peaks)
    ceiling = max(peaks)
    if ceiling < .001:
        return
    for start in range(0, max(1, math.ceil(duration - 8)), 4):
        end = min(start + 12, duration)
        segment = peaks[round(start / step):round(end / step)]
        n = len(segment)
        if n < 8 or max(segment) < max(.001, ceiling * .1):
            continue
        profile = {}
        for i in range(8):
            part = segment[i*n//8:(i+1)*n//8]
            profile[str(i)] = sum(part) / len(part) / ceiling
        density = sum(p >= ceiling * .2 for p in segment) / n
        profile.update(active=density, quiet=1-density)
        yield start, end, profile


def catalogue(read, roles):
    for role in roles:
        offset = 0
        while True:
            page = read("tracks", q=role, offset=offset, limit=50)
            for track in page["items"]:
                for stem in track.get("match", {}).get("stems", []):
                    if (stem["role"] == role and stem["available"]
                            and stem["method"] in ("imported", "demucs")):
                        yield stem, track.get("bpm")
            offset += len(page["items"])
            if offset >= page["total"]:
                break
            if not page["items"]:
                raise ValueError("Library pagination stalled")


def connect(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=15)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS clips (
            id TEXT PRIMARY KEY, stem TEXT, role TEXT, start INTEGER,
            end REAL, profile TEXT, revision TEXT);
        CREATE INDEX IF NOT EXISTS by_stem ON clips(stem, role);
        CREATE TABLE IF NOT EXISTS memories (
            id TEXT PRIMARY KEY, revision TEXT, note TEXT);
    """)
    return db


def remember(path, passage_id, note):
    note = note.strip()
    if len(note) > 300:
        raise ValueError("Use at most 300 characters")
    with closing(connect(path)) as db, db:
        if note:
            row = db.execute("SELECT revision FROM clips WHERE id=?", (passage_id,)).fetchone()
            if not row:
                raise ValueError("Find the passage first")
            db.execute("INSERT OR REPLACE INTO memories VALUES(?,?,?)", (passage_id, row[0], note))
        else:
            db.execute("DELETE FROM memories WHERE id=?", (passage_id,))
    return {"passage_id": passage_id, "remembered": bool(note)}


def search(path, read, query="", bpm=None, role="", reference="", tolerance=.05, limit=3):
    if role and role not in ROLES:
        raise ValueError("Unknown stem role")
    if not 1 <= limit <= 20 or not 0 <= tolerance <= .25 or (bpm is not None and not 1 <= bpm <= 500):
        raise ValueError("Invalid limit, tempo or tolerance")
    roles = ("drums", "percussion") if role == "drums" else (role,) if role else ROLES
    candidates = []
    missing_tempo = 0
    target = words(query)
    with closing(connect(path)) as db:
        for stem, tempo in catalogue(read, roles):
            key, r = stem["stem_set_id"], stem["role"]
            if not re.fullmatch(r"[a-zA-Z0-9_-]+", key):
                raise ValueError("Invalid stem identity")
            wave = read(f"stems/{key}/waveform", name=r)
            rev = json.dumps([1, wave["source"], wave["duration_sec"], wave["bins"]])
            with db:
                if not db.execute("SELECT 1 FROM clips WHERE stem=? AND role=? AND revision=?",
                                  (key, r, rev)).fetchone():
                    db.execute("DELETE FROM clips WHERE stem=? AND role=?", (key, r))
                    db.executemany("INSERT INTO clips VALUES(?,?,?,?,?,?,?)", (
                        (f"{key}/{r}/{start}", key, r, start, end, json.dumps(vec), rev)
                        for start, end, vec in passages(wave, key, r)))
            if bpm and not tempo:
                missing_tempo += 1
            for pid, start, end, profile, note in db.execute("""
                SELECT c.id, start, end, profile, note FROM clips c LEFT JOIN memories m
                ON m.id=c.id AND m.revision=c.revision WHERE stem=? AND role=? AND c.revision=?
            """, (key, r, rev)):
                candidates.append((pid, stem, tempo, start, end, json.loads(profile), note))
    anchor = next((c for c in candidates if c[0] == reference), None)
    if reference and not anchor:
        raise ValueError("Reference unavailable in selected roles")
    best = {}
    for pid, stem, tempo, start, end, vec, note in candidates:
        identity = (stem["stem_set_id"], stem["role"])
        if anchor and identity == (anchor[1]["stem_set_id"], anchor[1]["role"]):
            continue
        factor, error = 1, 0
        if bpm:
            if not tempo:
                continue
            factor = min((1, .5, 2), key=lambda f: abs(tempo*f - bpm))
            error = abs(tempo*factor / bpm - 1)
            if error > tolerance + 1e-9:
                continue
        label = stem["display_name"] or stem["role"]
        match = max(cosine(target, words(v)) for v in (label, stem["track_name"], note or "", stem["role"]))
        if target and not match:
            continue
        similarity = cosine(vec, anchor[5]) if anchor else 0
        score = match + similarity - error + .01 * vec["active"]
        if identity in best and best[identity][0] >= score:
            continue
        best[identity] = (score, dict(passage_id=pid, track=stem["track_name"], label=label,
            stem_set_id=identity[0], role=identity[1], method=stem["method"],
            start_sec=start, end_sec=end, recording_bpm=tempo, tempo_factor=factor if bpm else None,
            activity=round(vec["active"], 3), profile_cosine=round(similarity, 3) if anchor else None,
            text_cosine=round(match, 3) if target else None, note=note))
    ranked = sorted(best.values(), key=lambda pair: -pair[0])
    return dict(matches=[v for _, v in ranked[:limit]], matching_stems=len(best),
                missing_tempo=missing_tempo, indexed_windows=len(candidates),
                caution="Recording tempo only. Activity is a peak estimate. Audition before placing.")
