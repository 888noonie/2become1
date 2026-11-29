"""Recompute the stored key labels of an existing Studio library.

Tracks imported before the key-detection rewrite carry a tonic/mode/confidence
derived from 46 ms frames whose low bins collapsed onto fixed pitch classes
(see ``analyzer.detect_key``). This module decodes each stored original mix,
runs the current detector, and updates only the three detected-key columns.

Musician overrides (``tonic_override`` / ``mode_override``) are never touched:
they remain the effective key, exactly as the Library shows it.
"""

from __future__ import annotations

from pathlib import Path

from . import analyzer
from .common import UserError
from .studio import StudioService

# decode_mono's default, the same rate import and ``analyze`` use.
ANALYSIS_SR = 22050


def _key_dict(tonic, mode, confidence) -> dict:
    return {"tonic": tonic, "mode": mode, "confidence": confidence}


def rekey(data_dir: str | Path | None, *, dry_run: bool = False) -> list[dict]:
    """Recompute tonic/mode/confidence for every stored track.

    ``dry_run`` computes and reports the same rows without writing. Each
    track's update is its own transaction; a track whose media cannot be read
    is reported with an ``error`` and left unchanged.
    """
    service = StudioService(data_dir)
    rows: list[dict] = []
    try:
        with service._connect() as conn:
            tracks = conn.execute(
                """SELECT id, original_name, display_name, tonic, mode, confidence,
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
                path = service.track_path(track_id)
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
                with service._connect() as conn:
                    conn.execute(
                        """UPDATE tracks SET tonic = ?, mode = ?, confidence = ?
                           WHERE id = ?""",
                        (after["tonic"], after["mode"], after["confidence"], track_id),
                    )
            rows.append(row)
        return rows
    finally:
        service.close()
