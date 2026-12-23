"""Local-first service and job layer for 2become1 Studio.

The CLI and web app share this module instead of wrapping one another. It owns
safe media ingestion, persistent project metadata, and the job engine that
protects a laptop GPU from concurrent Demucs jobs.

Phase 1: job persistence/lifecycle now lives in :mod:`twobecomeone.jobs`
(``JobStore`` + ``JobEngine``). This module keeps the media/library facade and
the render orchestration, delegating job state transitions to the engine.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unicodedata
import uuid
from dataclasses import asdict, dataclass, field, fields as dataclass_fields
from pathlib import Path
from typing import Any, BinaryIO

from . import __version__, analyzer, assembler, beatgrid, ghost_assets, matching, media, migrations, projects, separator, sources, stem_crate, stem_crate_truth, stem_stack
from .action_store import ActionStore
from .common import (
    MAX_MEDIA_BYTES,
    CapabilityError,
    ConflictError,
    NotFoundError,
    PayloadTooLargeError,
    UserError,
    log,
)
from .contracts import TERMINAL_JOB_STATES, JobKind

# A display name is the label the PM sees. It is not the file name, the
# content hash, or the track id. Longer text is rejected rather than cut,
# so a saved name is the name that was submitted.
_TRACK_DISPLAY_NAME_LIMIT = 200
# A stem name is a label on an existing role, never a replacement for the
# role token used by paths_json and the audio route. Same limit and character
# rules as a track label; oversized text is rejected rather than cut.
_STEM_DISPLAY_NAME_LIMIT = 200
_STEM_NAME_ROLES = (
    frozenset(projects.DEMUCS_VARIANTS)
    | frozenset(projects.CENTER_SIDE_VARIANTS)
    | frozenset(projects.OWNER_SINGLE_VARIANTS)
)
_STEM_ROLE_ORDER = (
    "vocals", "drums", "bass", "other", "percussion", "center", "sides",
)
# The Stem Desk plays through one 48 kHz context. A window is estimated at
# the higher of the file rate and that context rate, so a section is refused
# before ffmpeg runs when the decoded float buffer would not fit.
_DESK_PLAYBACK_RATE = 48000
_SECTION_SECONDS = frozenset({30, 60, 90})
_SECTION_START_MAX = 60 * 60
_DEFAULT_STEM_DECODED_BYTES = 40 * 1024 * 1024
# Storage may hold a stem the explicit full-length desk can play. The default
# load still cuts a section instead of decoding the whole file.
_STORED_STEM_BYTES = 128 * 1024 * 1024
_STORED_STEM_DECODED_BYTES = 128 * 1024 * 1024
_STORED_TRACK_DECODED_BYTES = 512 * 1024 * 1024


def _audio_sample_count(stream: dict, rate: int, duration: float) -> int:
    """Return the number of samples, preferring the stream timestamp.

    A formatted duration is rounded. For a one-sample file that rounding
    lands past the true end, so the sample count has to come from the
    timestamp or the frame count.
    """
    time_base = str(stream.get("time_base") or "")
    raw_ts = stream.get("duration_ts")
    if raw_ts not in (None, "", "N/A") and time_base == f"1/{rate}":
        count = int(raw_ts)
        if count > 0:
            return count
    raw_count = stream.get("nb_samples")
    if raw_count not in (None, "", "N/A"):
        count = int(raw_count)
        if count > 0:
            return count
    if duration > 0:
        count = int(round(duration * rate))
        if count > 0:
            return count
    raise ValueError("no sample count")


def _wav_has_pcm(raw: bytes) -> bool:
    """True when the WAV data chunk contains at least one byte.

    This does not decode the format. Python's wave reader rejects float and,
    on 3.11, FFmpeg's extensible 24-bit header, and that rejection is not an
    empty section.
    """
    if len(raw) < 12 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        return False
    offset = 12
    while offset + 8 <= len(raw):
        chunk_id = raw[offset:offset + 4]
        size = int.from_bytes(raw[offset + 4:offset + 8], "little")
        payload = offset + 8
        if chunk_id == b"data":
            if size == 0xFFFFFFFF:
                return payload < len(raw)
            return size > 0 and payload < len(raw)
        if size == 0xFFFFFFFF:
            return False
        offset = payload + size + (size & 1)
    return False


def _window_pcm_codec(sample_fmt: str, bits: int | None) -> str:
    """Pick a WAV codec that keeps the source samples.

    16-bit stays 16-bit. Wider integer PCM stays wide enough to hold those
    samples. Float stays float. The cut is not an excuse to narrow the file.
    """
    fmt = (sample_fmt or "").lower()
    if fmt in {"flt", "fltp", "dbl", "dblp"}:
        return "pcm_f32le"
    if bits is not None and bits > 24:
        return "pcm_s32le"
    if bits is not None and bits > 16:
        return "pcm_s24le"
    if fmt in {"s32", "s32p"}:
        return "pcm_s32le"
    return "pcm_s16le"


def clean_track_display_name(value: object) -> str:
    """Return a stored track label, or reject a blank or over-long one.

    Unicode is normalized to NFC and control characters are removed. The
    result is never sliced: a name that is still too long is an error.
    """
    if not isinstance(value, str):
        raise UserError("track name cannot be empty")
    cleaned = media.sanitize_text(value, 10_000)
    if not cleaned:
        raise UserError("track name cannot be empty")
    if len(cleaned) > _TRACK_DISPLAY_NAME_LIMIT:
        raise UserError(
            f"track name must be {_TRACK_DISPLAY_NAME_LIMIT} characters or fewer"
        )
    return cleaned


def clean_stem_display_name(value: object) -> str:
    """Return an owner-chosen stem label, or reject a blank or over-long one.

    A stem label supplements the role (``vocals`` stays the role and the audio
    path key). It never becomes a filename, and it is not sliced: text that is
    still too long after sanitizing is an error.
    """
    if not isinstance(value, str):
        raise UserError("stem name cannot be empty")
    cleaned = media.sanitize_text(value, 10_000)
    if not cleaned:
        raise UserError("stem name cannot be empty")
    if len(cleaned) > _STEM_DISPLAY_NAME_LIMIT:
        raise UserError(
            f"stem name must be {_STEM_DISPLAY_NAME_LIMIT} characters or fewer"
        )
    return cleaned
from .jobs import CancellationToken, JobEngine, JobStore


ALLOWED_AUDIO_SUFFIXES = {
    ".aac", ".aiff", ".alac", ".flac", ".m4a", ".mp3", ".ogg", ".opus", ".wav",
}
MAX_UPLOAD_BYTES = MAX_MEDIA_BYTES

# Owner-supplied, already separated stems. The four roles are explicit: a role
# is never inferred from a filename.
STEM_IMPORT_ROLES = ("vocals", "drums", "bass", "other")
# One file may be attached on its own. Percussion has no separator equivalent:
# it is allowed only when the owner names it explicitly, never inferred from a
# Drums or Other file.
STEM_SINGLE_IMPORT_ROLES = ("vocals", "drums", "bass", "other", "percussion")
# Two exports from the same timeline can differ by a few samples; 10 ms is the
# measured ceiling this importer accepts. It is a sanity bound, not proof that
# the PM supplied musically aligned files.
STEM_IMPORT_DURATION_TOLERANCE_SECONDS = 0.010
MAX_RENDER_DISPLAY_NAME_LEN = 200

# Valid tonic names (matches analyzer._NOTE_NAMES).
_NOTE_NAMES = {"C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"}


def _finite_positive(value: Any, name: str) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise UserError(f"{name} must be a number")
    if not math.isfinite(v) or v <= 0:
        raise UserError(f"{name} must be a positive finite number")
    return v


def _finite_nonnegative(value: Any, name: str) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise UserError(f"{name} must be a number")
    if not math.isfinite(v) or v < 0:
        raise UserError(f"{name} must be a non-negative finite number")
    return v


def default_data_dir() -> Path:
    return Path.home() / ".local" / "share" / "2become1"


@dataclass(frozen=True)
class RenderOptions:
    anchor_id: str
    lead_id: str
    # Phase 11B: optional project scope so the server can read committed layers
    # from the durable Action projection (Sol judgment call 1). None = legacy
    # render with no committed layers.
    project_id: str | None = None
    anchor_start: float = 0.0
    lead_start: float = 0.0
    duration: float | None = None
    anchor_gain: float = 0.8
    lead_gain: float = 0.8
    use_vocals: bool = False
    stem_method: str = "auto"
    preview: bool = False
    anchor_variant: str | None = None
    lead_variant: str | None = None
    pitch_mode: str = "match"
    # Phase 6.5 tempo target
    tempo_mode: str = "foundation"
    target_bpm: float | None = None
    # Phase 6.5 arrangement
    arrangement_mode: str = "overlay"
    transition_start: float = 0.0
    crossfade_duration: float = 0.0
    crossfade_curve: str = "equal_power"
    # Phase 6.5 channel controls
    anchor_pan: float = 0.0
    lead_pan: float = 0.0
    anchor_eq: dict[str, float] | None = field(default_factory=lambda: {"low": 0.0, "mid": 0.0, "high": 0.0})
    lead_eq: dict[str, float] | None = field(default_factory=lambda: {"low": 0.0, "mid": 0.0, "high": 0.0})

    def validate(self) -> None:
        numeric = {
            "anchor_start": self.anchor_start,
            "lead_start": self.lead_start,
            "anchor_gain": self.anchor_gain,
            "lead_gain": self.lead_gain,
            "anchor_pan": self.anchor_pan,
            "lead_pan": self.lead_pan,
            "transition_start": self.transition_start,
            "crossfade_duration": self.crossfade_duration,
        }
        if self.duration is not None:
            numeric["duration"] = self.duration
        if self.target_bpm is not None:
            numeric["target_bpm"] = self.target_bpm
        for name, value in numeric.items():
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise UserError(f"{name} must be a number")
            if not math.isfinite(value):
                raise UserError(f"{name} must be finite")
        if self.anchor_start < 0 or self.lead_start < 0:
            raise UserError("start offsets must be non-negative")
        if self.transition_start < 0:
            raise UserError("transition_start must be non-negative")
        if not 0 <= self.crossfade_duration <= 30:
            raise UserError("crossfade_duration must be between 0 and 30 seconds")
        if self.duration is not None and self.duration <= 0:
            raise UserError("duration must be greater than zero")
        if not 0 <= self.anchor_gain <= 2 or not 0 <= self.lead_gain <= 2:
            raise UserError("gains must be between 0 and 2")
        if not -1 <= self.anchor_pan <= 1 or not -1 <= self.lead_pan <= 1:
            raise UserError("pan must be between -1 and 1")
        if self.stem_method not in {"auto", "demucs", "ffmpeg"}:
            raise UserError(f"unknown stem method: {self.stem_method}")
        if self.pitch_mode not in {"preserve", "match"}:
            raise UserError(f"unknown pitch mode: {self.pitch_mode}")
        if self.tempo_mode not in {"foundation", "lead", "custom"}:
            raise UserError(f"unknown tempo mode: {self.tempo_mode}")
        if self.arrangement_mode not in {"overlay", "transition"}:
            raise UserError(f"unknown arrangement mode: {self.arrangement_mode}")
        if self.crossfade_curve not in {"equal_power", "linear"}:
            raise UserError(f"unknown crossfade curve: {self.crossfade_curve}")
        if self.tempo_mode == "custom":
            if self.target_bpm is None:
                raise UserError("tempo_mode 'custom' requires a target_bpm")
            if not projects.MIN_BPM <= self.target_bpm <= projects.MAX_BPM:
                raise UserError(
                    f"target_bpm must be between {projects.MIN_BPM} and {projects.MAX_BPM}"
                )
        elif self.target_bpm is not None:
            raise UserError("target_bpm is only valid when tempo_mode is 'custom'")
        # Validate per-channel EQ objects strictly (never client-supplied filters).
        self._validated_eq(self.anchor_eq, "anchor_eq")
        self._validated_eq(self.lead_eq, "lead_eq")
        # Reject contradictory legacy + explicit variant payloads.
        if self.use_vocals and self.lead_variant not in (None, "vocals"):
            raise UserError("use_vocals conflicts with lead_variant; use one or the other")
        if self.anchor_variant is not None:
            projects.validate_variant(self.anchor_variant)
        if self.lead_variant is not None:
            projects.validate_variant(self.lead_variant)

    @staticmethod
    def _validated_eq(value, name: str) -> None:
        if not isinstance(value, dict) or set(value.keys()) != {"low", "mid", "high"}:
            raise UserError(f"{name} must be an object with low, mid, and high")
        for band in ("low", "mid", "high"):
            v = value[band]
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                raise UserError(f"{name}.{band} must be a finite number")
            if not -12 <= v <= 12:
                raise UserError(f"{name}.{band} must be between -12 and 12 dB")

    def resolved_lead_variant(self) -> str:
        """Map legacy ``use_vocals`` to an explicit lead variant."""
        if self.lead_variant is not None:
            return self.lead_variant
        return "vocals" if self.use_vocals else "full"

    def channel_eq(self, role: str) -> dict[str, float]:
        """Return a normalized EQ dict for a role with all bands present."""
        raw = self.anchor_eq if role == "anchor" else self.lead_eq
        if raw is None:
            raw = {"low": 0.0, "mid": 0.0, "high": 0.0}
        return {band: float(raw[band]) for band in ("low", "mid", "high")}

    def channel_pan(self, role: str) -> float:
        return float(self.anchor_pan if role == "anchor" else self.lead_pan)

    def channel_gain(self, role: str) -> float:
        return float(self.anchor_gain if role == "anchor" else self.lead_gain)

    def __post_init__(self) -> None:
        """Normalize omitted EQ blobs without sanitizing malformed payloads."""
        for role in ("anchor", "lead"):
            raw = self.anchor_eq if role == "anchor" else self.lead_eq
            if raw is None:
                norm = {"low": 0.0, "mid": 0.0, "high": 0.0}
                object.__setattr__(self, f"{role}_eq", norm)


class StudioService:
    """Persistent local studio with a serialized audio/GPU job engine."""

    def __init__(self, data_dir: str | Path | None = None):
        self.data_dir = Path(data_dir) if data_dir else default_data_dir()
        self.track_dir = self.data_dir / "tracks"
        self.incoming_dir = self.data_dir / "incoming"
        self.render_dir = self.data_dir / "renders"
        self.stem_dir = self.data_dir / "stems"
        self.waveform_dir = self.data_dir / "waveforms"
        self.artwork_dir = self.data_dir / "artwork"
        self.temp_dir = self.data_dir / "temp"
        self.db_path = self.data_dir / "studio.sqlite3"
        for directory in (
            self.data_dir, self.track_dir, self.incoming_dir, self.render_dir,
            self.stem_dir, self.waveform_dir, self.artwork_dir, self.temp_dir,
        ):
            directory.mkdir(parents=True, exist_ok=True)
        self._init_db()
        self._store = JobStore(self._connect)
        self._engine = JobEngine(self._store, error_formatter=self._public_job_error)
        self._projects = projects.ProjectStore(self._connect)
        self._stem_crate = stem_crate.StemCrateStore(self._connect)
        self._ghost_assets = ghost_assets.GhostAssetStore(
            self._connect,
            self.data_dir,
        )
        self._stem_stack = stem_stack.StemStackStore(self._connect, self.data_dir)
        self._actions = ActionStore(
            self._connect,
            asset_preparer=self._prepare_preview_asset,
            asset_registrar=self._register_prepared_asset,
            asset_discarder=self._discard_prepared_asset,
            asset_verifier=self._verify_and_pin_asset,
        )
        self._closed = False

    def _prepare_preview_asset(self, project_id: str, validated_action: dict) -> dict:
        """Prepare managed bytes before the short append transaction begins."""
        project = self.get_project(project_id)
        if validated_action["type"] == "preview_stem_stack":
            return self._stem_stack.prepare(
                project,
                validated_action,
                get_crate_item=self._stack_crate_item,
                resolve_stem_path=self._stack_stem_path,
                ffmpeg_version=self._ffmpeg_version(),
            )
        return self._ghost_assets.prepare_for_preview(
            project,
            validated_action,
            resolve_track=lambda deck: self._v1_deck_track(project_id, deck),
            resolve_stem=lambda track_id, variant: self._v1_vocals_stem_path(project_id, track_id),
            track_bpm=self._v1_track_bpm,
            ffmpeg_version=self._ffmpeg_version,
        )

    def _register_prepared_asset(self, preparation: dict, conn) -> None:
        if preparation.get("kind") == "stem_stack":
            self._stem_stack.register_prepared(preparation, conn)
            return
        self._ghost_assets.register_prepared(preparation, conn)

    def _discard_prepared_asset(self, preparation: dict) -> None:
        if preparation.get("kind") == "stem_stack":
            self._stem_stack.discard_prepared(preparation)
            return
        self._ghost_assets.discard_prepared(preparation)

    def _verify_and_pin_asset(self, project_id: str, proposal_id: str, claimed_asset: dict, conn=None) -> dict:
        """Phase 9B/14C hook: verify + pin the commit's accepted asset."""
        claimed_id = claimed_asset.get("id") or ""
        if isinstance(claimed_id, str) and claimed_id.startswith("ss-"):
            return self._stem_stack.verify_and_pin(project_id, proposal_id, claimed_asset, conn)
        return self._ghost_assets.verify_and_pin(project_id, proposal_id, claimed_asset, conn)

    def _stack_crate_item(self, item_id: str) -> dict:
        item = self.get_stem_crate_item(item_id)
        if item.get("media_status") != "available":
            raise stem_stack.StemStackError(
                "S_STEM_UNAVAILABLE", "crate stem media is unavailable or stale"
            )
        return item

    def _stack_stem_path(self, stem_set_id: str, stem_name: str) -> Path:
        row = self._stem_set_row(stem_set_id)
        paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
        rel = paths.get(stem_name)
        resolved = self._validated_stem_path(rel, stem_name)
        if resolved is None:
            raise stem_stack.StemStackError("S_STEM_UNAVAILABLE", "crate stem media is unavailable")
        return resolved

    def _ffmpeg_version(self) -> str:
        """First line of `ffmpeg -version` for provenance (no path)."""
        try:
            proc = subprocess.run(
                ["ffmpeg", "-version"], capture_output=True, text=True, timeout=10,
            )
            first = proc.stdout.splitlines()[0] if proc.returncode == 0 and proc.stdout else ""
            return first[:200] or "unknown"
        except (OSError, subprocess.TimeoutExpired, IndexError):
            return "unknown"

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _public_job_error(self, exc: Exception) -> str:
        """Return useful job failure text without exposing managed paths."""
        message = media.sanitize_text(str(exc), 500) or "The job could not be completed"
        try:
            managed_root = str(self.data_dir.resolve())
        except OSError:
            managed_root = str(self.data_dir)
        return message.replace(managed_root, "managed data")

    def _init_db(self) -> None:
        with self._connect() as conn:
            # Base tables are created at the V0.2 shape; numbered migrations
            # then bring the schema forward. Keeping the base at V0.2 avoids
            # duplicate-column errors when migrations also add those columns.
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS tracks (
                    id TEXT PRIMARY KEY,
                    original_name TEXT NOT NULL,
                    path TEXT NOT NULL,
                    size_bytes INTEGER NOT NULL,
                    bpm REAL NOT NULL,
                    tonic TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    confidence REAL NOT NULL,
                    duration REAL NOT NULL,
                    beat_interval REAL,
                    first_beat REAL,
                    suggested_downbeat REAL,
                    beat_confidence REAL,
                    source_kind TEXT NOT NULL DEFAULT 'upload',
                    source_ref TEXT,
                    created_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL,
                    stage TEXT NOT NULL,
                    progress INTEGER NOT NULL,
                    message TEXT NOT NULL,
                    request_json TEXT NOT NULL,
                    result_json TEXT,
                    output_path TEXT,
                    error TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                );
                """
            )
            migrations.run_migrations(conn)
        # Recover any jobs left queued/running by a previous process.
        JobStore(self._connect).mark_interrupted_on_startup()

    @staticmethod
    def _track_dict(row: sqlite3.Row) -> dict:
        # Effective = override when override is not null, otherwise detected.
        bpm = row["bpm_override"] if row["bpm_override"] is not None else row["bpm"]
        tonic = row["tonic_override"] if row["tonic_override"] is not None else row["tonic"]
        mode = row["mode_override"] if row["mode_override"] is not None else row["mode"]
        first_beat = (
            row["first_beat_override"]
            if row["first_beat_override"] is not None
            else row["first_beat"]
        )
        suggested_downbeat = (
            row["downbeat_override"]
            if row["downbeat_override"] is not None
            else row["suggested_downbeat"]
        )

        display_name = row["display_name"] or row["original_name"]

        return {
            "id": row["id"],
            "name": display_name,
            "size_bytes": row["size_bytes"],
            "bpm": bpm,
            "key": {
                "tonic": tonic,
                "mode": mode,
                "confidence": row["confidence"],
            },
            "duration": row["duration"],
            "beat_grid": {
                "interval": row["beat_interval"],
                "first_beat": first_beat,
                "suggested_downbeat": suggested_downbeat,
                "confidence": row["beat_confidence"],
            },
            "detected": {
                "bpm": row["bpm"],
                "key": {
                    "tonic": row["tonic"],
                    "mode": row["mode"],
                    "confidence": row["confidence"],
                },
                "beat_grid": {
                    "interval": row["beat_interval"],
                    "first_beat": row["first_beat"],
                    "suggested_downbeat": row["suggested_downbeat"],
                    "confidence": row["beat_confidence"],
                },
            },
            "overrides": {
                "bpm": row["bpm_override"],
                "tonic": row["tonic_override"],
                "mode": row["mode_override"],
                "first_beat": row["first_beat_override"],
                "suggested_downbeat": row["downbeat_override"],
            },
            "source": {
                "kind": row["source_kind"],
                "reference": row["source_ref"],
            },
            "deleted_at": row["deleted_at"],
            "created_at": row["created_at"],
            "audio_url": f"/api/tracks/{row['id']}/audio",
            "artwork_url": f"/api/tracks/{row['id']}/artwork",
            "waveform_url": f"/api/tracks/{row['id']}/waveform",
        }

    def ingest(
        self,
        source: BinaryIO,
        original_name: str,
        *,
        source_kind: str = "upload",
        source_ref: str | None = None,
        metadata: dict | None = None,
        artwork_source: str | Path | None = None,
    ) -> dict:
        if source_kind not in {"upload", "local", "youtube", "arrangement"}:
            raise UserError(f"unknown media source: {source_kind}")
        suffix = Path(original_name).suffix.lower()
        if suffix not in ALLOWED_AUDIO_SUFFIXES:
            supported = ", ".join(sorted(ALLOWED_AUDIO_SUFFIXES))
            raise UserError(f"unsupported audio type '{suffix or 'none'}'; choose one of: {supported}")

        # Sanitize the display name (never trust the uploader's filename).
        display_name = media.sanitize_text(Path(original_name).name, 300) or "untitled"

        track_id = uuid.uuid4().hex
        destination = self.track_dir / f"{track_id}{suffix}"
        size = 0
        try:
            with destination.open("xb") as output:
                while chunk := source.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_UPLOAD_BYTES:
                        raise PayloadTooLargeError("audio file exceeds the 750 MB local upload limit")
                    output.write(chunk)
            if size == 0:
                raise UserError("uploaded file is empty")
            result = analyzer.analyze(destination)
            try:
                grid = beatgrid.detect(destination, bpm=result.bpm)
            except UserError:
                grid = None
        except Exception:
            destination.unlink(missing_ok=True)
            raise

        # Content hash for deduplication.
        content_hash = media.sha256_file(destination)

        # Generate waveform peaks and write them atomically to the managed
        # waveform directory; store only the relative managed path.
        waveform_rel: str | None = None
        try:
            waveform = media.generate_waveform(destination)
            waveform_rel = f"waveforms/{track_id}.json"
            waveform_path = self.data_dir / waveform_rel
            tmp = waveform_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(waveform), encoding="utf-8")
            tmp.replace(waveform_path)
        except UserError:
            waveform = None

        # Sanitize metadata (whitelist + normalization) if provided.
        metadata_json = media.metadata_json(metadata) if metadata else None

        # Artwork: prefer an explicit source image (e.g. a YouTube thumbnail),
        # else extract embedded cover art, then re-encode to a clean WebP.
        # Failure is diagnostic only — it must not destroy a valid audio import.
        artwork_rel: str | None = None
        try:
            artwork_rel = f"artwork/{track_id}.webp"
            artwork_path = self.data_dir / artwork_rel
            if artwork_source is not None:
                # Re-encode the untrusted source image to a normalized WebP.
                media.reencode_artwork(artwork_source, artwork_path)
            elif media.extract_embedded_artwork(destination, artwork_path):
                # Re-encode the extracted frame to strip metadata/payloads.
                media.reencode_artwork(artwork_path, artwork_path)
            else:
                artwork_rel = None
        except UserError:
            artwork_rel = None

        now = time.time()
        try:
            with self._connect() as conn:
                conn.execute(
                    """INSERT INTO tracks
                       (id, original_name, path, size_bytes, bpm, tonic, mode, confidence, duration,
                        beat_interval, first_beat, suggested_downbeat, beat_confidence,
                        source_kind, source_ref, content_sha256, metadata_json,
                        waveform_path, artwork_path, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        track_id, display_name, str(destination), size,
                        float(result.bpm), result.key["tonic"], result.key["mode"],
                        float(result.key["confidence"]), float(result.duration),
                        grid.beat_interval if grid else None,
                        grid.first_beat if grid else None,
                        grid.suggested_downbeat if grid else None,
                        grid.confidence if grid else None,
                        source_kind, source_ref,
                        content_hash,
                        metadata_json,
                        waveform_rel,
                        artwork_rel,
                        now,
                    ),
                )
        except sqlite3.IntegrityError:
            # A concurrent worker inserted identical content first. Clean up our
            # duplicate and return the winning track.
            destination.unlink(missing_ok=True)
            if waveform_rel:
                (self.data_dir / waveform_rel).unlink(missing_ok=True)
            if artwork_rel:
                (self.data_dir / artwork_rel).unlink(missing_ok=True)
            winner = self._find_by_hash(content_hash)
            if winner is None:
                raise UserError("duplicate import detected but the original track is missing")
            return winner

        return self.get_track(track_id)

    def _find_by_hash(self, content_hash: str) -> dict | None:
        """Return an existing track with the given content hash, or None."""
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM tracks WHERE content_sha256 = ? AND deleted_at IS NULL "
                "ORDER BY created_at ASC LIMIT 1",
                (content_hash,),
            ).fetchone()
        if row is None:
            return None
        return self._track_dict(row)

    def ingest_path(
        self,
        path: str | Path,
        *,
        source_kind: str = "local",
        source_ref: str | None = None,
        metadata: dict | None = None,
        artwork_source: str | Path | None = None,
    ) -> dict:
        """Copy a local audio file into the managed Studio library."""
        media_path = sources.from_local(path)
        reference = source_ref if source_ref is not None else str(media_path.resolve())
        with media_path.open("rb") as source:
            return self.ingest(
                source,
                media_path.name,
                source_kind=source_kind,
                source_ref=reference,
                metadata=metadata,
                artwork_source=artwork_source,
            )

    def ingest_youtube(self, url: str) -> dict:
        """Download one YouTube video's audio and ingest it as a managed track."""
        import_id = hashlib.sha256(url.strip().encode("utf-8")).hexdigest()[:20]
        work_dir = self.incoming_dir / import_id
        downloaded = sources.from_youtube(url, work_dir)
        track = self.ingest_path(downloaded, source_kind="youtube", source_ref=url.strip())
        shutil.rmtree(work_dir, ignore_errors=True)
        return track

    def get_track(self, track_id: str) -> dict:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
        if row is None:
            raise NotFoundError(f"unknown track: {track_id}")
        return self._track_dict(row)

    def _get_track_row(self, track_id: str) -> sqlite3.Row:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
        if row is None:
            raise NotFoundError(f"unknown track: {track_id}")
        return row

    def track_path(self, track_id: str) -> Path:
        row = self._get_track_row(track_id)
        path = Path(row["path"])
        if not path.is_file() or self.track_dir.resolve() not in path.resolve().parents:
            raise UserError(f"track media is unavailable: {track_id}")
        return path

    def artwork_path(self, track_id: str) -> Path | None:
        """Return the managed artwork path, or None if the track has no artwork."""
        row = self._get_track_row(track_id)
        rel = row["artwork_path"]
        if not rel:
            return None
        path = self.data_dir / rel
        if not path.is_file() or self.artwork_dir.resolve() not in path.resolve().parents:
            return None
        return path

    def waveform_path(self, track_id: str) -> Path | None:
        """Return the managed waveform path, or None if unavailable."""
        row = self._get_track_row(track_id)
        rel = row["waveform_path"]
        if not rel:
            return None
        path = self.data_dir / rel
        if not path.is_file() or self.waveform_dir.resolve() not in path.resolve().parents:
            return None
        return path

    # ------------------------------------------------------------------
    # Library: search / filter / sort / trash / restore / overrides
    # ------------------------------------------------------------------

    _SORT_COLUMNS = {
        "name": "COALESCE(display_name, original_name)",
        "created": "created_at",
        "bpm": "bpm",
        "duration": "duration",
    }

    def list_tracks(self, limit: int = 40) -> list[dict]:
        """Backward-compatible list of active tracks (most recent first)."""
        return self.list_tracks_page(limit=limit)["items"]

    @staticmethod
    def _library_filters(status: str, source: str | None) -> tuple[list[str], list[Any]]:
        """The Library's status/source predicate, shared by track and stem search."""
        where: list[str] = []
        params: list[Any] = []
        if status == "active":
            where.append("deleted_at IS NULL")
        elif status == "trash":
            where.append("deleted_at IS NOT NULL")
        if source is not None:
            where.append("source_kind = ?")
            params.append(source)
        return where, params

    @staticmethod
    def _id_batches(ids: list[str], size: int = 400):
        for start in range(0, len(ids), size):
            yield ids[start:start + size]

    def _stem_search_matches(
        self,
        conn: sqlite3.Connection,
        query: str,
        *,
        status: str,
        source: str | None,
    ) -> dict[str, list[dict[str, Any]]]:
        """Return validated stem assets whose label, role or source name matches.

        The result is grouped by the *original* track id. An entry is created
        only when ``(stem_set_id, role)`` resolves to a real file beneath
        ``stems/``. A malformed ``paths_json`` yields no entries, and a label
        whose media vanished is not advertised. Custom labels and role tokens
        are matched case-insensitively; the source track's display name is also
        a match reason so a recording search can show its stems.

        One track may contribute several entries (roles or sets); the caller
        counts the track once, never the entries.
        """
        needle = query.casefold()
        where = ["s.status = 'complete'"]
        params: list[Any] = []
        if status == "active":
            where.append("t.deleted_at IS NULL")
        elif status == "trash":
            where.append("t.deleted_at IS NOT NULL")
        if source is not None:
            where.append("t.source_kind = ?")
            params.append(source)
        rows = conn.execute(
            "SELECT s.id, s.track_id, s.method, s.paths_json, s.names_json,"
            " t.display_name, t.original_name"
            " FROM stem_sets s JOIN tracks t ON t.id = s.track_id"
            f" WHERE {' AND '.join(where)}",
            params,
        ).fetchall()
        matches: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            paths = self._read_stem_paths(row)
            if not paths:
                continue
            names = self._stem_display_names(row)
            track_name = row["display_name"] or row["original_name"]
            name_hit = needle in str(track_name).casefold()
            for role in _STEM_ROLE_ORDER:
                rel = paths.get(role)
                if not isinstance(rel, str):
                    continue
                label = names.get(role)
                reasons: list[str] = []
                if label and needle in label.casefold():
                    reasons.append("label")
                if needle in role.casefold():
                    reasons.append("role")
                if name_hit:
                    reasons.append("track")
                if not reasons:
                    continue
                if self._validated_stem_path(rel, role) is None:
                    continue
                matches.setdefault(row["track_id"], []).append({
                    "stem_set_id": row["id"],
                    "role": role,
                    "display_name": label or role,
                    "custom_name": role in names,
                    "available": True,
                    "method": row["method"],
                    "audio_url": f"/api/stems/{row['id']}/audio?name={role}",
                    "matched": reasons,
                    "track_id": row["track_id"],
                    "track_name": track_name,
                })
        for entries in matches.values():
            entries.sort(key=lambda m: (
                _STEM_ROLE_ORDER.index(m["role"]),
                0 if m["method"] == "imported" else 1,
                m["stem_set_id"],
            ))
        return matches

    # ------------------------------------------------------------------
    # Stem-aware library filters (BPM, key, role, stems, genre)
    #
    # Every filter is answered from stored facts and re-validated files. A
    # role filter only accepts a *complete* demucs or imported four-role set;
    # an ffmpeg center/sides set is never described as vocals. Genre reads the
    # sanitized metadata fields written by future imports; there is no
    # backfill. The resulting id set is applied before pagination so ``total``
    # counts filtered tracks.
    # ------------------------------------------------------------------

    _FILTER_ROLES = frozenset(projects.DEMUCS_VARIANTS)
    _FILTER_STEM_METHODS = frozenset({"demucs", "imported"})

    @staticmethod
    def _metadata_dict(value: Any) -> dict[str, Any]:
        """Parse a stored metadata blob; anything malformed is empty."""
        if not value:
            return {}
        try:
            parsed = json.loads(value) if isinstance(value, str) else value
        except (TypeError, ValueError):
            return {}
        return parsed if isinstance(parsed, dict) else {}

    def _validated_quad_sets(
        self, conn: sqlite3.Connection
    ) -> dict[str, list[dict[str, Any]]]:
        """Map track id to complete, file-validated four-role stem sets.

        Only ``demucs`` and ``imported`` sets can be a complete quad; an
        ffmpeg center/sides set never appears. Entries are ordered
        imported-first then newest-first, matching ``list_stems``. A set with
        a missing, malformed or escaping path is not complete.
        """
        rows = conn.execute(
            "SELECT id, track_id, method, paths_json, created_at FROM stem_sets"
            " WHERE status = 'complete' AND method IN ('demucs', 'imported')"
            " ORDER BY CASE method WHEN 'imported' THEN 0 ELSE 1 END,"
            " created_at DESC, id DESC"
        ).fetchall()
        result: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            paths = self._read_stem_paths(row)
            roles: dict[str, str] = {}
            for role in projects.DEMUCS_VARIANTS:
                rel = paths.get(role)
                if not isinstance(rel, str):
                    roles = {}
                    break
                if self._validated_stem_path(rel, role) is None:
                    roles = {}
                    break
                roles[role] = row["id"]
            if not roles:
                continue
            result.setdefault(row["track_id"], []).append({
                "stem_set_id": row["id"],
                "method": row["method"],
                "roles": roles,
            })
        return result

    @staticmethod
    def _genre_text(metadata: dict[str, Any]) -> list[str]:
        """The searchable genre vocabulary of one metadata blob."""
        values: list[str] = []
        genre = metadata.get("genre")
        if isinstance(genre, str):
            values.append(genre)
        for field in ("tags", "categories"):
            items = metadata.get(field)
            if isinstance(items, list):
                values.extend(item for item in items if isinstance(item, str))
            elif isinstance(items, str):
                values.append(items)
        return values

    def _matching_filter_ids(
        self,
        *,
        bpm_min: float | None,
        bpm_max: float | None,
        tempo_family: bool,
        key: str | None,
        key_match: str,
        role: str | None,
        stems: str | None,
        genre: str | None,
    ) -> set[str] | None:
        """Return the ids allowed by the new filters, or None when unused.

        Validation uses the Library's existing ``UserError`` style. The
        effective BPM/key are the override columns when set, otherwise the
        detected values, exactly like ``_track_dict``.
        """
        for name, value in (("bpm_min", bpm_min), ("bpm_max", bpm_max)):
            if value is None:
                continue
            try:
                number = float(value)
            except (TypeError, ValueError):
                raise UserError(f"{name} must be a number")
            if not math.isfinite(number) or not 20 <= number <= 300:
                raise UserError(f"{name} must be between 20 and 300")
            if name == "bpm_min":
                bpm_min = number
            else:
                bpm_max = number
        if key_match not in {"exact", "compatible"}:
            raise UserError(f"unknown key_match: {key_match}")
        if role is not None and role not in self._FILTER_ROLES:
            raise UserError(f"unknown role: {role}")
        if stems is not None and stems not in self._FILTER_STEM_METHODS | {"any"}:
            raise UserError(f"unknown stems filter: {stems}")

        wanted_key: tuple[str, str] | None = None
        if key is not None and key.strip():
            try:
                wanted_key = matching.parse_key(key)
            except ValueError:
                raise UserError(f"invalid key: {key}")

        needle = (genre or "").strip().casefold()
        active = any((
            bpm_min is not None,
            bpm_max is not None,
            bool(tempo_family),
            wanted_key is not None,
            role is not None,
            stems is not None,
            bool(needle),
        ))
        if not active:
            return None

        with self._connect() as conn:
            quads = (
                self._validated_quad_sets(conn)
                if role is not None or stems is not None
                else {}
            )
            rows = conn.execute(
                "SELECT id,"
                " COALESCE(bpm_override, bpm) AS effective_bpm,"
                " COALESCE(tonic_override, tonic) AS effective_tonic,"
                " COALESCE(mode_override, mode) AS effective_mode,"
                " metadata_json"
                " FROM tracks"
            ).fetchall()

        allowed: set[str] = set()
        families = (1.0, 2.0, 0.5) if tempo_family else (1.0,)
        for row in rows:
            if bpm_min is not None or bpm_max is not None:
                bpm_ok = False
                for family in families:
                    value = float(row["effective_bpm"]) * family
                    if bpm_min is not None and value < bpm_min:
                        continue
                    if bpm_max is not None and value > bpm_max:
                        continue
                    bpm_ok = True
                    break
                if not bpm_ok:
                    continue

            if wanted_key is not None:
                try:
                    stored_key = matching.parse_key(
                        f"{row['effective_tonic']} {row['effective_mode']}"
                    )
                    key_ok = matching.keys_match(stored_key, wanted_key, key_match)
                except ValueError:
                    key_ok = False
                if not key_ok:
                    continue

            if role is not None or stems is not None:
                sets = quads.get(row["id"], [])
                if stems in self._FILTER_STEM_METHODS:
                    sets = [item for item in sets if item["method"] == stems]
                if not sets:
                    continue
                # Every retained entry is a complete four-role set, so the
                # requested role is present by construction.
                if role is not None and not any(role in item["roles"] for item in sets):
                    continue

            if needle:
                metadata = self._metadata_dict(row["metadata_json"])
                if not any(
                    needle in value.casefold()
                    for value in self._genre_text(metadata)
                ):
                    continue

            allowed.add(row["id"])
        return allowed

    def _ids_predicate(self, ids: set[str] | None) -> tuple[list[str], list[Any]]:
        """SQL ``id IN (...)`` predicate for an allowed-id set, batched."""
        if ids is None:
            return [], []
        if not ids:
            return ["0"], []
        clauses: list[str] = []
        params: list[Any] = []
        for batch in self._id_batches(sorted(ids)):
            clauses.append(
                f"id IN ({', '.join('?' for _ in batch)})"
            )
            params.extend(batch)
        return ["(" + " OR ".join(clauses) + ")"], params

    def list_tracks_page(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        query: str | None = None,
        status: str = "active",
        sort: str = "created",
        source: str | None = None,
        bpm_min: float | None = None,
        bpm_max: float | None = None,
        tempo_family: bool = False,
        key: str | None = None,
        key_match: str = "exact",
        role: str | None = None,
        stems: str | None = None,
        genre: str | None = None,
    ) -> dict:
        """Paginated, searchable, filterable library listing.

        Returns ``{items, total, limit, offset}``. ``status`` is one of
        ``active``, ``trash``, or ``all``. ``sort`` is allowlisted to name,
        created, bpm, or duration. ``source`` optionally filters by
        ``source_kind`` (upload/local/youtube).

        When a query matches at least one validated stem, every item in that
        response also carries ``match``:

        ``{"track": bool, "stems": [stem match, ...]}``

        ``match.track`` is the existing track-name/metadata match.
        ``match.stems`` lists validated ``(stem_set_id, role)`` assets whose
        custom label, role token or source track name contains the query.
        ``total`` and pagination count **tracks**, so a track with several
        matching stems is one result and cannot inflate the count. A query
        with no stem matches keeps the original response shape exactly.

        Optional analysis filters (all applied before pagination):
        ``bpm_min``/``bpm_max`` bound the effective BPM, ``tempo_family``
        also accepts half/double time, ``key``/``key_match`` filter the
        effective key (exact or Camelot-compatible), ``role`` requires a
        complete demucs/imported four-role set containing that role,
        ``stems`` requires a complete set of that method, and ``genre`` is a
        case-insensitive substring over metadata genre/tags/categories.
        """
        limit = max(1, min(100, limit))
        offset = max(0, offset)
        if status not in {"active", "trash", "all"}:
            raise UserError("status must be active, trash, or all")
        if sort not in self._SORT_COLUMNS:
            raise UserError(f"unknown sort: {sort}")
        if source is not None and source not in {"upload", "local", "youtube", "arrangement"}:
            raise UserError(f"unknown source: {source}")

        allowed_ids = self._matching_filter_ids(
            bpm_min=bpm_min,
            bpm_max=bpm_max,
            tempo_family=tempo_family,
            key=key,
            key_match=key_match,
            role=role,
            stems=stems,
            genre=genre,
        )
        where, params = self._library_filters(status, source)
        filter_where, filter_params = self._ids_predicate(allowed_ids)
        where.extend(filter_where)
        params.extend(filter_params)
        order_col = self._SORT_COLUMNS[sort]

        stem_matches: dict[str, list[dict[str, Any]]] = {}
        if query and query.strip():
            with self._connect() as conn:
                stem_matches = self._stem_search_matches(
                    conn, query, status=status, source=source,
                )
            if allowed_ids is not None:
                stem_matches = {
                    track_id: entries
                    for track_id, entries in stem_matches.items()
                    if track_id in allowed_ids
                }

        if not stem_matches:
            # No validated stem matches: keep the original one-query path.
            track_where = list(where)
            track_params = list(params)
            if query:
                track_where.append(
                    "(COALESCE(display_name, original_name) LIKE ? OR metadata_json LIKE ?)"
                )
                like = f"%{query}%"
                track_params.extend([like, like])
            clause = f"WHERE {' AND '.join(track_where)}" if track_where else ""
            with self._connect() as conn:
                total = conn.execute(
                    f"SELECT COUNT(*) FROM tracks {clause}", track_params
                ).fetchone()[0]
                rows = conn.execute(
                    f"SELECT * FROM tracks {clause}"
                    f" ORDER BY {order_col} DESC LIMIT ? OFFSET ?",
                    track_params + [limit, offset],
                ).fetchall()
            return {
                "items": [self._track_dict(row) for row in rows],
                "total": total,
                "limit": limit,
                "offset": offset,
            }

        # Stem-only matches can add tracks to the page, so the union of track
        # matches and stem-match owners is ordered and paginated once, by track.
        track_where = list(where)
        track_params = list(params)
        if query:
            track_where.append(
                "(COALESCE(display_name, original_name) LIKE ? OR metadata_json LIKE ?)"
            )
            like = f"%{query}%"
            track_params.extend([like, like])
        clause = f"WHERE {' AND '.join(track_where)}" if track_where else ""
        with self._connect() as conn:
            track_ids = {
                row["id"]
                for row in conn.execute(f"SELECT id FROM tracks {clause}", track_params)
            }
            all_ids = list(track_ids | set(stem_matches))
            sort_values: dict[str, Any] = {}
            for batch in self._id_batches(all_ids):
                placeholders = ", ".join("?" for _ in batch)
                sort_values.update({
                    row["id"]: row["sort_value"]
                    for row in conn.execute(
                        f"SELECT id, {order_col} AS sort_value FROM tracks"
                        f" WHERE id IN ({placeholders})",
                        batch,
                    )
                })
            ordered = sorted(
                (tid for tid in all_ids if tid in sort_values),
                key=lambda tid: (sort_values[tid], tid),
                reverse=True,
            )
            total = len(ordered)
            page_ids = ordered[offset:offset + limit]
            rows_by_id: dict[str, sqlite3.Row] = {}
            if page_ids:
                placeholders = ", ".join("?" for _ in page_ids)
                rows_by_id = {
                    row["id"]: row
                    for row in conn.execute(
                        f"SELECT * FROM tracks WHERE id IN ({placeholders})",
                        page_ids,
                    )
                }
        items = []
        for tid in page_ids:
            row = rows_by_id.get(tid)
            if row is None:
                continue
            item = self._track_dict(row)
            stems = stem_matches.get(tid, [])
            item["match"] = {
                # A source-name stem reason is also a track-name match. This
                # keeps the flag truthful for a Unicode query where Python's
                # casefold matches but SQLite's LIKE did not.
                "track": tid in track_ids or any(
                    "track" in stem["matched"] for stem in stems
                ),
                "stems": stems,
            }
            items.append(item)
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
        }

    # ------------------------------------------------------------------
    # Compatibility matching for the AI DJ / Producer.
    #
    # The score and its reasons come from ``matching.compatibility``; this
    # layer only chooses the candidate pool, applies the role rule, and ranks.
    # Nothing plays and nothing is written.
    # ------------------------------------------------------------------

    @staticmethod
    def _matching_payload(track: dict[str, Any]) -> dict[str, Any]:
        """The flat facts ``matching.compatibility`` needs from a track."""
        key = track.get("key") or {}
        return {
            "bpm": track.get("bpm"),
            "tonic": key.get("tonic"),
            "mode": key.get("mode"),
            "confidence": key.get("confidence"),
        }

    def match_tracks(
        self,
        *,
        track_id: str,
        role: str | None = None,
        limit: int = 10,
        tempo_family: bool = True,
    ) -> dict[str, Any]:
        """Rank active tracks against one target for a DJ/Producer hand-off.

        Candidates are every active track except the target. When ``role`` is
        given, only tracks with a complete demucs/imported four-role set
        appear. ``tempo_family=False`` drops candidates whose least-stretch
        family is half or double time. Items are ordered by score descending,
        then by track id, and cut to ``limit`` (1..50).
        """
        limit = max(1, min(50, limit))
        if role is not None and role not in self._FILTER_ROLES:
            raise UserError(f"unknown role: {role}")
        target = self.get_track(track_id)  # 404 for an unknown track

        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM tracks WHERE deleted_at IS NULL AND id != ?",
                (track_id,),
            ).fetchall()
            quads = self._validated_quad_sets(conn)

        target_payload = self._matching_payload(target)
        target_key = dict(target.get("key") or {})
        try:
            target_camelot = matching.camelot(
                str(target_key.get("tonic")), str(target_key.get("mode"))
            )
        except ValueError:
            target_camelot = None

        items: list[dict[str, Any]] = []
        for row in rows:
            candidate = self._track_dict(row)
            sets = quads.get(candidate["id"], [])
            if role is not None and not any(
                role in entry["roles"] for entry in sets
            ):
                continue
            stems = dict(sets[0]["roles"]) if sets else {}
            result = matching.compatibility(
                target_payload, self._matching_payload(candidate),
            )
            if not tempo_family and result["tempo"]["family"] != 1.0:
                continue
            items.append({
                "track_id": candidate["id"],
                "name": candidate["name"],
                "bpm": candidate["bpm"],
                "key": dict(candidate.get("key") or {}),
                "compatibility": result,
                "stems": stems,
            })

        items.sort(key=lambda item: (-item["compatibility"]["score"], item["track_id"]))
        return {
            "target": {
                "track_id": target["id"],
                "name": target["name"],
                "bpm": target["bpm"],
                "key": target_key,
                "camelot": target_camelot,
            },
            "items": items[:limit],
        }

    def track_compatibility(self, track_id: str, other_id: str) -> dict[str, Any]:
        """The compatibility dict for two existing tracks (404 if unknown)."""
        return matching.compatibility(
            self._matching_payload(self.get_track(track_id)),
            self._matching_payload(self.get_track(other_id)),
        )

    # ------------------------------------------------------------------
    # Crate catalogue: a read-only projection of the existing Library.
    #
    # The route reuses ``list_tracks_page`` for search, filters, sorting and
    # pagination. Readiness is re-derived from validated stem files on every
    # request; separation jobs are reporting facts, never the readiness
    # authority. No audio, filesystem path, raw metadata blob or credential is
    # returned.
    # ------------------------------------------------------------------

    _CRATE_QUAD_ROLES = projects.DEMUCS_VARIANTS
    _CRATE_CHANNEL_ROLES = projects.CENTER_SIDE_VARIANTS
    _CRATE_ROLE_ORDER = (
        projects.DEMUCS_VARIANTS
        + projects.CENTER_SIDE_VARIANTS
        + projects.OWNER_SINGLE_VARIANTS
    )
    _CRATE_ACTIVE_SEPARATION = frozenset({"queued", "running"})
    _CRATE_ACTION_ORDER = (
        "open", "preview", "choose_A", "choose_B", "separate",
        "add_arrangement", "restore",
    )
    _CRATE_MAX_POSSIBLE_VERSIONS = 5

    @staticmethod
    def _sql_placeholders(values: list[Any] | tuple[Any, ...]) -> str:
        return ", ".join("?" for _ in values)

    @staticmethod
    def _crate_match_text(value: Any) -> str:
        """Normalize a title/artist for the advisory possible-version match.

        This is deliberately deterministic: no model, no fuzzy scoring. It
        removes bracketed qualifiers and a trailing ``- Topic`` so an official
        upload and a re-upload can be *suggested* as the same recording. It
        never merges anything.
        """
        text = media.sanitize_text(str(value or ""), 300).casefold()
        text = re.sub(r"[\(\[\{][^\)\]\}]*[\)\]\}]", " ", text)
        text = re.sub(r"\s+", " ", text).strip()
        text = re.sub(r"\s*-\s*topic$", "", text)
        return text

    def _crate_youtube_id(self, fact: dict[str, Any]) -> str | None:
        """Return the canonical 11-character YouTube id for a stored track.

        Prefers the sanitized ``metadata.video_id`` (now normalized from
        yt-dlp's ``id``), then ``metadata.webpage_url``, then the canonical
        ``source_ref``. A row stored by the CLI with a raw URL still resolves
        because the URL is canonicalized here, never trusted verbatim.
        """
        if fact.get("source_kind") != "youtube":
            return None
        metadata = fact.get("metadata") or {}
        candidate = metadata.get("video_id")
        if isinstance(candidate, str) and re.fullmatch(r"[A-Za-z0-9_-]{11}", candidate):
            return candidate
        for value in (metadata.get("webpage_url"), fact.get("source_ref")):
            if not isinstance(value, str) or not value.strip():
                continue
            try:
                canonical = sources.canonicalize_youtube_url(value)
            except UserError:
                continue
            return canonical.rsplit("=", 1)[-1]
        return None

    def _crate_external(self, fact: dict[str, Any], fallback_kind: str) -> dict[str, Any]:
        video_id = self._crate_youtube_id(fact)
        return {
            "kind": fact.get("source_kind") or fallback_kind,
            "external_id": f"youtube:{video_id}" if video_id else None,
            "video_id": video_id,
        }

    def _crate_track_facts(
        self, conn: sqlite3.Connection, track_ids: list[str]
    ) -> dict[str, dict[str, Any]]:
        rows = conn.execute(
            "SELECT id, content_sha256, metadata_json, source_ref, source_kind "
            f"FROM tracks WHERE id IN ({self._sql_placeholders(track_ids)})",
            track_ids,
        ).fetchall()
        facts: dict[str, dict[str, Any]] = {}
        for row in rows:
            metadata: dict[str, Any] = {}
            if row["metadata_json"]:
                try:
                    parsed = json.loads(row["metadata_json"])
                except (TypeError, ValueError):
                    parsed = {}
                if isinstance(parsed, dict):
                    metadata = parsed
            facts[row["id"]] = {
                "content_sha256": row["content_sha256"] or "",
                "metadata": metadata,
                "source_ref": row["source_ref"] or "",
                "source_kind": row["source_kind"] or "",
            }
        return facts

    def _crate_stem_summary(
        self, entries: list[tuple[sqlite3.Row, dict[str, str]]]
    ) -> dict[str, Any]:
        """Classify the validated variants of one track.

        ``entries`` are this track's complete sets, already ordered
        imported-first then newest-first (the same preference as
        ``list_stems``). A set only counts when every advertised file resolves
        beneath the managed ``stems/`` root.
        """
        roles = [
            name for name in self._CRATE_ROLE_ORDER
            if any(name in valid for _, valid in entries)
        ]
        quad_entry = next(
            (entry for entry in entries
             if all(role in entry[1] for role in self._CRATE_QUAD_ROLES)),
            None,
        )
        channel_entry = next(
            (entry for entry in entries
             if all(role in entry[1] for role in self._CRATE_CHANNEL_ROLES)),
            None,
        )
        if quad_entry is not None:
            status = "quad"
        elif all(role in roles for role in self._CRATE_CHANNEL_ROLES):
            status = "center_sides"
        elif roles:
            status = "partial"
        else:
            status = "none"
        # Describe the one set that supplies the reported type. A partial
        # track assembled from different sets has no single set id, so the
        # identifiers are null rather than a guess.
        primary = quad_entry or channel_entry
        if primary is None and len(entries) == 1:
            primary = entries[0]
        return {
            "status": status,
            "available": bool(roles),
            "quad": quad_entry is not None,
            "roles": roles,
            "method": primary[0]["method"] if primary else None,
            "model_name": primary[0]["model_name"] if primary else None,
            "stem_set_id": primary[0]["id"] if primary else None,
        }

    def _crate_stem_summaries(
        self, conn: sqlite3.Connection, facts: dict[str, dict[str, Any]]
    ) -> dict[str, dict[str, Any]]:
        hashes = sorted({
            fact["content_sha256"] for fact in facts.values() if fact["content_sha256"]
        })
        if not hashes:
            return {}
        rows = conn.execute(
            "SELECT * FROM stem_sets WHERE status = 'complete' "
            f"AND track_sha256 IN ({self._sql_placeholders(hashes)}) "
            "ORDER BY CASE method WHEN 'imported' THEN 0 ELSE 1 END, "
            "created_at DESC, id DESC",
            hashes,
        ).fetchall()
        grouped: dict[str, list[tuple[sqlite3.Row, dict[str, str]]]] = {}
        for row in rows:
            try:
                paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
            except (TypeError, ValueError):
                paths = {}
            if not isinstance(paths, dict):
                continue
            valid = {
                name: rel for name, rel in paths.items()
                if name != projects.FULL_VARIANT
                and self._validated_stem_path(rel, name) is not None
            }
            if valid:
                grouped.setdefault(row["track_sha256"], []).append((row, valid))
        return {
            track_id: self._crate_stem_summary(grouped.get(fact["content_sha256"], []))
            for track_id, fact in facts.items()
        }

    def _crate_separation_jobs(
        self, conn: sqlite3.Connection, track_ids: list[str]
    ) -> dict[str, dict[str, Any]]:
        sql = (
            "SELECT id, status, error, request_json, created_at FROM jobs "
            "WHERE kind = 'separate' "
            f"AND json_extract(request_json, '$.track_id') IN "
            f"({self._sql_placeholders(track_ids)}) "
            "ORDER BY created_at DESC, id DESC"
        )
        try:
            rows = conn.execute(sql, track_ids).fetchall()
        except sqlite3.OperationalError:
            # JSON1 is present in the supported Python builds; keep a bounded
            # fallback so an unusual SQLite build still answers truthfully.
            rows = conn.execute(
                "SELECT id, status, error, request_json, created_at FROM jobs "
                "WHERE kind = 'separate' ORDER BY created_at DESC, id DESC LIMIT 500"
            ).fetchall()
        wanted = set(track_ids)
        latest: dict[str, sqlite3.Row] = {}
        for row in rows:
            try:
                request = json.loads(row["request_json"]) if row["request_json"] else {}
            except (TypeError, ValueError):
                request = {}
            track_id = request.get("track_id") if isinstance(request, dict) else None
            if track_id in wanted and track_id not in latest:
                latest[track_id] = row
        result: dict[str, dict[str, Any]] = {}
        for track_id in track_ids:
            row = latest.get(track_id)
            if row is None:
                result[track_id] = {
                    "status": "none", "job_id": None, "active": False, "error": None,
                }
                continue
            error = row["error"]
            if error:
                error = media.sanitize_text(str(error), 200) or None
                if error:
                    # The Crate never returns a filesystem path, even when a
                    # job's stored error text happens to contain one.
                    error = error.replace(str(self.data_dir), "managed data")
                    error = error.replace(str(self.data_dir.resolve()), "managed data")
            result[track_id] = {
                "status": row["status"],
                "job_id": row["id"],
                "active": row["status"] in self._CRATE_ACTIVE_SEPARATION,
                "error": error,
            }
        return result

    def _crate_duplicate_candidates(
        self,
        conn: sqlite3.Connection,
        tracks: list[dict[str, Any]],
        facts: dict[str, dict[str, Any]],
    ) -> dict[str, dict[str, Any]]:
        """Classify duplicates in one bounded batch query.

        - ``exact_content``: same ``content_sha256``. The unique index means
          this is normally empty; it still reports a legacy/corrupt pair.
        - ``same_source``: same canonical YouTube id (verified same video,
          possibly different encoded bytes).
        - ``possible_versions``: same normalized title *and* artist, different
          hash/source. Advisory only; never merged.
        """
        hashes = sorted({
            fact["content_sha256"] for fact in facts.values() if fact["content_sha256"]
        })
        refs = {
            fact["source_ref"] for fact in facts.values() if fact["source_ref"]
        }
        # A web import stores the canonical watch URL; the CLI stores the
        # caller's string. Add the common stored forms for each page video id
        # so one bounded query still finds the same source written differently.
        for fact in facts.values():
            video_id = self._crate_youtube_id(fact)
            if video_id:
                refs.update({
                    f"https://www.youtube.com/watch?v={video_id}",
                    f"https://youtu.be/{video_id}",
                    f"https://www.youtube.com/shorts/{video_id}",
                })
        refs = sorted(refs)
        names = sorted({track["name"] for track in tracks if track.get("name")})
        clauses: list[str] = []
        params: list[Any] = []
        if hashes:
            clauses.append(f"content_sha256 IN ({self._sql_placeholders(hashes)})")
            params.extend(hashes)
        if refs:
            clauses.append(f"source_ref IN ({self._sql_placeholders(refs)})")
            params.extend(refs)
        if names:
            clauses.append(
                "LOWER(COALESCE(display_name, original_name)) IN "
                f"({self._sql_placeholders(names)})"
            )
            params.extend(name.casefold() for name in names)
        if not clauses:
            return {}
        rows = conn.execute(
            "SELECT id, display_name, original_name, metadata_json, "
            "content_sha256, source_ref, source_kind FROM tracks "
            "WHERE deleted_at IS NULL AND (" + " OR ".join(clauses) + ")",
            params,
        ).fetchall()
        candidates: list[dict[str, Any]] = []
        for row in rows:
            metadata: dict[str, Any] = {}
            if row["metadata_json"]:
                try:
                    parsed = json.loads(row["metadata_json"])
                except (TypeError, ValueError):
                    parsed = {}
                if isinstance(parsed, dict):
                    metadata = parsed
            candidates.append({
                "id": row["id"],
                "name": row["display_name"] or row["original_name"],
                "content_sha256": row["content_sha256"] or "",
                "metadata": metadata,
                "source_ref": row["source_ref"] or "",
                "source_kind": row["source_kind"] or "",
            })
        result: dict[str, dict[str, Any]] = {}
        for track in tracks:
            track_id = track["id"]
            fact = facts.get(track_id, {})
            video_id = self._crate_youtube_id(fact)
            title, artist = self._crate_title_artist(fact, track["name"])
            exact: list[str] = []
            same: list[str] = []
            possible: list[dict[str, Any]] = []
            for candidate in candidates:
                if candidate["id"] == track_id:
                    continue
                if (
                    fact.get("content_sha256")
                    and candidate["content_sha256"] == fact["content_sha256"]
                ):
                    exact.append(candidate["id"])
                    continue
                if video_id and self._crate_youtube_id(candidate) == video_id:
                    same.append(candidate["id"])
                    continue
                if not artist:
                    continue
                candidate_title, candidate_artist = self._crate_title_artist(
                    candidate, candidate["name"]
                )
                if title and title == candidate_title and artist == candidate_artist:
                    possible.append({
                        "track_id": candidate["id"],
                        "name": candidate["name"],
                        "reason": "same_title_and_artist",
                    })
            possible.sort(key=lambda entry: entry["track_id"])
            result[track_id] = {
                "exact_content": sorted(set(exact)),
                "same_source": sorted(set(same)),
                "possible_versions": possible[: self._CRATE_MAX_POSSIBLE_VERSIONS],
            }
        return result

    @staticmethod
    def _crate_title_artist(fact: dict[str, Any], name: str) -> tuple[str, str]:
        metadata = fact.get("metadata") or {}
        title = metadata.get("title") or name
        artist = metadata.get("uploader") or metadata.get("channel")
        return (
            StudioService._crate_match_text(title),
            StudioService._crate_match_text(artist),
        )

    def _crate_item(
        self,
        track: dict[str, Any],
        fact: dict[str, Any],
        stems: dict[str, Any] | None,
        separation: dict[str, Any] | None,
        duplicates: dict[str, Any] | None,
    ) -> dict[str, Any]:
        trashed = track.get("deleted_at") is not None
        stems = stems or {
            "status": "none", "available": False, "quad": False, "roles": [],
            "method": None, "model_name": None, "stem_set_id": None,
        }
        separation = separation or {
            "status": "none", "job_id": None, "active": False, "error": None,
        }
        duplicates = duplicates or {
            "exact_content": [], "same_source": [], "possible_versions": [],
        }
        actions = ["open"]
        if trashed:
            actions.append("restore")
        else:
            actions.append("preview")
            if stems["available"]:
                actions.extend(["choose_A", "choose_B"])
            if stems["quad"]:
                actions.append("add_arrangement")
            if not stems["quad"] and not separation["active"]:
                actions.append("separate")
        actions.sort(key=self._CRATE_ACTION_ORDER.index)
        item = {
            "track_id": track["id"],
            "name": track["name"],
            "artwork_url": track["artwork_url"],
            "duration": track["duration"],
            "bpm": track["bpm"],
            "key": {
                "tonic": track["key"]["tonic"],
                "mode": track["key"]["mode"],
                "confidence": track["key"]["confidence"],
            },
            "source": self._crate_external(fact, track["source"]["kind"]),
            "stems": stems,
            "separation": separation,
            "content_sha256": fact.get("content_sha256") or None,
            "duplicates": duplicates,
            "actions": actions,
        }
        # `match` is present only for a search. It is the same object the
        # Library item carries: the track-level flag plus validated stem
        # assets, never the readiness summary above.
        if "match" in track:
            item["match"] = track["match"]
        return item

    def list_crate_page(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        query: str | None = None,
        status: str = "active",
        sort: str = "created",
        source: str | None = None,
        bpm_min: float | None = None,
        bpm_max: float | None = None,
        tempo_family: bool = False,
        key: str | None = None,
        key_match: str = "exact",
        role: str | None = None,
        stems: str | None = None,
        genre: str | None = None,
    ) -> dict:
        """Return one bounded Crate page over the existing Library.

        Search, filters, sorting and pagination are delegated unchanged to
        ``list_tracks_page``. Each item has exactly these keys:

        ``track_id``, ``name``, ``artwork_url``, ``duration``, ``bpm``,
        ``key`` (``tonic``/``mode``/``confidence``), ``source``
        (``kind``/``external_id``/``video_id``), ``stems``
        (``status``/``available``/``quad``/``roles``/``method``/
        ``model_name``/``stem_set_id``), ``separation``
        (``status``/``job_id``/``active``/``error``), ``content_sha256``,
        ``duplicates`` (``exact_content``/``same_source``/
        ``possible_versions``) and ``actions``. When a query matches at least
        one validated stem, the item also carries ``match`` (the Library
        object: a track flag and validated stem assets). The readiness
        ``stems`` object above is unchanged and is not the search match.

        ``stems.status`` is one of ``quad``, ``center_sides``, ``partial`` or
        ``none``. It is derived from files that resolve beneath ``stems/`` at
        request time, not from a completed job. ``separation.status`` is
        ``none`` when no separation job exists.

        Four batch queries follow the Library page: track facts, stem sets,
        separation jobs and duplicate candidates. Their count does not grow
        with the page size.
        """
        page = self.list_tracks_page(
            limit=limit, offset=offset, query=query, status=status,
            sort=sort, source=source, bpm_min=bpm_min, bpm_max=bpm_max,
            tempo_family=tempo_family, key=key, key_match=key_match,
            role=role, stems=stems, genre=genre,
        )
        tracks = page["items"]
        if not tracks:
            return {"items": [], "total": page["total"],
                    "limit": page["limit"], "offset": page["offset"]}
        track_ids = [track["id"] for track in tracks]
        with self._connect() as conn:
            facts = self._crate_track_facts(conn, track_ids)
            stems = self._crate_stem_summaries(conn, facts)
            separations = self._crate_separation_jobs(conn, track_ids)
            duplicates = self._crate_duplicate_candidates(conn, tracks, facts)
        return {
            "items": [
                self._crate_item(
                    track,
                    facts.get(track["id"], {}),
                    stems.get(track["id"]),
                    separations.get(track["id"]),
                    duplicates.get(track["id"]),
                )
                for track in tracks
            ],
            "total": page["total"],
            "limit": page["limit"],
            "offset": page["offset"],
        }

    def update_track(self, track_id: str, **fields: Any) -> dict:
        """Apply a whitelisted PATCH to a track (display name + overrides).

        JSON ``null`` resets an override. Unknown fields are rejected. The whole
        patch is validated before any write, so an invalid multi-field patch
        makes no changes.
        """
        allowed = {
            "display_name", "bpm", "tonic", "mode",
            "first_beat", "suggested_downbeat",
        }
        unknown = set(fields) - allowed
        if unknown:
            raise UserError(f"unknown track field: {sorted(unknown)[0]}")

        # Validate everything first (no partial writes).
        assignments: list[str] = []
        values: list[Any] = []
        for key, value in fields.items():
            if key == "display_name":
                if value is None:
                    assignments.append("display_name = NULL")
                else:
                    assignments.append("display_name = ?")
                    values.append(clean_track_display_name(value))
            elif key == "bpm":
                column = "bpm_override"
                if value is None:
                    assignments.append(f"{column} = NULL")
                else:
                    v = _finite_positive(value, "bpm")
                    assignments.append(f"{column} = ?")
                    values.append(v)
            elif key == "tonic":
                column = "tonic_override"
                if value is None:
                    assignments.append(f"{column} = NULL")
                else:
                    if value not in _NOTE_NAMES:
                        raise UserError(f"invalid tonic: {value}")
                    assignments.append(f"{column} = ?")
                    values.append(value)
            elif key == "mode":
                column = "mode_override"
                if value is None:
                    assignments.append(f"{column} = NULL")
                else:
                    if value not in {"major", "minor"}:
                        raise UserError(f"invalid mode: {value}")
                    assignments.append(f"{column} = ?")
                    values.append(value)
            elif key == "first_beat":
                column = "first_beat_override"
                if value is None:
                    assignments.append(f"{column} = NULL")
                else:
                    v = _finite_nonnegative(value, "first_beat")
                    assignments.append(f"{column} = ?")
                    values.append(v)
            elif key == "suggested_downbeat":
                column = "downbeat_override"
                if value is None:
                    assignments.append(f"{column} = NULL")
                else:
                    v = _finite_nonnegative(value, "suggested_downbeat")
                    assignments.append(f"{column} = ?")
                    values.append(v)

        values.append(track_id)
        with self._connect() as conn:
            cur = conn.execute(
                f"UPDATE tracks SET {', '.join(assignments)} WHERE id = ?", values
            )
            if cur.rowcount == 0:
                raise UserError(f"unknown track: {track_id}")
        return self.get_track(track_id)

    def trash_track(self, track_id: str) -> dict:
        """Soft-delete a track by setting ``deleted_at`` (files are kept)."""
        with self._connect() as conn:
            cur = conn.execute(
                "UPDATE tracks SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
                (time.time(), track_id),
            )
            if cur.rowcount == 0:
                # Either unknown or already trashed.
                self._get_track_row(track_id)
        return self.get_track(track_id)

    def restore_track(self, track_id: str) -> dict:
        """Restore a trashed track by clearing ``deleted_at``."""
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            for row in conn.execute(
                "SELECT * FROM stem_sets WHERE track_sha256 IN "
                "(SELECT content_sha256 FROM tracks WHERE id = ? AND deleted_at IS NOT NULL)",
                (track_id,),
            ).fetchall():
                self._restore_roles(conn, row)
            cur = conn.execute(
                "UPDATE tracks SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL",
                (track_id,),
            )
            if cur.rowcount == 0:
                self._get_track_row(track_id)
        return self.get_track(track_id)

    def is_track_active(self, track_id: str) -> bool:
        row = self._get_track_row(track_id)
        return row["deleted_at"] is None

    # ------------------------------------------------------------------
    # Projects (Last-Write-Wins)
    # ------------------------------------------------------------------

    def _validate_project_track(self, track_id: str | None, field: str) -> None:
        """Validate a project's referenced track exists and is active."""
        if track_id is None:
            return
        self._get_track_row(track_id)  # raises if unknown
        if not self.is_track_active(track_id):
            raise ConflictError(f"{field} references a trashed track; restore it first")

    def create_project(self, name: str) -> dict:
        name = media.sanitize_text(name, projects.MAX_PROJECT_NAME_LEN)
        if not name:
            raise UserError("project name is required")
        return self._projects.create(name)

    def get_project(self, project_id: str) -> dict:
        return self._projects.get(project_id)

    def list_projects(self, limit: int = 50, offset: int = 0) -> dict:
        items, total = self._projects.list(limit=limit, offset=offset)
        return {"items": items, "total": total, "limit": limit, "offset": offset}

    def update_project(self, project_id: str, **fields: Any) -> dict:
        """Validate and atomically overwrite project state (Last-Write-Wins)."""
        # Validate name.
        if "name" in fields:
            name = media.sanitize_text(str(fields["name"]), projects.MAX_PROJECT_NAME_LEN)
            if not name:
                raise UserError("project name is required")
            fields["name"] = name

        # Validate track existence + active status for newly assigned tracks.
        if "anchor_track_id" in fields:
            self._validate_project_track(fields["anchor_track_id"], "anchor_track_id")
        if "lead_track_id" in fields:
            self._validate_project_track(fields["lead_track_id"], "lead_track_id")

        # Validate variants against the track assigned to each role, checking
        # the *prospective* project as one atomic whole so a multi-field PATCH
        # can assign a track and its variant together or not at all.
        current = self._projects.get(project_id)  # 404s for unknown projects
        prospective_anchor = fields.get("anchor_track_id", current["anchor_track_id"])
        prospective_lead = fields.get("lead_track_id", current["lead_track_id"])
        anchor_variant = projects.validate_variant(
            fields.get("anchor_variant", current["anchor_variant"])
        )
        lead_variant = projects.validate_variant(
            fields.get("lead_variant", current["lead_variant"])
        )
        for role, tid, variant in (
            ("anchor", prospective_anchor, anchor_variant),
            ("lead", prospective_lead, lead_variant),
        ):
            if variant is None or variant == "full":
                continue
            if tid is None:
                raise UserError(f"{role}_variant '{variant}' requires an assigned {role} track")
            if not self._variant_available(self._track_content_hash(tid), variant):
                raise UserError(
                    f"stem variant '{variant}' is not available for the assigned {role} track"
                )
        if "anchor_variant" in fields:
            fields["anchor_variant"] = anchor_variant
        if "lead_variant" in fields:
            fields["lead_variant"] = lead_variant

        # Validate settings.
        if "settings" in fields:
            fields["settings"] = projects.validate_settings(fields["settings"])

        return self._projects.update(project_id, **fields)

    def delete_project(self, project_id: str) -> None:
        self._projects.delete(project_id)

    # ------------------------------------------------------------------
    # Job facade (delegates to JobStore / JobEngine)
    # ------------------------------------------------------------------

    def _job_api_dict(self, job: dict) -> dict:
        """Add safe result and recovery links to a persisted job snapshot.

        ``output_path`` itself is never exposed. Playback/download links are
        advertised only for a complete preview/render whose opaque output file
        still resolves beneath ``renders/``.
        """
        playable = False
        try:
            self._validated_job_output_path(job)
            playable = True
        except UserError:
            pass
        audio_url = f"/api/jobs/{job['id']}/audio" if playable else None
        job["audio_url"] = audio_url
        job["download_url"] = f"{audio_url}?download=true" if audio_url else None
        job["download_name"] = self._render_download_name(job) if playable else None

        can_retry = (
            job["status"] in {"failed", "cancelled", "interrupted"}
            and job["kind"] in {JobKind.IMPORT.value, JobKind.PREVIEW.value, JobKind.RENDER.value}
        )
        action = None
        if can_retry:
            action = (
                "resume"
                if job["kind"] == JobKind.IMPORT.value
                and job["status"] == "interrupted"
                and job.get("request", {}).get("source_kind") == "youtube"
                else "retry"
            )
        job["recovery"] = {"can_retry": can_retry, "action": action}
        return job

    @staticmethod
    def _render_download_name(job: dict) -> str:
        """Derive an ASCII attachment name; never use it as a filesystem path."""
        result = job.get("result") or {}
        display_name = result.get("display_name") or (
            "2become1 preview" if job.get("kind") == JobKind.PREVIEW.value
            else "2become1 mix"
        )
        normalized = unicodedata.normalize("NFKD", str(display_name))
        ascii_name = normalized.encode("ascii", "ignore").decode("ascii")
        ascii_name = re.sub(r"[\\/]+", "-", ascii_name)
        ascii_name = re.sub(r"[^A-Za-z0-9._ -]+", "", ascii_name)
        ascii_name = re.sub(r"\s+", " ", ascii_name).strip(" .-_")
        if ascii_name.lower().endswith(".mp3"):
            ascii_name = ascii_name[:-4].rstrip(" .-_")
        if not ascii_name:
            ascii_name = "2become1-result"
        return f"{ascii_name[:120]}.mp3"

    def get_job(self, job_id: str) -> dict:
        return self._job_api_dict(self._store.get(job_id))

    def list_jobs(self, limit: int = 20) -> list[dict]:
        jobs, _total = self._store.list(limit=limit)
        return [self._job_api_dict(job) for job in jobs]

    def list_jobs_page(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        status: str | None = None,
        kind: str | None = None,
    ) -> dict:
        """Paginated, filterable job listing for the Activity view.

        Returns ``{items, total, limit, offset}``. ``status`` and ``kind`` are
        optional filters (allowlisted against the job enums).
        """
        from .contracts import JobKind as _JobKind, JobStatus as _JobStatus

        limit = max(1, min(100, limit))
        offset = max(0, offset)
        status_filter = None
        kind_filter = None
        if status is not None:
            try:
                status_filter = _JobStatus(status)
            except ValueError:
                raise UserError(f"unknown job status: {status}")
        if kind is not None:
            try:
                kind_filter = _JobKind(kind)
            except ValueError:
                raise UserError(f"unknown job kind: {kind}")
        jobs, total = self._store.list(
            limit=limit, offset=offset, status=status_filter, kind=kind_filter,
        )
        return {
            "items": [self._job_api_dict(job) for job in jobs],
            "total": total,
            "limit": limit,
            "offset": offset,
        }

    def job_counts(self) -> dict:
        """Return active/queued job counts for the Engine view and nav badge."""
        from .contracts import ACTIVE_JOB_STATES, JobStatus

        with self._connect() as conn:
            rows = conn.execute(
                "SELECT status, COUNT(*) AS n FROM jobs GROUP BY status"
            ).fetchall()
        counts = {row["status"]: row["n"] for row in rows}
        active = sum(counts.get(s.value, 0) for s in ACTIVE_JOB_STATES)
        queued = counts.get(JobStatus.QUEUED.value, 0)
        running = counts.get(JobStatus.RUNNING.value, 0)
        return {
            "active": active,
            "queued": queued,
            "running": running,
            "by_status": counts,
        }

    def storage_usage(self) -> dict:
        """Return the total bytes under the managed data directory."""
        total = 0
        for path in self.data_dir.rglob("*"):
            try:
                if path.is_file():
                    total += path.stat().st_size
            except OSError:
                continue
        return {"data_dir": str(self.data_dir), "bytes": total}

    def health(self) -> dict:
        """Return backend-reported facts for the Engine view.

        Only genuinely available values are reported; nothing is invented.
        """
        import importlib.metadata as metadata
        import shutil as _shutil

        def _version(name: str) -> str | None:
            try:
                return metadata.version(name)
            except Exception:
                return None

        demucs_ok = separator.demucs_available()

        return {
            "status": "ready",
            "version": __version__,
            "ffmpeg": bool(_shutil.which("ffmpeg")),
            "yt_dlp": bool(_shutil.which("yt-dlp")),
            "preferred_device": separator._pick_demucs_device(),
            "current_device": separator.demucs_device(),
            "demucs_available": demucs_ok,
            "demucs_version": _version("demucs"),
            "torch_version": _version("torch"),
            "data_dir": str(self.data_dir),
            "queue": self.job_counts(),
            "storage": self.storage_usage(),
        }

    def _validated_job_output_path(self, job: dict) -> Path:
        if job["kind"] not in {JobKind.PREVIEW.value, JobKind.RENDER.value}:
            raise ConflictError("this job does not produce a render result")
        if job["status"] != "complete":
            raise ConflictError("render is not complete")
        output_path = self._store.get_output_path(job["id"])
        if output_path is None:
            raise ConflictError("render output is unavailable")
        candidate = Path(output_path)
        if candidate.name != f"{job['id']}.mp3" or candidate.is_symlink():
            raise ConflictError("render output is unavailable")
        try:
            path = media.validate_managed_path(candidate, self.render_dir)
        except UserError:
            raise ConflictError("render output is unavailable")
        if not path.is_file() or path.suffix.lower() != ".mp3":
            raise ConflictError("render output is unavailable")
        return path

    def job_output_path(self, job_id: str) -> Path:
        return self._validated_job_output_path(self._store.get(job_id))

    def job_download_name(self, job_id: str) -> str:
        job = self._store.get(job_id)
        self._validated_job_output_path(job)
        return self._render_download_name(job)

    def rename_render_result(self, job_id: str, display_name: str) -> dict:
        """Rename a durable completed result without renaming its opaque file."""
        job = self._store.get(job_id)
        self._validated_job_output_path(job)
        name = media.sanitize_text(display_name, MAX_RENDER_DISPLAY_NAME_LEN)
        if not name:
            raise UserError("render name is required")
        result = dict(job.get("result") or {})
        result["display_name"] = name
        self._store.update(job_id, result=result)
        return self.get_job(job_id)

    # ------------------------------------------------------------------
    # Render orchestration
    # ------------------------------------------------------------------

    def plan_render(self, options: RenderOptions) -> dict:
        """Compute the exact arrangement plan a real render would execute.

        This is the single source of truth shared by ``POST /api/renders/plan``
        and ``_run_render``; the Frontend must not reimplement key or tempo
        math. It never queues a job, decodes media, runs Demucs, or writes
        output. Variants are resolved against completed, path-valid stem sets
        only; an unavailable variant is an error, never a silent fallback.
        """
        return self._compute_arrangement(options).to_api_dict()

    def _compute_arrangement(self, options: RenderOptions):
        """Internal shared planning result.

        Returns an ArrangementPlan exposing both tempo ratios, semitone shift,
        output duration, arrangement/transition facts, per-channel controls,
        the resolved anchor/lead paths, and an API dict. Preview capping is
        applied here so the read-only plan matches the actual render.
        """
        options.validate()
        anchor = self.get_track(options.anchor_id)
        lead = self.get_track(options.lead_id)

        anchor_variant = options.anchor_variant or "full"
        lead_variant = options.resolved_lead_variant()

        # Resolve the concrete audio paths. A non-full variant must resolve to
        # a real, path-valid stem file; otherwise this raises (never silently
        # renders the full mix). This is the single source of truth for what
        # actually reaches MashSpec.
        anchor_path = self._resolve_stem_variant(options.anchor_id, anchor_variant)
        lead_path = self._resolve_stem_variant(options.lead_id, lead_variant)

        anchor_info = (
            self._stem_set_audio_info(
                self._track_content_hash(options.anchor_id), anchor_variant,
            )
            if anchor_variant != "full"
            else None
        )
        lead_info = (
            self._stem_set_audio_info(self._track_content_hash(options.lead_id), lead_variant)
            if lead_variant != "full"
            else None
        )
        if anchor_variant != "full" and anchor_info is None:
            raise UserError(f"stem variant '{anchor_variant}' is not available for this track")
        if lead_variant != "full" and lead_info is None:
            raise UserError(f"stem variant '{lead_variant}' is not available for this track")

        anchor_effective_bpm = float(anchor["bpm"])
        lead_effective_bpm = float(lead["bpm"])

        # Resolve the explicit output BPM target and both per-source ratios.
        if options.tempo_mode == "custom":
            if options.target_bpm is None:
                # validate() rejects this; guard for the type checker.
                raise UserError("tempo_mode 'custom' requires a target_bpm")
            output_bpm = options.target_bpm
        elif options.tempo_mode == "lead":
            output_bpm = lead_effective_bpm
        else:  # foundation (default)
            output_bpm = anchor_effective_bpm
        output_bpm = float(output_bpm)
        anchor_tempo_ratio = output_bpm / anchor_effective_bpm
        lead_tempo_ratio = output_bpm / lead_effective_bpm
        # Backward-compatible alias: the old "tempo_ratio" was the Lead ratio.
        tempo_ratio = lead_tempo_ratio

        anchor_key = f"{anchor['key']['tonic']} {anchor['key']['mode']}"
        lead_key = f"{lead['key']['tonic']} {lead['key']['mode']}"
        semitone_shift = (
            0 if options.pitch_mode == "preserve"
            else assembler.semitones_to_match(anchor_key, lead_key)
        )

        # Arrangement placement and duration derivation.
        arrangement = options.arrangement_mode
        transition_start = options.transition_start
        crossfade_duration = options.crossfade_duration

        anchor_available_out = (float(anchor["duration"]) - options.anchor_start) / anchor_tempo_ratio
        lead_available_out = (float(lead["duration"]) - options.lead_start) / lead_tempo_ratio
        if lead_available_out <= 0:
            raise UserError("the Lead cue is at or beyond the end of its source")
        requested = options.duration

        if arrangement == "transition":
            anchor_output_start = 0.0
            lead_output_start = transition_start
            # The foundation must have enough aligned material to reach the end
            # of the crossfade; otherwise the transition is impossible and must
            # be rejected, never silently moved.
            if anchor_available_out < transition_start + crossfade_duration - 1e-6:
                raise UserError(
                    "transition is impossible: the foundation does not have enough "
                    "aligned audio to reach the end of the crossfade"
                )
            available = max(0.0, transition_start + lead_available_out)
        else:
            anchor_output_start = 0.0
            lead_output_start = 0.0
            available = max(0.0, min(anchor_available_out, lead_available_out))

        output_duration = requested if requested is not None else available
        # Cap to the arrangement's available material. In transition mode the
        # Foundation only needs to reach the end of the crossfade; the Lead may
        # continue after it ends.
        if output_duration > available:
            output_duration = available
        # Preview duration cap is part of the shared plan so the read-only
        # endpoint shows exactly the same value the renderer will produce.
        if options.preview:
            if requested is None:
                output_duration = min(output_duration, 12.0)
            if output_duration > 20.0:
                output_duration = 20.0
        if output_duration <= 0:
            raise UserError("requested mash duration is zero or negative")

        # Phase 11B: resolve committed layers (from the durable projection) to
        # concrete render facts. This runs during planning so the read-only
        # plan endpoint and the real render share the exact same resolution and
        # preflight (Sol amendment 2: a missing/corrupt asset fails here, before
        # any job is queued).
        committed_layers = self._committed_layers_for_render(
            options.project_id, options.anchor_id, options.lead_id,
        )
        resolved_committed = []
        for layer in committed_layers:
            resolved = self._resolve_committed_layer(
                options.project_id,
                layer,
                output_bpm,
                options.lead_start,
                lead_output_start,
                output_duration,
            )
            if resolved is not None:
                resolved_committed.append(resolved)

        anchor_bpm_change_percent = (anchor_tempo_ratio - 1.0) * 100.0
        lead_bpm_change_percent = (lead_tempo_ratio - 1.0) * 100.0

        warnings: list[str] = []

        def _almost_int(value: float, tolerance: float = 0.05) -> bool:
            return abs(value - round(value)) <= tolerance

        def _stretch_warning(role: str, ratio: float) -> None:
            if _almost_int(ratio) and round(ratio) >= 2:
                n = int(round(ratio))
                warnings.append(
                    f"The {role} is at a {n}:1 tempo ratio to the output and "
                    "will be heavily time-stretched; expect audible artifacts."
                )
            elif _almost_int(1.0 / ratio) and round(1.0 / ratio) >= 2:
                n = int(round(1.0 / ratio))
                warnings.append(
                    f"The {role} is at a 1:{n} tempo ratio to the output and "
                    "will be heavily time-stretched; expect audible artifacts."
                )
            elif not (0.5 <= ratio <= 2.0):
                warnings.append(
                    f"The {role} tempo ratio ({ratio:.3f}) is outside ffmpeg's "
                    "comfortable 0.5–2.0 range; a chained stretch will be used."
                )

        _stretch_warning("foundation", anchor_tempo_ratio)
        _stretch_warning("lead", lead_tempo_ratio)

        if requested is not None and requested > available + 1e-6:
            if arrangement == "transition":
                warnings.append(
                    "Requested duration exceeds the available transition material; "
                    "the output will be capped by the shorter source region."
                )
            else:
                warnings.append(
                    "Requested duration exceeds the available overlap; the output "
                    "will end with the shorter source region."
                )
        if arrangement == "transition":
            if crossfade_duration <= 0:
                warnings.append("The A→B transition uses a hard cut (zero crossfade).")
            elif crossfade_duration < 0.5:
                warnings.append(
                    f"The crossfade is very short ({crossfade_duration:.2f}s); "
                    "expect an abrupt transition."
                )
            transition_end = transition_start + crossfade_duration
            if output_duration <= transition_start + 1e-6:
                warnings.append(
                    "The requested output ends before the Lead enters; only the "
                    "Foundation is audible."
                )
            elif output_duration < transition_end - 1e-6:
                warnings.append(
                    "The requested output ends during the crossfade; the "
                    "transition is truncated."
                )
        if options.pitch_mode == "match" and anchor['key']['mode'] != lead['key']['mode']:
            warnings.append(
                "The sources have different major/minor modes. Pitch matching "
                "does not change mode or guarantee harmonic compatibility; audition the result."
            )
        if abs(semitone_shift) >= 4:
            warnings.append(
                f"A {semitone_shift:+d}-semitone shift is large; expect audible "
                f"pitch artifacts on the lead."
            )
        if options.pitch_mode == "preserve":
            warnings.append(
                "Pitch is preserved: the lead keeps its original key even if it "
                "clashes with the foundation."
            )
        if lead_variant in {"center", "sides"}:
            warnings.append(
                f"The lead uses the '{lead_variant}' center/side transform, not "
                "an isolated stem; residual content is expected."
            )
        if anchor_variant in {"center", "sides"}:
            warnings.append(
                f"The foundation uses the '{anchor_variant}' center/side "
                "transform, not an isolated stem."
            )

        def _source(track: dict, variant: str, info) -> dict:
            return {
                "track_id": track["id"],
                "variant": variant,
                "name": variant,
                "method": info[1] if info else None,
                "model_name": info[2] if info else None,
                "device": info[3] if info else None,
                "stem_set_id": info[0] if info else None,
            }

        def _channel(role: str) -> dict:
            return {
                "gain": options.channel_gain(role),
                "pan": options.channel_pan(role),
                "eq": options.channel_eq(role),
            }

        # Per-source output-clock placement and consumed source time.
        def _source_clock(role: str) -> dict:
            if role == "anchor":
                anchor_output_end = output_duration
                if arrangement == "transition":
                    anchor_output_end = min(
                        output_duration, transition_start + crossfade_duration,
                    )
                return {
                    "output_start": anchor_output_start,
                    "output_end": round(anchor_output_end, 3),
                    "source_start": options.anchor_start,
                    "source_consumed": round(
                        anchor_output_end * anchor_tempo_ratio, 3,
                    ),
                }
            return {
                "output_start": lead_output_start,
                "output_end": round(output_duration, 3),
                "source_start": options.lead_start,
                # Lead is placed at transition_start, so only the segment that
                # lands inside the output contributes source time.
                "source_consumed": round(
                    max(0.0, output_duration - lead_output_start) * lead_tempo_ratio, 3
                ),
            }

        api_dict = {
            "tempo_mode": options.tempo_mode,
            "target_bpm": options.target_bpm,
            "output_bpm": round(output_bpm, 4),
            "anchor_tempo_ratio": round(anchor_tempo_ratio, 4),
            "lead_tempo_ratio": round(lead_tempo_ratio, 4),
            "anchor_bpm_change_percent": round(anchor_bpm_change_percent, 2),
            "lead_bpm_change_percent": round(lead_bpm_change_percent, 2),
            # Backward-compatible aliases (old Lead-ratio semantics).
            "tempo_ratio": round(tempo_ratio, 4),
            "bpm_change_percent": round(lead_bpm_change_percent, 2),
            "semitone_shift": semitone_shift,
            "effective_bpm": {
                "anchor": anchor_effective_bpm,
                "lead": lead_effective_bpm,
            },
            "output_bpm": round(output_bpm, 4),
            "effective_keys": {"anchor": anchor["key"], "lead": lead["key"]},
            "anchor_variant": anchor_variant,
            "lead_variant": lead_variant,
            "pitch_mode": options.pitch_mode,
            "selected_sources": {
                "anchor": _source(anchor, anchor_variant, anchor_info),
                "lead": _source(lead, lead_variant, lead_info),
            },
            "arrangement_mode": arrangement,
            "transition": {
                "start": round(transition_start, 3),
                "crossfade_duration": round(crossfade_duration, 3),
                "crossfade_curve": options.crossfade_curve,
            },
            "channel": {
                "anchor": _channel("anchor"),
                "lead": _channel("lead"),
            },
            "sources": {
                "anchor": _source_clock("anchor"),
                "lead": _source_clock("lead"),
            },
            "duration": {
                "requested": requested,
                "available": round(available, 3),
                "output": round(output_duration, 3),
            },
            # Backward-compatible alias used by older frontends.
            "output_duration": round(output_duration, 3),
            "committed_layers": [
                {
                    "assetId": r["assetId"],
                    "contentHash": r["contentHash"],
                    "tempoRatio": round(r["tempoRatio"], 4),
                    "outputStart": round(r["outputStart"], 3),
                    "outputDuration": round(r["outputDuration"], 3),
                    "gainLinear": round(r["gainLinear"], 6),
                }
                for r in resolved_committed
            ],
            "warnings": warnings,
        }

        class ArrangementPlan:
            __slots__ = (
                "tempo_ratio", "anchor_tempo_ratio", "lead_tempo_ratio",
                "semitone_shift", "output_duration", "duration",
                "anchor_path", "lead_path", "anchor_start", "lead_start",
                "anchor_gain", "lead_gain", "anchor_pan", "lead_pan",
                "anchor_eq", "lead_eq", "pitch_mode",
                "arrangement_mode", "transition_start", "crossfade_duration",
                "crossfade_curve", "anchor_output_start", "lead_output_start",
                "api_dict", "committed_layers",
            )

            def __init__(self):
                self.tempo_ratio = tempo_ratio
                self.anchor_tempo_ratio = anchor_tempo_ratio
                self.lead_tempo_ratio = lead_tempo_ratio
                self.semitone_shift = semitone_shift
                self.output_duration = output_duration
                self.duration = output_duration
                self.anchor_path = anchor_path
                self.lead_path = lead_path
                self.anchor_start = options.anchor_start
                self.lead_start = options.lead_start
                self.anchor_gain = options.anchor_gain
                self.lead_gain = options.lead_gain
                self.anchor_pan = options.anchor_pan
                self.lead_pan = options.lead_pan
                self.anchor_eq = options.channel_eq("anchor")
                self.lead_eq = options.channel_eq("lead")
                self.pitch_mode = options.pitch_mode
                self.arrangement_mode = arrangement
                self.transition_start = transition_start
                self.crossfade_duration = crossfade_duration
                self.crossfade_curve = options.crossfade_curve
                self.anchor_output_start = anchor_output_start
                self.lead_output_start = lead_output_start
                self.api_dict = api_dict
                self.committed_layers = resolved_committed

            def to_api_dict(self) -> dict:
                return self.api_dict

        return ArrangementPlan()

    def _run_render(
        self,
        job_id: str,
        token: CancellationToken,
        options: RenderOptions,
        result_metadata: dict[str, Any] | None = None,
    ) -> dict:
        """Perform a render; returns the engine result payload."""
        self._store.update(
            job_id, stage="planning", progress=8,
            message="Reading tempo, key and arrangement settings",
        )
        token.raise_if_cancelled()

        # Legacy use_vocals: true triggers separation through the cache (reusing
        # any existing stem set) rather than a second unmanaged Demucs path.
        # This must run BEFORE planning, because planning now resolves the
        # concrete stem path and would otherwise fail when vocals are not yet
        # cached.
        if options.use_vocals and options.resolved_lead_variant() == "vocals":
            self._ensure_stem_variant(options.lead_id, "vocals", job_id, token)

        # Single source of truth: planning handles tempo, key, duration, and
        # stem variant resolution (including the concrete audio paths).
        plan = self._compute_arrangement(options)

        anchor_path = plan.anchor_path
        lead_path = plan.lead_path
        semitone_shift = plan.semitone_shift
        duration = plan.output_duration

        self._store.update(
            job_id, stage="rendering", progress=58,
            message="Aligning tempo and key, then shaping the final mix",
        )
        token.raise_if_cancelled()

        output_path = self.render_dir / f"{job_id}.mp3"
        spec = assembler.MashSpec(
            anchor_path=anchor_path,
            lead_path=lead_path,
            anchor_gain=plan.anchor_gain,
            lead_gain=plan.lead_gain,
            anchor_pan=plan.anchor_pan,
            lead_pan=plan.lead_pan,
            anchor_eq=plan.anchor_eq,
            lead_eq=plan.lead_eq,
            anchor_start=plan.anchor_start,
            lead_start=plan.lead_start,
            duration=duration,
        )
        assembler.build_mash(
            spec,
            anchor_tempo_ratio=plan.anchor_tempo_ratio,
            lead_tempo_ratio=plan.lead_tempo_ratio,
            semitone_shift=semitone_shift,
            arrangement_mode=plan.arrangement_mode,
            transition_start=plan.transition_start,
            crossfade_duration=plan.crossfade_duration,
            crossfade_curve=plan.crossfade_curve,
            committed_sources=plan.committed_layers,
            out=str(output_path),
        )
        peak = assembler.measure_clipping(str(output_path))
        result = {
            "tempo_mode": options.tempo_mode,
            "target_bpm": options.target_bpm,
            "output_bpm": plan.api_dict.get("output_bpm"),
            "anchor_tempo_ratio": round(plan.anchor_tempo_ratio, 4),
            "lead_tempo_ratio": round(plan.lead_tempo_ratio, 4),
            "anchor_bpm_change_percent": plan.api_dict.get(
                "anchor_bpm_change_percent"
            ),
            "lead_bpm_change_percent": plan.api_dict.get(
                "lead_bpm_change_percent"
            ),
            "tempo_ratio": round(plan.tempo_ratio, 4),
            "arrangement_mode": plan.arrangement_mode,
            "transition": plan.api_dict.get("transition"),
            # Flat aliases keep result consumers simple and compatible.
            "transition_start": plan.transition_start,
            "crossfade_duration": plan.crossfade_duration,
            "crossfade_curve": plan.crossfade_curve,
            "channel": plan.api_dict.get("channel"),
            "sources": plan.api_dict.get("sources"),
            "committed_layer_count": len(plan.committed_layers),
            "semitone_shift": semitone_shift,
            "duration": assembler._ffprobe_duration(str(output_path)),
            "true_peak_db": peak.get("true_peak_db"),
            "anchor_variant": options.anchor_variant or "full",
            "lead_variant": options.resolved_lead_variant(),
            "pitch_mode": options.pitch_mode,
            "display_name": (
                (result_metadata or {}).get("result_display_name")
                or ("2become1 preview" if options.preview else "2become1 mix")
            ),
            "source_names": (result_metadata or {}).get("source_names"),
            "completed_at": time.time(),
        }
        return {
            "result": result,
            "output_path": str(output_path),
            "message": "Your preview is ready" if options.preview else "Your mashup is ready",
        }

    def _render_run_fn(
        self,
        options: RenderOptions,
        result_metadata: dict[str, Any] | None = None,
    ):
        def run(job_id: str, token: CancellationToken) -> dict:
            return self._run_render(job_id, token, options, result_metadata)
        return run

    @staticmethod
    def _render_options_from_request(request: dict[str, Any]) -> RenderOptions:
        """Read RenderOptions from old or metadata-enriched durable requests."""
        option_names = {field.name for field in dataclass_fields(RenderOptions)}
        return RenderOptions(**{
            key: value for key, value in request.items() if key in option_names
        })

    @staticmethod
    def _render_result_metadata(request: dict[str, Any]) -> dict[str, Any]:
        return {
            key: request[key]
            for key in ("result_display_name", "source_names")
            if key in request
        }

    @staticmethod
    def _default_render_display_name(
        anchor_name: str,
        lead_name: str,
        *,
        preview: bool,
    ) -> str:
        anchor = media.sanitize_text(anchor_name, 80) or "Foundation"
        lead = media.sanitize_text(lead_name, 80) or "Lead"
        suffix = " preview" if preview else ""
        return media.sanitize_text(
            f"{anchor} + {lead}{suffix}", MAX_RENDER_DISPLAY_NAME_LEN
        )

    def submit_render(self, options: RenderOptions) -> dict:
        if self._closed:
            raise UserError("studio service is closed")
        options.validate()
        anchor = self.get_track(options.anchor_id)
        lead = self.get_track(options.lead_id)
        # Sol amendment 2: when this project has committed Ghost inputs, the
        # direct endpoint runs the same planner before a job row is created.
        # Legacy renders without committed inputs retain their established
        # asynchronous validation semantics. The worker intentionally plans
        # again so a file changed after enqueue is caught before ffmpeg.
        if options.project_id and self._committed_layers_for_render(
            options.project_id, options.anchor_id, options.lead_id,
        ):
            self._compute_arrangement(options)
        kind = JobKind.PREVIEW if options.preview else JobKind.RENDER
        metadata = {
            "result_display_name": self._default_render_display_name(
                anchor["name"], lead["name"], preview=options.preview,
            ),
            "source_names": {
                "anchor": media.sanitize_text(anchor["name"], 200),
                "lead": media.sanitize_text(lead["name"], 200),
            },
        }
        request = {**asdict(options), **metadata}
        job = self._engine.submit(
            kind, request, self._render_run_fn(options, metadata), executor="audio",
        )
        return self.get_job(job["id"])

    def retry_job(self, job_id: str) -> dict:
        """Retry a failed/interrupted/cancelled job by cloning its request.

        Import jobs resume from the same ``work_key`` (partial download); render
        jobs re-run from scratch.
        """
        if self._closed:
            raise UserError("studio service is closed")
        job = self._store.get(job_id)
        kind = JobKind(job["kind"])
        if kind == JobKind.IMPORT:
            new_job = self._engine.retry(job_id, self._import_run_fn(job["request"]))
        elif kind in {JobKind.PREVIEW, JobKind.RENDER}:
            options = self._render_options_from_request(job["request"])
            metadata = self._render_result_metadata(job["request"])
            # A retry with committed inputs is another enqueue path and must
            # satisfy the same preflight before a new job row is created.
            if options.project_id and self._committed_layers_for_render(
                options.project_id, options.anchor_id, options.lead_id,
            ):
                self._compute_arrangement(options)
            new_job = self._engine.retry(
                job_id, self._render_run_fn(options, metadata)
            )
        else:
            raise UserError(f"retry is not yet supported for {kind.value} jobs")
        return self.get_job(new_job["id"])

    def cancel_job(self, job_id: str) -> dict:
        if self._closed:
            raise UserError("studio service is closed")
        job = self._engine.cancel(job_id)
        return self._job_api_dict(job)

    # ------------------------------------------------------------------
    # Import orchestration (asynchronous acquisition)
    # ------------------------------------------------------------------

    @staticmethod
    def _work_key(url: str) -> str:
        """Stable, relative work key for a canonical URL (resolves under incoming/)."""
        return hashlib.sha256(url.strip().encode("utf-8")).hexdigest()[:20]

    def _import_run_fn(self, request: dict):
        def run(job_id: str, token: CancellationToken) -> dict:
            return self._run_import(job_id, token, request)
        return run

    def _run_import(
        self,
        job_id: str,
        token: CancellationToken,
        request: dict,
    ) -> dict:
        """Perform an asynchronous import (YouTube download or upload analysis)."""
        source_kind = request.get("source_kind", "youtube")
        if source_kind == "youtube":
            url = request["canonical_url"]
            work_key = request.get("work_key") or self._work_key(url)
            work_dir = self.incoming_dir / work_key
            work_dir.mkdir(parents=True, exist_ok=True)

            self._store.update(
                job_id, stage="downloading", progress=5,
                message="Downloading audio",
            )

            def on_progress(detail: dict) -> None:
                percent = detail.get("percent")
                fields: dict = {
                    "progress_detail": {
                        "stage": "downloading",
                        "percent": percent,
                        "bytes": detail.get("bytes"),
                        "total_bytes": detail.get("total_bytes"),
                        "speed": detail.get("speed"),
                        "eta": detail.get("eta"),
                        "measured": percent is not None,
                    },
                }
                if percent is not None:
                    fields["progress"] = int(percent)
                self._store.update(job_id, **fields)

            from . import acquisition
            from .jobs import JobCancelled
            result = acquisition.download_youtube(
                url, work_dir, token=token, on_progress=on_progress,
            )
            if result.cancelled:
                raise JobCancelled()
            if result.returncode != 0:
                detail = media.sanitize_text(result.stderr_tail[-400:], 400)
                raise UserError(
                    f"download failed: {detail or 'yt-dlp exited unsuccessfully'}"
                )

            # Resolve the downloaded artifact from an explicit, validated path.
            video_id = sources.canonicalize_youtube_url(url).rsplit("=", 1)[-1]
            downloaded = self._resolve_downloaded_audio(work_dir, video_id)
            if downloaded is None:
                raise UserError("download completed but no audio file was produced")

            # Read the controlled .info.json sidecar and sanitize its metadata.
            metadata = self._read_info_json(work_dir, video_id)

            # Resolve the exact video-ID thumbnail (image-extension allowlist).
            thumbnail = self._resolve_thumbnail(work_dir, video_id)

            self._store.update(
                job_id, stage="analyzing", progress=80,
                message="Analyzing tempo, key and beat grid",
            )
            token.raise_if_cancelled()
            track = self.ingest_path(
                downloaded, source_kind="youtube", source_ref=url,
                metadata=metadata, artwork_source=thumbnail,
            )
            track = self._apply_import_display_name(track, request, metadata)
            # Clean staging only after successful managed ingestion.
            shutil.rmtree(work_dir, ignore_errors=True)
            return self._finish_import(track)

        if source_kind == "upload":
            # Uploads are staged by the HTTP layer under an opaque key; resolve
            # and containment-check it server-side.
            staging_key = request.get("staging_key")
            if not staging_key:
                raise UserError("upload import requires a staging key")
            staged_path = self._resolve_staging_key(staging_key)
            original_name = request.get("original_name") or staged_path.name
            self._store.update(
                job_id, stage="analyzing", progress=50,
                message="Analyzing tempo, key and beat grid",
            )
            token.raise_if_cancelled()
            with staged_path.open("rb") as source:
                track = self.ingest(
                    source, original_name, source_kind="upload",
                )
            track = self._apply_import_display_name(track, request, None)
            staged_path.unlink(missing_ok=True)
            return self._finish_import(track)

        raise UserError(f"unknown import source: {source_kind}")

    def _finish_import(self, track: dict) -> dict:
        """Return the stored track and queue separation without waiting for it.

        The original full mix is already in the library. Separation runs on the
        audio worker and must not decide whether the import itself succeeded.
        """
        self._queue_auto_separation(track["id"])
        return {
            "result": {"track_id": track["id"], "name": track["name"]},
            "message": "Import complete",
        }

    def _apply_import_display_name(self, track: dict, request: dict, metadata: dict | None) -> dict:
        """Set the label once, and only while the column is still unset.

        The decision and the write are one conditional update. A rename that
        lands while import completion is between its read and its write keeps
        the saved name. Separation finishes later and must not replace it.
        The file name stays in ``original_name``.
        """
        chosen = request.get("display_name")
        if isinstance(chosen, str) and chosen:
            candidate = chosen
            required = True
        else:
            title = metadata.get("title") if isinstance(metadata, dict) else None
            if not isinstance(title, str):
                return self.get_track(track["id"])
            candidate = title
            required = False
        try:
            cleaned = clean_track_display_name(candidate)
        except UserError:
            if required:
                raise
            return self.get_track(track["id"])
        self._set_display_name_if_unset(track["id"], cleaned)
        return self.get_track(track["id"])

    def _set_display_name_if_unset(self, track_id: str, cleaned: str) -> None:
        """Store a label only when no label has been saved yet."""
        with self._connect() as conn:
            conn.execute(
                """UPDATE tracks SET display_name = ?
                   WHERE id = ? AND display_name IS NULL""",
                (cleaned, track_id),
            )

    def _queue_auto_separation(self, track_id: str) -> None:
        try:
            self.submit_separation(track_id, method="auto")
        except (UserError, CapabilityError) as exc:
            log(f"Automatic separation was not queued: {exc}")

    def _resolve_downloaded_audio(self, work_dir: Path, video_id: str) -> Path | None:
        """Resolve the downloaded artifact by its explicit ID-based name.

        yt-dlp writes ``<video_id>.<ext>`` (with ``--continue`` it may leave a
        ``.part``). We look for the exact ID-based file, not "first matching
        extension in the directory".
        """
        for suffix in ALLOWED_AUDIO_SUFFIXES:
            candidate = work_dir / f"{video_id}{suffix}"
            if candidate.is_symlink() or not candidate.is_file():
                continue
            if candidate.stat().st_size > MAX_UPLOAD_BYTES:
                candidate.unlink(missing_ok=True)
                raise PayloadTooLargeError("downloaded audio exceeds the 750 MB library limit")
            if candidate.stat().st_size > 0:
                return candidate
        return None

    def _read_info_json(self, work_dir: Path, video_id: str) -> dict | None:
        """Read and sanitize the controlled ``.info.json`` sidecar, if present."""
        info_path = work_dir / f"{video_id}.info.json"
        if info_path.is_symlink() or not info_path.is_file():
            return None
        if info_path.stat().st_size > 2 * 1024 * 1024:
            return None
        try:
            raw = json.loads(info_path.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            return None
        return media.sanitize_metadata(raw)

    # Image extensions yt-dlp may write a thumbnail as (allowlist only).
    _THUMBNAIL_SUFFIXES = (".webp", ".jpg", ".jpeg", ".png")

    def _resolve_thumbnail(self, work_dir: Path, video_id: str) -> Path | None:
        """Resolve the exact video-ID thumbnail file, if present.

        Only the exact ``<video_id>.<image-ext>`` file is accepted, with an
        image-extension allowlist. Symlinks and non-regular files are rejected.
        The caller re-encodes it to a normalized WebP and cleans the untrusted
        source after conversion.
        """
        for suffix in self._THUMBNAIL_SUFFIXES:
            candidate = work_dir / f"{video_id}{suffix}"
            if candidate.is_symlink() or not candidate.is_file():
                continue
            if candidate.stat().st_size > media.MAX_ARTWORK_INPUT_BYTES:
                continue
            return candidate
        return None

    def _resolve_staging_key(self, staging_key: str) -> Path:
        """Resolve an opaque staging key to a path beneath ``incoming/``.

        The key is a bare filename (never a path); any traversal or escape is
        rejected.
        """
        if Path(staging_key).name != staging_key or "/" in staging_key or "\\" in staging_key:
            raise UserError("invalid staging key")
        return media.validate_managed_path(self.incoming_dir / staging_key, self.incoming_dir)

    def submit_youtube_import(self, url: str, display_name: str | None = None) -> dict:
        """Queue an asynchronous YouTube import and return the job snapshot.

        ``display_name`` is optional. A blank value is the caller's problem
        to omit; a present value is validated before any download starts.
        """
        if self._closed:
            raise UserError("studio service is closed")
        canonical = sources.canonicalize_youtube_url(url)
        request = {
            "source_kind": "youtube",
            "canonical_url": canonical,
            "work_key": self._work_key(canonical),
        }
        if display_name is not None:
            request["display_name"] = clean_track_display_name(display_name)
        job = self._engine.submit(
            JobKind.IMPORT, request, self._import_run_fn(request), executor="acquisition",
        )
        return self.get_job(job["id"])

    def submit_upload_import(
        self,
        staging_key: str,
        original_name: str | None = None,
        display_name: str | None = None,
    ) -> dict:
        """Queue an asynchronous upload import for an already-staged file.

        ``staging_key`` is an opaque bare filename (never a path). The upload
        file name stays the stored original name. ``display_name``, when
        present, is the label and is validated before the job is queued.
        """
        if self._closed:
            raise UserError("studio service is closed")
        self._resolve_staging_key(staging_key)  # validate up front
        request = {
            "source_kind": "upload",
            "staging_key": staging_key,
            "original_name": original_name,
        }
        if display_name is not None:
            request["display_name"] = clean_track_display_name(display_name)
        job = self._engine.submit(
            JobKind.IMPORT, request, self._import_run_fn(request), executor="acquisition",
        )
        return self.get_job(job["id"])

    def stage_upload(self, source: BinaryIO, original_name: str) -> str:
        """Stage an uploaded file beneath ``incoming/`` and return its opaque key.

        Enforces the 750 MB ceiling and a safe, ID-based filename (never the
        uploader's name). Returns the bare staging key (filename only).
        """
        suffix = Path(original_name).suffix.lower()
        if suffix not in ALLOWED_AUDIO_SUFFIXES:
            supported = ", ".join(sorted(ALLOWED_AUDIO_SUFFIXES))
            raise UserError(f"unsupported audio type '{suffix or 'none'}'; choose one of: {supported}")
        staged_id = uuid.uuid4().hex
        staged = self.incoming_dir / f"{staged_id}{suffix}"
        size = 0
        try:
            with staged.open("xb") as output:
                while chunk := source.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_UPLOAD_BYTES:
                        raise PayloadTooLargeError("audio file exceeds the 750 MB local upload limit")
                    output.write(chunk)
            if size == 0:
                raise UserError("uploaded file is empty")
        except Exception:
            staged.unlink(missing_ok=True)
            raise
        return staged.name

    def wait_for_job(self, job_id: str, timeout: float = 60.0) -> dict:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            job = self.get_job(job_id)
            if job["status"] in {s.value for s in TERMINAL_JOB_STATES}:
                return job
            time.sleep(0.05)
        raise TimeoutError(f"job {job_id} did not finish within {timeout}s")

    # ------------------------------------------------------------------
    # Separation jobs and stem cache
    # ------------------------------------------------------------------

    def _track_content_hash(self, track_id: str) -> str:
        row = self._get_track_row(track_id)
        return row["content_sha256"]

    def _resolve_separation_method(self, method: str) -> tuple[str, str]:
        """Resolve ``auto`` to a concrete (method, model_name) pair.

        Returns ``(method, model_name)`` where method is ``demucs`` or
        ``ffmpeg`` and model_name is a stable, version-sensitive string.
        """
        if method == "auto":
            if separator.demucs_available():
                return "demucs", separator.demucs_model_name()
            return "ffmpeg", separator.center_side_model_name()
        if method == "demucs":
            return "demucs", separator.demucs_model_name()
        if method == "ffmpeg":
            return "ffmpeg", separator.center_side_model_name()
        raise UserError(f"unknown separation method: {method}")

    def _find_cached_stem_set(
        self, track_sha256: str, method: str, model_name: str
    ) -> dict | None:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT * FROM stem_sets WHERE track_sha256 = ? AND method = ?"
                " AND model_name = ? AND status = 'complete' ORDER BY created_at DESC LIMIT 1",
                (track_sha256, method, model_name),
            ).fetchone()
            if row is None:
                return None
            # An explicit re-import or separation recovers the cached files.
            if row["removed_json"] != "{}":
                self._restore_roles(conn, row)
                row = conn.execute("SELECT * FROM stem_sets WHERE id = ?", (row["id"],)).fetchone()
            return self._stem_set_dict(row)

    @staticmethod
    def _stem_set_dict(row: sqlite3.Row) -> dict:
        provenance = None
        if "provenance_json" in row.keys() and row["provenance_json"]:
            try:
                provenance = json.loads(row["provenance_json"])
            except json.JSONDecodeError:
                provenance = None
        return {
            "provenance": provenance,
            "id": row["id"],
            "track_id": row["track_id"],
            "method": row["method"],
            "model": row["model_name"],
            "device": row["device"],
            "status": row["status"],
            "stems": json.loads(row["paths_json"]) if row["paths_json"] else {},
            "created_at": row["created_at"],
        }

    def _run_separation(
        self, job_id: str, token: CancellationToken, request: dict
    ) -> dict:
        track_id = request["track_id"]
        method = request.get("method", "auto")
        track_path = self.track_path(track_id)
        track_sha256 = self._track_content_hash(track_id)

        concrete_method, model_name = self._resolve_separation_method(method)

        # Cache hit: reuse without invoking Demucs/ffmpeg.
        cached = self._find_cached_stem_set(track_sha256, concrete_method, model_name)
        if cached is not None:
            return {
                "result": {"stem_set_id": cached["id"], "cached": True},
                "message": "Separation already cached",
            }

        self._store.update(
            job_id, stage="separating", progress=20,
            message="Separating stems",
        )
        token.raise_if_cancelled()

        # Build in a temp dir under the managed root (same filesystem), then
        # atomically finalize under stems/.
        temp_dir = self.temp_dir / job_id
        temp_dir.mkdir(parents=True, exist_ok=True)

        oom_warning = {"fired": False}

        def on_oom() -> None:
            oom_warning["fired"] = True
            self._store.update(
                job_id,
                progress_detail={
                    "stage": "separating",
                    "warning": "GPU Memory Limit Reached - Falling back to CPU (This will take longer).",
                },
            )

        try:
            stems = separator.separate(
                str(track_path), temp_dir, method=concrete_method, on_oom=on_oom,
            )
        except UserError as exc:
            shutil.rmtree(temp_dir, ignore_errors=True)
            raise

        # Validate every advertised stem: reject symlinks, unexpected names,
        # empty files, and paths outside the staging root; then run a genuine
        # ffmpeg decode check so truncated/corrupt output is refused.
        for name, stem_path in stems.items():
            stem_path = Path(stem_path)
            if name not in separator._STEM_NAMES and name not in {"center", "sides"}:
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise UserError(f"unexpected stem name: {name}")
            if stem_path.is_symlink() or not stem_path.is_file():
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise UserError(f"separation produced no file for stem: {name}")
            if stem_path.stat().st_size == 0:
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise UserError(f"separation produced an empty stem: {name}")
            try:
                stem_path.resolve(strict=True)
            except (OSError, RuntimeError):
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise UserError(f"stem path is unavailable: {name}")
            if temp_dir.resolve() not in stem_path.resolve().parents:
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise UserError(f"stem path escapes the staging root: {name}")
            if not media.validate_audio_decodes(stem_path):
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise UserError(f"stem failed decode validation: {name}")

        # Poll cancellation after separation and before finalization.
        token.raise_if_cancelled()

        # Build the complete layout in a staging directory on the stems
        # filesystem, then atomically rename it into place. The destination is
        # never pre-created, so a crash cannot leave a visible partial dir.
        stem_set_id = uuid.uuid4().hex
        staging_dir = self.stem_dir / f".tmp_{stem_set_id}"
        staging_dir.mkdir(parents=True, exist_ok=False)
        relative_paths: dict[str, str] = {}
        try:
            for name, stem_path in stems.items():
                final_path = staging_dir / f"{name}.wav"
                Path(stem_path).replace(final_path)
                relative_paths[name] = f"stems/{stem_set_id}/{name}.wav"
        except Exception:
            shutil.rmtree(staging_dir, ignore_errors=True)
            shutil.rmtree(temp_dir, ignore_errors=True)
            raise

        final_dir = self.stem_dir / stem_set_id
        try:
            os.replace(staging_dir, final_dir)
        except Exception:
            shutil.rmtree(staging_dir, ignore_errors=True)
            shutil.rmtree(temp_dir, ignore_errors=True)
            raise
        shutil.rmtree(temp_dir, ignore_errors=True)

        device = separator.demucs_device() if concrete_method == "demucs" else "cpu"
        now = time.time()
        try:
            with self._connect() as conn:
                conn.execute(
                    """INSERT INTO stem_sets
                       (id, track_id, method, model, device, status, paths_json,
                        track_sha256, model_name, created_at)
                       VALUES (?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?)""",
                    (
                        stem_set_id, track_id, concrete_method, model_name, device,
                        json.dumps(relative_paths), track_sha256, model_name, now,
                    ),
                )
        except sqlite3.IntegrityError:
            # A concurrent identical separation won; reuse it and clean up.
            shutil.rmtree(final_dir, ignore_errors=True)
            winner = self._find_cached_stem_set(track_sha256, concrete_method, model_name)
            if winner is None:
                raise UserError("concurrent separation lost but no cache row exists")
            return {
                "result": {"stem_set_id": winner["id"], "cached": True},
                "message": "Separation already cached",
            }

        return {
            "result": {
                "stem_set_id": stem_set_id,
                "cached": False,
                "device": device,
                "stems": sorted(relative_paths.keys()),
            },
            "message": "Separation complete",
        }

    def _separation_run_fn(self, request: dict):
        def run(job_id: str, token: CancellationToken) -> dict:
            return self._run_separation(job_id, token, request)
        return run

    def submit_separation(self, track_id: str, method: str = "auto") -> dict:
        if self._closed:
            raise UserError("studio service is closed")
        self.get_track(track_id)
        if method not in {"auto", "demucs", "ffmpeg"}:
            raise UserError(f"unknown separation method: {method}")
        # Explicit demucs without the capability -> 503 (never silently claim an
        # ffmpeg center channel is a vocal).
        if method == "demucs" and not separator.demucs_available():
            raise CapabilityError(
                "Demucs is not installed; vocal/drums/bass/other separation is unavailable"
            )
        request = {"track_id": track_id, "method": method}
        job = self._engine.submit(
            JobKind.SEPARATE, request, self._separation_run_fn(request), executor="audio",
        )
        return self.get_job(job["id"])

    def _validated_stem_path(
        self, rel: Any, expected_name: str | None = None
    ) -> Path | None:
        """Return the resolved stem file if ``rel`` is playable under stems/.

        ``rel`` is a database-stored path relative to the data root (e.g.
        ``stems/<id>/<name>.wav``). It is only accepted when it resolves to a
        real file beneath the dedicated ``stems/`` root — never the broad data
        root — so a corrupt row pointing at ``tracks/...`` cannot be advertised
        as a playable stem.
        """
        if not isinstance(rel, str) or not rel:
            return None
        relative = Path(rel)
        # Stem-set paths are stored relative to the data root. Refuse absolute
        # database values even when they happen to point back inside stems/.
        if relative.is_absolute():
            return None
        if expected_name is not None:
            # Every advertised URL is keyed by its variant name. Ensure that
            # the stored filename will pass the exact set/name audio lookup,
            # and never allow a corrupt row to create a second "full" entry.
            if expected_name == projects.FULL_VARIANT:
                return None
            try:
                projects.validate_variant(expected_name)
            except UserError:
                return None
            if relative.stem != expected_name:
                return None
        try:
            resolved = media.validate_managed_path(
                self.data_dir / relative, self.stem_dir
            )
        except UserError:
            return None
        if not resolved.is_file():
            return None
        return resolved

    def _variant_available(self, track_sha256: str, variant: str) -> bool:
        """True when a completed stem set provides a playable ``variant`` file."""
        try:
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT paths_json FROM stem_sets WHERE track_sha256 = ? AND status = 'complete'",
                    (track_sha256,),
                ).fetchall()
        except sqlite3.Error:
            return False
        for row in rows:
            paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
            rel = paths.get(variant)
            if rel is None:
                continue
            if self._validated_stem_path(rel, variant) is not None:
                return True
        return False

    def _stem_set_audio_info(
        self, track_sha256: str, variant: str
    ) -> tuple[str, str, str, str | None] | None:
        """Return (stem_set_id, method, model_name, device) for a variant."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM stem_sets WHERE track_sha256 = ? AND status = 'complete'"
                # An owner-supplied set is shown ahead of separation output for
                # the same lane. Both stay on disk; the desk shows one set per
                # lane, and this deterministic rule honours the owner's files.
                " ORDER BY CASE method WHEN 'imported' THEN 0 ELSE 1 END, created_at DESC",
                (track_sha256,),
            ).fetchall()
        for row in rows:
            paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
            rel = paths.get(variant)
            if rel is None:
                continue
            if self._validated_stem_path(rel, variant) is not None:
                return (row["id"], row["method"], row["model_name"], row["device"])
        return None

    @staticmethod
    def _read_stem_paths(row: sqlite3.Row) -> dict:
        """Treat malformed legacy path maps as having no addressable stems."""
        try:
            paths = json.loads(row["paths_json"])
        except (TypeError, ValueError):
            return {}
        return paths if isinstance(paths, dict) else {}

    def remove_library_stem(self, track_id: str, stem_set_id: str, role: str) -> dict:
        """Detach one Library entry. Retain its bytes for saved arrangements."""
        digest = self._track_content_hash(track_id)
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute(
                "SELECT * FROM stem_sets WHERE track_sha256 = ? AND status = 'complete'",
                (digest,),
            ).fetchall()
            target = next((r for r in rows if r["id"] == stem_set_id), None)
            if target is None or role == "full" or role not in self._read_stem_paths(target):
                raise UserError("Unknown stem for this recording")
            paths = self._read_stem_paths(target)
            removed = json.loads(target["removed_json"])
            removed[role] = paths.pop(role)
            conn.execute(
                "UPDATE stem_sets SET paths_json = ?, removed_json = ? WHERE id = ?",
                (json.dumps(paths), json.dumps(removed), stem_set_id),
            )
            last = not any(
                self._validated_stem_path(rel, name) is not None
                for row in rows
                for name, rel in (paths if row["id"] == stem_set_id else self._read_stem_paths(row)).items()
            )
            if last:
                conn.execute("UPDATE tracks SET deleted_at = ? WHERE id = ?", (time.time(), track_id))
        return {"trashed": last}

    @staticmethod
    def _restore_roles(conn, row):
        removed = json.loads(row["removed_json"])
        if removed:
            paths = {**removed, **json.loads(row["paths_json"])}
            conn.execute(
                "UPDATE stem_sets SET paths_json = ?, removed_json = '{}' WHERE id = ?",
                (json.dumps(paths), row["id"]),
            )

    def list_stems(self, track_id: str) -> dict:
        """List truthful available stems for a track.

        ``full`` always exists for a valid track. Other variants exist only when
        a completed, path-valid stem set provides them. Responses never contain
        absolute filesystem paths; the audio route is server-authored.

        Returns the backward-compatible top-level ``stems: [name, ...]`` alias
        plus structured ``variants`` entries with ``name``, ``stem_set_id``,
        ``method``, ``model_name``, ``device``, and a playable ``audio_url``.
        The structured entries re-validate files on every call, so a cached
        stem set stays playable after a server restart without any remembered
        in-process job result.
        """
        self.get_track(track_id)
        track_sha256 = self._track_content_hash(track_id)
        available: dict[str, bool] = {}
        order: list[str] = []
        variants: list[dict] = [
            {
                "name": "full",
                "display_name": "full",
                "custom_name": False,
                "stem_set_id": None,
                "method": None,
                "model_name": None,
                "device": None,
                "audio_url": f"/api/tracks/{track_id}/audio",
            }
        ]
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM stem_sets WHERE track_sha256 = ? AND status = 'complete'"
                # Owner-supplied sets first, then newest first. The desk shows one
                # set per lane, and a group must never be assembled from two sets.
                " ORDER BY CASE method WHEN 'imported' THEN 0 ELSE 1 END, created_at DESC",
                (track_sha256,),
            ).fetchall()

        lane_order = ("vocals", "drums", "bass", "other")
        best: tuple[int, sqlite3.Row, dict[str, str]] | None = None
        best_score = -1
        for row in rows:
            paths = self._read_stem_paths(row)
            valid = {
                name: rel for name, rel in paths.items()
                if self._validated_stem_path(rel, name) is not None
            }
            if not valid:
                continue
            # Prefer a complete four-role set; among those the query order wins.
            score = sum(1 for name in lane_order if name in valid)
            if score > best_score:
                best, best_score = (score, row, valid), score
            if best_score == len(lane_order):
                break
        if best is not None:
            _, row, valid = best
            chosen_names = self._stem_display_names(row)
            # Quad lanes come from the chosen set only. Non-quad variants
            # (center/sides) may live in a different set and are still offered:
            # the desk ignores them when a quad exists, and the existing Stem
            # dialog needs them visible.
            extra: dict[str, sqlite3.Row] = {}
            for other in rows:
                other_paths = self._read_stem_paths(other)
                for name, rel in other_paths.items():
                    if name in valid or name in extra:
                        continue
                    # Quad lanes must all come from the chosen set; only other
                    # variant kinds (center/sides) may come from another row.
                    if name in lane_order:
                        continue
                    if self._validated_stem_path(rel, name) is not None:
                        extra[name] = other
            for name in sorted(valid):
                available[name] = True
                order.append(name)
                variant = {
                    "name": name,
                    "display_name": chosen_names.get(name) or name,
                    "custom_name": name in chosen_names,
                    "stem_set_id": row["id"],
                    "method": row["method"],
                    "model_name": row["model_name"],
                    "device": row["device"],
                    "audio_url": f"/api/stems/{row['id']}/audio?name={name}",
                }
                if row["method"] == "imported":
                    variant["set_hash"] = str(row["model_name"] or "").replace("sha256:", "")
                    if "provenance_json" in row.keys() and row["provenance_json"]:
                        try:
                            provenance = json.loads(row["provenance_json"])
                            variant["provenance"] = provenance
                            lane_source = provenance.get(name) or {}
                            variant["original_name"] = lane_source.get("original_name")
                            variant["source_sha256"] = lane_source.get("sha256")
                        except json.JSONDecodeError:
                            pass
                variants.append(variant)
            for name in sorted(extra):
                other = extra[name]
                other_names = self._stem_display_names(other)
                available[name] = True
                order.append(name)
                variants.append({
                    "name": name,
                    "display_name": other_names.get(name) or name,
                    "custom_name": name in other_names,
                    "stem_set_id": other["id"],
                    "method": other["method"],
                    "model_name": other["model_name"],
                    "device": other["device"],
                    "audio_url": f"/api/stems/{other['id']}/audio?name={name}",
                })

        stems = sorted({"full", *available.keys()})
        variants.sort(key=lambda v: stems.index(v["name"]))
        result = {"track_id": track_id, "stems": stems, "variants": variants}
        # Library can offer individual files even when a preferred quad owns
        # the same role. Desk consumers still see only one set in variants.
        shown = {v["stem_set_id"] for v in variants}
        for row in rows:
            if row["method"] != "imported" or row["id"] in shown:
                continue
            paths = self._read_stem_paths(row)
            if len(paths) != 1:
                continue
            name, rel = next(iter(paths.items()))
            if name not in STEM_SINGLE_IMPORT_ROLES or self._validated_stem_path(rel, name) is None:
                continue
            names = self._stem_display_names(row)
            result.setdefault("individual", []).append({
                "name": name, "display_name": names.get(name) or name, "custom_name": name in names,
                "stem_set_id": row["id"], "method": "imported", "device": "user",
                "audio_url": f"/api/stems/{row['id']}/audio?name={name}",
            })
        # Keep the desk's preferred bank separate from alternate sets.
        visible = {(v["stem_set_id"], v["name"]) for v in variants + result.get("individual", [])}
        for row in rows:
            for role, rel in self._read_stem_paths(row).items():
                if (row["id"], role) in visible or self._validated_stem_path(rel, role) is None:
                    continue
                names = self._stem_display_names(row)
                result.setdefault("alternates", []).append({
                    "name": role, "display_name": names.get(role) or role, "custom_name": role in names,
                    "stem_set_id": row["id"], "method": row["method"], "device": row["device"],
                    "audio_url": f"/api/stems/{row['id']}/audio?name={role}",
                })
        return result

    @staticmethod
    def _stem_display_names(row: sqlite3.Row) -> dict[str, str]:
        """Read the owner-chosen labels for one stem set, defensively.

        ``names_json`` is optional (older rows and every set that has never
        been named). A corrupt or non-object value is treated as no names, so
        a bad stored blob can never hide the role itself.
        """
        if "names_json" not in row.keys() or not row["names_json"]:
            return {}
        try:
            raw = json.loads(row["names_json"])
        except (TypeError, ValueError):
            return {}
        if not isinstance(raw, dict):
            return {}
        names: dict[str, str] = {}
        for role, value in raw.items():
            if role not in _STEM_NAME_ROLES or not isinstance(value, str):
                continue
            cleaned = media.sanitize_text(value, _STEM_DISPLAY_NAME_LIMIT)
            if cleaned:
                names[role] = cleaned
        return names

    def stem_set_info(self, stem_set_id: str) -> dict:
        """Describe one existing stem set without touching its media.

        This is the reusable identity card for a separated stem: the original
        track, the role token, the set id, the method/model and the owner's
        label. ``name`` is always the role used by ``paths_json`` and the audio
        route; ``display_name`` is the label a UI may show. Roles whose file no
        longer validates are omitted, exactly as ``list_stems`` omits them.
        """
        row = self._stem_set_row(stem_set_id)
        paths = self._read_stem_paths(row)
        names = self._stem_display_names(row)
        with self._connect() as conn:
            track = conn.execute(
                "SELECT display_name, original_name, source_kind, bpm, bpm_override"
                " FROM tracks WHERE id = ?",
                (row["track_id"],),
            ).fetchone()
        stems = []
        for role in _STEM_ROLE_ORDER:
            rel = paths.get(role)
            if not isinstance(rel, str):
                continue
            if self._validated_stem_path(rel, role) is None:
                continue
            stems.append({
                "name": role,
                "display_name": names.get(role) or role,
                "custom_name": role in names,
                "audio_url": f"/api/stems/{stem_set_id}/audio?name={role}",
            })
        return {
            "stem_set_id": row["id"],
            "track_id": row["track_id"],
            "track_name": (
                (track["display_name"] or track["original_name"])
                if track is not None else None
            ),
            "source_kind": track["source_kind"] if track is not None else None,
            # Source tempo for an Arrangement asset's nativeBpm. It is the
            # track's effective tempo, said to be entered only when the owner
            # supplied an override. A stem does not get a second tempo here;
            # target tempo and rate belong to the clip.
            "bpm": (
                None if track is None else (
                    track["bpm_override"]
                    if track["bpm_override"] is not None else track["bpm"]
                )
            ),
            "bpm_source": (
                None if track is None else (
                    "entered" if track["bpm_override"] is not None else "measured"
                )
            ),
            "method": row["method"],
            "model_name": row["model_name"],
            "device": row["device"],
            "status": row["status"],
            "created_at": row["created_at"],
            "stems": stems,
        }

    def set_stem_names(self, stem_set_id: str, changes: dict[str, str | None]) -> dict:
        """Set or clear owner-chosen labels on an existing stem set.

        The identity key is ``(stem_set_id, role)``. The role token, every
        relative path, the media bytes, the source track and the separation
        provenance are unchanged; only ``names_json`` is written. Passing
        ``None`` for a role clears its label so the role shows again.

        Every key and value is validated before the one write, so a request
        naming an absent role makes no partial change.
        """
        if not isinstance(changes, dict) or not changes:
            raise UserError("name at least one stem")
        # One write lock covers the read, the validation and the single JSON
        # write, so two simultaneous renames cannot overwrite each other's
        # roles. Validation happens before any UPDATE, so a refusal writes
        # nothing.
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                row = conn.execute(
                    "SELECT * FROM stem_sets WHERE id = ?", (stem_set_id,)
                ).fetchone()
                if row is None:
                    raise UserError(f"unknown stem set: {stem_set_id}")
                paths = self._read_stem_paths(row)
                cleaned_changes: dict[str, str | None] = {}
                for role, value in changes.items():
                    if role not in _STEM_NAME_ROLES:
                        raise UserError(f"unknown stem role: {role}")
                    if role not in paths:
                        raise UserError(
                            f"stem '{role}' not found in stem set {stem_set_id}"
                        )
                    if value is not None and self._validated_stem_path(paths[role], role) is None:
                        raise UserError(f"stem media is unavailable or corrupt: {role}")
                    cleaned_changes[role] = (
                        None if value is None else clean_stem_display_name(value)
                    )
                names = self._stem_display_names(row)
                for role, value in cleaned_changes.items():
                    if value is None:
                        names.pop(role, None)
                    else:
                        names[role] = value
                conn.execute(
                    "UPDATE stem_sets SET names_json = ? WHERE id = ?",
                    (json.dumps(names) if names else None, stem_set_id),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
        return self.stem_set_info(stem_set_id)

    def stem_audio_path(self, stem_set_id: str, name: str) -> Path:
        """Resolve a stem's audio path via strict stem-set/name lookup.

        Never accepts filesystem paths from the request. Refuses corrupt or
        traversal-containing database paths.
        """
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM stem_sets WHERE id = ?", (stem_set_id,)
            ).fetchone()
        if row is None:
            raise UserError(f"unknown stem set: {stem_set_id}")
        paths = self._read_stem_paths(row)
        # Existing projects address the original identity even after removal.
        rel = paths.get(name) or json.loads(row["removed_json"]).get(name)
        if rel is None:
            raise UserError(f"stem '{name}' not found in stem set {stem_set_id}")
        resolved = self._validated_stem_path(rel, name)
        if resolved is None:
            raise UserError(f"stem media is unavailable or corrupt: {name}")
        return resolved

    def stem_waveform(self, stem_set_id: str, name: str) -> dict:
        """Read peaks of one stored WAV, cached by set, role and file identity."""
        source = self.stem_audio_path(stem_set_id, name)
        try:
            stat = source.stat()
        except OSError as exc:
            raise UserError("stem media is unavailable") from exc
        stamp = [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns]
        cache_dir = self.waveform_dir / "stems"
        cache = cache_dir / f"{stem_set_id}.{name}.json"
        try:
            if not cache.is_symlink():
                with cache.open(encoding="utf-8") as stored:
                    cached = json.loads(stored.read(65_537))
                if (
                    isinstance(cached, dict)
                    and cached.get("source") == stamp
                    and cached.get("version") == media.WAVEFORM_VERSION
                    and isinstance(cached.get("peaks"), list)
                    and len(cached["peaks"]) == media.WAVEFORM_BINS
                ):
                    return cached
        except (OSError, ValueError):
            pass
        try:
            # Stored stems are WAV. Disallow probing other formats (including playlists).
            payload = media.generate_waveform(source, input_format="wav")
            layout = self._probe_audio_layout(source, input_format="wav")
            payload.update({
                "duration_sec": float(layout["duration"]),
                "stem_set_id": stem_set_id,
                "role": name,
                "source": stamp,
            })
            encoded = json.dumps(payload, allow_nan=False)
        except (UserError, OSError, ValueError) as exc:
            raise UserError("stem waveform could not be read") from exc

        tmp = None
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=cache_dir, mode="w", encoding="utf-8", delete=False) as handle:
                tmp = Path(handle.name)
                handle.write(encoded)
            tmp.replace(cache)
        except OSError:
            # A cache write failure should not prevent auditioning a valid stem.
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except OSError:
                    pass
        return payload

    def stem_audio_window(self, stem_set_id: str, name: str, *, start: float, duration: int) -> bytes:
        """Cut one stem to a shared musical section before the browser sees it.

        The cut keeps the file's sample rate, channel count, and sample
        format. It seeks by sample index, not by a rounded millisecond, and
        it does not resample, downmix, narrow the PCM, or replace the stored
        stem. A section that would still decode past the desk's ordinary
        per-stem ceiling is refused with the estimated byte count.
        """
        if isinstance(duration, bool) or not isinstance(duration, int) or duration not in _SECTION_SECONDS:
            raise UserError("a section must be 30, 60, or 90 seconds")
        if isinstance(start, bool) or not isinstance(start, (int, float)) or not math.isfinite(float(start)):
            raise UserError("section start must be a finite number of seconds")
        start_seconds = float(start)
        if start_seconds < 0 or start_seconds > _SECTION_START_MAX:
            raise UserError("section start must be between 0 and 3600 seconds")

        source = self.stem_audio_path(stem_set_id, name)
        layout = self._probe_audio_layout(source)
        rate = layout["sample_rate"]
        start_sample = int(round(start_seconds * rate))
        if start_sample < 0:
            start_sample = 0
        # The container duration is rounded. A start can sit past the last
        # sample and still look earlier than that rounded duration.
        if start_seconds >= layout["duration"] or start_sample >= layout["sample_count"]:
            raise UserError("the section starts past the end of the recording")
        playback_rate = max(layout["sample_rate"], _DESK_PLAYBACK_RATE)
        decoded = int(duration * playback_rate * layout["channels"] * 4)
        if decoded > _DEFAULT_STEM_DECODED_BYTES:
            raise UserError(
                f"a {duration} second section decodes to {decoded} bytes at "
                f"{playback_rate} Hz; the desk holds at most "
                f"{_DEFAULT_STEM_DECODED_BYTES} per stem"
            )

        end_sample = start_sample + duration * rate
        # ffmpeg cannot seek back on a pipe: the piped WAV carries 0xFFFFFFFF
        # chunk sizes and omits the word-alignment pad an odd data chunk needs.
        # A seekable temp file gets a correct header (sizes and pad) written by
        # ffmpeg itself, so the section is a normal WAV to every decoder.
        temp_root = getattr(self, "temp_dir", None)
        output_path: Path | None = None
        try:
            handle = tempfile.NamedTemporaryFile(
                dir=temp_root, suffix=".wav", delete=False,
            )
            output_path = Path(handle.name)
            handle.close()
        except OSError as exc:
            # The name is created before close(), so remove it even when close
            # itself is what failed. A failing cleanup must not replace the
            # structured error with an unhandled one.
            if output_path is not None:
                try:
                    output_path.unlink(missing_ok=True)
                except OSError:
                    pass
            raise UserError("the section could not be prepared") from exc
        command = [
            "ffmpeg", "-hide_banner", "-nostdin", "-y",
            "-protocol_whitelist", "file,pipe",
            "-i", str(source),
            "-map", "0:a:0",
            "-vn",
            "-af", (
                f"atrim=start_sample={start_sample}:end_sample={end_sample},"
                "asetpts=PTS-STARTPTS"
            ),
            "-c:a", _window_pcm_codec(layout["sample_fmt"], layout["bits_per_sample"]),
            "-f", "wav",
            str(output_path),
        ]
        try:
            proc = subprocess.run(
                command, capture_output=True, timeout=60, check=False,
            )
            if proc.returncode != 0 or not output_path.is_file():
                raise UserError("the section could not be prepared")
            section = output_path.read_bytes()
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise UserError("the section could not be prepared") from exc
        finally:
            output_path.unlink(missing_ok=True)
        if not section or len(section) < 44:
            raise UserError("the section could not be prepared")
        if not _wav_has_pcm(section):
            raise UserError("the section starts past the end of the recording")
        if len(section) > _DEFAULT_STEM_DECODED_BYTES:
            raise UserError("the section is larger than the desk can fetch")
        return section

    def _probe_audio_layout(self, path: Path, *, input_format: str | None = None) -> dict:
        """Read sample rate and channel count without decoding the whole file."""
        try:
            proc = subprocess.run(
                [
                    "ffprobe", "-v", "error",
                    *(["-f", input_format] if input_format else []),
                    "-select_streams", "a:0",
                    "-show_entries",
                    "stream=sample_rate,channels,sample_fmt,bits_per_raw_sample,"
                    "duration_ts,time_base,nb_samples:format=duration",
                    "-of", "json",
                    str(path),
                ],
                capture_output=True, text=True, timeout=15, check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise UserError("the recording's sample rate could not be read") from exc
        if proc.returncode != 0:
            raise UserError("the recording's sample rate could not be read")
        try:
            payload = json.loads(proc.stdout)
            stream = payload["streams"][0]
            rate = int(stream["sample_rate"])
            channels = int(stream["channels"])
            raw_duration = stream.get("duration")
            if raw_duration is None:
                raw_duration = payload.get("format", {}).get("duration")
            duration = float(raw_duration)
            sample_fmt = str(stream.get("sample_fmt") or "")
            raw_bits = stream.get("bits_per_raw_sample")
            bits = int(raw_bits) if raw_bits not in (None, "", "N/A") else None
            sample_count = _audio_sample_count(stream, rate, duration)
        except (KeyError, IndexError, TypeError, ValueError, json.JSONDecodeError) as exc:
            raise UserError("the recording's sample rate could not be read") from exc
        if rate <= 0 or channels < 1 or not math.isfinite(duration) or duration < 0:
            raise UserError("the recording's sample rate could not be read")
        if channels > 2:
            raise UserError(
                f"the recording has {channels} channels; the desk accepts mono or stereo"
            )
        return {
            "sample_rate": rate,
            "channels": channels,
            "duration": duration,
            "sample_count": sample_count,
            "sample_fmt": sample_fmt,
            "bits_per_sample": bits,
        }

    # ------------------------------------------------------------------
    # Owner-supplied (already separated) stems
    # ------------------------------------------------------------------

    def _stem_file_looks_valid(self, path: Path) -> bool:
        """Cheap integrity check used before trusting a cached set."""
        try:
            with path.open("rb") as handle:
                header = handle.read(12)
            return (
                len(header) == 12
                and header[0:4] == b"RIFF"
                and header[8:12] == b"WAVE"
                and path.stat().st_size > 44
            )
        except OSError:
            return False

    def _probe_stem_audio(self, path: Path) -> dict:
        """Decode-validate and return the format facts an import must agree on."""
        # A .wav suffix is not proof of a WAV container. The desk serves these
        # bytes as audio/wav, so check the container itself before accepting it.
        try:
            with path.open("rb") as handle:
                header = handle.read(12)
        except OSError:
            raise UserError("a supplied stem could not be read")
        if len(header) < 12 or header[0:4] != b"RIFF" or header[8:12] != b"WAVE":
            raise UserError("a supplied stem is not a WAV container")
        if not media.validate_audio_decodes(path):
            raise UserError("a supplied stem does not decode as audio")
        cmd = [
            "ffprobe", "-v", "error",
            "-show_entries", "stream=sample_rate,channels:format=duration",
            "-of", "json", str(path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise UserError("a supplied stem could not be probed")
        try:
            data = json.loads(proc.stdout)
            stream = data["streams"][0]
            return {
                "sample_rate": int(stream["sample_rate"]),
                "channels": int(stream["channels"]),
                "duration": float(data["format"]["duration"]),
            }
        except (KeyError, IndexError, ValueError, json.JSONDecodeError):
            raise UserError("a supplied stem has no readable audio stream")

    def discard_staged_stems(self, keys: list[str]) -> int:
        """Remove staged inputs an abandoned import no longer needs.

        Keys are resolved exactly like an import would resolve them, so a caller
        can only remove files under the managed ``incoming/`` directory.
        """
        removed = 0
        for key in keys or []:
            try:
                path = self._resolve_staging_key(str(key))
            except Exception:
                continue
            try:
                path.unlink(missing_ok=True)
                removed += 1
            except OSError:
                continue
        return removed

    def add_arrangement_to_library(
        self, arrangement_id: str, name: str, mix_staging_key: str, stems: list[dict],
    ) -> dict:
        """Store a rendered arrangement as a Library track with four stems.

        The browser renders the saved arrangement (the full mix plus one render
        per stem role) and stages the five WAVs. The mix becomes the track
        (``source_kind="arrangement"``, ``source_ref="arrangement:<id>"``) and
        the four renders become its imported stem set through the ordinary
        owner-stem path. Nothing is separated and no model is called; the
        mix is never queued for separation. If the stems are refused, a track
        this call created is moved to the trash so no half-made song stays
        in the Library; an identical earlier render is left as it was.
        """
        if self._closed:
            raise UserError("studio service is closed")
        mix_path = self._resolve_staging_key(str(mix_staging_key or ""))
        if mix_path.suffix.lower() != ".wav" or mix_path.is_symlink() or not mix_path.is_file():
            raise UserError("the arrangement mix must be a staged WAV file")
        label = clean_track_display_name(name)
        digest = media.sha256_file(mix_path)
        with self._connect() as conn:
            existed = conn.execute(
                "SELECT 1 FROM tracks WHERE content_sha256 = ?", (digest,)
            ).fetchone() is not None
        try:
            with mix_path.open("rb") as source:
                track = self.ingest(
                    source, f"{label}.wav", source_kind="arrangement",
                    source_ref=f"arrangement:{arrangement_id}",
                )
        finally:
            mix_path.unlink(missing_ok=True)
        self._set_display_name_if_unset(track["id"], label)
        try:
            stem_set = self.import_stem_set(track["id"], stems)
        except Exception:
            if not existed:
                self.trash_track(track["id"])
            raise
        return {"track": self.get_track(track["id"]), "stem_set": stem_set, "existing": existed}

    def import_stem_set(self, track_id: str, entries: list[dict]) -> dict:
        """Attach four owner-supplied, already separated files to a track.

        The owner names each role explicitly; a filename never decides a role.
        The files are treated as already aligned with each other: this method
        checks that they *can* belong to one timeline (decodable, equal sample
        rate, equal channel count, durations within tolerance) and refuses
        otherwise. It never resamples, time-stretches, auto-aligns, separates
        or calls a model.
        """
        return self._import_owner_stems(track_id, entries, STEM_IMPORT_ROLES)

    def import_single_stem(self, track_id: str, entry: dict) -> dict:
        """Attach one explicitly designated WAV without constructing a quad."""
        role = str(entry.get("role") or "").strip() if isinstance(entry, dict) else ""
        if role not in STEM_SINGLE_IMPORT_ROLES:
            raise UserError("unknown stem role, choose " + ", ".join(STEM_SINGLE_IMPORT_ROLES))
        result = self._import_owner_stems(track_id, [dict(entry, role=role)], (role,))
        return {**result, "single": True, "percussion": role == "percussion"}

    def _import_owner_stems(self, track_id: str, entries: list[dict], roles: tuple[str, ...]) -> dict:
        if self._closed:
            raise UserError("studio service is closed")
        self.get_track(track_id)
        if not isinstance(entries, list) or len(entries) != len(roles):
            raise UserError(
                f"supply exactly {len(roles)} stems: "
                + ", ".join(roles)
            )

        seen: set[str] = set()
        seen_keys: set[str] = set()
        staged: list[Path] = []
        staged_by_role: dict[str, Path] = {}
        for entry in entries:
            if not isinstance(entry, dict):
                raise UserError("each stem entry must name a role and a staged file")
            role = str(entry.get("role") or "").strip()
            if role not in roles:
                raise UserError(
                    f"unknown stem role '{role}'; choose " + ", ".join(roles)
                )
            if role in seen:
                raise UserError(f"stem role '{role}' was supplied more than once")
            seen.add(role)
            key = str(entry.get("staging_key") or "").strip()
            if not key:
                raise UserError(f"stem role '{role}' has no staged file")
            if key in seen_keys:
                raise UserError(
                    f"the same staged file was supplied for more than one role ('{role}')"
                )
            seen_keys.add(key)
            path = self._resolve_staging_key(key)
            if path.suffix.lower() not in {".wav"}:
                raise UserError(
                    f"stem role '{role}' must be a WAV file; export the stems as WAV"
                )
            if path.is_symlink() or not path.is_file():
                raise UserError(f"stem role '{role}' is not a readable staged file")
            if path.stat().st_size > _STORED_STEM_BYTES:
                raise UserError(
                    f"stem role '{role}' is {path.stat().st_size} bytes; a stored stem "
                    f"can be at most {_STORED_STEM_BYTES}"
                )
            original = media.sanitize_text(str(entry.get("original_name") or role), 200)
            staged.append(path)
            staged_by_role[role] = path
            entry["_path"] = path
            entry["_original"] = original or role

        missing = [role for role in roles if role not in seen]
        if missing:
            raise UserError("missing stem role(s): " + ", ".join(missing))

        facts: dict[str, dict] = {}
        for entry in entries:
            role = entry["role"]
            try:
                probed = self._probe_stem_audio(entry["_path"])
            except UserError as exc:
                raise UserError(f"stem role '{role}': {exc}")
            # The browser decodes at its context rate (48 kHz here), not the
            # file's. Check the stricter case so an imported set can never be
            # published ready and then refused by the desk.
            playback_rate = max(48000, probed["sample_rate"])
            decoded_bytes = int(round(
                probed["duration"] * playback_rate * probed["channels"] * 4
            ))
            if decoded_bytes > _STORED_STEM_DECODED_BYTES:
                raise UserError(
                    f"stem role '{role}' decodes to {decoded_bytes} bytes; a stored stem "
                    f"can be at most {_STORED_STEM_DECODED_BYTES}. The desk loads a "
                    "30, 60, or 90 second section unless full length is selected."
                )
            facts[role] = {
                **probed,
                "sha256": media.sha256_file(entry["_path"]),
                "original_name": entry["_original"],
                "decoded_bytes": decoded_bytes,
            }

        sample_rates = {f["sample_rate"] for f in facts.values()}
        if len(sample_rates) != 1:
            raise UserError(
                "the four stems have different sample rates ("
                + ", ".join(f"{r}:{f['sample_rate']}" for r, f in sorted(facts.items()))
                + "); export them at one rate. The importer does not resample."
            )
        channel_counts = {f["channels"] for f in facts.values()}
        if len(channel_counts) != 1:
            raise UserError(
                "the four stems have different channel counts ("
                + ", ".join(f"{r}:{f['channels']}" for r, f in sorted(facts.items()))
                + "); the desk accepts mono or stereo, but all four must match."
            )
        channels = next(iter(channel_counts))
        if channels not in (1, 2):
            raise UserError(f"stems have {channels} channels; the desk accepts mono or stereo")

        durations = {role: f["duration"] for role, f in facts.items()}
        spread = max(durations.values()) - min(durations.values())
        if spread > STEM_IMPORT_DURATION_TOLERANCE_SECONDS:
            raise UserError(
                "the four stems do not share one timeline: durations differ by "
                f"{spread:.3f}s (limit {STEM_IMPORT_DURATION_TOLERANCE_SECONDS:.3f}s) — "
                + ", ".join(f"{role}:{value:.3f}s" for role, value in sorted(durations.items()))
            )

        total_decoded = sum(f["decoded_bytes"] for f in facts.values())
        if total_decoded > _STORED_TRACK_DECODED_BYTES:
            raise UserError(
                f"the imported set decodes to {total_decoded} bytes; a stored group "
                f"can be at most {_STORED_TRACK_DECODED_BYTES}"
            )

        set_hash = hashlib.sha256(
            "\n".join(f"{role}={facts[role]['sha256']}" for role in roles).encode()
        ).hexdigest()
        # The schema needs a model identity for its cache key. Nothing produced
        # these files, so the honest value is the set hash, not a model name.
        model_name = f"sha256:{set_hash}"
        track_sha256 = self._track_content_hash(track_id)

        cached = self._find_cached_stem_set(track_sha256, "imported", model_name)
        if cached is not None:
            cached_paths = cached.get("stems") or {}
            def _lane_intact(role: str) -> bool:
                resolved = self._validated_stem_path(cached_paths.get(role, ""), role)
                return resolved is not None and self._stem_file_looks_valid(resolved)
            intact = all(_lane_intact(role) for role in roles)
            if not intact:
                # Repair in place: rewrite only the missing lanes into the same
                # set directory. The set id stays valid for anything that refers
                # to it (for example saved stem-crate entries).
                repair_dir = self.stem_dir / cached["id"]
                repair_dir.mkdir(parents=True, exist_ok=True)
                for role in roles:
                    target = repair_dir / f"{role}.wav"
                    if not _lane_intact(role):
                        staging = repair_dir / f".{role}.wav.repair"
                        try:
                            shutil.copyfile(staged_by_role[role], staging)
                            os.replace(staging, target)
                        except Exception:
                            staging.unlink(missing_ok=True)
                            raise
                if all(
                    self._validated_stem_path(cached_paths.get(role, ""), role) is not None
                    for role in roles
                ):
                    for path in staged:
                        try:
                            path.unlink(missing_ok=True)
                        except OSError:
                            pass
                    return {
                        "stem_set_id": cached["id"], "cached": True, "repaired": True,
                        "method": "imported", "set_hash": set_hash,
                        "roles": list(roles),
                    }
                cached = None
        if cached is not None:
            for path in staged:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
            return {
                "stem_set_id": cached["id"],
                "cached": True,
                "method": "imported",
                "set_hash": set_hash,
                "roles": list(roles),
            }

        stem_set_id = uuid.uuid4().hex
        staging_dir = self.stem_dir / f".tmp_{stem_set_id}"
        final_dir = self.stem_dir / stem_set_id
        relative_paths: dict[str, str] = {}
        try:
            staging_dir.mkdir(parents=True, exist_ok=False)
            for role in roles:
                target = staging_dir / f"{role}.wav"
                # Copy the supplied bytes unchanged: no resample, no re-encode.
                shutil.copyfile(staged_by_role[role], target)
                relative_paths[role] = f"stems/{stem_set_id}/{role}.wav"
            os.replace(staging_dir, final_dir)
        except Exception:
            shutil.rmtree(staging_dir, ignore_errors=True)
            shutil.rmtree(final_dir, ignore_errors=True)
            raise

        provenance = {
            role: {
                "original_name": facts[role]["original_name"],
                "sha256": facts[role]["sha256"],
                "sample_rate": facts[role]["sample_rate"],
                "channels": facts[role]["channels"],
                "duration": facts[role]["duration"],
                **({"import_mode": "single", "role_source": "owner"} if len(roles) == 1 else {}),
            }
            for role in roles
        }
        try:
            with self._connect() as conn:
                conn.execute(
                    """INSERT INTO stem_sets
                       (id, track_id, method, model, device, status, paths_json,
                        track_sha256, model_name, provenance_json, created_at)
                       VALUES (?, ?, 'imported', ?, 'user', 'complete', ?, ?, ?, ?, ?)""",
                    (
                        stem_set_id, track_id, "owner-supplied", json.dumps(relative_paths),
                        track_sha256, model_name, json.dumps(provenance), time.time(),
                    ),
                )
        except sqlite3.IntegrityError:
            shutil.rmtree(final_dir, ignore_errors=True)
            winner = self._find_cached_stem_set(track_sha256, "imported", model_name)
            if winner is None:
                raise UserError("a concurrent import won but no cache row exists")
            for path in staged:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
            return {
                "stem_set_id": winner["id"], "cached": True, "method": "imported",
                "set_hash": set_hash, "roles": list(roles),
            }
        except Exception:
            # Nothing may stay published without a row that lists it.
            shutil.rmtree(final_dir, ignore_errors=True)
            raise

        for path in staged:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                # The set is already published and listed; a stuck staging file
                # is a housekeeping detail, not an import failure.
                pass
        return {
            "stem_set_id": stem_set_id,
            "cached": False,
            "method": "imported",
            "set_hash": set_hash,
            "roles": list(roles),
            "device": "user",
            "stems": list(relative_paths.keys()),
        }

    # ------------------------------------------------------------------
    # Stem crate (Phase 14B.1)
    # ------------------------------------------------------------------

    def _track_grid_revision(self, track: dict) -> str:
        row = self._get_track_row(track["id"])
        bpm = row["bpm_override"] if row["bpm_override"] is not None else row["bpm"]
        track_for_grid = dict(track)
        track_for_grid["content_sha256"] = row["content_sha256"]
        return ghost_assets.GhostAssetStore._server_grid_facts(track_for_grid, float(bpm))["revision"]

    def _track_overrides_active(self, track_id: str) -> bool:
        row = self._get_track_row(track_id)
        return any(
            row[field] is not None
            for field in (
                "bpm_override",
                "tonic_override",
                "mode_override",
                "first_beat_override",
                "downbeat_override",
            )
        )

    def _stem_set_row(self, stem_set_id: str) -> sqlite3.Row:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM stem_sets WHERE id = ?", (stem_set_id,)
            ).fetchone()
        if row is None:
            raise UserError(f"unknown stem set: {stem_set_id}")
        return row

    def _validate_stem_crate_source(
        self,
        *,
        track_id: str,
        stem_set_id: str,
        stem_name: str,
    ) -> sqlite3.Row:
        self._validate_project_track(track_id, "track_id")
        track_sha256 = self._track_content_hash(track_id)
        row = self._stem_set_row(stem_set_id)
        if row["track_sha256"] != track_sha256 or row["track_id"] != track_id:
            raise UserError("stem set does not belong to this track")
        if row["status"] != "complete":
            raise UserError("stem set is not complete")
        stem_name = stem_crate.validate_stem_name(stem_name)
        paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
        rel = paths.get(stem_name)
        if rel is None:
            raise UserError(f"stem '{stem_name}' not found in stem set {stem_set_id}")
        if self._validated_stem_path(rel, stem_name) is None:
            raise UserError(f"stem media is unavailable or corrupt: {stem_name}")
        return row

    def _stem_crate_grid_facts(self, track: dict) -> dict:
        payload = dict(track)
        payload["overrides_active"] = self._track_overrides_active(track["id"])
        stem_crate_truth.grid_facts_from_track(payload, "pending")
        return stem_crate_truth.grid_facts_from_track(
            payload, self._track_grid_revision(track)
        )

    def _stem_crate_loop_truth(self, item: dict) -> dict:
        try:
            track = self.get_track(item["track_id"])
            facts = self._stem_crate_grid_facts(track)
            error = None
        except (UserError, NotFoundError) as exc:
            facts = None
            error = getattr(exc, "code", None) or stem_crate_truth.GRID_MISSING
        return stem_crate_truth.evaluate_loop_truth(
            stored_revision=item["grid_revision"],
            stored_start=item["region_start_beat"],
            stored_end=item["region_end_beat"],
            stored_bars=item["loop_bars"],
            current_facts=facts,
            current_error=error,
        )

    def _enrich_stem_crate_item(
        self, item: dict, *, against_id: str | None = None
    ) -> dict:
        enriched = dict(item)
        try:
            enriched["source_track_name"] = self.get_track(item["track_id"])["name"]
        except (NotFoundError, UserError):
            enriched["source_track_name"] = None
        enriched["loop_truth"] = self._stem_crate_loop_truth(item)
        if against_id:
            enriched["compatibility"] = self.stem_crate_compatibility(
                item["id"], against_id
            )
        try:
            current_hash = self._track_content_hash(item["track_id"])
        except NotFoundError:
            enriched["media_status"] = "unavailable"
            enriched["audio_url"] = None
            return enriched

        if current_hash != item["content_sha256"]:
            enriched["media_status"] = "stale_hash"
            enriched["audio_url"] = None
            return enriched

        try:
            row = self._stem_set_row(item["stem_set_id"])
            paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
            rel = paths.get(item["stem_name"])
            if rel is None or self._validated_stem_path(rel, item["stem_name"]) is None:
                enriched["media_status"] = "unavailable"
                enriched["audio_url"] = None
                return enriched
        except UserError:
            enriched["media_status"] = "unavailable"
            enriched["audio_url"] = None
            return enriched

        enriched["media_status"] = "available"
        enriched["audio_url"] = (
            f"/api/stems/{item['stem_set_id']}/audio?name={item['stem_name']}"
        )
        return enriched

    def create_stem_crate_item(
        self,
        *,
        track_id: str,
        stem_set_id: str,
        stem_name: str,
        role: str,
        loop_bars: int = 4,
        region_start_beat: float = 0.0,
        region_end_beat: float | None = None,
        label: str | None = None,
        gain_db: float | None = None,
    ) -> dict:
        stem_row = self._validate_stem_crate_source(
            track_id=track_id,
            stem_set_id=stem_set_id,
            stem_name=stem_name,
        )
        role = stem_crate.validate_role(role)
        loop_bars = stem_crate.validate_loop_bars(loop_bars)
        track = self.get_track(track_id)
        facts = self._stem_crate_grid_facts(track)
        if region_end_beat is None:
            derived = stem_crate_truth.derive_bar_region(
                facts, loop_bars, start_beat=region_start_beat
            )
            region_start_beat = derived["region_start_beat"]
            region_end_beat = derived["region_end_beat"]
        start, end = stem_crate.validate_region(region_start_beat, region_end_beat)
        gain_db = stem_crate.validate_gain_db(gain_db)
        if label is not None:
            label = media.sanitize_text(label, stem_crate.MAX_LABEL_LEN) or None

        row = self._get_track_row(track_id)
        effective_bpm = facts["bpm"]
        record = {
            "schema_version": stem_crate.SCHEMA_VERSION,
            "track_id": track_id,
            "content_sha256": row["content_sha256"],
            "stem_set_id": stem_set_id,
            "stem_name": stem_crate.validate_stem_name(stem_name),
            "method": stem_row["method"],
            "model_name": stem_row["model_name"],
            "device": stem_row["device"],
            "role": role,
            "provenance": stem_crate.PROVENANCE,
            "effective_bpm": effective_bpm,
            "effective_tonic": track["key"]["tonic"],
            "effective_mode": track["key"]["mode"],
            "grid_revision": facts["grid_revision"],
            "analysis_confidence": facts["analysis_confidence"],
            "overrides_active": facts["overrides_active"],
            "region_start_beat": start,
            "region_end_beat": end,
            "loop_bars": loop_bars,
            "label": label,
            "gain_db": gain_db,
        }
        item = self._stem_crate.insert(record)
        return self._enrich_stem_crate_item(item)

    def get_stem_crate_item(self, item_id: str) -> dict:
        item = self._stem_crate.get(item_id)
        return self._enrich_stem_crate_item(item)

    def list_stem_crate_items(
        self,
        *,
        limit: int = 50,
        offset: int = 0,
        query: str | None = None,
        role: str | None = None,
        against_id: str | None = None,
    ) -> dict:
        limit = max(1, min(stem_crate.MAX_LIST_LIMIT, limit))
        offset = max(0, offset)
        items, total = self._stem_crate.list(
            limit=limit,
            offset=offset,
            query=query,
            role=role,
        )
        return {
            "items": [
                self._enrich_stem_crate_item(item, against_id=against_id)
                for item in items
            ],
            "total": total,
            "limit": limit,
            "offset": offset,
        }

    def stem_crate_compatibility(self, source_id: str, against_id: str) -> dict:
        source = self._stem_crate.get(source_id)
        against = self._stem_crate.get(against_id)
        result = stem_crate_truth.compatibility(source, against)
        result["source_id"] = source_id
        result["against_id"] = against_id
        return result

    def update_stem_crate_item(self, item_id: str, **fields: Any) -> dict:
        current = self._stem_crate.get(item_id)
        loop_bars = fields.get("loop_bars", current["loop_bars"])
        start = fields.get("region_start_beat", current["region_start_beat"])
        if "loop_bars" in fields or "region_start_beat" in fields:
            if "region_end_beat" not in fields:
                fields["region_end_beat"] = start + stem_crate_truth.loop_beats(loop_bars)
        item = self._stem_crate.update(item_id, **fields)
        return self._enrich_stem_crate_item(item)

    def delete_stem_crate_item(self, item_id: str) -> None:
        self._stem_crate.delete(item_id)

    def _resolve_stem_variant(self, track_id: str, variant: str | None) -> Path:
        """Resolve a requested stem variant to a concrete audio path.

        ``None``/``full`` returns the full track. Other variants must be backed
        by a completed, path-valid stem set; otherwise a clear conflict is
        raised (never silently render the full mix).
        """
        if variant is None or variant == "full":
            return self.track_path(track_id)
        track_sha256 = self._track_content_hash(track_id)
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM stem_sets WHERE track_sha256 = ? AND status = 'complete'"
                " ORDER BY created_at DESC",
                (track_sha256,),
            ).fetchall()
        for row in rows:
            paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
            rel = paths.get(variant)
            if rel is not None:
                resolved = self._validated_stem_path(rel, variant)
                if resolved is not None:
                    return resolved
        raise UserError(f"stem variant '{variant}' is not available for this track")

    def _ensure_stem_variant(
        self, track_id: str, variant: str, job_id: str, token: CancellationToken
    ) -> None:
        """Ensure a stem variant exists, separating on demand (legacy use_vocals).

        Reuses the stem cache; only separates if no completed, path-valid stem
        set provides the variant. Runs synchronously within the render job.
        """
        try:
            self._resolve_stem_variant(track_id, variant)
            return  # already cached
        except UserError:
            pass

        self._store.update(
            job_id, stage="separating", progress=18,
            message="Separating the lead vocal with Demucs",
        )
        token.raise_if_cancelled()
        # Run separation inline (reusing the cache path) and wait for it.
        request = {"track_id": track_id, "method": "auto"}
        self._run_separation(job_id, token, request)

    # ------------------------------------------------------------------
    # V1 durable Action ledger (Phase 9A)
    # ------------------------------------------------------------------

    def record_project_action(self, project_id: str, action: dict) -> dict:
        """Validate and durably record one project-scoped V1 Action.

        Validates project existence first, then applies the strict contract,
        idempotency, permission, and lifecycle pipeline inside one SQLite
        transaction (append + projection update). For a human preview_layer,
        expensive preparation completes before that short write transaction;
        registry + ledger + projection are then committed together.
        """
        self.get_project(project_id)  # 404 when the project does not exist
        return self._actions.append_action(project_id, action)

    def project_action_state(self, project_id: str) -> dict:
        """Return the finite bootstrap projection for a project."""
        self.get_project(project_id)
        return self._actions.action_state(project_id)

    def project_actions(self, project_id: str, after: int = 0, limit: int = 50) -> dict:
        """Cursor/limit-bounded historical ledger read."""
        self.get_project(project_id)
        return self._actions.list_actions(project_id, after=after, limit=limit)

    def record_proposal_lifecycle(self, project_id: str, proposal_id: str, body: dict) -> dict:
        """Validate and durably record one proposal lifecycle transition (Phase 10A)."""
        self.get_project(project_id)  # standard 404 envelope when absent
        return self._actions.record_lifecycle_fact(project_id, proposal_id, body)

    # ------------------------------------------------------------------
    # V1 Ghost asset plumbing (Phase 9B)
    # ------------------------------------------------------------------

    def _v1_deck_track(self, project_id: str, deck: str) -> dict | None:
        """Resolve a V1 deck letter to the project's real track (A=anchor, B=lead)."""
        try:
            project = self.get_project(project_id)
        except NotFoundError:
            return None
        track_id = project.get("anchor_track_id") if deck == "A" else project.get("lead_track_id")
        if not track_id:
            return None
        try:
            track = self.get_track(track_id)
            track["content_sha256"] = self._track_content_hash(track_id)
            return track
        except NotFoundError:
            return None

    def _v1_vocals_stem_path(self, project_id: str, track_id: str) -> Path | None:
        """Resolve the completed Demucs 'vocals' stem for a track, validated."""
        track_sha256 = self._track_content_hash(track_id)
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT paths_json FROM stem_sets WHERE track_sha256 = ? AND status = 'complete'"
                " AND method = 'demucs'"
                " ORDER BY created_at DESC",
                (track_sha256,),
            ).fetchall()
        for row in rows:
            paths = json.loads(row["paths_json"]) if row["paths_json"] else {}
            rel = paths.get("vocals")
            if rel is None:
                continue
            resolved = self._validated_stem_path(rel, "vocals")
            if resolved is not None:
                return resolved
        return None

    def _v1_track_bpm(self, track_id: str) -> float | None:
        """Effective BPM for a track; None when the analysis is missing."""
        try:
            track = self.get_track(track_id)
        except NotFoundError:
            return None
        bpm = track.get("bpm")
        if isinstance(bpm, (int, float)) and not isinstance(bpm, bool) and bpm > 0:
            return float(bpm)
        return None

    def ghost_asset_audio_path(self, asset_id: str) -> Path:
        """Resolve a Ghost asset by opaque ID through the managed root only."""
        return self._ghost_assets.asset_path(asset_id)

    def stem_stack_audio_path(self, asset_id: str) -> Path:
        """Resolve a stem-stack asset by opaque ID through the managed root only."""
        return self._stem_stack.audio_path(asset_id)

    def cleanup_ghost_assets(self) -> int:
        """Explicit, test-covered GC of expired/unpinned preview assets."""
        return self._ghost_assets.cleanup_expired()

    # ------------------------------------------------------------------
    # Phase 11B: committed-layer render resolution
    # ------------------------------------------------------------------

    def _committed_layers_for_render(
        self,
        project_id: str | None,
        anchor_id: str,
        lead_id: str,
    ) -> list[dict]:
        """Return the non-reverted committed layers for a project's render.

        Sol judgment call 1: the server reads committed layers directly from
        the durable Action projection; the client never supplies a layer list.
        """
        if not project_id:
            return []
        state = self._actions.action_state(project_id)
        layers = list(state.get("session", {}).get("committedLayers", []))
        if not layers:
            # Preserve ordinary V0.3 plan/autosave behavior. Track identity is
            # a Ghost provenance constraint only when Ghost inputs exist.
            return []
        project = self.get_project(project_id)
        if (
            project.get("anchor_track_id") != anchor_id
            or project.get("lead_track_id") != lead_id
        ):
            raise UserError(
                "render tracks must match the authoritative project when project_id is supplied"
            )
        return layers

    def _resolve_committed_layer(
        self,
        project_id: str | None,
        layer: dict,
        output_bpm: float,
        lead_start: float,
        lead_output_start: float,
        output_duration: float,
    ) -> dict | None:
        """Resolve one committed layer to concrete render facts (Sol amendment 5).

        The committed asset is already normalized to the accepted destination
        tempo (targetBpm). It is stretched by ``committed_tempo_ratio =
        output_bpm / targetBpm`` to land on the output grid, placed at the
        launch beat's destination time, and trimmed to the render window.

        Returns a dict with the verified asset path, output placement, source
        trim, and linear gain — or raises a stable layer-identifying error.
        """
        receipt = layer.get("launchReceipt")
        if not receipt:
            raise UserError(
                "committed layer is missing its launch receipt and cannot be rendered",
            )
        target_bpm = receipt.get("targetBpm")
        destination_origin = receipt.get("destinationOriginSeconds")
        launch_beat = receipt.get("launchBeat")
        if (
            not isinstance(target_bpm, (int, float))
            or isinstance(target_bpm, bool)
            or target_bpm <= 0
            or not isinstance(destination_origin, (int, float))
            or isinstance(destination_origin, bool)
            or not isinstance(launch_beat, (int, float))
            or isinstance(launch_beat, bool)
        ):
            raise UserError("committed layer launch receipt is incomplete")
        asset = layer.get("acceptedAsset") or {}
        asset_id = asset.get("id")
        content_hash = asset.get("contentHash")
        if not asset_id or not content_hash:
            raise UserError("committed layer is missing its accepted asset identity")
        transform_spec = layer.get("transformSpec") or {}
        if (
            receipt.get("assetId") != asset_id
            or receipt.get("contentHash") != content_hash
            or receipt.get("destinationGridRevision")
            != transform_spec.get("destinationGridRevision")
            or receipt.get("targetBpm") != transform_spec.get("targetBpm")
            or receipt.get("destinationOriginSeconds")
            != (transform_spec.get("destinationGrid") or {}).get("originSeconds")
        ):
            raise UserError("committed layer launch receipt does not match its accepted transform")
        # Amendment 2: verify existence/pin/hash/decode before any render.
        if not project_id:
            raise UserError("committed layer requires a project scope to render")
        layer_id = layer.get("layerId") or layer.get("actionId") or "unknown"
        try:
            if layer.get("kind") == "stem_stack" or str(asset_id).startswith("ss-"):
                asset_path = self._stem_stack.verify_committed_asset(
                    project_id, asset_id, content_hash
                )
            else:
                asset_path = self._ghost_assets.verify_committed_asset(
                    project_id, asset_id, content_hash
                )
        except (ghost_assets.GhostAssetPreparationError, stem_stack.StemStackError) as exc:
            raise ghost_assets.GhostAssetPreparationError(
                getattr(exc, "code", None) or "S_ASSET_UNAVAILABLE",
                f"committed layer {layer_id}: {exc}",
            ) from exc

        region = transform_spec.get("semanticRegion") or {}
        start_beat = region.get("startBeat")
        end_beat = region.get("endBeat")
        if (
            not isinstance(start_beat, (int, float))
            or isinstance(start_beat, bool)
            or not isinstance(end_beat, (int, float))
            or isinstance(end_beat, bool)
            or end_beat <= start_beat
        ):
            raise UserError("committed layer region is incomplete")
        span = float(end_beat) - float(start_beat)

        gain_db = (layer.get("placement") or {}).get("gainDb")
        if not isinstance(gain_db, (int, float)) or isinstance(gain_db, bool):
            raise UserError("committed layer gain is missing")
        gain_linear = 10 ** (float(gain_db) / 20.0)

        # Amendment 5 (corrected output-clock math): ffmpeg atempo=r makes
        # output duration = source duration / r, so placement divides by the
        # ratio (not multiplies).
        committed_tempo_ratio = output_bpm / float(target_bpm)
        accepted_destination_time = float(destination_origin) + float(launch_beat) * 60.0 / float(target_bpm)
        committed_output_start = lead_output_start + (accepted_destination_time - lead_start) / committed_tempo_ratio
        committed_output_duration = span * 60.0 / float(target_bpm) / committed_tempo_ratio

        # Deterministic interval intersection with the render window. Head
        # clipping advances the source offset AND shortens the phrase; tail
        # clipping shortens it. A wholly out-of-window phrase is excluded.
        original_start = committed_output_start
        original_end = original_start + committed_output_duration
        visible_start = max(0.0, original_start)
        visible_end = min(output_duration, original_end)
        if visible_end <= visible_start:
            # Entirely out of window: excluded deterministically.
            return None
        source_trim_start = (visible_start - original_start) * committed_tempo_ratio
        committed_output_start = visible_start
        committed_output_duration = visible_end - visible_start

        return {
            "path": asset_path,
            "tempoRatio": committed_tempo_ratio,
            "outputStart": committed_output_start,
            "outputDuration": committed_output_duration,
            "sourceTrimStart": source_trim_start,
            "sourceTrimDuration": committed_output_duration * committed_tempo_ratio,
            "gainLinear": gain_linear,
            "assetId": asset_id,
            "contentHash": content_hash,
        }

    def close(self) -> None:
        if not self._closed:
            self._engine.shutdown(wait=True)
            self._closed = True
