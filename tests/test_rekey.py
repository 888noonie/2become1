"""Re-key an existing Studio library through the real service API."""

from __future__ import annotations

import gc
import json
import sqlite3
import wave

import numpy as np
import pytest

from twobecomeone import cli, separator
from twobecomeone.common import UserError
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


# ---------------------------------------------------------------------------
# audit regression (2026-11-29): rekey must not touch a live library's jobs
# ---------------------------------------------------------------------------

def _add_live_jobs(data_dir) -> None:
    conn = sqlite3.connect(data_dir / "studio.sqlite3")
    try:
        for job_id, status in (("job-queued", "queued"), ("job-running", "running")):
            conn.execute(
                "INSERT INTO jobs (id, kind, status, stage, progress, message,"
                " request_json, created_at, updated_at)"
                " VALUES (?, 'separate', ?, ?, 0, 'Waiting', '{}', 1.0, 1.0)",
                (job_id, status, status),
            )
        conn.commit()
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        conn.close()


def _job_statuses(data_dir) -> dict[str, str]:
    conn = sqlite3.connect(data_dir / "studio.sqlite3")
    try:
        return {
            row[0]: row[1]
            for row in conn.execute("SELECT id, status FROM jobs ORDER BY id")
        }
    finally:
        conn.close()


def _listing(data_dir):
    """Every entry in the data dir with the facts a write would disturb."""
    out = {}
    for path in sorted(data_dir.iterdir()):
        stat = path.stat()
        out[path.name] = (path.is_dir(), stat.st_size, stat.st_mtime_ns)
    return out


def test_a_dry_run_leaves_a_closed_library_bytes_and_rows_unchanged(library):
    """A dry run reads a copy: the db bytes and rows stay, only sidecars may appear."""
    data_dir, tracks = library
    # The fixture's helper connections are gone once there are no cycles left.
    gc.collect()
    db = data_dir / "studio.sqlite3"
    assert db.exists()
    assert not (data_dir / "studio.sqlite3-wal").exists()
    assert not (data_dir / "studio.sqlite3-shm").exists()
    before_bytes = db.read_bytes()
    before_mtime = db.stat().st_mtime_ns
    before_rows = _db_rows(data_dir)
    before_names = set(_listing(data_dir))

    rows = rekey(data_dir, dry_run=True)
    # Observe the directory before any later connection can checkpoint the
    # reader's sidecars away.
    after_names = set(_listing(data_dir))
    sidecar_sizes = {
        name: (data_dir / name).stat().st_size
        for name in after_names - before_names
    }

    assert {row["track_id"] for row in rows} == {track["id"] for track in tracks}
    assert db.read_bytes() == before_bytes
    assert db.stat().st_mtime_ns == before_mtime
    assert _db_rows(data_dir) == before_rows

    # A reader of a WAL database may create its sidecars; nothing else appears.
    assert set(sidecar_sizes) <= {"studio.sqlite3-wal", "studio.sqlite3-shm"}
    for name, size in sidecar_sizes.items():
        # The -wal is empty and the -shm is SQLite's fixed WAL-index header.
        assert size in (0, 32768), (name, size)


def test_a_real_run_with_no_library_errors_and_creates_nothing(tmp_path):
    """Never let sqlite create an empty database and then report a schema."""
    data_dir = tmp_path / "empty"
    data_dir.mkdir()

    for dry_run in (False, True):
        with pytest.raises(UserError) as caught:
            rekey(data_dir, dry_run=dry_run)
        assert "no library at" in str(caught.value)
        assert "empty" in str(caught.value)
        assert list(data_dir.iterdir()) == []


def test_a_dry_run_reads_committed_rows_from_a_live_wal_library(library):
    """A Studio holding the WAL open has committed rows rekey must still see."""
    data_dir, tracks = library
    db = data_dir / "studio.sqlite3"
    writer = sqlite3.connect(db)
    try:
        writer.execute(
            "UPDATE tracks SET tonic = 'F', mode = 'major', confidence = 0.95 "
            "WHERE id = ?",
            (tracks[1]["id"],),
        )
        writer.commit()
        # An uncommitted change that must never be read by the dry run.
        writer.execute(
            "UPDATE tracks SET tonic = 'C' WHERE id = ?",
            (tracks[1]["id"],),
        )
        assert (data_dir / "studio.sqlite3-wal").exists()

        rows = rekey(data_dir, dry_run=True)
        by_id = {row["track_id"]: row for row in rows}
        assert all("error" not in row for row in rows), rows
        assert by_id[tracks[1]["id"]]["before"]["tonic"] == "F"
        assert by_id[tracks[1]["id"]]["after"]["tonic"] == "D"
        assert (data_dir / "studio.sqlite3-wal").exists()
    finally:
        writer.close()


def test_a_dry_run_sees_a_commit_that_lands_while_it_opens(library, monkeypatch):
    """The immutable branch read the last checkpoint, not a live commit."""
    data_dir, tracks = library
    db = data_dir / "studio.sqlite3"
    gc.collect()
    assert not (data_dir / "studio.sqlite3-wal").exists()

    original_connect = sqlite3.connect
    holders = {}

    def connect_with_a_racing_writer(database, *args, **kwargs):
        if not holders:
            writer = original_connect(db)
            writer.execute(
                "UPDATE tracks SET tonic = 'E', mode = 'major', confidence = 0.95 "
                "WHERE id = ?",
                (tracks[1]["id"],),
            )
            writer.commit()  # committed, and still only in the -wal file
            holders["writer"] = writer
        return original_connect(database, *args, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", connect_with_a_racing_writer)
    try:
        rows = rekey(data_dir, dry_run=True)
    finally:
        writer = holders.get("writer")
        if writer is not None:
            writer.close()

    by_id = {row["track_id"]: row for row in rows}
    assert by_id[tracks[1]["id"]]["before"]["tonic"] == "E", (
        "a consistent copy must include a commit made before the read began"
    )


def test_rekey_never_marks_a_live_separation_interrupted(library):
    """Constructing StudioService would run restart recovery on someone's jobs."""
    data_dir, tracks = library
    _add_live_jobs(data_dir)
    db = data_dir / "studio.sqlite3"
    before_bytes = db.read_bytes()
    before_mtime = db.stat().st_mtime_ns

    rows = rekey(data_dir, dry_run=True)
    assert all("error" not in row for row in rows), rows
    # A dry run writes nothing at all.
    assert db.read_bytes() == before_bytes
    assert db.stat().st_mtime_ns == before_mtime
    assert _job_statuses(data_dir) == {
        "job-queued": "queued", "job-running": "running",
    }

    rows = rekey(data_dir)
    assert all("error" not in row for row in rows), rows
    assert {row["after"]["tonic"] for row in rows} == {"A", "D"}
    # A real run writes keys, never job recovery.
    assert _job_statuses(data_dir) == {
        "job-queued": "queued", "job-running": "running",
    }
