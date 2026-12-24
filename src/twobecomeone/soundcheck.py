"""Private, immutable rehearsal bounces. The project JSON is the publication marker."""
import json
import math
import struct
import sqlite3
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import numpy as np

from .arrangements import ArrangementStore
from .common import MAX_MEDIA_BYTES, ValidationError


def _pcm(block):
    b = np.frombuffer(block, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
    return ((b[:, 2] << 24 | b[:, 1] << 16 | b[:, 0] << 8) >> 8) / 8388608.0


def _measure(source, output):
    # Accept only the exact Studio encoder layout. Never serve arbitrary upload bytes.
    header = source.read(44)
    size = int.from_bytes(header[40:44], "little")
    if not 0 < size <= MAX_MEDIA_BYTES - 44 or size % 6 or header != struct.pack(
        "<4sI8sIHHIIHH4sI", b"RIFF", size + 36, b"WAVEfmt ", 16,
        1, 2, 48000, 288000, 6, 24, b"data", size,
    ):
        raise ValidationError("Expected a nonempty Studio 24-bit stereo 48 kHz WAV")
    output.write(header)
    peak = energy = 0
    remaining = size
    while remaining:
        block = source.read(min(remaining, 288000))
        if not block or len(block) % 6:
            raise ValidationError("Incomplete audition")
        output.write(block)
        remaining -= len(block)
        samples = _pcm(block)
        peak = max(peak, float(np.max(np.abs(samples))))
        energy += float(np.sum(samples * samples))
    if source.read(1):
        raise ValidationError("Unexpected bytes after audition")

    def db(value):
        return round(20 * math.log10(value), 2) if value else None

    return {"durationSec": size / 288000, "samplePeakDbfs": db(peak),
            "rmsDbfs": db(math.sqrt(energy / (size // 3)))}


class Soundcheck:
    def __init__(self, data_dir):
        self.root = Path(data_dir) / "soundcheck"
        self.drafts = ArrangementStore(self.root)

    def create(self, name, project, source):
        draft_id = uuid4().hex
        audio = self.root / f"{draft_id}.wav"
        report = self.root / f"{draft_id}.json"
        if not isinstance(project, dict) or not isinstance(project.get("clips"), list) or not 1 <= len(project["clips"]) <= 32:
            raise ValidationError("An audition needs 1 to 32 clips")
        try:
            with audio.open("xb") as output:
                measures = _measure(source, output)
            report.write_text(json.dumps(measures), encoding="utf-8")
            saved = self.drafts.save(draft_id, name, project)
        except BaseException:
            audio.unlink(missing_ok=True)
            report.unlink(missing_ok=True)
            raise
        return {**saved, "measures": measures}

    def get(self, draft_id):
        draft = self.drafts.get(draft_id)
        report = self.root / f"{draft_id}.json"
        return {**draft, "measures": json.loads(report.read_text(encoding="utf-8"))}

    def audio(self, draft_id):
        self.drafts.get(draft_id)
        return self.root / f"{draft_id}.wav"

    def waveform(self, draft_id):
        """Peak magnitude per equal-time bin, including older rehearsal WAVs."""
        with self.audio(draft_id).open("rb") as stream:
            frames = int.from_bytes(stream.read(44)[40:], "little") // 6
            count = min(96, frames)
            peaks = []
            for i in range(count):
                length = (i + 1) * frames // count - i * frames // count
                peak = 0
                while length:
                    n = min(length, 48000)
                    peak = max(peak, float(np.abs(_pcm(stream.read(n * 6))).max()))
                    length -= n
                peaks.append(round(peak, 5))
            return {"peaks": peaks}

    def memory(self, key=None, value=None):
        """Only explicit choices. A neutral vote removes that preference."""
        with closing(sqlite3.connect(self.root / "preferences.sqlite3")) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS choices (key TEXT PRIMARY KEY, value INTEGER)")
            if key is not None:
                if key not in ("vocals", "drums", "bass", "other"):
                    self.drafts.get(key)
                    if value == -1:
                        raise ValidationError("Keeper must be on or off")
                if type(value) is not int or value not in (-1, 0, 1):
                    raise ValidationError("Choose -1, 0 or 1")
                if value:
                    db.execute("INSERT OR REPLACE INTO choices VALUES (?, ?)", (key, value))
                else:
                    db.execute("DELETE FROM choices WHERE key = ?", (key,))
            rows = dict(db.execute("SELECT key, value FROM choices"))
            return {"keepers": [k for k in rows if len(k) == 32],
                    "levels": {k: v for k, v in rows.items() if len(k) != 32}}
