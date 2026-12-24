"""Read short windows of the actual private bounce at internal clip boundaries."""
import math
import wave

import numpy as np
from scipy.signal import butter, sosfilt

from .common import ValidationError

RATE = 48000
HALF = RATE // 2
LOW = butter(4, 180, fs=RATE, output="sos")


def _level(samples):
    power = float(np.mean(samples * samples))
    return round(10 * math.log10(power), 1) if power else None


def _window(audio, frame):
    audio.setpos(frame - HALF)
    raw = audio.readframes(2 * HALF)
    if len(raw) != RATE * 6:
        raise ValidationError("Incomplete transition audio")
    b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
    signal = ((b[:, 2] << 24 | b[:, 1] << 16 | b[:, 0] << 8) >> 8).reshape(-1, 2) / 8388608.0
    bass = sosfilt(LOW, signal, axis=0)
    before, after = _level(signal[:HALF]), _level(signal[HALF:])
    low_before, low_after = _level(bass[:HALF]), _level(bass[HALF:])
    # Keep silence distinct from a very low reading. Never report infinite dB.
    jump = round(after - before, 1) if None not in (before, after) else None
    flags = []
    if before is None or after is None:
        flags.append("Silent half-second")
    elif abs(jump) >= 6:
        flags.append("Level step")
    if low_before is not None and low_after is not None and low_after > -36 and low_after - low_before >= 6:
        flags.append("Low end rises")
    if before is not None and after is not None and min(before, after) > -45:
        middle = _level(signal[HALF - 2400:HALF + 2400])
        if middle is None or middle < min(before, after) - 12:
            flags.append("Brief dip")
    return dict(before=before, after=after, jump=jump, lowBefore=low_before,
                lowAfter=low_after, flags=flags)


def transition_report(project, path):
    try:
        bpm = project["transport"]["masterBpm"]
        tracks = project["tracks"]
        solo = any(t.get("solo") for t in tracks)
        spans = []
        for clip in project["clips"]:
            i = clip["trackIndex"]
            track = tracks[i]
            if clip.get("muted") or not (track.get("solo") if solo else not track.get("mute")):
                continue
            start = round(clip["timelineStartBeat"] * 60 / bpm * RATE)
            end = round((clip["timelineStartBeat"] + clip["durationBeats"]) * 60 / bpm * RATE)
            spans.append((start, end, clip["id"], track["name"]))
    except (KeyError, TypeError, ValueError, IndexError, ArithmeticError, AttributeError) as exc:
        raise ValidationError("Cannot read the audition timeline") from exc
    rows = []
    with wave.open(str(path), "rb") as audio:
        last = max((end for _, end, *_ in spans), default=0)
        cache = {}
        for start, end, clip_id, label in spans:
            for frame, edge in [(start, "in"), (end, "out")]:
                if frame < HALF or frame >= last or frame + HALF > audio.getnframes():
                    continue
                if frame not in cache:
                    cache[frame] = _window(audio, frame)
                others = [name for a, b, other, name in spans if other != clip_id and a < frame < b]
                rows.append(dict(at=frame / RATE, clipId=clip_id, edge=edge, lane=label,
                                 overlaps=others, **cache[frame]))
    return {"items": sorted(rows, key=lambda row: row["at"])}
