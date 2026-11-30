"""Recompute the stored key labels of an existing Studio library.

Tracks imported before the key-detection rewrite carry a tonic/mode/confidence
derived from 46 ms frames whose low bins collapsed onto fixed pitch classes
(see ``analyzer.detect_key``). This module decodes each stored original mix,
runs the current detector, and updates only the three detected-key columns.

Musician overrides (``tonic_override`` / ``mode_override``) are never touched:
they remain the effective key, exactly as the Library shows it.

This tool works on a live library, so it never constructs ``StudioService``:
that constructor runs migrations and ``JobStore.mark_interrupted_on_startup()``
and would mark a separation that is running in the open Studio as interrupted.
The database is opened directly instead. ``dry_run`` opens it read-only and
writes nothing at all; a real run opens it read-write but still runs no
migrations and no job recovery. A library whose schema is older than this
build's is refused rather than migrated.

Opening modes are deliberate, because both a dry run and a real run used to
have filesystem effects beyond the contract:

* A real run uses ``mode=rw``. A plain ``connect`` creates an empty database in
  a directory that has none, and then reports an old schema; ``mode=rw``
  refuses instead, and the missing library is reported as ``no library at
  <data dir>``.
* A dry run uses ``mode=ro``. On a *closed* WAL library (no ``-wal`` file) a
  plain ``mode=ro`` open still creates ``-wal`` and ``-shm``, so it also asks
  for ``immutable=1``: no locking, no journal, no bytes written. That is safe
  only when no writer can be mid-transaction. In WAL mode every in-flight
  write lives in the ``-wal`` file, and the file exists for as long as a writer
  connection is open, so "no ``-wal``" means there is nothing uncommitted to
  miss. If ``-wal`` does exist (a live Studio) the open is a normal ``mode=ro``
  with the sidecars already on disk: it reads committed rows and creates no
  new file. A writer that starts between that check and the open can only add
  a ``-wal`` after we opened immutable; we then read the last committed
  checkpoint, which is a consistent (if slightly older) snapshot and never a
  write.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

from . import analyzer, migrations
from .common import UserError
from .studio import default_data_dir

# decode_mono's default, the same rate import and ``analyze`` use.
ANALYSIS_SR = 22050


def _key_dict(tonic, mode, confidence) -> dict:
    return {"tonic": tonic, "mode": mode, "confidence": confidence}


def _data_dir(data_dir: str | Path | None) -> Path:
    return Path(data_dir) if data_dir else default_data_dir()


def _open_database(db_path: Path, *, readonly: bool) -> sqlite3.Connection:
    """Open the library database without the service's migrations or recovery.

    ``mode=rw`` never creates a database; ``mode=ro`` never writes a byte, and
    on a closed WAL library ``immutable=1`` keeps it from creating sidecars.
    """
    uri = db_path.resolve().as_uri()
    if readonly:
        wal = db_path.parent / (db_path.name + "-wal")
        query = "mode=ro" if wal.exists() else "mode=ro&immutable=1"
        conn = sqlite3.connect(f"{uri}?{query}", uri=True, timeout=30)
        conn.execute("PRAGMA query_only=ON")
    else:
        conn = sqlite3.connect(f"{uri}?mode=rw", uri=True, timeout=30)
    conn.row_factory = sqlite3.Row
    return conn


def _schema_version(conn: sqlite3.Connection) -> int:
    """The highest applied migration, or -1 when the library predates them."""
    try:
        row = conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()
    except sqlite3.OperationalError:
        return -1
    return int(row[0]) if row and row[0] is not None else -1


def _track_media_path(track_id: str, stored: Any, track_dir: Path) -> Path:
    """The same managed-file check ``StudioService.track_path`` makes."""
    path = Path(str(stored or ""))
    if not path.is_file() or track_dir.resolve() not in path.resolve().parents:
        raise UserError(f"track media is unavailable: {track_id}")
    return path


def rekey(data_dir: str | Path | None, *, dry_run: bool = False) -> list[dict]:
    """Recompute tonic/mode/confidence for every stored track.

    ``dry_run`` computes and reports the same rows without writing. Each
    track's update is its own transaction; a track whose media cannot be read
    is reported with an ``error`` and left unchanged.
    """
    data_dir = _data_dir(data_dir)
    db_path = data_dir / "studio.sqlite3"
    track_dir = data_dir / "tracks"
    if not db_path.is_file():
        # A missing library is never an empty database to migrate.
        raise UserError(f"no library at {data_dir}")
    try:
        conn = _open_database(db_path, readonly=dry_run)
    except sqlite3.OperationalError as exc:
        raise UserError(f"there is no readable Studio library at {data_dir}") from exc

    rows: list[dict] = []
    try:
        expected = migrations.latest_version()
        found = _schema_version(conn)
        if found < expected:
            raise UserError(
                f"this library's schema is older than this build expects "
                f"({found} < {expected}); open the Studio once to migrate it, "
                "then run rekey again"
            )

        tracks = conn.execute(
            """SELECT id, original_name, display_name, path, tonic, mode, confidence,
                      tonic_override, mode_override
               FROM tracks ORDER BY created_at ASC"""
        ).fetchall()

        for track in tracks:
            track_id = track["id"]
            name = track["display_name"] or track["original_name"]
            before = _key_dict(track["tonic"], track["mode"], track["confidence"])
            overridden = (
                track["tonic_override"] is not None
                or track["mode_override"] is not None
            )
            row = {
                "track_id": track_id,
                "name": name,
                "before": before,
                "after": before,
                "overridden": overridden,
            }
            try:
                path = _track_media_path(track_id, track["path"], track_dir)
                signal = analyzer.decode_mono(path, ANALYSIS_SR)
                detected = analyzer.detect_key(signal, ANALYSIS_SR)
            except (UserError, OSError) as exc:
                row["error"] = str(exc)
                rows.append(row)
                continue

            after = _key_dict(
                detected["tonic"], detected["mode"], float(detected["confidence"])
            )
            row["after"] = after
            if not dry_run:
                # One transaction for this track, and only these three columns.
                with conn:
                    conn.execute(
                        """UPDATE tracks SET tonic = ?, mode = ?, confidence = ?
                           WHERE id = ?""",
                        (after["tonic"], after["mode"], after["confidence"], track_id),
                    )
            rows.append(row)
        return rows
    finally:
        conn.close()
