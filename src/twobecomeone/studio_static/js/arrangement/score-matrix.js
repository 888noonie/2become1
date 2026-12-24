// js/arrangement/score-matrix.js — the Living Score matrix (score-matrix/v1).
//
// OPERATION THE LIVING SCORE, ticket 2C. ONE pure module that turns
// (ProjectState, decoded peaks, Lens words, mode, resolution) into a per-lane,
// per-cell description of what each placed stem does on the timeline. It feeds
// the canvas, the Producer's low-resolution whole-song view and an on-request
// detail read for one lane and range.
//
// Purity (normative): no DOM, no AudioContext, no OfflineAudioContext, no audio
// graph, no render, no network, no model, no PCM, no ProjectState mutation.
// Inputs are the ProjectState plus the caller's synchronous
// `peaksFor(asset.bufferReference)` and `wordsFor(stemSetId)` lookups. The same
// inputs produce identical JSON.
//
// The peak key is the Studio's own: the DAW caches decoded peaks by the audio
// reference (daw-session.js `peaksFor(reference)`, called as
// `peaksFor(asset.bufferReference)`), never by the asset id. Source mode takes
// the same reference (`opts.source.bufferReference`); `assetId` and `stemSetId`
// are only a labelled fallback for callers that have not been given a reference.
//
// Every reading path reads EVERY bucket the span covers: arrangement cells,
// source-mode cells, scoreDetail, onsets and the activity behind a gap. No path
// samples eight points and hopes to land on a drum hit.
//
// Honesty (normative):
//   * Every number here is an ESTIMATE from source peaks and project state. It
//     excludes the limiter, stretch/pitch DSP, EQ, pan, phase and true loudness.
//   * Two overlapping clips are summed as amplitudes; that sum is an UPPER
//     BOUND of what is heard (uncorrelated sources do not add amplitudes).
//   * Each cell carries TWO readings taken in the same pass over its buckets:
//     the peak LEVEL digit (max amplitude x envelope x lane gain, 0..9) and a
//     DENSITY digit (how much of the covered span is above -36 dBFS, 0..9; see
//     densityDigit). Peak says "something happened here"; density says "how
//     much of the time". A cell with no peaks is '.' and a NO_PEAKS note: NOT
//     silence.
//   * A Producer gap requires density 0 and level 0 over every bar: low peaks
//     alone are never treated as free space.
//   * `beat_sync` without a measured native BPM never invents rate 1.0: it is a
//     RangeError, the same hard failure time-math.js raises.
//
// Time conventions: every beat/second conversion goes through time-math.js
// (sourceAdvanceRate, beatsToSourceSeconds, secPerBeat, secondsToBeats). The
// word map and the phrase-gap definition are shared with vocal-map.js, so the
// score and the Lyric Lens cannot drift apart.
//
// TWO SOURCE ORIGINS, never mixed up (LaneContext names both):
//   * PEAKS ARE CUT-RELATIVE. `peaksFor(asset.bufferReference)` is the peaks of
//     the DECODED buffer, and `asset.bufferReference` is the cut URL for a
//     section passage (`.../audio?name=vocals&start=58.5&duration=60`), so 0 s
//     in that array is the cut's first sample. `clip.sourceOffsetSec` indexes
//     the same decoded buffer (render-plan.js `sourceStartFrame`), therefore
//     every bucket read is `clip.sourceOffsetSec + beatsToSourceSeconds(...)`
//     — `LaneContext.cutSecondsAt`, and `cutSourceStartSec` /
//     `cutSourceEndSec`. The section's own start is NOT part of that index;
//     adding it reads `startSec` seconds too late and turns sounding audio into
//     silence and false free space.
//   * WORDS ARE ABSOLUTE FILE SECONDS. The Lens transcript speaks the stem
//     file's own seconds, so the word window and the clip provenance reported
//     as `sourceStartSec` / `sourceEndSec` add `section.startSec` first
//     (`LaneContext.fileSecondOf`, as vocal-map.js:75 does).
//
// A lane that is not heard — muted, or another lane is soloed — keeps "."
// cells, and "." still means exactly "no clip covers this cell"; the lane is
// marked instead: a MUTED note in `notes` and `m: 1` in the producer payload.
//
// Gaps (the free space a Producer may be offered) are computed for VOCAL LANES
// ONLY: a lane whose clips carry the `vocals` role, or a lane that carries
// transcript words. A drum or bass lane has no phrases, so its whole span would
// otherwise read as free space it never was.
//
// Automation: the track gain curve is automation.js gainLinearAtBeat (linear in
// amplitude, clamped absolute dB, first-of-shared-beat is the ramp target). The
// defective gainLinearAtBeatDbLerp is deliberately not used.

import {
  EPSILON,
  beatsToSourceSeconds,
  secPerBeat,
  secondsToBeats,
  sourceAdvanceRate,
} from './time-math.js';
import { clipsOnTrack, findOverlaps } from './project-state.js';
import { dbToLinear, trackAudible } from './render-plan.js';
import { gainLinearAtBeat } from './automation.js';
import { PHRASE_GAP_BEATS, vocalMap } from './vocal-map.js';

export const SCORE_VERSION = 'score-matrix/v1';
/** Below this a cell is "clip, inaudible" (digit 0). */
export const LEVEL_FLOOR_DBFS = -48;
/** Level digit width: 1..9 in 6 dB steps from the floor to 0 dBFS. */
export const LEVEL_STEP_DB = 6;
/**
 * Activity threshold for density: a bucket counts as active when its amplitude,
 * after the clip's envelope, is at or above -36 dBFS. A sound between the level
 * floor (-48 dBFS) and this threshold is still "sounding", just not active.
 */
export const DENSITY_FLOOR_DBFS = -36;
/** -36 dBFS as a linear amplitude, for the bucket comparison. */
export const DENSITY_FLOOR_LINEAR = 10 ** (DENSITY_FLOOR_DBFS / 20);
/**
 * Density digit bands. 0 is under 5% of the covered buckets above the activity
 * threshold; 9 is 90% or more. 1..8 split the 5%..90% range into eight equal
 * bands (10.625 points each). So 3 means "between 26.25% and 36.875%".
 */
export const DENSITY_LOW_FRACTION = 0.05;
export const DENSITY_HIGH_FRACTION = 0.9;
/** Level byte meaning "no clip covers this cell" (renders as '.'). */
export const NO_CELL = 255;
/** Source mode with no measured tempo shows 2-second cells. */
export const SOURCE_GRID_SECONDS = 2;
/** Onset estimate: refractory gap and rise thresholds, labelled as estimates. */
export const ONSET_REFRACTORY_SEC = 0.06;
export const ONSET_FLOOR_RATIO = 0.08;
export const ONSET_RISE_RATIO = 0.25;
export const MAX_ONSETS_PER_LANE = 512;
/** Sub-cells per cell: the granularity of the peak reading (8, as accepted). */
const SUB_CELLS = 8;

export const BASIS = 'peaks+state';
export const LABEL = 'estimated from peaks and project state';

const RESOLUTIONS = Object.freeze(['bar', 'beat', 'quarter']);
const MODES = Object.freeze(['source', 'arrangement']);

const r6 = (v) => Math.round(v * 1e6) / 1e6;
const num = (v) => typeof v === 'number' && Number.isFinite(v);

function requireState(state) {
  if (!state || typeof state !== 'object' || !state.transport) {
    throw new RangeError('score-matrix needs a ProjectState');
  }
  const bpm = state.transport.masterBpm;
  if (!num(bpm) || bpm <= 0) throw new RangeError('ProjectState.transport.masterBpm must be > 0');
  const ts = state.transport.timeSignature;
  if (!Array.isArray(ts) || !(ts[0] > 0)) throw new RangeError('ProjectState.transport.timeSignature is invalid');
  if (!Array.isArray(state.clips)) throw new RangeError('ProjectState.clips must be an array');
  return { bpm, beatsPerBar: ts[0], sampleRate: state.transport.sampleRate };
}

class LaneContext {
  constructor(clip, asset, bpm) {
    this.clip = clip;
    this.asset = asset;
    this.bpm = bpm;
    this.rate = sourceAdvanceRate(clip, asset, bpm);
    this.startBeat = clip.timelineStartBeat;
    this.endBeat = clip.timelineStartBeat + clip.durationBeats;
    this.duration = clip.durationBeats;
    this.gainLinear = clip.muted ? 0 : dbToLinear(clip.clipGainDb);
    this.fadeInBeats = clip.fadeInBeats;
    this.fadeOutBeats = clip.fadeOutBeats;
    const section = asset?.source?.section;
    this.sectionStartSec = section && typeof section === 'object' && num(section.startSec)
      ? section.startSec
      : 0;
    // PEAKS ORIGIN (cut-relative): the decoded buffer starts at this offset in
    // the file, and 0 s of `peaks` is the decoded buffer's first sample.
    this.cutSourceStartSec = clip.sourceOffsetSec;
    this.cutSourceEndSec = this.cutSourceStartSec + beatsToSourceSeconds(clip.durationBeats, clip, asset, bpm);
    // WORD ORIGIN (absolute file seconds): what the Lens transcript speaks in.
    this.fileSourceStartSec = this.sectionStartSec + this.cutSourceStartSec;
    this.fileSourceEndSec = this.sectionStartSec + this.cutSourceEndSec;
    this.peaks = null;
  }

  covers(beat) {
    return beat >= this.startBeat - EPSILON && beat < this.endBeat - EPSILON;
  }

  /**
   * The clip's gain x fade envelope at `beat`, clamped to 0..1 exactly as the
   * bounce and live engine shape it (offline-render.js applyClipEnvelope, where
   * fadeDownStart is max(end - fadeOut, start + fadeIn)).
   */
  envelopeAt(beat) {
    if (!this.covers(beat)) return 0;
    const t = beat - this.startBeat;
    const fi = this.fadeInBeats;
    const fo = this.fadeOutBeats;
    const downStart = Math.max(this.duration - fo, fi);
    let g = this.gainLinear;
    if (fi > 0 && t < fi) g *= t / fi;
    if (fo > 0 && t >= downStart) {
      const denom = this.duration - downStart;
      g *= denom > 0 ? (this.duration - t) / denom : 0;
    }
    return Math.min(1, Math.max(0, g));
  }

  /**
   * CUT-RELATIVE source seconds heard at `beat`: the index into `peaks`
   * (0 = the decoded buffer's first sample, whatever section it was cut from).
   */
  cutSecondsAt(beat) {
    return this.cutSourceStartSec + beatsToSourceSeconds(beat - this.startBeat, this.clip, this.asset, this.bpm);
  }

  /** CUT-RELATIVE seconds -> ABSOLUTE file seconds (the transcript's origin). */
  fileSecondOf(cutSec) {
    return this.sectionStartSec + cutSec;
  }

  /** Inverse of cutSecondsAt in absolute file seconds, same rate law as vocal-map.js. */
  beatAtFileSecond(sourceSec) {
    return this.startBeat + (sourceSec - this.fileSourceStartSec) / (this.rate * secPerBeat(this.bpm));
  }
}

/** Peak amplitude in one bucket: max(|min|, |max|). */
function amplitudeAt(peaks, index) {
  if (index < 0 || index >= peaks.min.length) return 0;
  return Math.max(Math.abs(peaks.min[index]), Math.abs(peaks.max[index]));
}

/**
 * Read one source span once: the loudest bucket over [fromSec, toSec), and how
 * many of the buckets the span touches are at or above the activity threshold.
 * The first bucket starts at or before `fromSec`, the last ends at or after
 * `toSec`; nothing outside the span is scanned. Source mode has no envelope and
 * no clip gain, so this is its whole reading.
 */
function spanStats(peaks, fromSec, toSec) {
  const spb = peaks.secondsPerBucket;
  if (!(spb > 0) || !(toSec > fromSec)) return { peak: 0, buckets: 0, active: 0 };
  const { min, max } = peaks;
  const b0 = Math.max(0, Math.floor(fromSec / spb));
  const b1 = Math.min(min.length, Math.ceil(toSec / spb));
  let peak = 0;
  let active = 0;
  for (let i = b0; i < b1; i += 1) {
    const a = Math.max(Math.abs(min[i]), Math.abs(max[i]));
    if (a > peak) peak = a;
    if (a >= DENSITY_FLOOR_LINEAR) active += 1;
  }
  return { peak, buckets: Math.max(0, b1 - b0), active };
}

/** Level byte 0..9 from a linear amplitude; 0 is "at or under the floor". */
export function levelDigit(level) {
  if (!(level > 0)) return 0;
  const db = 20 * Math.log10(level);
  if (!(db > LEVEL_FLOOR_DBFS)) return 0;
  return Math.min(9, 1 + Math.floor((db - LEVEL_FLOOR_DBFS) / LEVEL_STEP_DB));
}

/**
 * Density digit 0..9 from the fraction of covered buckets above the activity
 * threshold. 0 = under 5%, 9 = 90% or more, 1..8 = eight equal bands between.
 * A fraction that was never measured is NO_CELL, decided by the caller.
 */
export function densityDigit(fraction) {
  if (!(fraction >= DENSITY_LOW_FRACTION)) return 0;
  if (fraction >= DENSITY_HIGH_FRACTION) return 9;
  const bands = 9 - 1;
  const band = Math.floor(
    ((fraction - DENSITY_LOW_FRACTION) / (DENSITY_HIGH_FRACTION - DENSITY_LOW_FRACTION)) * bands,
  );
  return Math.min(8, 1 + band);
}

/** Cell character for the producer payload: '.' or '0'..'9'. */
export function cellChar(byte) {
  return byte === NO_CELL ? '.' : String(byte);
}

export function cellString(level) {
  let out = '';
  for (let i = 0; i < level.length; i += 1) out += cellChar(level[i]);
  return out;
}

/**
 * Accept the documented browser peaks object {bucketFrames, sampleRate, min,
 * max}, or the server's {bins, peaks: [[lo,hi],...]} pairs. Returns one internal
 * shape, or null when the data cannot locate a sample.
 */
export function normalisePeaks(raw, durationSec) {
  if (!raw || typeof raw !== 'object') return null;
  const hasArrays = raw.max && raw.min
    && typeof raw.max.length === 'number' && typeof raw.min.length === 'number';
  if (hasArrays) {
    const bucketFrames = raw.bucketFrames;
    const sampleRate = raw.sampleRate;
    if (!(num(bucketFrames) && bucketFrames > 0 && num(sampleRate) && sampleRate > 0)) return null;
    return {
      source: raw.bins != null ? 'server-peaks' : 'browser-peaks',
      bucketFrames,
      sampleRate,
      resolutionSec: bucketFrames / sampleRate,
      secondsPerBucket: bucketFrames / sampleRate,
      min: raw.min,
      max: raw.max,
    };
  }
  if (Array.isArray(raw.peaks) && raw.peaks.length && num(durationSec) && durationSec > 0) {
    const bins = Number.isInteger(raw.bins) && raw.bins > 0 ? raw.bins : raw.peaks.length;
    const min = new Float32Array(bins);
    const max = new Float32Array(bins);
    for (let i = 0; i < bins; i += 1) {
      const pair = raw.peaks[i];
      if (Array.isArray(pair) && num(pair[0]) && num(pair[1])) {
        min[i] = pair[0];
        max[i] = pair[1];
      }
    }
    const resolutionSec = durationSec / bins;
    return {
      source: 'server-peaks',
      bucketFrames: null,
      sampleRate: null,
      resolutionSec,
      secondsPerBucket: resolutionSec,
      min,
      max,
    };
  }
  return null;
}

function descriptorOf(peaks) {
  if (!peaks) return null;
  return {
    source: peaks.source,
    bucketFrames: peaks.bucketFrames,
    sampleRate: peaks.sampleRate,
    resolutionSec: r6(peaks.resolutionSec),
  };
}

function peaksSummary(peaksList) {
  const present = peaksList.filter(Boolean);
  if (!present.length) return { source: 'none', bucketFrames: null, sampleRate: null, resolutionSec: null };
  const sources = [...new Set(present.map((p) => p.source))];
  const resolutions = [...new Set(present.map((p) => r6(p.resolutionSec)))].sort((a, b) => a - b);
  const first = present[0];
  const same = sources.length === 1 && resolutions.length === 1;
  return {
    source: same ? sources[0] : sources.join('+'),
    bucketFrames: same ? first.bucketFrames : null,
    sampleRate: same ? first.sampleRate : null,
    resolutionSec: same ? r6(first.resolutionSec) : null,
  };
}

function note(notes, code, lane, text) {
  notes.push(lane == null ? { code, text } : { code, lane, text });
}

/**
 * One cell's two readings, accumulated in ONE pass over the buckets it covers:
 * the peak LEVEL byte and the DENSITY byte.
 *
 * The cell is cut into eight sub-cells, exactly as before. For each clip that
 * reaches the cell, the buckets of that clip's covered source window are read
 * once; each bucket's amplitude is assigned to the sub-cell its own beat falls
 * in, and only the loudest amplitude per sub-cell is kept. The clip's gain x
 * fade envelope is sampled once per covered sub-cell (never per bucket), so
 * level keeps the accepted "loudest of eight" law while the same traversal also
 * counts how many covered buckets are at or above -36 dBFS after that envelope.
 *
 * Peak: the loudest sub-cell of the summed (envelope x window max) per clip,
 * times the lane gain at that sub-cell's midpoint (the sub-cell nearest the
 * middle wins a tie, as before). Overlapping clips are summed per sub-cell.
 * Density: active buckets / covered buckets over the whole cell. When clips
 * overlap, each clip's own buckets are counted, so the fraction is over the
 * measurement, not over the timeline. A clip with no peaks, or a window with no
 * buckets, leaves the cell unmeasured (NO_CELL + the NO_PEAKS note).
 */
function cellStats(laneClips, startBeat, stepBeats, track, anySolo) {
  if (!trackAudible(track, anySolo)) {
    return { byte: NO_CELL, density: NO_CELL, covered: false, missingPeaks: false };
  }
  const subStep = stepBeats / SUB_CELLS;
  const cellEnd = startBeat + stepBeats;
  const subSum = new Float64Array(SUB_CELLS);
  const subCovered = new Uint8Array(SUB_CELLS);
  let covered = false;
  let missingPeaks = false;
  let coveredBuckets = 0;
  let activeBuckets = 0;
  for (const ctx of laneClips) {
    const from = Math.max(startBeat, ctx.startBeat);
    const to = Math.min(cellEnd, ctx.endBeat);
    if (!(to - from > EPSILON)) continue;
    covered = true;
    const envSub = new Float64Array(SUB_CELLS);
    for (let i = 0; i < SUB_CELLS; i += 1) {
      const a = Math.max(from, startBeat + i * subStep);
      const b = Math.min(to, startBeat + (i + 1) * subStep);
      if (b - a > EPSILON) {
        subCovered[i] = 1;
        envSub[i] = ctx.envelopeAt((a + b) / 2);
      }
    }
    if (!ctx.peaks) {
      missingPeaks = true;
      continue;
    }
    const spb = ctx.peaks.secondsPerBucket;
    if (!(spb > 0)) {
      missingPeaks = true;
      continue;
    }
    const s0 = ctx.cutSecondsAt(from);
    const s1 = ctx.cutSecondsAt(to);
    const b0 = Math.max(0, Math.floor(s0 / spb));
    const b1 = Math.min(ctx.peaks.min.length, Math.ceil(s1 / spb));
    if (!(b1 > b0)) {
      // Peaks exist but hold no bucket for this window: still unmeasured.
      missingPeaks = true;
      continue;
    }
    // The source span maps linearly onto beats, so each sub-cell boundary sits
    // at one bucket offset per clip. Walking a pointer across the span keeps
    // this one comparison per bucket. The first covered sub-cell is the one the
    // clip actually starts in, not necessarily the cell's first.
    const firstSub = Math.min(
      SUB_CELLS - 1,
      Math.max(0, Math.floor((from - startBeat) / subStep)),
    );
    const spanBeats = to - from;
    const bucketCount = b1 - b0;
    const edge = new Float64Array(SUB_CELLS);
    for (let i = firstSub + 1; i < SUB_CELLS; i += 1) {
      const boundaryBeat = startBeat + i * subStep;
      edge[i] = ((boundaryBeat - from) / spanBeats) * bucketCount;
    }
    const perSub = new Float64Array(SUB_CELLS);
    let sub = firstSub;
    for (let k = b0; k < b1; k += 1) {
      const offset = k - b0;
      while (sub < SUB_CELLS - 1 && offset >= edge[sub + 1]) sub += 1;
      const amp = amplitudeAt(ctx.peaks, k);
      if (amp > perSub[sub]) perSub[sub] = amp;
      coveredBuckets += 1;
      const env = envSub[sub];
      if (env > 0 && amp >= DENSITY_FLOOR_LINEAR / env) activeBuckets += 1;
    }
    for (let i = 0; i < SUB_CELLS; i += 1) {
      if (perSub[i] > 0) subSum[i] += envSub[i] * perSub[i];
    }
  }
  if (!covered) return { byte: NO_CELL, density: NO_CELL, covered: false, missingPeaks: false };
  const middle = (SUB_CELLS - 1) / 2;
  let best = null;
  let bestIndex = -1;
  for (let i = 0; i < SUB_CELLS; i += 1) {
    if (!subCovered[i]) continue;
    const value = subSum[i];
    if (best === null || value > best
      || (value === best && Math.abs(i - middle) < Math.abs(bestIndex - middle))) {
      best = value;
      bestIndex = i;
    }
  }
  if (missingPeaks || best === null) {
    return { byte: NO_CELL, density: NO_CELL, covered: true, missingPeaks: true };
  }
  const levelByte = levelDigit(best * gainLinearAtBeat(track, startBeat + subStep * (bestIndex + 0.5)));
  const fraction = coveredBuckets > 0 ? activeBuckets / coveredBuckets : 0;
  return { byte: levelByte, density: densityDigit(fraction), covered: true, missingPeaks: false };
}

function phraseGroups(words) {
  const phrases = [];
  for (const word of words) {
    const last = phrases[phrases.length - 1];
    if (last && word.startBeat - last.endBeat < PHRASE_GAP_BEATS) {
      last.words.push(word);
      last.endBeat = Math.max(last.endBeat, word.endBeat);
    } else {
      phrases.push({ startBeat: word.startBeat, endBeat: word.endBeat, words: [word] });
    }
  }
  return phrases;
}

function mergeSpans(spans) {
  const sorted = [...spans].filter((s) => s.endBeat - s.startBeat > EPSILON)
    .sort((a, b) => (a.startBeat - b.startBeat) || (a.endBeat - b.endBeat));
  const out = [];
  for (const span of sorted) {
    const last = out[out.length - 1];
    if (last && span.startBeat <= last.endBeat + EPSILON) {
      last.endBeat = Math.max(last.endBeat, span.endBeat);
    } else {
      out.push({ startBeat: span.startBeat, endBeat: span.endBeat });
    }
  }
  return out;
}

/**
 * Beat ranges inside `[windowStartBeat, windowEndBeat]` where a clip is present
 * and no phrase is sounding. The window is the clip's own span in buildScore
 * and the read's own range in scoreDetail, never "0..length".
 */
function gapsOf(clipSpans, phrases, windowStartBeat, windowEndBeat) {
  const free = [];
  const sounding = mergeSpans(phrases);
  for (const span of mergeSpans(clipSpans)) {
    let cursor = span.startBeat;
    for (const sung of sounding) {
      if (sung.endBeat <= cursor) continue;
      if (sung.startBeat >= span.endBeat) break;
      if (sung.startBeat > cursor) free.push({ startBeat: cursor, endBeat: Math.min(sung.startBeat, span.endBeat) });
      cursor = Math.max(cursor, sung.endBeat);
      if (cursor >= span.endBeat) break;
    }
    if (cursor < span.endBeat - EPSILON) free.push({ startBeat: cursor, endBeat: span.endBeat });
  }
  return free
    .filter((s) => s.endBeat - s.startBeat > EPSILON)
    .map((s) => ({
      startBeat: r6(Math.min(windowEndBeat, Math.max(windowStartBeat, s.startBeat))),
      endBeat: r6(Math.min(windowEndBeat, Math.max(windowStartBeat, s.endBeat))),
    }))
    .filter((s) => s.endBeat - s.startBeat > EPSILON);
}

/** Energy-rise markers from peaks. An estimate, never onset detection. */
function detectOnsets(ctx) {
  const peaks = ctx.peaks;
  if (!peaks) return [];
  const b0 = Math.max(0, Math.floor(ctx.cutSourceStartSec / peaks.secondsPerBucket));
  const b1 = Math.min(peaks.min.length, Math.ceil(ctx.cutSourceEndSec / peaks.secondsPerBucket));
  if (!(b1 > b0)) return [];
  let global = 0;
  for (let i = b0; i < b1; i += 1) {
    const a = amplitudeAt(peaks, i);
    if (a > global) global = a;
  }
  if (!(global > 0)) return [];
  const refractory = Math.max(1, Math.round(ONSET_REFRACTORY_SEC / peaks.secondsPerBucket));
  const floor = ONSET_FLOOR_RATIO * global;
  const rise = ONSET_RISE_RATIO * global;
  const out = [];
  let last = -Infinity;
  let prev = b0 > 0 ? amplitudeAt(peaks, b0 - 1) : 0;
  for (let i = b0; i < b1; i += 1) {
    const a = amplitudeAt(peaks, i);
    if (a >= floor && a - prev >= rise && i - last >= refractory) {
      // The bucket time is cut-relative; the beat map speaks absolute file
      // seconds, so the section's own start is added first.
      const beat = ctx.beatAtFileSecond(ctx.fileSecondOf(i * peaks.secondsPerBucket));
      if (beat >= ctx.startBeat - EPSILON && beat < ctx.endBeat + EPSILON) {
        out.push({ beat: r6(beat), strength: r6(Math.min(1, (a - prev) / global)) });
        last = i;
      }
    }
    prev = a;
  }
  out.sort((x, y) => x.beat - y.beat);
  return out;
}

function buildLane(state, laneIndex, laneClips, plan) {
  const {
    stepBeats, cells, extentBeats, fromBeat, anySolo, wordsByClip, notes, onsetsRequested,
  } = plan;
  const track = state.tracks?.[laneIndex] ?? null;
  if (!track) throw new RangeError(`lane ${laneIndex} does not exist`);
  // The window this lane is described over: the whole song in buildScore, the
  // requested range in scoreDetail. Words, phrases and gaps are all clipped to
  // it, so a detail read never returns material from outside its own range.
  const windowStartBeat = fromBeat;
  const windowEndBeat = fromBeat + extentBeats;
  const first = laneClips[0];
  const role = first?.asset?.source?.role ?? null;
  const source = first?.asset
    ? {
      stemSetId: first.asset.source?.stemSetId ?? null,
      trackId: first.asset.source?.trackId ?? null,
      title: first.asset.source?.title ?? null,
    }
    : null;

  const laneNotes = [];
  const audible = trackAudible(track, anySolo);
  if (!audible && laneClips.length > 0) {
    // "." keeps meaning "no clip covers this cell". The lane itself says why
    // nothing is heard, so the payload can never read "you never placed drums".
    note(laneNotes, 'MUTED', laneIndex, track.mute === true
      ? 'this lane is muted: its cells read "." because it is not heard, not because it is empty'
      : 'another lane is soloed, so this lane is not heard: its cells read "." for that reason, not because it is empty');
  }
  if (laneClips.length > 1) {
    const roles = new Set(laneClips.map((c) => c.asset?.source?.role ?? null));
    if (roles.size > 1) {
      note(laneNotes, 'MIXED_ROLE', laneIndex, 'this lane holds clips from more than one role; the role label is the first clip\'s');
    }
    const sets = new Set(laneClips.map((c) => c.asset?.source?.stemSetId ?? null));
    if (sets.size > 1) {
      note(laneNotes, 'MIXED_SOURCE', laneIndex, 'this lane holds clips from more than one stem set');
    }
  }
  const peaks = peaksSummary(laneClips.map((c) => c.peaks));
  const present = laneClips.map((c) => c.peaks).filter(Boolean);
  if (present.length > 1 && new Set(present.map((p) => `${p.source}|${r6(p.resolutionSec)}`)).size > 1) {
    note(laneNotes, 'MIXED_PEAKS', laneIndex, 'this lane\'s clips use different peaks sources or resolutions; levels are not comparable cell to cell');
  }

  const level = new Uint8Array(cells);
  const density = new Uint8Array(cells);
  let anyMissing = false;
  for (let c = 0; c < cells; c += 1) {
    const cell = cellStats(laneClips, fromBeat + c * stepBeats, stepBeats, track, anySolo);
    level[c] = cell.byte;
    density[c] = cell.density;
    if (cell.missingPeaks) anyMissing = true;
  }
  if (anyMissing) {
    note(laneNotes, 'NO_PEAKS', laneIndex, 'no decoded peaks for at least one clip here; "." cells mean "not measured", not silence');
  }

  const words = [];
  const phrases = [];
  const clipSpans = [];
  const noTranscriptClips = new Set();
  const wordEntries = laneClips.map((c) => wordsByClip.get(c.clip.id)).filter(Boolean);
  // Words are absolute file seconds turned into beats by vocal-map.js; here they
  // are clipped to the read's window, so a detail read of beats 8..12 carries
  // only what is sung inside 8..12.
  const windowedWords = new Map();
  for (const entry of wordEntries) {
    const kept = [];
    for (const word of entry.words) {
      if (word.endBeat <= windowStartBeat + EPSILON || word.startBeat >= windowEndBeat - EPSILON) continue;
      const startBeat = Math.max(word.startBeat, windowStartBeat);
      const endBeat = Math.min(word.endBeat, windowEndBeat);
      if (endBeat - startBeat <= EPSILON) continue;
      kept.push({ ...word, startBeat, endBeat });
      words.push({ w: word.w, startBeat, endBeat, p: word.p, clipId: entry.clipId });
    }
    windowedWords.set(entry.clipId, kept);
  }
  for (const ctx of laneClips) {
    const startBeat = Math.max(ctx.startBeat, windowStartBeat);
    const endBeat = Math.min(ctx.endBeat, windowEndBeat);
    if (endBeat - startBeat > EPSILON) clipSpans.push({ clipId: ctx.clip.id, startBeat, endBeat });
    const entry = wordsByClip.get(ctx.clip.id);
    if (entry && entry.note) {
      noTranscriptClips.add(ctx.clip.id);
      note(laneNotes, 'NO_TRANSCRIPT', laneIndex, `${entry.note}; this clip is left out of gaps because its free space is unknown`);
    }
  }
  words.sort((a, b) => (a.startBeat - b.startBeat) || (a.clipId < b.clipId ? -1 : a.clipId > b.clipId ? 1 : 0));
  for (const entry of wordEntries) {
    phraseGroups(windowedWords.get(entry.clipId) ?? []).forEach((group, k) => {
      const ps = group.words.map((x) => x.p).filter(num);
      phrases.push({
        id: `${entry.clipId}:p${k}`,
        startBeat: r6(group.startBeat),
        endBeat: r6(group.endBeat),
        text: group.words.map((x) => x.w).join(' ').trim(),
        confidence: ps.length ? r6(ps.reduce((a, b) => a + b, 0) / ps.length) : null,
        clipId: entry.clipId,
      });
    });
  }
  phrases.sort((a, b) => (a.startBeat - b.startBeat) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Free space is a VOCAL-LANE reading only (see the header): a drums or bass
  // lane has no phrases, so its whole span would otherwise be "free".
  const vocalLane = laneClips.some((c) => c.asset?.source?.role === 'vocals') || words.length > 0;
  const gapSpans = vocalLane ? clipSpans.filter((span) => !noTranscriptClips.has(span.clipId)) : [];
  const gaps = vocalLane ? gapsOf(gapSpans, phrases, windowStartBeat, windowEndBeat) : [];

  let onsets = null;
  const drumRole = role === 'drums' || role === 'percussion';
  if (onsetsRequested && drumRole) {
    const merged = [];
    for (const ctx of laneClips) merged.push(...detectOnsets(ctx));
    merged.sort((a, b) => a.beat - b.beat);
    const seen = new Set();
    const unique = [];
    for (const onset of merged) {
      // A detail read returns only what falls inside its own window.
      if (onset.beat < windowStartBeat - EPSILON || onset.beat > windowEndBeat + EPSILON) continue;
      const key = onset.beat.toFixed(6);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(onset);
    }
    onsets = unique.slice(0, MAX_ONSETS_PER_LANE);
    if (unique.length > MAX_ONSETS_PER_LANE) {
      note(laneNotes, 'ONSETS_CAPPED', laneIndex, `${unique.length} onset estimates were found; only the first ${MAX_ONSETS_PER_LANE} are listed, in time order, so later ones are missing`);
    }
    note(laneNotes, 'ONSET_ESTIMATE', laneIndex, 'onset markers are an energy-rise estimate from decoded peaks, not onset detection; nothing is snapped to them');
  }

  notes.push(...laneNotes);
  return {
    index: laneIndex,
    role,
    track: {
      name: track.name ?? null,
      group: track.group ?? first?.asset?.source?.group ?? null,
      volumeDb: track.volumeDb ?? 0,
      mute: track.mute === true,
      solo: track.solo === true,
      audible: trackAudible(track, anySolo),
      automation: Array.isArray(track.gainPoints) && track.gainPoints.length > 0,
    },
    source,
    clips: laneClips.map((ctx) => ({
      clipId: ctx.clip.id,
      startBeat: r6(ctx.startBeat),
      endBeat: r6(ctx.endBeat),
      rateMode: ctx.clip.stretchMode,
      rate: r6(ctx.rate),
      // Provenance in ABSOLUTE file seconds (what the transcript speaks), not
      // the cut-relative index into this clip's decoded peaks.
      sourceStartSec: r6(ctx.fileSourceStartSec),
      sourceEndSec: r6(ctx.fileSourceEndSec),
      gainDb: ctx.clip.clipGainDb,
      fadeInBeats: r6(ctx.fadeInBeats),
      fadeOutBeats: r6(ctx.fadeOutBeats),
    })),
    peaks,
    cells: { stepBeats: r6(stepBeats), level, density, basis: BASIS },
    words,
    phrases,
    gaps,
    onsets,
  };
}

/**
 * Source mode: the recorded file, whole. No clips, no track gain, no fades.
 * The grid is the file's own bar when a measured native BPM is supplied, and a
 * 2-second grid otherwise (GRID_SECONDS) — the project tempo is only used to
 * label those seconds in beats, never as the file's tempo.
 */
function buildSource(state, opts, base) {
  const source = opts.source;
  if (!source || typeof source !== 'object' || !(num(source.durationSec) && source.durationSec > 0)) {
    throw new RangeError("mode 'source' needs opts.source.durationSec > 0");
  }
  const durationSec = source.durationSec;
  const nativeBpm = num(source.nativeBpm) && source.nativeBpm > 0 ? source.nativeBpm : null;
  // The Studio's own key: the audio reference the DAW caches decoded peaks
  // under. A caller that has no reference may still pass assetId / stemSetId;
  // that is a labelled fallback, not the cache the arrangement uses.
  const peaksKey = typeof source.bufferReference === 'string' && source.bufferReference
    ? source.bufferReference
    : (typeof source.assetId === 'string' && source.assetId
      ? source.assetId
      : (typeof source.stemSetId === 'string' && source.stemSetId ? source.stemSetId : null));
  const raw = peaksKey && typeof opts.peaksFor === 'function' ? opts.peaksFor(peaksKey) : null;
  const peaks = normalisePeaks(raw, durationSec);

  // One source-bar, source-beat or quarter of it when the file's tempo is
  // measured; otherwise 2 s, 1 s or 0.25 s, because bars need a tempo.
  const unitBeats = opts.resolution === 'quarter' ? 0.25 : opts.resolution === 'beat' ? 1 : base.beatsPerBar;
  const stepSec = nativeBpm != null
    ? (unitBeats * 60) / nativeBpm
    : (opts.resolution === 'quarter' ? 0.25 : opts.resolution === 'beat' ? 1 : SOURCE_GRID_SECONDS);
  const cells = Math.max(1, Math.ceil(durationSec / stepSec - EPSILON));
  const stepBeats = nativeBpm != null ? unitBeats : secondsToBeats(stepSec, base.bpm);
  const extentBeats = cells * stepBeats;

  const level = new Uint8Array(cells);
  const density = new Uint8Array(cells);
  const notes = [];
  if (!peaks) {
    level.fill(NO_CELL);
    density.fill(NO_CELL);
    note(notes, 'NO_PEAKS', 0, 'no decoded peaks for this file; "." cells mean "not measured", not silence');
  } else {
    for (let c = 0; c < cells; c += 1) {
      const startSec = c * stepSec;
      if (!(startSec < durationSec)) {
        level[c] = NO_CELL;
        density[c] = NO_CELL;
        continue;
      }
      // The whole cell is read once: the loudest bucket gives the level, and
      // the active fraction gives the density. A short sound inside a long
      // cell cannot vanish, because no point sample is taken.
      const stats = spanStats(peaks, startSec, startSec + stepSec);
      level[c] = levelDigit(stats.peak);
      density[c] = stats.buckets > 0 ? densityDigit(stats.active / stats.buckets) : NO_CELL;
    }
  }
  if (nativeBpm == null) {
    note(notes, 'GRID_SECONDS', 0, `no measured source tempo; cells are ${SOURCE_GRID_SECONDS} s of the file and beats are only a ${base.bpm} BPM labelling conversion`);
  }

  const lane = {
    index: 0,
    role: source.role ?? null,
    track: null,
    source: {
      stemSetId: source.stemSetId ?? null,
      trackId: source.trackId ?? source.assetId ?? null,
      title: source.title ?? null,
    },
    clips: [],
    peaks: peaks ? descriptorOf(peaks) : null,
    cells: { stepBeats: r6(stepBeats), level, density, basis: BASIS },
    words: [],
    phrases: [],
    gaps: [],
    onsets: null,
  };
  return matrixOf(base, 'source', {
    grid: nativeBpm != null ? 'source-bars' : 'seconds',
    resolution: opts.resolution ?? 'bar',
    gridBpm: nativeBpm,
    bars: r6(extentBeats / base.beatsPerBar),
    beats: extentBeats,
    peaks: peaks ? descriptorOf(peaks) : null,
  }, [lane], notes);
}

function matrixOf(base, mode, plan, lanes, notes) {
  const ordered = [...notes].sort((a, b) => (
    (a.lane ?? -1) - (b.lane ?? -1) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
  ));
  return {
    version: SCORE_VERSION,
    label: LABEL,
    mode,
    grid: plan.grid,
    resolution: plan.resolution,
    masterBpm: base.bpm,
    gridBpm: plan.gridBpm ?? null,
    beatsPerBar: base.beatsPerBar,
    sampleRate: base.sampleRate,
    bars: r6(plan.bars),
    beats: r6(plan.beats),
    basis: BASIS,
    peaks: plan.peaks ?? { source: 'none', bucketFrames: null, sampleRate: null, resolutionSec: null },
    lanes,
    notes: ordered,
  };
}

/**
 * Build the whole score matrix.
 *
 * @param {object} state ProjectState (read-only)
 * @param {object} opts
 *   peaksFor(reference) -> peaks | null decoded source peaks (never PCM); the
 *     arrangement calls it as `peaksFor(asset.bufferReference)`, the Studio's
 *     own cache key, never with the asset id.
 *   wordsFor(stemSetId) -> words[]      Lens words in absolute source seconds
 *   mode: 'source' | 'arrangement'
 *   resolution: 'bar' | 'beat' | 'quarter'
 *   lanes?: number[]                    default: every lane with a clip
 *   source?: {bufferReference?, stemSetId, role, title, durationSec, nativeBpm?, assetId?, trackId?}
 *     `nativeBpm` enables the file's own bar grid (otherwise 2 s cells);
 *     `bufferReference` is the key passed to peaksFor for the whole file,
 *     exactly as the arrangement uses it. `assetId` / `stemSetId` are a
 *     labelled fallback for callers without a reference.
 *   onsets?: boolean                    drum-lane onset estimates (default false)
 * @returns {object} ScoreMatrix
 */
export function buildScore(state, opts = {}) {
  const base = requireState(state);
  const mode = opts.mode ?? 'arrangement';
  if (!MODES.includes(mode)) throw new RangeError(`unknown score mode ${mode}`);
  const resolution = opts.resolution ?? 'bar';
  if (!RESOLUTIONS.includes(resolution)) throw new RangeError(`unknown score resolution ${resolution}`);
  if (mode === 'source') return buildSource(state, opts, base);

  let laneIndices = [...new Set(state.clips.map((c) => c.trackIndex))].sort((a, b) => a - b);
  if (Array.isArray(opts.lanes) && opts.lanes.length) {
    laneIndices = [...new Set(opts.lanes)].sort((a, b) => a - b);
    for (const i of laneIndices) {
      if (!Number.isInteger(i) || i < 0) throw new RangeError(`lane ${i} is not a lane index`);
    }
  }
  const maxEnd = state.clips.reduce((m, c) => Math.max(m, c.timelineStartBeat + c.durationBeats), 0);
  const stepBeats = resolution === 'bar' ? base.beatsPerBar : resolution === 'beat' ? 1 : 0.25;
  const cells = maxEnd > 0 ? Math.ceil(maxEnd / stepBeats - EPSILON) : 0;
  const extentBeats = cells * stepBeats;
  const anySolo = Array.isArray(state.tracks) && state.tracks.some((t) => t?.solo === true);

  const peaksByAsset = new Map();
  const peakFor = (asset) => {
    if (!peaksByAsset.has(asset.id)) {
      const raw = typeof opts.peaksFor === 'function' ? opts.peaksFor(asset.bufferReference) : null;
      peaksByAsset.set(asset.id, normalisePeaks(raw, asset.durationSec));
    }
    return peaksByAsset.get(asset.id);
  };
  const wordsByClip = new Map();
  if (typeof opts.wordsFor === 'function') {
    for (const entry of vocalMap(state, opts.wordsFor)) {
      if (entry.clipId) wordsByClip.set(entry.clipId, entry);
    }
  }

  const notes = [];
  const lanes = laneIndices.map((laneIndex) => {
    const laneClips = clipsOnTrack(state, laneIndex).map((clip) => {
      const asset = state.assets?.[clip.assetId];
      if (!asset) throw new RangeError(`clip ${clip.id} references unknown asset ${clip.assetId}`);
      const ctx = new LaneContext(clip, asset, base.bpm);
      ctx.peaks = peakFor(asset);
      return ctx;
    });
    return buildLane(state, laneIndex, laneClips, {
      ...base,
      resolution,
      stepBeats,
      cells,
      extentBeats,
      fromBeat: 0,
      anySolo,
      wordsByClip,
      notes,
      onsetsRequested: opts.onsets === true,
    });
  });

  for (const pair of findOverlaps(state)) {
    const laneIndex = pair[0].trackIndex;
    if (lanes.some((lane) => lane.index === laneIndex)
      && !notes.some((n) => n.code === 'OVERLAP_UPPER_BOUND' && n.lane === laneIndex)) {
      note(notes, 'OVERLAP_UPPER_BOUND', laneIndex, 'overlapping clips are summed as amplitudes here; for uncorrelated sources that is an upper bound, not the heard sum');
    }
  }

  return matrixOf(base, 'arrangement', {
    grid: 'project-bars',
    resolution,
    gridBpm: base.bpm,
    bars: extentBeats / base.beatsPerBar,
    beats: extentBeats,
    peaks: peaksSummary([...peaksByAsset.values()]),
  }, lanes, notes);
}

/**
 * One lane, one beat range, quarter-beat cells + onset estimates. The window is
 * snapped outward to the quarter-beat grid. In source mode the beat labels are
 * the same units as buildScore's source grid.
 *
 * Everything the read returns lies inside that window: words and phrases are
 * clipped to it (a word that straddles an edge is clipped, not dropped), and
 * gaps and onsets are filtered and clamped to `[start, start + windowBeats]`.
 */
export function scoreDetail(state, opts = {}, detail = {}) {
  const base = requireState(state);
  const mode = opts.mode ?? 'arrangement';
  if (!MODES.includes(mode)) throw new RangeError(`unknown score mode ${mode}`);
  const laneIndex = detail.laneIndex;
  const fromBeat = detail.fromBeat;
  const toBeat = detail.toBeat;
  if (!Number.isInteger(laneIndex) || laneIndex < 0) throw new RangeError('scoreDetail needs an integer laneIndex >= 0');
  if (!num(fromBeat) || !num(toBeat) || !(toBeat > fromBeat) || fromBeat < 0) {
    throw new RangeError('scoreDetail needs 0 <= fromBeat < toBeat');
  }
  const start = Math.floor(fromBeat * 4) / 4;
  const end = Math.ceil(toBeat * 4) / 4;
  const cells = Math.max(1, Math.round((end - start) * 4));
  const stepBeats = 0.25;
  const windowBeats = cells * stepBeats;

  if (mode === 'source') {
    const source = opts.source;
    if (!source || !(num(source.durationSec) && source.durationSec > 0)) {
      throw new RangeError("mode 'source' needs opts.source.durationSec > 0");
    }
    const nativeBpm = num(source.nativeBpm) && source.nativeBpm > 0 ? source.nativeBpm : null;
    const peaksKey = typeof source.bufferReference === 'string' && source.bufferReference
      ? source.bufferReference
      : (typeof source.assetId === 'string' && source.assetId
        ? source.assetId
        : (typeof source.stemSetId === 'string' && source.stemSetId ? source.stemSetId : null));
    const raw = peaksKey && typeof opts.peaksFor === 'function' ? opts.peaksFor(peaksKey) : null;
    const peaks = normalisePeaks(raw, source.durationSec);
    const labelSecPerBeat = nativeBpm != null ? 60 / nativeBpm : 60 / base.bpm;
    const stepSec = stepBeats * labelSecPerBeat;
    const level = new Uint8Array(cells);
    const density = new Uint8Array(cells);
    const notes = [];
    if (!peaks) {
      level.fill(NO_CELL);
      density.fill(NO_CELL);
      note(notes, 'NO_PEAKS', 0, 'no decoded peaks for this file; "." cells mean "not measured", not silence');
    } else {
      for (let c = 0; c < cells; c += 1) {
        const startSec = (start + c * stepBeats) * labelSecPerBeat;
        if (!(startSec < source.durationSec)) {
          level[c] = NO_CELL;
          density[c] = NO_CELL;
          continue;
        }
        // The whole quarter cell is read once, never eight point samples.
        const stats = spanStats(peaks, startSec, startSec + stepSec);
        level[c] = levelDigit(stats.peak);
        density[c] = stats.buckets > 0 ? densityDigit(stats.active / stats.buckets) : NO_CELL;
      }
    }
    if (nativeBpm == null) {
      note(notes, 'GRID_SECONDS', 0, 'no measured source tempo; the window is placed on the project beat grid and each cell is a quarter of a project beat');
    }
    const lane = {
      index: 0,
      role: source.role ?? null,
      track: null,
      source: {
        stemSetId: source.stemSetId ?? null,
        trackId: source.trackId ?? source.assetId ?? null,
        title: source.title ?? null,
      },
      clips: [],
      peaks: peaks ? descriptorOf(peaks) : null,
      cells: { stepBeats, level, density, basis: BASIS },
      words: [],
      phrases: [],
      gaps: [],
      onsets: null,
    };
    return matrixOf(base, 'source', {
      grid: nativeBpm != null ? 'source-bars' : 'seconds',
      resolution: 'quarter',
      gridBpm: nativeBpm,
      bars: r6(windowBeats / base.beatsPerBar),
      beats: windowBeats,
      peaks: peaks ? descriptorOf(peaks) : null,
    }, [lane], notes);
  }

  const anySolo = Array.isArray(state.tracks) && state.tracks.some((t) => t?.solo === true);
  const peaksByAsset = new Map();
  const peakFor = (asset) => {
    if (!peaksByAsset.has(asset.id)) {
      const raw = typeof opts.peaksFor === 'function' ? opts.peaksFor(asset.bufferReference) : null;
      peaksByAsset.set(asset.id, normalisePeaks(raw, asset.durationSec));
    }
    return peaksByAsset.get(asset.id);
  };
  const wordsByClip = new Map();
  if (typeof opts.wordsFor === 'function') {
    for (const entry of vocalMap(state, opts.wordsFor)) {
      if (entry.clipId) wordsByClip.set(entry.clipId, entry);
    }
  }
  const laneClips = clipsOnTrack(state, laneIndex).map((clip) => {
    const asset = state.assets?.[clip.assetId];
    if (!asset) throw new RangeError(`clip ${clip.id} references unknown asset ${clip.assetId}`);
    const ctx = new LaneContext(clip, asset, base.bpm);
    ctx.peaks = peakFor(asset);
    return ctx;
  });
  const notes = [];
  const lane = buildLane(state, laneIndex, laneClips, {
    ...base,
    resolution: 'quarter',
    stepBeats,
    cells,
    extentBeats: windowBeats,
    fromBeat: start,
    anySolo,
    wordsByClip,
    notes,
    onsetsRequested: true,
  });
  return matrixOf(base, 'arrangement', {
    grid: 'project-bars',
    resolution: 'quarter',
    gridBpm: base.bpm,
    bars: windowBeats / base.beatsPerBar,
    beats: windowBeats,
    peaks: peaksSummary([...peaksByAsset.values()]),
  }, [lane], notes);
}

/** Bytes of a payload as the Producer receives it (UTF-8, not code units). */
function payloadBytes(payload) {
  const json = JSON.stringify(payload);
  return typeof TextEncoder === 'function'
    ? new TextEncoder().encode(json).length
    : json.length * 2;
}

/**
 * Coarsen one per-bar digit row to `factor` bars per cell. A coarser cell keeps
 * the loudest (or densest) digit it covers; a cell made only of unmeasured bars
 * stays NO_CELL, so "." never claims silence that was not measured either.
 */
function coarsenDigits(values, factor) {
  if (!(factor > 1)) return values;
  const cells = Math.ceil(values.length / factor);
  const out = new Uint8Array(cells);
  for (let c = 0; c < cells; c += 1) {
    let best = -1;
    const end = Math.min(values.length, (c + 1) * factor);
    for (let i = c * factor; i < end; i += 1) {
      const v = values[i];
      if (v === NO_CELL) continue;
      if (v > best) best = v;
    }
    out[c] = best < 0 ? NO_CELL : best;
  }
  return out;
}

/**
 * The compact payload the Producer may receive.
 *
 * Word text is included ONLY with `includeWords: true`; the default is
 * words-free. No paths, hashes, bufferReference values, URLs, sample frames or
 * audio samples ever appear. Each lane carries the peak cell string `c` and the
 * activity cell string `density` (same length, same cells).
 *
 * The Producer must never lose the overview. Instead of refusing a dense song,
 * the payload is reduced along a labelled ladder until it fits `maxBytes`:
 *   1. `phrase-text`      drop the words, keep phrase timing;
 *   2. `phrases-per-bar`  merge each lane's phrase spans at bar resolution;
 *   3. `cells-2-bar`      two bars per level/density cell;
 *   4. `cells-4-bar`      four bars per cell (timing only).
 * `cellBars` says how many bars one cell string character covers, and `reduced`
 * lists the steps actually taken, in order. Only when four-bar cells with
 * timing only still exceed the budget does it refuse, never truncate:
 * `{error: 'TOO_LARGE', bytes}`, `{error: 'RESOLUTION_NOT_BAR', res}` or
 * `{error: 'GRID_NOT_BARS', grid}` — a seconds grid (source mode with no
 * measured tempo) has no bars to name, so it is refused rather than labelled.
 *
 * A lane that is not heard carries `m: 1`, beside its MUTED note, so "drums are
 * muted" can never be read as "drums were never placed".
 */
export function toProducerScore(matrix, { includeWords = false, maxBytes = 4096 } = {}) {
  if (!matrix || matrix.version !== SCORE_VERSION) {
    throw new RangeError('toProducerScore needs a score-matrix/v1 matrix');
  }
  if (matrix.grid === 'seconds') {
    // These cells are 2 s of the file (source mode with no measured tempo), not
    // bars; announcing each one as a bar with bpm null is a lie.
    return { error: 'GRID_NOT_BARS', grid: matrix.grid };
  }
  if (matrix.resolution !== 'bar') {
    return { error: 'RESOLUTION_NOT_BAR', res: matrix.resolution };
  }
  const bpb = matrix.beatsPerBar;
  const clampBar = (bar) => Math.min(matrix.bars, Math.max(0, bar));
  const fromBar = (beat) => clampBar(Math.floor(beat / bpb + 1e-9));
  const toBar = (beat) => clampBar(Math.ceil(beat / bpb - 1e-9));
  const laneBases = matrix.lanes.map((lane) => ({
    i: lane.index,
    r: lane.role,
    src: lane.track?.group ?? lane.source?.group ?? null,
    level: lane.cells.level,
    density: lane.cells.density,
    // Only a lane that has clips and is not heard is marked; an empty lane is
    // still just "." and source mode has no track at all.
    muted: lane.track?.audible === false && (lane.clips?.length ?? 0) > 0,
  }));

  // A gap is offered only when every bar in it is MEASURED free: density 0 as
  // well as level 0. A quiet but continuous bar is activity, not free space.
  const gaps = [];
  for (const lane of matrix.lanes) {
    const level = lane.cells.level;
    const density = lane.cells.density;
    for (const gap of lane.gaps) {
      // Only WHOLE free bars are offered as space. Rounding a gap outward would
      // claim a bar that already holds a phrase; rounding inward keeps the
      // payload honest at bar resolution (a sub-bar phrase leaves no free bar).
      const from = clampBar(Math.ceil(gap.startBeat / bpb - 1e-9));
      const to = Math.min(clampBar(Math.floor(gap.endBeat / bpb + 1e-9)), level.length);
      if (to <= from) continue;
      let measuredFree = true;
      for (let bar = from; bar < to; bar += 1) {
        if (level[bar] !== 0 || density[bar] !== 0) {
          measuredFree = false;
          break;
        }
      }
      if (!measuredFree) continue;
      const last = gaps[gaps.length - 1];
      if (last && last[0] === lane.index && from <= last[2]) last[2] = Math.max(last[2], to);
      else gaps.push([lane.index, from, to]);
    }
  }

  const phraseEntries = (words) => {
    const out = [];
    for (const lane of matrix.lanes) {
      for (const phrase of lane.phrases) {
        const entry = { l: lane.index, from: fromBar(phrase.startBeat), to: toBar(phrase.endBeat) };
        if (words) entry.t = phrase.text;
        out.push(entry);
      }
    }
    return out;
  };
  const mergedPhraseEntries = () => {
    const out = [];
    for (const lane of matrix.lanes) {
      const spans = [];
      for (const phrase of lane.phrases) {
        const from = fromBar(phrase.startBeat);
        const to = Math.max(from + 1, toBar(phrase.endBeat));
        const last = spans[spans.length - 1];
        if (last && from <= last[1]) last[1] = Math.max(last[1], to);
        else spans.push([from, to]);
      }
      for (const [from, to] of spans) out.push({ l: lane.index, from, to });
    }
    return out;
  };
  const codeFor = (n) => (n.lane == null ? n.code : `${n.code}@lane${n.lane}`);
  const notes = [...new Set(matrix.notes.map(codeFor))];

  const build = (cellBars, phrases, reduced) => ({
    v: 'sm1',
    mode: matrix.mode,
    bpm: matrix.gridBpm,
    bpb,
    bars: matrix.bars,
    res: matrix.resolution,
    cellBars,
    basis: matrix.basis,
    lanes: laneBases.map((lane) => ({
      i: lane.i,
      r: lane.r,
      src: lane.src,
      ...(lane.muted ? { m: 1 } : {}),
      c: cellString(coarsenDigits(lane.level, cellBars)),
      density: cellString(coarsenDigits(lane.density, cellBars)),
    })),
    phrases,
    gaps,
    notes,
    reduced: [...reduced],
  });

  const hasText = () => matrix.lanes.some((lane) => lane.phrases.some((p) => typeof p.text === 'string' && p.text));
  const reduced = [];
  let phrases = phraseEntries(includeWords);
  let payload = build(1, phrases, reduced);
  if (payloadBytes(payload) <= maxBytes) return payload;

  if (includeWords && hasText()) {
    reduced.push('phrase-text');
    phrases = phraseEntries(false);
    payload = build(1, phrases, reduced);
    if (payloadBytes(payload) <= maxBytes) return payload;
  }

  const merged = mergedPhraseEntries();
  if (merged.length < phrases.length) {
    reduced.push('phrases-per-bar');
    phrases = merged;
    payload = build(1, phrases, reduced);
    if (payloadBytes(payload) <= maxBytes) return payload;
  }

  const bars0 = laneBases[0]?.level.length ?? 0;
  for (const factor of [2, 4]) {
    if (!(Math.ceil(bars0 / factor) < bars0)) continue; // coarsening would not shorten this song
    reduced.push(`cells-${factor}-bar`);
    payload = build(factor, phrases, reduced);
    if (payloadBytes(payload) <= maxBytes) return payload;
  }

  return { error: 'TOO_LARGE', bytes: payloadBytes(payload) };
}
