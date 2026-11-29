"""Re-key an existing Studio library through the real service API."""

from __future__ import annotations

import json
import sqlite3
import wave

import numpy as np
import pytest

from twobecomeone import cli, separator
from twobecomeone.rekey import rekey
from twobecomeone.studio import StudioService
from test_key_detection import MINOR_I_IV_V_I, MAJOR_I_IV_V_I, synth_progression

SR = 44100
KEY_COLUMNS = {"tonic", "mode", "confidence"}


def _write_wav(path, signal) -> None:
    pcm = np.clip(signal, -1.0, 1.0)
    interleaved = np.repeat(pcm, 2)
    data = (interleaved * 32767).astype("<i2").tobytes()
    with wave.open(str(path), "wb") as output:
        output.setnchannels(2)
        output.setsampwidth(2)
        output.setframerate(SR)
        output.writeframes(data)


def _db_rows(data_dir) -> dict[str, dict]:
    with sqlite3.connect(data_dir / "studio.sqlite3") as conn:
        conn.row_factory = sqlite3.Row
        return {row["id"]: dict(row) for row in conn.execute("SELECT * FROM tracks")}


def _corrupt(data_dir, track_id: str, *, tonic_override=None, mode_override=None) -> None:
    with sqlite3.connect(data_dir / "studio.sqlite3") as conn:
        conn.execute(
            "UPDATE tracks SET tonic = 'F', mode = 'major', confidence = 0.95, "
            "tonic_override = ?, mode_override = ? WHERE id = ?",
            (tonic_override, mode_override, track_id),
        )


@pytest.fixture
def library(tmp_path, monkeypatch):
    """Two imported tracks whose stored keys have been corrupted to F major."""
    # Import must not try to queue Demucs separation on this test machine.
    monkeypatch.setattr(separator, "demucs_available", lambda: False)

    data_dir = tmp_path / "data"
    service = StudioService(data_dir)
    try:
        tracks = []
        for tonic_pc, mode, offsets, filename in (
            (9, "minor", MINOR_I_IV_V_I, "a_minor.wav"),
            (2, "major", MAJOR_I_IV_V_I, "d_major.wav"),
        ):
            path = tmp_path / filename
            _write_wav(path, synth_progression(SR, tonic_pc, offsets, mode, bars=4))
            with path.open("rb") as source:
                tracks.append(service.ingest(source, filename))
    finally:
        service.close()

    # The service itself must have detected the true keys first.
    assert (tracks[0]["key"]["tonic"], tracks[0]["key"]["mode"]) == ("A", "minor")
    assert (tracks[1]["key"]["tonic"], tracks[1]["key"]["mode"]) == ("D", "major")

    _corrupt(data_dir, tracks[0]["id"], tonic_override="C", mode_override="major")
    _corrupt(data_dir, tracks[1]["id"])
    return data_dir, tracks


def test_rekey_corrects_keys_and_keeps_overrides(library):
    data_dir, tracks = library
    before = _db_rows(data_dir)
    assert before[tracks[0]["id"]]["tonic"] == "F"

    rows = rekey(data_dir)
    assert len(rows) == 2
    by_id = {row["track_id"]: row for row in rows}

    a_row = by_id[tracks[0]["id"]]
    assert a_row["name"] == "a_minor.wav"
    assert (a_row["before"]["tonic"], a_row["before"]["mode"]) == ("F", "major")
    assert (a_row["after"]["tonic"], a_row["after"]["mode"]) == ("A", "minor")
    assert a_row["overridden"] is True

    d_row = by_id[tracks[1]["id"]]
    assert (d_row["after"]["tonic"], d_row["after"]["mode"]) == ("D", "major")
    assert d_row["overridden"] is False

    after = _db_rows(data_dir)
    for track_id, row in by_id.items():
        assert (after[track_id]["tonic"], after[track_id]["mode"]) == (
            row["after"]["tonic"], row["after"]["mode"]
        )
        assert after[track_id]["confidence"] == pytest.approx(row["after"]["confidence"])

        # Nothing except the three detected-key columns may change.
        changed = {
            key for key in before[track_id]
            if before[track_id][key] != after[track_id][key]
        }
        assert changed <= KEY_COLUMNS, changed

    # Overrides are the musician's: kept exactly.
    assert after[tracks[0]["id"]]["tonic_override"] == "C"
    assert after[tracks[0]["id"]]["mode_override"] == "major"
    assert after[tracks[1]["id"]]["tonic_override"] is None
    assert after[tracks[1]["id"]]["mode_override"] is None


def test_rekey_dry_run_writes_nothing(library):
    data_dir, tracks = library

    rows = rekey(data_dir, dry_run=True)
    assert {row["track_id"] for row in rows} == {track["id"] for track in tracks}
    assert all(row["after"]["tonic"] in {"A", "D"} for row in rows)

    unchanged = _db_rows(data_dir)
    for track in tracks:
        stored = unchanged[track["id"]]
        assert (stored["tonic"], stored["mode"], stored["confidence"]) == (
            "F", "major", 0.95
        )


def test_rekey_cli_json_reports_the_changes(library, capsys):
    data_dir, tracks = library

    assert cli.main(["rekey", "--data-dir", str(data_dir), "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert {row["track_id"] for row in payload} == {track["id"] for track in tracks}
    assert {row["after"]["tonic"] for row in payload} == {"A", "D"}
