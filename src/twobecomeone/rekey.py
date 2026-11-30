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
The database is opened directly instead. A real run opens it read-write but
runs no migrations and no job recovery. A library whose schema is older than
this build's is refused rather than migrated.

Opening modes are deliberate:

* A real run uses ``mode=rw``. A plain ``connect`` creates an empty database in
  a directory that has none, and then reports an old schema; ``mode=rw``
  refuses instead, and the missing library is reported as ``no library at
  <data dir>``.
* A dry run opens the source read-only (``mode=ro``), copies it with
  ``sqlite3.Connection.backup`` into an in-memory database, closes the source
  at once, and does every read from that copy. The copy is transactionally
  consistent, so a writer holding the WAL open is never read mid-transaction:
  the dry run sees committed rows only. It never writes library data and the
  database file is byte-for-byte unchanged. It is honest, though, that SQLite
  may create the empty ``-wal``/``-shm`` sidecars that any reader of a WAL
  database creates; those are not library data and the dry run makes no other
  filesystem change.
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
    """Open the library without the service's migrations or recovery.

    ``mode=rw`` never creates a database. A dry run opens ``mode=ro``, copies
    the database into memory with the SQLite backup API, and closes the source
    at once; every read then comes from that transactionally consistent copy.
    The database file is not written. SQLite may create the empty ``-wal`` /
    ``-shm`` sidecars that any reader of a WAL database creates.
    """
    uri = db_path.resolve().as_uri()
    if readonly:
        source = sqlite3.connect(f"{uri}?mode=ro", uri=True, timeout=30)
        try:
            copy = sqlite3.connect(":memory:")
            source.backup(copy)
        finally:
            source.close()
        copy.execute("PRAGMA query_only=ON")
        copy.row_factory = sqlite3.Row
        return copy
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

    ``dry_run`` computes and reports the same rows without writing library
    data: it reads a transactionally consistent in-memory copy. Each track's
    update on a real run is its own transaction; a track whose media cannot be
    read is reported with an ``error`` and left unchanged.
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
