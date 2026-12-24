// js/arrangement/edit-api.js — atomic, non-destructive edit engine.
//
// OPERATION ALL THE TIME IN THE WORLD, Milestone A. Every editing operation
// runs through one validated, atomic path (`run`) and mutates exactly one
// ProjectState. No editing operation lives inside a UI component; the UI
// (Milestone D) and the AI Producer both call this API and nothing else.
//
// Atomicity contract: an edit either commits a fully validated new state or
// throws and leaves the previous state object untouched (identity preserved).
// Source assets are never destructively edited — clips reference them by
// immutable asset records and carry only metadata.
//
// Undo/redo is snapshot-based over the editing state. The live transport
// markers (playheadBeat, isPlaying) are not editing state: they survive
// undo/redo unchanged and never enter history. loopRange and masterBpm are
// arrangement choices and do.

import {
  MAX_CLIP_GAIN_DB,
  MAX_EQ_GAIN_DB,
  MAX_PITCH_SEMITONES,
  MAX_VOLUME_DB,
  MIN_CLIP_GAIN_DB,
  MIN_EQ_GAIN_DB,
  MIN_PITCH_SEMITONES,
  MIN_VOLUME_DB,
  cloneState,
  createProject,
  deserializeProject,
  makeAsset,
  makeClip,
  readAutomationPoints,
  serializeProject,
  validateProject,
} from './project-state.js';
import { encodeWav24 } from './wav.js';
import {
  DEFAULT_MICRO_FADE_BEATS,
  EPSILON,
  MAX_STRETCH_RATIO,
  MIN_CLIP_DURATION_BEATS,
  MIN_STRETCH_RATIO,
  beatsToSourceSeconds,
  clampMicroFades,
  sourceAdvanceRate,
} from './time-math.js';

const HISTORY_LIMIT = 200;

/** An edit that fails validation. The state is guaranteed unchanged. */
export class InvalidEditError extends Error {
  constructor(message, code, errors = []) {
    super(message);
    this.name = 'InvalidEditError';
    this.code = code;
    this.errors = errors;
  }
}

/**
 * exportMasterMix is part of the required API surface but genuinely depends on
 * the renderer, which is Milestone B. It fails loudly instead of pretending.
 */
export class ExportNotReadyError extends Error {
  constructor(message = 'exportMasterMix arrives with the offline renderer in Milestone B') {
    super(message);
    this.name = 'ExportNotReadyError';
    this.code = 'EXPORT_NOT_READY';
  }
}

/** A proposal commit without an explicit owner approval. */
export class ApprovalRequiredError extends Error {
  constructor(message = 'this proposal may only be applied with explicit owner approval') {
    super(message);
    this.name = 'ApprovalRequiredError';
    this.code = 'APPROVAL_REQUIRED';
  }
}

/** Round computed times so repeated trims and splits cannot accumulate drift. */
function roundTime(x) {
  return Math.round(x * 1e9) / 1e9;
}

function requireClip(draft, clipId) {
  const clip = draft.clips.find((c) => c.id === clipId);
  if (!clip) throw new InvalidEditError(`no clip ${clipId}`, 'NOT_FOUND');
  return clip;
}

function requireAsset(draft, clip) {
  const asset = draft.assets[clip.assetId];
  if (!asset) throw new InvalidEditError(`clip ${clip.id} references missing asset ${clip.assetId}`, 'NOT_FOUND');
  return asset;
}

function requireTrackIndex(trackIndex) {
  if (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > 7) {
    throw new InvalidEditError(`trackIndex ${trackIndex} must be an integer 0..7`, 'OUT_OF_RANGE');
  }
}

function requireFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InvalidEditError(`${label} must be a finite number`, 'INVALID_ARGUMENT');
  }
}

function requireRange(value, lo, hi, label) {
  requireFinite(value, label);
  if (value < lo || value > hi) {
    throw new InvalidEditError(`${label} must be ${lo}..${hi}`, 'OUT_OF_RANGE');
  }
}

/** Round-trip source bounds check against the asset; refuses overshoot. */
function requireSourceBounds(draft, clip, asset, sourceOffsetSec, durationBeats) {
  const span = beatsToSourceSeconds(
    durationBeats,
    { ...clip, durationBeats },
    asset,
    draft.transport.masterBpm,
  );
  if (sourceOffsetSec < -EPSILON) {
    throw new InvalidEditError('source region starts before the asset', 'BEYOND_ASSET_START');
  }
  if (sourceOffsetSec + span > asset.durationSec + EPSILON) {
    throw new InvalidEditError('source region runs past the end of the asset', 'BEYOND_ASSET_END');
  }
}

/**
 * Command implementations. Each receives (draft, args, helpers) and may throw
 * InvalidEditError; the engine guarantees the draft is discarded on any throw.
 * Every UI action and every AI Producer proposal funnels through here.
 */
const COMMANDS = {
  restoreSnapshot(draft, { project }) {
    const { playheadBeat, isPlaying } = draft.transport;
    const restored = deserializeProject(JSON.stringify(project));
    for (const key of Object.keys(draft)) delete draft[key];
    Object.assign(draft, restored);
    Object.assign(draft.transport, { playheadBeat, isPlaying });
  },

  loadStemToTrack(draft, args, h) {
    const { trackIndex, audioFile, nativeBpm, startBeat = 0 } = args;
    requireTrackIndex(trackIndex);
    requireFinite(startBeat, 'startBeat');
    if (!audioFile || typeof audioFile !== 'object') {
      throw new InvalidEditError('audioFile must be an asset descriptor', 'INVALID_ARGUMENT');
    }
    const { name, durationSec, bufferReference } = audioFile;
    if (typeof name !== 'string' || !name.length) {
      throw new InvalidEditError('audioFile.name must be a non-empty string', 'INVALID_ARGUMENT');
    }
    requireFinite(durationSec, 'audioFile.durationSec');
    if (durationSec <= 0) {
      throw new InvalidEditError('audioFile.durationSec must be > 0', 'OUT_OF_RANGE');
    }
    // bufferReference must be a serializable persistent identifier — a raw
    // AudioBuffer or any object can never enter the model.
    if (typeof bufferReference !== 'string' || !bufferReference.length) {
      throw new InvalidEditError('audioFile.bufferReference must be a persistent string identifier', 'INVALID_ARGUMENT');
    }
    let measuredBpm = null;
    const requested = nativeBpm === undefined ? audioFile.nativeBpm ?? null : nativeBpm;
    if (requested !== null) {
      requireFinite(requested, 'nativeBpm');
      if (requested <= 0) throw new InvalidEditError('nativeBpm must be > 0', 'OUT_OF_RANGE');
      measuredBpm = requested;
    }
    const detectedKey = audioFile.detectedKey ?? null;

    // The same source loaded again (a Producer idea heard twice) reuses its
    // asset record instead of piling up copies.
    const reuse = args.reuseAsset === true
      ? Object.values(draft.assets).find((a) => a.bufferReference === bufferReference
        && a.nativeBpm === measuredBpm && Math.abs(a.durationSec - durationSec) < 1e-9)
      : null;
    const assetId = reuse ? reuse.id : h.nextId('asset', 'assets');
    let asset = reuse;
    if (!asset) {
      asset = makeAsset({ id: assetId, name, durationSec, bufferReference, nativeBpm: measuredBpm, detectedKey });
      // Provenance the Studio shows next to a tempo or a source (optional fields).
      if (measuredBpm !== null) asset.nativeBpmSource = audioFile.nativeBpmSource ?? 'analysis';
      if (audioFile.source && typeof audioFile.source === 'object') asset.source = structuredClone(audioFile.source);
      Object.freeze(asset);
    }
    const wanted = requireNewId(args);
    if (wanted && draft.clips.some((c) => c.id === wanted)) {
      throw new InvalidEditError(`clip ${wanted} already exists`, 'DUPLICATE_ID');
    }
    const clipId = wanted ?? h.nextId('clip', 'clips');
    // A measured BPM gives beat_sync with the musical beat length; an unmeasured
    // BPM stays unknown and the clip starts in manual mode at ratio 1.
    const stretchMode = measuredBpm === null ? 'manual' : 'beat_sync';
    const durationBeats = roundTime(
      measuredBpm === null
        ? durationSec * (draft.transport.masterBpm / 60)
        : (durationSec * measuredBpm) / 60,
    );
    const clip = makeClip({
      id: clipId,
      trackIndex,
      assetId,
      timelineStartBeat: roundTime(Math.max(0, startBeat)),
      durationBeats,
      sourceOffsetSec: 0,
      stretchMode,
      customStretchRatio: stretchMode === 'manual' ? 1 : null,
    });
    if (args.naturalSpeed === true && stretchMode === 'beat_sync') {
      // Studio import: the clip plays its source at its own speed (ratio 1, no
      // DSP) until the owner chooses Fit to project tempo. The measured tempo
      // stays on the asset for that choice.
      clip.stretchMode = 'manual';
      clip.customStretchRatio = 1;
      clip.durationBeats = roundTime(durationSec * (draft.transport.masterBpm / 60));
      Object.assign(clip, clampMicroFades(clip.fadeInBeats, clip.fadeOutBeats, clip.durationBeats));
    }
    // A passage of the source, placed exactly: an in-point (source seconds)
    // and a length (timeline beats), validated against the asset like a slip
    // and a trim.
    if (args.sourceOffsetSec !== undefined || args.durationBeats !== undefined) {
      if (args.sourceOffsetSec !== undefined) {
        requireFinite(args.sourceOffsetSec, 'sourceOffsetSec');
        clip.sourceOffsetSec = roundTime(Math.max(0, args.sourceOffsetSec));
      }
      if (args.durationBeats !== undefined) {
        requireFinite(args.durationBeats, 'durationBeats');
        if (args.durationBeats < MIN_CLIP_DURATION_BEATS) {
          throw new InvalidEditError(`a clip is at least ${MIN_CLIP_DURATION_BEATS} beats long`, 'OUT_OF_RANGE');
        }
        clip.durationBeats = roundTime(args.durationBeats);
      }
      requireSourceBounds(draft, clip, asset, clip.sourceOffsetSec, clip.durationBeats);
      Object.assign(clip, clampMicroFades(clip.fadeInBeats, clip.fadeOutBeats, clip.durationBeats));
    }
    if (!reuse) draft.assets[assetId] = asset;
    draft.clips.push(clip);
    return { assetId, clipId };
  },

  moveClip(draft, args) {
    const { clipId, newTrackIndex, newStartBeat } = args;
    requireTrackIndex(newTrackIndex);
    requireFinite(newStartBeat, 'newStartBeat');
    if (newStartBeat < -EPSILON) {
      throw new InvalidEditError('newStartBeat must be >= 0', 'OUT_OF_RANGE');
    }
    const clip = requireClip(draft, clipId);
    clip.trackIndex = newTrackIndex;
    clip.timelineStartBeat = roundTime(Math.max(0, newStartBeat));
    return { clipId };
  },

  trimClip(draft, args) {
    const { clipId, edge, deltaBeats } = args;
    if (edge !== 'start' && edge !== 'end') {
      throw new InvalidEditError(`edge must be 'start' or 'end'`, 'INVALID_ARGUMENT');
    }
    requireFinite(deltaBeats, 'deltaBeats');
    const clip = requireClip(draft, clipId);
    const asset = requireAsset(draft, clip);

    let newStart = clip.timelineStartBeat;
    let newDuration = clip.durationBeats;
    let newSourceOffset = clip.sourceOffsetSec;
    if (edge === 'start') {
      newStart = clip.timelineStartBeat + deltaBeats;
      newDuration = clip.durationBeats - deltaBeats;
      // The start edge advances in source time at the clip's own rate.
      newSourceOffset = clip.sourceOffsetSec + beatsToSourceSeconds(deltaBeats, clip, asset, draft.transport.masterBpm);
    } else {
      newDuration = clip.durationBeats + deltaBeats;
    }
    if (newStart < -EPSILON) {
      throw new InvalidEditError('trim would move the clip before beat 0', 'OUT_OF_RANGE');
    }
    if (newDuration < MIN_CLIP_DURATION_BEATS - EPSILON) {
      throw new InvalidEditError(`trim would leave less than ${MIN_CLIP_DURATION_BEATS} beats`, 'OUT_OF_RANGE');
    }
    newStart = roundTime(Math.max(0, newStart));
    newDuration = roundTime(newDuration);
    newSourceOffset = roundTime(Math.max(0, newSourceOffset));
    requireSourceBounds(draft, clip, asset, newSourceOffset, newDuration);
    const fades = clampMicroFades(clip.fadeInBeats, clip.fadeOutBeats, newDuration);
    clip.timelineStartBeat = newStart;
    clip.durationBeats = newDuration;
    clip.sourceOffsetSec = newSourceOffset;
    clip.fadeInBeats = fades.fadeInBeats;
    clip.fadeOutBeats = fades.fadeOutBeats;
    return { clipId, timelineStartBeat: newStart, durationBeats: newDuration, sourceOffsetSec: newSourceOffset };
  },

  splitClipAtBeat(draft, args, h) {
    const { clipId, splitBeat } = args;
    requireFinite(splitBeat, 'splitBeat');
    const clip = requireClip(draft, clipId);
    requireAsset(draft, clip);
    const rel = splitBeat - clip.timelineStartBeat;
    if (rel < MIN_CLIP_DURATION_BEATS - EPSILON
      || rel > clip.durationBeats - MIN_CLIP_DURATION_BEATS + EPSILON) {
      throw new InvalidEditError('splitBeat must leave both halves at least 1/64 beat', 'SPLIT_OUTSIDE_CLIP');
    }
    const leftDuration = roundTime(rel);
    const rightDuration = roundTime(clip.durationBeats - rel);
    // Source offsets advance at the clip's own source-advance rate, so the
    // second region continues exactly where the first one stops.
    const deltaSource = beatsToSourceSeconds(rel, clip, requireAsset(draft, clip), draft.transport.masterBpm);
    const rightId = requireNewId(args) ?? h.nextId('clip', 'clips');
    const right = makeClip({
      id: rightId,
      trackIndex: clip.trackIndex,
      assetId: clip.assetId,
      timelineStartBeat: roundTime(splitBeat),
      durationBeats: rightDuration,
      sourceOffsetSec: roundTime(clip.sourceOffsetSec + deltaSource),
      stretchMode: clip.stretchMode,
      customStretchRatio: clip.customStretchRatio,
      pitchSemitones: clip.pitchSemitones,
      preserveFormants: clip.preserveFormants,
      clipGainDb: clip.clipGainDb,
      muted: clip.muted,
    });
    // Click-safe inner edges get the default micro-fade; outer edges keep the
    // parent's fades, each clamped to its own half.
    const leftFades = clampMicroFades(clip.fadeInBeats, Math.min(DEFAULT_MICRO_FADE_BEATS, leftDuration / 2), leftDuration);
    const rightFades = clampMicroFades(Math.min(DEFAULT_MICRO_FADE_BEATS, rightDuration / 2), clip.fadeOutBeats, rightDuration);
    clip.durationBeats = leftDuration;
    clip.fadeInBeats = leftFades.fadeInBeats;
    clip.fadeOutBeats = leftFades.fadeOutBeats;
    right.fadeInBeats = rightFades.fadeInBeats;
    right.fadeOutBeats = rightFades.fadeOutBeats;
    draft.clips.push(right);
    return { leftId: clip.id, rightId: right.id };
  },

  setClipStretch(draft, args) {
    const { clipId, ratioOrAuto } = args;
    const clip = requireClip(draft, clipId);
    const asset = requireAsset(draft, clip);
    if (ratioOrAuto === 'auto') {
      if (asset.nativeBpm == null) {
        throw new InvalidEditError('beat_sync is unavailable while the asset BPM is unknown', 'BEAT_SYNC_UNAVAILABLE');
      }
      clip.stretchMode = 'beat_sync';
      clip.customStretchRatio = null;
    } else {
      requireRange(ratioOrAuto, MIN_STRETCH_RATIO, MAX_STRETCH_RATIO, 'ratioOrAuto');
      clip.stretchMode = 'manual';
      clip.customStretchRatio = roundTime(ratioOrAuto);
    }
    // The clip keeps its timeline duration; the rate decides how much source
    // it consumes. Refuse a rate that would run past the asset.
    requireSourceBounds(draft, clip, asset, clip.sourceOffsetSec, clip.durationBeats);
    return { clipId, stretchMode: clip.stretchMode, customStretchRatio: clip.customStretchRatio };
  },

  setClipPitch(draft, args) {
    const { clipId, semitones, preserveFormants } = args;
    requireRange(semitones, MIN_PITCH_SEMITONES, MAX_PITCH_SEMITONES, 'semitones');
    if (typeof preserveFormants !== 'boolean') {
      throw new InvalidEditError('preserveFormants must be boolean', 'INVALID_ARGUMENT');
    }
    const clip = requireClip(draft, clipId);
    clip.pitchSemitones = semitones;
    clip.preserveFormants = preserveFormants;
    // Pitch is metadata only: duration, rate and source offsets are untouched.
    return { clipId, pitchSemitones: semitones, preserveFormants, durationBeats: clip.durationBeats };
  },

  /**
   * Slip: choose which source audio fills the clip. The arrangement position,
   * duration, rate, pitch, fades and gain are untouched; only the source
   * in-point (source SECONDS, absolute) changes, and it must keep the whole
   * clip inside the asset.
   */
  slipClip(draft, args) {
    const { clipId, sourceOffsetSec } = args;
    requireFinite(sourceOffsetSec, 'sourceOffsetSec');
    const clip = requireClip(draft, clipId);
    const asset = requireAsset(draft, clip);
    const offset = roundTime(Math.max(0, sourceOffsetSec));
    requireSourceBounds(draft, clip, asset, offset, clip.durationBeats);
    clip.sourceOffsetSec = offset;
    return { clipId, sourceOffsetSec: offset, timelineStartBeat: clip.timelineStartBeat, durationBeats: clip.durationBeats };
  },

  editClipSelection(draft, args, h) {
    const { clipId, startBeat, endBeat, gainDb, muted } = args;
    const original = requireClip(draft, clipId);
    const start = original.timelineStartBeat;
    const end = start + original.durationBeats;
    if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat)
      || startBeat < start - EPSILON || endBeat > end + EPSILON
      || endBeat - startBeat < MIN_CLIP_DURATION_BEATS - EPSILON) {
      throw new InvalidEditError('Select at least 1/64 beat inside this clip.', 'INVALID_ARGUMENT');
    }
    if ((gainDb === undefined) === (muted === undefined)
      || (muted !== undefined && typeof muted !== 'boolean')) {
      throw new InvalidEditError('Choose either gain or mute.', 'INVALID_ARGUMENT');
    }
    if (gainDb === original.clipGainDb || (typeof muted === 'boolean' && muted === !!original.muted)) {
      return { clipId };
    }
    // Isolate only this clip. Another performance may overlap on the same lane.
    if (end - endBeat > EPSILON) COMMANDS.splitClipAtBeat(draft, { clipId, splitBeat: endBeat }, h);
    const id = startBeat - start > EPSILON
      ? COMMANDS.splitClipAtBeat(draft, { clipId, splitBeat: startBeat }, h).rightId : clipId;
    const part = requireClip(draft, id);
    if (gainDb !== undefined) COMMANDS.setClipGain(draft, { clipId: id, gainDb });
    else if (muted) part.muted = true;
    else delete part.muted;
    return { clipId: id };
  },

  setClipGain(draft, args) {
    const { clipId, gainDb } = args;
    requireRange(gainDb, MIN_CLIP_GAIN_DB, MAX_CLIP_GAIN_DB, 'gainDb');
    const clip = requireClip(draft, clipId);
    clip.clipGainDb = gainDb;
    return { clipId, clipGainDb: gainDb };
  },

  setClipFades(draft, args) {
    const { clipId, fadeInBeats, fadeOutBeats } = args;
    requireFinite(fadeInBeats, 'fadeInBeats');
    requireFinite(fadeOutBeats, 'fadeOutBeats');
    const clip = requireClip(draft, clipId);
    if (fadeInBeats < -EPSILON || fadeOutBeats < -EPSILON) {
      throw new InvalidEditError('fades must be >= 0', 'OUT_OF_RANGE');
    }
    if (fadeInBeats + fadeOutBeats > clip.durationBeats + EPSILON) {
      throw new InvalidEditError('fades must not exceed the clip duration', 'FADES_EXCEED_CLIP');
    }
    clip.fadeInBeats = fadeInBeats;
    clip.fadeOutBeats = fadeOutBeats;
    return { clipId, fadeInBeats, fadeOutBeats };
  },

  setTrackVolume(draft, args) {
    const { trackIndex, volumeDb } = args;
    requireTrackIndex(trackIndex);
    requireRange(volumeDb, MIN_VOLUME_DB, MAX_VOLUME_DB, 'volumeDb');
    draft.tracks[trackIndex].volumeDb = volumeDb;
    // Offsets stay put. The heard curve shifts because absolute dB is
    // volumeDb + point.db. This command does not rewrite point.db.
    return { trackIndex, volumeDb };
  },

  /**
   * Replace one track's gain points. null or [] clears them. The whole list
   * is one undo step; a drag passes that whole list through runGesture with
   * key `gain-envelope-${trackIndex}`. Throws before history on a bad point.
   */
  setTrackGainEnvelope(draft, args) {
    const { trackIndex, points } = args;
    requireTrackIndex(trackIndex);
    const read = readAutomationPoints(points, 'gain');
    if (read.error) throw new InvalidEditError(read.error.message, read.error.code);
    if (!read.points.length) delete draft.tracks[trackIndex].gainPoints;
    else draft.tracks[trackIndex].gainPoints = read.points;
    return { trackIndex, points: read.points };
  },

  /** Same replacement rule as the gain envelope. Gesture key `pan-envelope-${trackIndex}`. */
  setTrackPanEnvelope(draft, args) {
    const { trackIndex, points } = args;
    requireTrackIndex(trackIndex);
    const read = readAutomationPoints(points, 'pan');
    if (read.error) throw new InvalidEditError(read.error.message, read.error.code);
    if (!read.points.length) delete draft.tracks[trackIndex].panPoints;
    else draft.tracks[trackIndex].panPoints = read.points;
    return { trackIndex, points: read.points };
  },

  setTrackPan(draft, args) {
    const { trackIndex, pan } = args;
    requireTrackIndex(trackIndex);
    requireRange(pan, -1, 1, 'pan');
    draft.tracks[trackIndex].pan = pan;
    return { trackIndex, pan };
  },

  setTrackMute(draft, args) {
    const { trackIndex, mute } = args;
    requireTrackIndex(trackIndex);
    if (typeof mute !== 'boolean') throw new InvalidEditError('mute must be boolean', 'INVALID_ARGUMENT');
    draft.tracks[trackIndex].mute = mute;
    return { trackIndex, mute };
  },

  setTrackSolo(draft, args) {
    const { trackIndex, solo } = args;
    requireTrackIndex(trackIndex);
    if (typeof solo !== 'boolean') throw new InvalidEditError('solo must be boolean', 'INVALID_ARGUMENT');
    draft.tracks[trackIndex].solo = solo;
    return { trackIndex, solo };
  },

  setTrackEq(draft, args) {
    const { trackIndex, eq } = args;
    requireTrackIndex(trackIndex);
    if (!eq || typeof eq !== 'object') throw new InvalidEditError('eq must be an object', 'INVALID_ARGUMENT');
    for (const band of ['lowGainDb', 'midGainDb', 'highGainDb']) {
      if (eq[band] === undefined) continue;
      requireRange(eq[band], MIN_EQ_GAIN_DB, MAX_EQ_GAIN_DB, `eq.${band}`);
      draft.tracks[trackIndex].eq[band] = eq[band];
    }
    return { trackIndex, eq: { ...draft.tracks[trackIndex].eq } };
  },

  setMasterBpm(draft, args) {
    const { masterBpm } = args;
    requireFinite(masterBpm, 'masterBpm');
    if (masterBpm <= 0) throw new InvalidEditError('masterBpm must be > 0', 'OUT_OF_RANGE');
    draft.transport.masterBpm = masterBpm;
    // Manual-mode source spans scale with the tempo mapping; the full-state
    // validation below refuses a tempo that would run a clip off its asset.
    return { masterBpm };
  },

  // --- OPERATION FULL HOUSE: the Studio arrangement editor's commands. Each is
  // one validated, atomic, undoable step through the same `run` path.

  deleteClip(draft, args) {
    const { clipId } = args;
    const index = draft.clips.findIndex((c) => c.id === clipId);
    if (index < 0) throw new InvalidEditError(`no clip ${clipId}`, 'NOT_FOUND');
    draft.clips.splice(index, 1);
    // The asset record stays: the source is never deleted, and undo restores
    // the clip against the same reference.
    return { clipId };
  },

  duplicateClip(draft, args, h) {
    const { clipId, startBeat, trackIndex } = args;
    const clip = requireClip(draft, clipId);
    const at = startBeat ?? roundTime(clip.timelineStartBeat + clip.durationBeats);
    requireFinite(at, 'startBeat');
    if (at < -EPSILON) throw new InvalidEditError('startBeat must be >= 0', 'OUT_OF_RANGE');
    const lane = trackIndex ?? clip.trackIndex;
    requireTrackIndex(lane);
    const copy = { ...structuredClone(clip), id: requireNewId(args) ?? h.nextId('clip', 'clips') };
    copy.timelineStartBeat = roundTime(Math.max(0, at));
    copy.trackIndex = lane;
    draft.clips.push(copy);
    return { clipId: copy.id };
  },

  setTrackName(draft, args) {
    const { trackIndex, name } = args;
    requireTrackIndex(trackIndex);
    if (typeof name !== 'string' || !name.trim().length || name.length > 80) {
      throw new InvalidEditError('track name must be 1..80 characters', 'INVALID_ARGUMENT');
    }
    draft.tracks[trackIndex].name = name.trim();
    return { trackIndex, name: draft.tracks[trackIndex].name };
  },

  setMasterVolume(draft, args) {
    const { volumeDb } = args;
    requireRange(volumeDb, MIN_VOLUME_DB, MAX_VOLUME_DB, 'volumeDb');
    draft.master = { ...(draft.master ?? {}), volumeDb };
    return { volumeDb };
  },

  /** An owner-entered source tempo. Recorded as entered, never as measured. */
  setAssetTempo(draft, args) {
    const { assetId, nativeBpm } = args;
    const asset = draft.assets[assetId];
    if (!asset) throw new InvalidEditError(`no asset ${assetId}`, 'NOT_FOUND');
    if (nativeBpm === null) {
      if (draft.clips.some((c) => c.assetId === assetId && c.stretchMode === 'beat_sync')) {
        throw new InvalidEditError('a clip follows this tempo; set it to a manual ratio first', 'TEMPO_IN_USE');
      }
      draft.assets[assetId] = { ...asset, nativeBpm: null, nativeBpmSource: null };
      return { assetId, nativeBpm: null };
    }
    requireRange(nativeBpm, 20, 400, 'nativeBpm');
    draft.assets[assetId] = { ...asset, nativeBpm, nativeBpmSource: 'owner' };
    return { assetId, nativeBpm };
  },

  /**
   * Stretch a clip while keeping the SAME source material: the timeline
   * duration follows the new rate (a musician stretching a phrase expects it to
   * get longer or shorter, not to run past its own audio). 'auto' follows the
   * project tempo from the asset's tempo (beat_sync).
   */
  stretchClipKeepingSource(draft, args) {
    const { clipId, ratioOrAuto } = args;
    const clip = requireClip(draft, clipId);
    const asset = requireAsset(draft, clip);
    const bpm = draft.transport.masterBpm;
    const spanSec = beatsToSourceSeconds(clip.durationBeats, clip, asset, bpm);
    if (ratioOrAuto === 'auto') {
      if (asset.nativeBpm == null) {
        throw new InvalidEditError('this source has no tempo yet; enter its BPM first', 'BEAT_SYNC_UNAVAILABLE');
      }
      clip.stretchMode = 'beat_sync';
      clip.customStretchRatio = null;
    } else {
      requireRange(ratioOrAuto, MIN_STRETCH_RATIO, MAX_STRETCH_RATIO, 'ratioOrAuto');
      clip.stretchMode = 'manual';
      clip.customStretchRatio = roundTime(ratioOrAuto);
    }
    const rate = sourceAdvanceRate(clip, asset, bpm);
    const duration = roundTime(spanSec / rate / (60 / bpm));
    if (duration < MIN_CLIP_DURATION_BEATS - EPSILON) {
      throw new InvalidEditError('the stretched clip would be shorter than 1/64 beat', 'OUT_OF_RANGE');
    }
    clip.durationBeats = duration;
    // Keep the musical fades the owner chose, clamped to the new length.
    const fades = clampMicroFades(clip.fadeInBeats, clip.fadeOutBeats, duration);
    clip.fadeInBeats = fades.fadeInBeats;
    clip.fadeOutBeats = fades.fadeOutBeats;
    requireSourceBounds(draft, clip, asset, clip.sourceOffsetSec, duration);
    return { clipId, stretchMode: clip.stretchMode, customStretchRatio: clip.customStretchRatio, durationBeats: duration };
  },

  /**
   * Several commands as ONE atomic, undoable step (a stem set landing on four
   * tracks, or an AI Producer suggestion). Every sub-command runs on the same
   * draft; any failure discards the whole batch.
   */
  batch(draft, args, h) {
    const { commands } = args;
    if (!Array.isArray(commands) || !commands.length || commands.length > 64) {
      throw new InvalidEditError('batch needs 1..64 commands', 'INVALID_ARGUMENT');
    }
    const results = [];
    for (const cmd of commands) {
      if (cmd?.name === 'batch') throw new InvalidEditError('batches do not nest', 'INVALID_ARGUMENT');
      const impl = COMMANDS[cmd?.name];
      if (!impl) throw new InvalidEditError(`unknown command ${cmd?.name}`, 'UNKNOWN_COMMAND');
      results.push(impl(draft, cmd.args ?? {}, h));
    }
    return { results };
  },

  // --- OPERATION THE CUTTING ROOM: region delete and clipboard paste. Both are
  // built from the commands above on the same draft, so the arithmetic for a
  // cut edge is exactly the arithmetic for a split.

  /**
   * Remove the timeline range [startBeat, endBeat) from the given lanes. A clip
   * wholly inside goes; a clip crossing an edge is split there (its source
   * in-point advancing at the clip's own rate) and only the inside piece goes.
   * Nothing moves to close the gap, and no asset is removed.
   */
  deleteRegion(draft, args, h) {
    const pieces = splitRegion(draft, args, h);
    for (const id of pieces.inside) COMMANDS.deleteClip(draft, { clipId: id });
    if (!pieces.inside.length) {
      throw new InvalidEditError('no clip audio in that range on those lanes', 'REGION_EMPTY');
    }
    return { removed: pieces.inside.length, kept: pieces.kept };
  },

  /**
   * Place a clipboard (from clipboardFromClips / clipboardFromRegion) with its
   * earliest piece at `startBeat`. A clipboard from one lane lands on
   * `trackIndex`; one from several lanes keeps each piece on its own lane.
   * Every piece is a new clip over the same source asset with its in-point,
   * length, rate, pitch, gain and fades unchanged. Pasting never removes or
   * trims a clip already there (overlaps are summed, as everywhere).
   */
  pasteClipboard(draft, args, h) {
    const { clipboard, startBeat } = args;
    readClipboard(clipboard);
    requireFinite(startBeat, 'startBeat');
    if (startBeat < -EPSILON) throw new InvalidEditError('startBeat must be >= 0', 'OUT_OF_RANGE');
    const singleLane = clipboard.lanes.length === 1;
    if (singleLane) requireTrackIndex(args.trackIndex);
    const clipIds = [];
    for (const piece of clipboard.pieces) {
      const assetId = pasteAsset(draft, piece.asset, h);
      const id = h.nextId('clip', 'clips');
      const clip = makeClip({
        ...piece.clip,
        id,
        assetId,
        trackIndex: singleLane ? args.trackIndex : piece.clip.trackIndex,
        timelineStartBeat: roundTime(Math.max(0, startBeat + piece.offsetBeats)),
      });
      requireSourceBounds(draft, clip, draft.assets[assetId], clip.sourceOffsetSec, clip.durationBeats);
      draft.clips.push(clip);
      clipIds.push(id);
    }
    return { clipIds };
  },

  setLoopRange(draft, args) {
    const { startBeat, endBeat } = args;
    if (startBeat === null && endBeat === null) {
      draft.transport.loopRange = null;
      return { loopRange: null };
    }
    requireFinite(startBeat, 'startBeat');
    requireFinite(endBeat, 'endBeat');
    if (startBeat < -EPSILON || endBeat <= startBeat) {
      throw new InvalidEditError('loopRange must satisfy endBeat > startBeat >= 0', 'OUT_OF_RANGE');
    }
    draft.transport.loopRange = [roundTime(Math.max(0, startBeat)), roundTime(endBeat)];
    return { loopRange: draft.transport.loopRange };
  },
};

/** Optional explicit id for the second half of a split (tests use it). */
function requireNewId(args) {
  return typeof args?.newClipId === 'string' && args.newClipId.length ? args.newClipId : undefined;
}

// --- Clipboard (OPERATION THE CUTTING ROOM) ---
//
// A clipboard is plain data: clip fields relative to an origin beat plus the
// asset record each piece plays. It is never ProjectState and never enters
// history; Cut is a delete command, Paste is a pasteClipboard command.

export const CLIPBOARD_KIND = 'arrangement-clipboard/v1';
const MAX_CLIPBOARD_PIECES = 64;
const CLIP_FIELDS = [
  'trackIndex', 'timelineStartBeat', 'durationBeats', 'sourceOffsetSec', 'stretchMode', 'customStretchRatio',
  'pitchSemitones', 'preserveFormants', 'clipGainDb', 'muted', 'fadeInBeats', 'fadeOutBeats',
];

function readRegion(args) {
  const { startBeat, endBeat, trackIndices } = args ?? {};
  requireFinite(startBeat, 'startBeat');
  requireFinite(endBeat, 'endBeat');
  if (startBeat < -EPSILON || endBeat - startBeat < MIN_CLIP_DURATION_BEATS - EPSILON) {
    throw new InvalidEditError('a region needs endBeat > startBeat >= 0', 'OUT_OF_RANGE');
  }
  if (!Array.isArray(trackIndices) || !trackIndices.length || trackIndices.length > 8) {
    throw new InvalidEditError('a region names 1..8 lanes', 'INVALID_ARGUMENT');
  }
  for (const t of trackIndices) requireTrackIndex(t);
  return { start: Math.max(0, startBeat), end: endBeat, lanes: new Set(trackIndices) };
}

/**
 * Split every clip on the region's lanes at the region edges. Returns the ids
 * of the pieces inside the region and of the pieces kept outside it. A sliver
 * shorter than a split can leave (1/64 beat) is counted as inside.
 */
function splitRegion(draft, args, h) {
  const { start, end, lanes } = readRegion(args);
  const inside = [];
  const kept = [];
  const hit = draft.clips.filter((c) => lanes.has(c.trackIndex)
    && start < c.timelineStartBeat + c.durationBeats - EPSILON && end > c.timelineStartBeat + EPSILON);
  for (const original of hit) {
    let id = original.id;
    const clip = () => requireClip(draft, id);
    if (start - clip().timelineStartBeat >= MIN_CLIP_DURATION_BEATS - EPSILON) {
      const { rightId } = COMMANDS.splitClipAtBeat(draft, { clipId: id, splitBeat: start }, h);
      kept.push(id);
      id = rightId;
    }
    const c = clip();
    if (c.timelineStartBeat + c.durationBeats - end >= MIN_CLIP_DURATION_BEATS - EPSILON) {
      const { rightId } = COMMANDS.splitClipAtBeat(draft, { clipId: id, splitBeat: end }, h);
      kept.push(rightId);
    }
    inside.push(id);
  }
  return { inside, kept };
}

function clipboardOf(state, clips, originBeat, source) {
  if (!clips.length) throw new InvalidEditError('nothing to copy', 'CLIPBOARD_EMPTY');
  if (clips.length > MAX_CLIPBOARD_PIECES) {
    throw new InvalidEditError(`at most ${MAX_CLIPBOARD_PIECES} clips can be copied at once`, 'CLIPBOARD_TOO_LARGE');
  }
  const ordered = [...clips].sort((a, b) => a.timelineStartBeat - b.timelineStartBeat || a.trackIndex - b.trackIndex);
  const origin = originBeat ?? Math.min(...ordered.map((c) => c.timelineStartBeat));
  return {
    kind: CLIPBOARD_KIND,
    source,
    masterBpm: state.transport.masterBpm,
    originBeat: origin,
    lengthBeats: roundTime(Math.max(...ordered.map((c) => c.timelineStartBeat + c.durationBeats)) - origin),
    lanes: [...new Set(ordered.map((c) => c.trackIndex))].sort((a, b) => a - b),
    pieces: ordered.map((c) => {
      const asset = state.assets[c.assetId];
      if (!asset) throw new InvalidEditError(`clip ${c.id} references missing asset ${c.assetId}`, 'NOT_FOUND');
      const clip = {};
      for (const k of CLIP_FIELDS) clip[k] = c[k];
      return {
        offsetBeats: roundTime(Math.max(0, c.timelineStartBeat - origin)),
        fromClipId: c.id,
        clip,
        asset: structuredClone(asset),
      };
    }),
  };
}

/** Copy whole clips. The earliest one is the clipboard's origin. */
export function clipboardFromClips(state, clipIds) {
  const clips = clipIds.map((id) => {
    const c = state.clips.find((x) => x.id === id);
    if (!c) throw new InvalidEditError(`no clip ${id}`, 'NOT_FOUND');
    return c;
  });
  return clipboardOf(state, clips, null, 'clips');
}

/**
 * Copy a time range of some lanes, cut at the region edges exactly as a
 * deleteRegion would cut them. Pure: the state passed in is not touched. The
 * region start is the origin, so a gap before the first piece is kept.
 */
export function clipboardFromRegion(state, region) {
  const scratch = cloneState(state);
  let seq = 0;
  const taken = (id) => scratch.clips.some((c) => c.id === id);
  const h = {
    nextId: (prefix) => {
      let id;
      do { seq += 1; id = `${prefix}-region-${seq}`; } while (taken(id));
      return id;
    },
  };
  const { inside } = splitRegion(scratch, region, h);
  const clips = inside.map((id) => scratch.clips.find((c) => c.id === id));
  if (!clips.length) throw new InvalidEditError('no clip audio in that range on those lanes', 'REGION_EMPTY');
  const board = clipboardOf(scratch, clips, Math.max(0, region.startBeat), 'region');
  board.lengthBeats = roundTime(region.endBeat - Math.max(0, region.startBeat));
  for (const p of board.pieces) if (p.fromClipId.includes('-region-')) p.fromClipId = null;
  return board;
}

function readClipboard(board) {
  if (!board || typeof board !== 'object' || board.kind !== CLIPBOARD_KIND) {
    throw new InvalidEditError('the clipboard is empty or not an arrangement clipboard', 'CLIPBOARD_INVALID');
  }
  const { pieces, lanes } = board;
  if (!Array.isArray(pieces) || !pieces.length || pieces.length > MAX_CLIPBOARD_PIECES) {
    throw new InvalidEditError(`a clipboard holds 1..${MAX_CLIPBOARD_PIECES} pieces`, 'CLIPBOARD_INVALID');
  }
  if (!Array.isArray(lanes) || !lanes.length) throw new InvalidEditError('clipboard lanes missing', 'CLIPBOARD_INVALID');
  for (const p of pieces) {
    requireFinite(p?.offsetBeats, 'piece.offsetBeats');
    if (p.offsetBeats < -EPSILON) throw new InvalidEditError('piece.offsetBeats must be >= 0', 'CLIPBOARD_INVALID');
    if (!p.clip || typeof p.clip !== 'object') throw new InvalidEditError('piece.clip missing', 'CLIPBOARD_INVALID');
    const a = p.asset;
    if (!a || typeof a.id !== 'string' || typeof a.bufferReference !== 'string' || !a.bufferReference.length
      || !(a.durationSec > 0)) {
      throw new InvalidEditError('piece.asset must name its source', 'CLIPBOARD_INVALID');
    }
  }
}

/** The asset a pasted piece plays: the same record when the project has it. */
function pasteAsset(draft, asset, h) {
  const same = (a) => a && a.bufferReference === asset.bufferReference
    && Math.abs(a.durationSec - asset.durationSec) < 1e-9
    && (a.nativeBpm ?? null) === (asset.nativeBpm ?? null);
  if (same(draft.assets[asset.id])) return asset.id;
  const match = Object.values(draft.assets).find(same);
  if (match) return match.id;
  const id = draft.assets[asset.id] ? h.nextId('asset', 'assets') : asset.id;
  draft.assets[id] = { ...structuredClone(asset), id };
  return id;
}

export class EditEngine {
  /**
   * @param {{project?: object, idFactory?: (prefix: string) => string}} options
   */
  constructor(options = {}) {
    this._state = options.project ? cloneState(options.project) : createProject();
    this._validateNow(this._state);
    this._idFactory = options.idFactory ?? null;
    this._past = [];
    this._future = [];
    this._proposalSeq = 0;
    /** Called after every committed edit, undo and redo (never for playhead markers). */
    this.onStateChange = options.onStateChange ?? null;
  }

  _validateNow(state) {
    const { ok, errors } = validateProject(state);
    if (!ok) throw new InvalidEditError('state failed validation', 'INVALID_STATE', errors);
  }

  /** The live state object. Treat as read-only; use snapshot() to copy. */
  get state() {
    return this._state;
  }

  /**
   * A separate engine holding a copy of the current state. An operation that
   * must prove a multi-step change valid BEFORE it touches the live
   * arrangement runs the steps here first. It shares no history and never
   * reports to the live engine's watchers.
   */
  scratch() {
    return new EditEngine({ project: this._state, idFactory: this._idFactory });
  }

  /** A deep copy of the state, e.g. for a renderer snapshot. */
  snapshot() {
    return cloneState(this._state);
  }

  get canUndo() {
    return this._past.length > 0;
  }

  get canRedo() {
    return this._future.length > 0;
  }

  /** Increments on every committed edit, undo and redo (not on playhead moves). */
  get revision() {
    return this._revision ?? 0;
  }

  get nextUndo() { return this._past.at(-1)?.label; }
  get nextRedo() { return this._future.at(-1)?.label; }

  get historyDepth() {
    return { past: this._past.length, future: this._future.length };
  }

  _nextId(prefix, collectionKey) {
    if (this._idFactory) return this._idFactory(prefix);
    const collection = collectionKey === 'assets' ? this._draft.assets : this._draft.clips;
    let max = 0;
    const re = new RegExp(`^${prefix}-(\\d+)$`);
    for (const item of Object.values(collection)) {
      const m = re.exec(item.id);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return `${prefix}-${max + 1}`;
  }

  /**
   * The single mutation path. Clones the state, applies the command to the
   * draft, validates the whole result, then commits atomically. Any throw
   * leaves the previous state object untouched and pushes no history.
   */
  run(command) {
    const impl = COMMANDS[command?.name];
    if (!impl) throw new InvalidEditError(`unknown command ${command?.name}`, 'UNKNOWN_COMMAND');
    const previous = this._state;
    const draft = cloneState(previous);
    this._draft = draft;
    let result;
    try {
      result = impl(draft, command.args ?? {}, {
        nextId: (prefix, key) => this._nextId(prefix, key),
      });
    } finally {
      this._draft = null;
    }
    const { ok, errors, warnings } = validateProject(draft);
    if (!ok) {
      throw new InvalidEditError(`edit ${command.name} produced an invalid state`, 'INVALID_STATE', errors);
    }
    // An edit that leaves the project exactly as it was (a value typed or
    // dragged back to what it already is) is not a musical action: it adds
    // no undo step and does not clear Redo.
    if (JSON.stringify(draft) === JSON.stringify(previous)) return { result, warnings, noop: true };
    this._state = draft;
    const label = command.name === 'batch' ? 'grouped edits'
      : command.name.replace(/^set(?=[A-Z])/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    this._past.push({ state: previous, label });
    if (this._past.length > HISTORY_LIMIT) this._past.shift();
    this._future = [];
    this._gesture = null;
    this._revision = (this._revision ?? 0) + 1;
    this.onStateChange?.('edit');
    return { result, warnings };
  }

  // --- Edit primitives (Milestone A contract) ---

  loadStemToTrack(trackIndex, audioFile, nativeBpm) {
    return this.run({ name: 'loadStemToTrack', args: { trackIndex, audioFile, nativeBpm } }).result;
  }

  moveClip(clipId, newTrackIndex, newStartBeat) {
    return this.run({ name: 'moveClip', args: { clipId, newTrackIndex, newStartBeat } }).result;
  }

  trimClip(clipId, edge, deltaBeats) {
    return this.run({ name: 'trimClip', args: { clipId, edge, deltaBeats } }).result;
  }

  splitClipAtBeat(clipId, splitBeat) {
    return this.run({ name: 'splitClipAtBeat', args: { clipId, splitBeat } }).result;
  }

  setClipStretch(clipId, ratioOrAuto) {
    return this.run({ name: 'setClipStretch', args: { clipId, ratioOrAuto } }).result;
  }

  setClipPitch(clipId, semitones, preserveFormants) {
    return this.run({ name: 'setClipPitch', args: { clipId, semitones, preserveFormants } }).result;
  }

  slipClip(clipId, sourceOffsetSec) {
    return this.run({ name: 'slipClip', args: { clipId, sourceOffsetSec } }).result;
  }

  setClipGain(clipId, gainDb) {
    return this.run({ name: 'setClipGain', args: { clipId, gainDb } }).result;
  }

  setClipFades(clipId, fadeInBeats, fadeOutBeats) {
    return this.run({ name: 'setClipFades', args: { clipId, fadeInBeats, fadeOutBeats } }).result;
  }

  /** Export is encoding, never a second mixing engine: it takes the
   *  renderer's finished PCM and returns a 24-bit WAV container. */
  exportMasterMix(rendered) {
    if (!rendered || !Array.isArray(rendered.channels) || !Number.isFinite(rendered.sampleRate)) {
      throw new ExportNotReadyError(
        'exportMasterMix encodes finished renderer PCM: pass { channels, sampleRate } from the renderer',
      );
    }
    return encodeWav24(rendered.channels, rendered.sampleRate);
  }

  // --- Track and transport ---

  setTrackVolume(trackIndex, volumeDb) {
    return this.run({ name: 'setTrackVolume', args: { trackIndex, volumeDb } }).result;
  }

  setTrackGainEnvelope(trackIndex, points) {
    return this.run({ name: 'setTrackGainEnvelope', args: { trackIndex, points } }).result;
  }

  setTrackPanEnvelope(trackIndex, points) {
    return this.run({ name: 'setTrackPanEnvelope', args: { trackIndex, points } }).result;
  }

  setTrackPan(trackIndex, pan) {
    return this.run({ name: 'setTrackPan', args: { trackIndex, pan } }).result;
  }

  setTrackMute(trackIndex, mute) {
    return this.run({ name: 'setTrackMute', args: { trackIndex, mute } }).result;
  }

  setTrackSolo(trackIndex, solo) {
    return this.run({ name: 'setTrackSolo', args: { trackIndex, solo } }).result;
  }

  setTrackEq(trackIndex, eq) {
    return this.run({ name: 'setTrackEq', args: { trackIndex, eq } }).result;
  }

  setMasterBpm(masterBpm) {
    return this.run({ name: 'setMasterBpm', args: { masterBpm } }).result;
  }

  setLoopRange(startBeat, endBeat) {
    return this.run({ name: 'setLoopRange', args: { startBeat, endBeat } }).result;
  }

  deleteClip(clipId) {
    return this.run({ name: 'deleteClip', args: { clipId } }).result;
  }

  duplicateClip(clipId, startBeat, trackIndex) {
    return this.run({ name: 'duplicateClip', args: { clipId, startBeat, trackIndex } }).result;
  }

  setTrackName(trackIndex, name) {
    return this.run({ name: 'setTrackName', args: { trackIndex, name } }).result;
  }

  setMasterVolume(volumeDb) {
    return this.run({ name: 'setMasterVolume', args: { volumeDb } }).result;
  }

  setAssetTempo(assetId, nativeBpm) {
    return this.run({ name: 'setAssetTempo', args: { assetId, nativeBpm } }).result;
  }

  stretchClipKeepingSource(clipId, ratioOrAuto) {
    return this.run({ name: 'stretchClipKeepingSource', args: { clipId, ratioOrAuto } }).result;
  }

  batch(commands) {
    return this.run({ name: 'batch', args: { commands } }).result;
  }

  /**
   * Coalesced edits (a fader drag): the first call of a gesture pushes one
   * history entry; later calls with the same `gestureKey` replace the state
   * without adding history, so one drag is one undo step.
   */
  runGesture(command, gestureKey) {
    const continuing = Boolean(gestureKey) && this._gesture === gestureKey && this._past.length > 0;
    const base = continuing ? this._past[this._past.length - 1] : null;
    const outcome = this.run(command); // resets the gesture on commit
    if (outcome.noop) return outcome.result; // nothing changed: the gesture continues untouched
    if (continuing) {
      // run() pushed the intermediate state; drop it so the gesture's base
      // (the state before the drag began) is the one undo returns to.
      this._past.pop();
      if (this._past[this._past.length - 1] !== base) this._past.push(base);
    }
    this._gesture = gestureKey ?? null;
    return outcome.result;
  }

  /** End the current coalescing gesture (pointer up). */
  endGesture() {
    this._gesture = null;
  }

  /** Live playback marker: atomic and validated, but never enters history. */
  setPlayhead(playheadBeat) {
    requireFinite(playheadBeat, 'playheadBeat');
    if (playheadBeat < -EPSILON) throw new InvalidEditError('playheadBeat must be >= 0', 'OUT_OF_RANGE');
    const draft = cloneState(this._state);
    draft.transport.playheadBeat = roundTime(Math.max(0, playheadBeat));
    this._validateNow(draft);
    this._state = draft;
    return { playheadBeat: draft.transport.playheadBeat };
  }

  /** Live playback marker: atomic and validated, but never enters history. */
  setPlaying(isPlaying) {
    if (typeof isPlaying !== 'boolean') throw new InvalidEditError('isPlaying must be boolean', 'INVALID_ARGUMENT');
    const draft = cloneState(this._state);
    draft.transport.isPlaying = isPlaying;
    this._validateNow(draft);
    this._state = draft;
    return { isPlaying };
  }

  // --- Undo / redo ---

  undo() {
    if (!this._past.length) return false;
    const current = this._state;
    const { state: restored, label } = this._past.pop();
    this._future.push({ state: current, label });
    this._gesture = null;
    this._revision = (this._revision ?? 0) + 1;
    // Live transport markers are not editing state: carry them forward.
    restored.transport.playheadBeat = current.transport.playheadBeat;
    restored.transport.isPlaying = current.transport.isPlaying;
    this._state = restored;
    this.onStateChange?.('undo');
    return true;
  }

  redo() {
    if (!this._future.length) return false;
    const current = this._state;
    const { state: restored, label } = this._future.pop();
    this._past.push({ state: current, label });
    this._gesture = null;
    this._revision = (this._revision ?? 0) + 1;
    restored.transport.playheadBeat = current.transport.playheadBeat;
    restored.transport.isPlaying = current.transport.isPlaying;
    this._state = restored;
    this.onStateChange?.('redo');
    return true;
  }

  // --- Persistence ---

  serialize() {
    return serializeProject(this._state);
  }

  static deserialize(text, options = {}) {
    return new EditEngine({ ...options, project: deserializeProject(text) });
  }

  // --- AI Producer seam ---
  //
  // A proposal is a validated dry run plus an explicit approval boundary.
  // propose() never mutates; applyProposal() requires the owner's approval and
  // re-runs the same validated command path as any hand edit.

  propose(command) {
    const id = `proposal-${(this._proposalSeq += 1)}`;
    const draft = cloneState(this._state);
    const impl = COMMANDS[command?.name];
    if (!impl) {
      return { id, command, status: 'rejected', errors: [{ code: 'UNKNOWN_COMMAND', message: `unknown command ${command?.name}` }] };
    }
    this._draft = draft;
    try {
      impl(draft, command.args ?? {}, { nextId: (prefix, key) => this._nextId(prefix, key) });
    } catch (err) {
      return {
        id,
        command,
        status: 'rejected',
        errors: [{ code: err.code ?? 'INVALID_ARGUMENT', message: err.message }],
      };
    } finally {
      this._draft = null;
    }
    const { ok, errors } = validateProject(draft);
    if (!ok) {
      return { id, command, status: 'rejected', errors };
    }
    return { id, command, status: 'pending' };
  }

  applyProposal(proposal, options = {}) {
    if (!proposal || proposal.status !== 'pending') {
      throw new InvalidEditError('only a pending proposal can be applied', 'PROPOSAL_NOT_APPLICABLE');
    }
    if (options.approved !== true) {
      throw new ApprovalRequiredError();
    }
    return this.run(proposal.command).result;
  }
}
