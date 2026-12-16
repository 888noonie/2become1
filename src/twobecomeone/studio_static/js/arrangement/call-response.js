// js/arrangement/call-response.js — Call & Response v1 (call-response/v1).
//
// OPERATION THE LIVING SCORE, step 3. ONE pure module: given a ProjectState and
// the same synchronous lookups the canvas already uses, it finds a silent
// opening after one singer's phrase and proposes ONE clip of a second singer's
// whole phrase inside it. It reads and returns data. It never edits, plays,
// renders or fetches, and it may honestly decline.
//
// Purity (normative): no DOM, no AudioContext, no OfflineAudioContext, no audio
// graph, no render, no network, no model, no PCM, no ProjectState mutation.
// Inputs are the ProjectState plus the caller's synchronous
// `peaksFor(asset.bufferReference)` and `wordsFor(stemSetId)` lookups (words in
// ABSOLUTE stem seconds). The same inputs produce identical JSON, ids included.
//
// ONE READING OF ACTIVITY. Space, phrase edges and instrument activity all come
// from buildScore (arrangement mode, beat resolution) and explainOpening. There
// is no second peak reading here: the beat matrix supplies the per-cell
// "measured free" check AND the facts and sentence Call & Response shows.
//
// Honesty (normative):
//   * A beat cell with no clip over it is not sounding, and is never called
//     unmeasured. A COVERED cell that is "." (NO_CELL) is NOT measured, and never
//     free space. A muted lane is not measured either. Both reject an opening as
//     `unmeasured`. Openings are found at beat resolution, so a 2-4 beat pocket
//     inside one bar is a real opening.
//   * A phrase is used whole: first word minus a pre-roll to last word plus a
//     tail, clamped to the decoded asset (for a section asset, the section).
//     It is never cut and never stitched.
//   * The answer plays at its own speed unless the answer's existing clip is
//     already beat-synced AND its asset has a measured tempo. No pitch shift.
//   * `score` ranks proposals; it is never shown as a quality claim. The
//     sentence is built from explainOpening's facts and the fit numbers only.
//   * Nothing is applied here. The proposal is one `loadStemToTrack` plus its
//     fades, dry-run and applied by the caller as one idea.

import { EPSILON, beatsToSourceSeconds, clampMicroFades, compareClips, secPerBeat, sourceAdvanceRate } from './time-math.js';
import { PHRASE_GAP_BEATS } from './vocal-map.js';
import { buildScore } from './score-matrix.js';
import { explainOpening } from './score-reasons.js';

export const CALL_RESPONSE_VERSION = 'call-response/v1';

// --- Musical thresholds (every one of them is named here and nowhere else) ---

/** The answer starts at least this many beats after the call phrase ends. */
export const BREATH_MIN_BEATS = 0.5;
/** ...and its start is snapped up to this grid (a half beat). */
export const BREATH_SNAP_BEATS = 0.5;
/** The answer must end at least this many beats before the opening ends. */
export const TAIL_MIN_BEATS = 0.25;
/** A shorter opening than this (beats) is refused. A 2-4 beat pocket inside a
 * bar is a real call-and-response opening, so a whole free bar is not required. */
export const MIN_OPENING_BEATS = 2;
/** Preferred answer/opening ratio band; ranking only, never a rule. */
export const FIT_BAND_LOW = 0.35;
export const FIT_BAND_HIGH = 0.95;
/** Hard ratio limits; outside these the answer is too short / too long. A short
 * answer in a long space is allowed: it starts right after the breath and
 * leaves its silence after it. */
export const FIT_HARD_LOW = 0.25;
export const FIT_HARD_HIGH = 1;
/** Mean word confidence below this rejects an answer phrase. */
export const MIN_WORD_CONFIDENCE = 0.6;
/** A one-word phrase shorter than this (seconds of word time) is a fragment. */
export const FRAGMENT_MAX_SECONDS = 0.4;
/** Pre-roll before the first word and tail after the last (seconds). */
export const PAD_BEFORE_SEC = 0.08;
export const PAD_AFTER_SEC = 0.15;
/** Fade-in in beats, but never shorter than FADE_IN_MIN_SECONDS (10 ms). */
export const FADE_IN_BEATS = 0.05;
export const FADE_IN_MIN_SECONDS = 0.01;
export const FADE_OUT_BEATS = 0.25;
/** A phrase the answer voice already sings this close (bars) is penalised. */
export const REUSE_WINDOW_BARS = 4;
/** Ranking weights and penalties. The score only orders proposals. */
export const SCORE_W_FIT = 0.6;
export const SCORE_W_ALIGN = 0.4;
export const REUSE_PENALTY = 0.15;
export const FULL_BREAK_PENALTY = 0.1;
/** Below this best score the Producer declines rather than force an answer. */
export const MIN_SCORE = 0.45;
/** Default proposal cap. */
export const MAX_PROPOSALS = 5;

/**
 * Every reason the engine can put in `considered.rejected`.
 *
 * `opening_too_short` (rule 3: the SPACE was too short) and `too_short` (rule 5:
 * the ANSWER was too short) are different failures of different things, so they
 * are different codes and are said in different sentences.
 */
export const REJECTION_CODES = Object.freeze([
  'too_long', 'too_short', 'opening_too_short', 'low_confidence', 'fragment',
  'unmeasured', 'active', 'kept_clip', 'occupied', 'score',
]);

const r6 = (v) => Math.round(v * 1e6) / 1e6;
/**
 * Round DOWN to 6 dp: a placement never claims more time than the source has.
 * The 1e-12 is float slack for values that are already on the grid.
 */
const floor6 = (v) => Math.floor(v * 1e6 + 1e-6) / 1e6;
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const fmt = (v) => String(Math.round(v * 100) / 100);

function requireState(state) {
  if (!state || typeof state !== 'object' || !state.transport) {
    throw new RangeError('findCallResponse needs a ProjectState');
  }
  const bpm = state.transport.masterBpm;
  if (!num(bpm) || bpm <= 0) throw new RangeError('ProjectState.transport.masterBpm must be > 0');
  const ts = state.transport.timeSignature;
  if (!Array.isArray(ts) || !(ts[0] > 0)) throw new RangeError('ProjectState.transport.timeSignature is invalid');
  if (!Array.isArray(state.clips)) throw new RangeError('ProjectState.clips must be an array');
  return { bpm, beatsPerBar: ts[0] };
}

/**
 * Group Lens words into phrases with the matrix rule: a gap shorter than
 * PHRASE_GAP_BEATS at the project tempo continues the phrase. Words are in
 * ABSOLUTE stem seconds ({w, start, end, p}); the result is in the same seconds,
 * so it can be converted to beats only at the tempo the answer will play at.
 *
 * @param {Array<{w: string, start: number, end: number, p?: number}>} words
 * @param {{bpm: number}} opts project tempo
 * @returns {Array<{startSec, endSec, text, meanConfidence, words}>}
 */
export function answerPhrases(words, { bpm } = {}) {
  if (!num(bpm) || bpm <= 0) throw new RangeError('answerPhrases needs a bpm > 0');
  if (!Array.isArray(words)) return [];
  const clean = [];
  for (const word of words) {
    if (!word || !num(word.start) || !num(word.end) || !(word.end > word.start)) continue;
    clean.push({
      w: String(word.w ?? ''), start: word.start, end: word.end, p: num(word.p) ? word.p : null,
    });
  }
  clean.sort((a, b) => a.start - b.start);
  const gapSec = PHRASE_GAP_BEATS * secPerBeat(bpm);
  const groups = [];
  for (const word of clean) {
    const last = groups[groups.length - 1];
    if (last && word.start - last.endSec < gapSec) {
      last.words.push(word);
      last.endSec = Math.max(last.endSec, word.end);
    } else {
      groups.push({ startSec: word.start, endSec: word.end, words: [word] });
    }
  }
  return groups.map((group) => {
    const ps = group.words.map((x) => x.p).filter(num);
    return {
      startSec: r6(group.startSec),
      endSec: r6(group.endSec),
      text: group.words.map((x) => x.w).join(' ').trim(),
      meanConfidence: ps.length ? r6(ps.reduce((a, b) => a + b, 0) / ps.length) : null,
      words: group.words.map((x) => ({ ...x })),
    };
  });
}

/** FNV-1a over a canonical string: stable across runs, processes and machines. */
function hashText(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const sectionStartOf = (asset) => (num(asset?.source?.section?.startSec) ? asset.source.section.startSec : 0);

function rateOf(clip, asset, bpm) {
  try {
    const rate = sourceAdvanceRate(clip, asset, bpm);
    return num(rate) && rate > 0 ? rate : null;
  } catch {
    return null;
  }
}

/** Every clip on a lane, in the engine's deterministic order. */
function clipsByLaneOf(state) {
  const byLane = new Map();
  for (const clip of state.clips) {
    if (!byLane.has(clip.trackIndex)) byLane.set(clip.trackIndex, []);
    byLane.get(clip.trackIndex).push(clip);
  }
  for (const list of byLane.values()) list.sort(compareClips);
  return byLane;
}

function laneLabel(lane) {
  return lane?.track?.group ?? lane?.source?.title ?? (lane ? `lane ${lane.index + 1}` : 'that voice');
}

/** "a half-beat", "a one-beat", "a 0.75-beat" — from the measured breath only. */
function breathWords(beats) {
  if (Math.abs(beats - 0.5) < 1e-9) return 'a half-beat';
  if (Math.abs(beats - 1) < 1e-9) return 'a one-beat';
  return `a ${fmt(beats)}-beat`;
}

/**
 * The space the answer leaves after it. An answer always starts right after the
 * breath, so a short answer in a long hole leaves its silence AFTER it and the
 * sentence says so plainly ("then 4 beats of space before A returns").
 */
function tailSentence(tailBeats, bound, labelFor, callLane) {
  const beats = Math.abs(tailBeats - 1) < 1e-9 ? '1 beat' : `${fmt(tailBeats)} beats`;
  if (!bound || bound.kind === 'song') return `then ${beats} of space to the end of the song`;
  if (bound.kind === 'clip') return `then ${beats} of space before ${labelFor(bound.lane)}'s clip ends`;
  return `then ${beats} of space before ${labelFor(bound.lane)} ${bound.lane === callLane ? 'returns' : 'comes in'}`;
}

/** How close the ratio sits to the preferred band, 0.4..1 (1 inside the band). */
function fitQuality(ratio) {
  if (ratio >= FIT_BAND_LOW && ratio <= FIT_BAND_HIGH) return 1;
  if (ratio < FIT_BAND_LOW) {
    return Math.max(0, 1 - ((FIT_BAND_LOW - ratio) / (FIT_BAND_LOW - FIT_HARD_LOW)) * 0.6);
  }
  return Math.max(0, 1 - ((ratio - FIT_BAND_HIGH) / (FIT_HARD_HIGH - FIT_BAND_HIGH)) * 0.6);
}

/**
 * Phrase alignment: a start on a bar beats one on a beat, which beats one on a
 * half beat; a minimal breath beats a longer one. Ranking only.
 */
function alignmentQuality(startBeat, breathBeats, beatsPerBar) {
  const onBar = Math.abs(startBeat / beatsPerBar - Math.round(startBeat / beatsPerBar)) < 1e-9;
  const onBeat = Math.abs(startBeat - Math.round(startBeat)) < 1e-9;
  const onHalf = Math.abs(startBeat * 2 - Math.round(startBeat * 2)) < 1e-9;
  const grid = onBar ? 1 : onBeat ? 0.75 : onHalf ? 0.5 : 0.25;
  const breath = Math.abs(breathBeats - BREATH_MIN_BEATS) < 1e-9 ? 1 : 0.6;
  return (grid + breath) / 2;
}

/**
 * The smallest breath >= BREATH_MIN_BEATS that puts the answer start on the
 * half-beat grid ("snapped up to the next half beat").
 */
function breathFor(callEndBeat) {
  const raw = callEndBeat + BREATH_MIN_BEATS;
  const snapped = Math.ceil(raw / BREATH_SNAP_BEATS - 1e-9) * BREATH_SNAP_BEATS;
  return r6(Math.max(BREATH_MIN_BEATS, snapped - callEndBeat));
}

function decline(code, reason, considered, sources = null) {
  return {
    version: CALL_RESPONSE_VERSION,
    call: sources?.call ?? null,
    answer: sources?.answer ?? null,
    proposals: [],
    declined: { code, reason, considered: countsOf(considered) },
  };
}

function countsOf(considered) {
  const rejected = {};
  const source = considered?.rejected ?? {};
  for (const key of Object.keys(source).sort()) {
    if (source[key] > 0) rejected[key] = source[key];
  }
  return {
    openings: considered?.openings ?? 0,
    candidates: considered?.candidates ?? 0,
    rejected,
  };
}

/**
 * Rule 3's failures belong to the OPENING (the space itself); rule 5's and
 * placement's belong to the ANSWER voice's phrases. They are counted and said
 * apart, so a short opening can never be reported as "B's phrases were shorter
 * than the space allowed".
 */
const OPENING_CLAUSES = {
  opening_too_short: {
    one: `was shorter than ${fmt(MIN_OPENING_BEATS)} beats`,
    many: `were shorter than ${fmt(MIN_OPENING_BEATS)} beats`,
  },
  unmeasured: {
    one: 'fell where a lane was not measured',
    many: 'fell where a lane was not measured',
  },
  active: {
    one: 'fell where another voice was still sounding',
    many: 'fell where another voice was still sounding',
  },
};

const ANSWER_CLAUSES = {
  too_short: (n) => `were shorter than the space allowed (${n})`,
  too_long: (n) => `were longer than the space (${n})`,
  low_confidence: (n) => `were low-confidence in the transcript (${n})`,
  fragment: (n) => `were fragments (${n})`,
  kept_clip: (n) => `would have landed on a Producer clip you kept (${n})`,
  occupied: (n) => `would have landed on a clip you placed (${n})`,
  score: (n) => `did not fit convincingly (${n})`,
};

function clauseList(clauses) {
  if (clauses.length === 1) return clauses[0];
  return `${clauses.slice(0, -1).join(', ')}, or ${clauses[clauses.length - 1]}`;
}

/** A plain reason, built from the counts only. No musical claim is invented. */
function declineReason({ callLabel, answerLabel, considered }) {
  const openings = considered.openings;
  const plural = openings === 1 ? 'opening' : 'openings';
  const head = `I found ${openings} ${plural} after ${callLabel}'s phrases`;
  const halves = [];

  let openingFails = 0;
  for (const code of Object.keys(OPENING_CLAUSES)) openingFails += considered.rejected?.[code] ?? 0;
  if (openingFails > 0) {
    const one = openings === 1 || openingFails === 1;
    const subject = openings === 1 ? 'it' : `${openingFails} of them`;
    const clauses = Object.keys(OPENING_CLAUSES)
      .filter((code) => (considered.rejected?.[code] ?? 0) > 0)
      .map((code) => OPENING_CLAUSES[code][one ? 'one' : 'many']);
    halves.push(`${subject} ${clauseList(clauses)}`);
  }

  const answerClauses = [];
  for (const code of Object.keys(ANSWER_CLAUSES)) {
    const n = considered.rejected?.[code] ?? 0;
    if (n > 0) answerClauses.push(ANSWER_CLAUSES[code](n));
  }
  if (answerClauses.length) halves.push(`${answerLabel}'s phrases ${clauseList(answerClauses)}`);

  if (halves.length) {
    return `${head}, and ${halves.join('; ')}. I'd rather not force one in.`;
  }
  if (considered.candidates === 0) {
    return `${head}, but ${answerLabel} has no whole phrase inside what is placed on its lane. I'd rather not force one in.`;
  }
  return `${head}, but nothing passed every rule. I'd rather not force one in.`;
}

/**
 * Find a Call & Response proposal (or decline honestly).
 *
 * @param {object} state ProjectState (read-only)
 * @param {object} opts
 *   peaksFor(reference) -> decoded peaks | null (the canvas's own cache key)
 *   wordsFor(stemSetId) -> Lens words in absolute stem seconds
 *   call?: number    explicit call lane index (a vocal lane)
 *   answer?: number  explicit answer lane index (a vocal lane of another source)
 *   keptClipIds?: string[]  Producer clips the musician kept
 *   max?: number     at most this many proposals (best first)
 * @returns {object} call-response/v1 result
 */
export function findCallResponse(state, opts = {}) {
  const { bpm, beatsPerBar } = requireState(state);
  const {
    peaksFor, wordsFor, call: callSelector = null, answer: answerSelector = null,
    keptClipIds = [], max = MAX_PROPOSALS,
  } = opts ?? {};
  const kept = new Set(Array.isArray(keptClipIds) ? keptClipIds : []);
  const limit = Number.isInteger(max) && max > 0 ? max : MAX_PROPOSALS;

  const byLane = clipsByLaneOf(state);
  const setOfClip = new Map();
  for (const clip of state.clips) {
    setOfClip.set(clip.id, state.assets?.[clip.assetId]?.source?.stemSetId ?? null);
  }
  const isVocalClip = (clip) => state.assets?.[clip.assetId]?.source?.role === 'vocals';

  // --- distinct vocal sources (a source is a stem set, never a lane) --------
  const sources = new Map();
  for (const [lane, clips] of byLane) {
    const vocal = clips.filter(isVocalClip);
    if (!vocal.length) continue;
    const setId = setOfClip.get(vocal[0].id);
    if (setId == null) continue;
    if (!sources.has(setId)) {
      sources.set(setId, {
        setId,
        title: state.assets?.[vocal[0].assetId]?.source?.title ?? null,
        lanes: new Map(),
      });
    }
    sources.get(setId).lanes.set(lane, vocal);
  }
  const sourceOfLane = new Map();
  for (const source of sources.values()) {
    for (const lane of source.lanes.keys()) sourceOfLane.set(lane, source);
  }
  if (sources.size < 2) {
    return decline('ONE_VOICE',
      'A Call & Response needs two distinct vocal sources in the arrangement, and this one has fewer than two. I would not answer the same voice.',
      { openings: 0, candidates: 0, rejected: {} });
  }

  // --- the one reading of activity -----------------------------------------
  // Beat resolution serves BOTH jobs: the cell-by-cell "measured free" check
  // and the facts/sentence from explainOpening's beat mode. A 2-4 beat pocket
  // inside a bar is a real opening, so no whole-bar reading is needed.
  const matrix = buildScore(state, { mode: 'arrangement', resolution: 'beat', peaksFor, wordsFor });

  // phrases per (source, lane), from the matrix's own phrase list
  const phraseCount = new Map();
  for (const lane of matrix.lanes) {
    for (const phrase of lane.phrases) {
      const setId = setOfClip.get(phrase.clipId);
      if (setId == null) continue;
      const key = `${setId}|${lane.index}`;
      phraseCount.set(key, (phraseCount.get(key) ?? 0) + 1);
    }
  }
  const countOf = (setId, lane) => phraseCount.get(`${setId}|${lane}`) ?? 0;
  const lanePhrasesOf = (setId, lane) => {
    const entry = matrix.lanes.find((l) => l.index === lane);
    if (!entry) return [];
    return entry.phrases
      .filter((p) => setOfClip.get(p.clipId) === setId)
      .sort((a, b) => (a.startBeat - b.startBeat) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  };

  const resolveLane = (selector, which) => {
    if (!Number.isInteger(selector) || selector < 0) {
      throw new RangeError(`${which} must be a vocal lane index`);
    }
    const source = sourceOfLane.get(selector);
    if (!source) throw new RangeError(`${which} lane ${selector} holds no vocal clips`);
    return source;
  };

  const wordsOf = (setId) => {
    const raw = typeof wordsFor === 'function' ? wordsFor(setId) : null;
    return Array.isArray(raw) ? raw : [];
  };

  // --- the call -------------------------------------------------------------
  let callSource;
  if (callSelector != null) {
    callSource = resolveLane(callSelector, 'call');
  } else {
    let best = null;
    for (const source of sources.values()) {
      let n = 0;
      for (const lane of source.lanes.keys()) n += countOf(source.setId, lane);
      if (!best || n > best.n || (n === best.n && source.setId < best.source.setId)) {
        best = { n, source };
      }
    }
    callSource = best.source;
  }
  const callLane = [...callSource.lanes.keys()].sort((a, b) => (
    countOf(callSource.setId, b) - countOf(callSource.setId, a) || a - b
  ))[0];
  const callPhrases = lanePhrasesOf(callSource.setId, callLane);

  // --- the answer source ----------------------------------------------------
  const otherSources = [...sources.values()]
    .filter((s) => s.setId !== callSource.setId)
    .sort((a, b) => (a.setId < b.setId ? -1 : 1));

  // Answer phrases are whole phrases of the source, grouped by the matrix rule.
  const phrasesBySource = new Map();
  for (const source of otherSources) {
    phrasesBySource.set(source.setId, answerPhrases(wordsOf(source.setId), { bpm }));
  }

  /**
   * The clip of `setId` on `lane` whose source window holds the phrase, or null.
   * Only material that is actually placed on the lane can be re-placed from.
   */
  const clipHolding = (setId, lane, phrase) => {
    const mid = (phrase.startSec + phrase.endSec) / 2;
    for (const clip of byLane.get(lane) ?? []) {
      if (setOfClip.get(clip.id) !== setId) continue;
      const asset = state.assets?.[clip.assetId];
      if (!asset) continue;
      const rate = rateOf(clip, asset, bpm);
      if (rate == null) continue;
      const from = sectionStartOf(asset) + clip.sourceOffsetSec;
      const to = from + beatsToSourceSeconds(clip.durationBeats, clip, asset, bpm);
      if (mid >= from - EPSILON && mid <= to + EPSILON) return { clip, asset };
    }
    return null;
  };

  const usableOn = (setId, lane) => phrasesBySource.get(setId)
    .filter((phrase) => {
      if (!clipHolding(setId, lane, phrase)) return false;
      if (phrase.meanConfidence != null && phrase.meanConfidence < MIN_WORD_CONFIDENCE) return false;
      if (phrase.words.length === 1 && phrase.endSec - phrase.startSec < FRAGMENT_MAX_SECONDS) return false;
      return true;
    }).length;

  let answerSource;
  let answerLane;
  if (answerSelector != null) {
    answerSource = resolveLane(answerSelector, 'answer');
    if (answerSource.setId === callSource.setId) {
      return decline('ONE_VOICE',
        `The call and the answer are both ${laneLabel(matrix.lanes.find((l) => l.index === callLane))}. Two distinct vocal sources are needed.`,
        { openings: 0, candidates: 0, rejected: {} });
    }
    answerLane = answerSelector;
  } else {
    let best = null;
    for (const source of otherSources) {
      let n = 0;
      for (const lane of source.lanes.keys()) n = Math.max(n, usableOn(source.setId, lane));
      if (!best || n > best.n || (n === best.n && source.setId < best.source.setId)) {
        best = { n, source };
      }
    }
    answerSource = best.source;
    answerLane = [...answerSource.lanes.keys()].sort((a, b) => (
      usableOn(answerSource.setId, b) - usableOn(answerSource.setId, a) || a - b
    ))[0];
  }

  // --- NO_TRANSCRIPT: phrase edges are unknown, and we never guess them -----
  const callLaneEntry = matrix.lanes.find((l) => l.index === callLane);
  const callLabel = laneLabel(callLaneEntry);
  const answerLaneEntry = matrix.lanes.find((l) => l.index === answerLane);
  const answerLabel = laneLabel(answerLaneEntry);
  const answerPhrasesOfSource = phrasesBySource.get(answerSource.setId) ?? [];
  const chosen = {
    call: { lane: callLane, stemSetId: callSource.setId, title: callLaneEntry?.source?.title ?? callSource.title ?? null },
    answer: { lane: answerLane, stemSetId: answerSource.setId, title: answerLaneEntry?.source?.title ?? answerSource.title ?? null },
  };
  if (!callPhrases.length || !answerPhrasesOfSource.length) {
    const silent = !callPhrases.length ? callLabel : answerLabel;
    return decline('NO_TRANSCRIPT',
      `${silent} has no Lens words, so phrase edges are not known; I will not guess them from loudness.`,
      { openings: 0, candidates: 0, rejected: {} }, chosen);
  }

  // --- openings -------------------------------------------------------------
  const songEnd = state.clips.reduce((m, c) => Math.max(m, c.timelineStartBeat + c.durationBeats), 0);
  const vocalLaneEntries = matrix.lanes.filter((l) => l.role === 'vocals' || (l.phrases?.length ?? 0) > 0);
  // Every vocal phrase start, with the lane that sings it, so an opening can say
  // what ends it ("before A returns") without guessing.
  const phraseStarts = [];
  for (const lane of vocalLaneEntries) {
    for (const phrase of lane.phrases) phraseStarts.push({ beat: phrase.startBeat, lane: lane.index });
  }
  phraseStarts.sort((a, b) => (a.beat - b.beat) || (a.lane - b.lane));

  const rejected = {};
  const reject = (code) => { rejected[code] = (rejected[code] ?? 0) + 1; };
  const considered = { openings: 0, candidates: 0, rejected };
  const callClips = byLane.get(callLane) ?? [];
  const labelFor = (idx) => laneLabel(matrix.lanes.find((l) => l.index === idx));

  /**
   * Why an opening fails rule 3, from explainOpening's facts only. A muted or
   * unmeasured lane, instrument lanes included, is never space (`unmeasured`);
   * a sounding vocal lane is `active`. Instrument lanes are allowed to sound —
   * that is a ranking penalty, not a refusal.
   */
  const notMeasuredNote = (facts, code) => (facts.notes ?? []).some((n) => n.code === code && n.lane === facts.lane);
  const openingFailure = (facts) => {
    if (!facts.measuredFree) {
      const unmeasured = notMeasuredNote(facts, 'MUTED') || notMeasuredNote(facts, 'NO_PEAKS');
      return unmeasured ? 'unmeasured' : 'active';
    }
    if (facts.vocalLanesUnmeasured) return 'unmeasured';
    if (!facts.vocalLanesFree) return 'active';
    // An instrument lane that is muted or has no reading in the window is not
    // measured either (rule 3: any NO_PEAKS cell in the window rejects it). The
    // sentence would say it "can't confirm this space"; it is never offered.
    if ((facts.notes ?? []).some((n) => n.code === 'MUTED' || n.code === 'NO_PEAKS')) return 'unmeasured';
    return null;
  };

  // --- one answer candidate -------------------------------------------------
  const evaluate = (opening, phrase) => {
    const held = clipHolding(answerSource.setId, answerLane, phrase);
    if (!held) return null; // not placed on the lane: not a candidate at all
    const { clip: bedClip, asset } = held;
    considered.candidates += 1;
    if (phrase.meanConfidence != null && phrase.meanConfidence < MIN_WORD_CONFIDENCE) {
      reject('low_confidence');
      return null;
    }
    if (phrase.words.length === 1 && phrase.endSec - phrase.startSec < FRAGMENT_MAX_SECONDS) {
      reject('fragment');
      return null;
    }
    const sectionStart = sectionStartOf(asset);
    const assetFrom = sectionStart;
    const assetTo = sectionStart + asset.durationSec;
    const sourceStartSec = r6(Math.max(assetFrom, phrase.startSec - PAD_BEFORE_SEC));
    const sourceEndSec = r6(Math.min(assetTo, phrase.endSec + PAD_AFTER_SEC));
    const sourceSpanSec = r6(sourceEndSec - sourceStartSec);
    if (!(sourceSpanSec > 0)) {
      reject('fragment');
      return null;
    }
    // The tempo it will play at: its own (rate 1) or fitted to the project.
    const stretch = asset.nativeBpm != null && bedClip.stretchMode === 'beat_sync' ? 'beat_sync' : 'natural';
    const playBpm = stretch === 'beat_sync' ? asset.nativeBpm : bpm;
    const answerBeats = floor6(r6(sourceSpanSec * (playBpm / 60)));
    const breath = breathFor(opening.startBeat);
    const startBeat = r6(opening.startBeat + breath);
    const endBeat = r6(startBeat + answerBeats);
    const openingBeats = r6(opening.endBeat - opening.startBeat);
    const ratio = r6(answerBeats / openingBeats);
    if (endBeat > opening.endBeat - TAIL_MIN_BEATS + EPSILON || ratio > FIT_HARD_HIGH) {
      reject('too_long');
      return null;
    }
    if (ratio < FIT_HARD_LOW) {
      reject('too_short');
      return null;
    }
    // Placement: one clip on the answer lane, never on a kept clip or a clip
    // the musician placed by hand (anything that is not this source's bed).
    for (const clip of byLane.get(answerLane) ?? []) {
      const intersects = clip.timelineStartBeat < endBeat - EPSILON
        && clip.timelineStartBeat + clip.durationBeats > startBeat + EPSILON;
      if (!intersects) continue;
      if (kept.has(clip.id)) { reject('kept_clip'); return null; }
      if (setOfClip.get(clip.id) !== answerSource.setId) { reject('occupied'); return null; }
    }
    const fullBreak = opening.facts.kind === 'full-break';
    const reuse = phraseReusedNear(opening, phrase);
    const score = r6(SCORE_W_FIT * fitQuality(ratio)
      + SCORE_W_ALIGN * alignmentQuality(startBeat, breath, beatsPerBar)
      - (reuse ? REUSE_PENALTY : 0)
      - (fullBreak ? FULL_BREAK_PENALTY : 0));
    if (score < MIN_SCORE) {
      reject('score');
      return null;
    }
    const fadeIn = Math.max(FADE_IN_BEATS, FADE_IN_MIN_SECONDS * (bpm / 60));
    const fades = clampMicroFades(fadeIn, FADE_OUT_BEATS, answerBeats);
    const tailBeats = r6(opening.endBeat - endBeat);
    const sourceOffsetSec = floor6(Math.max(0, sourceStartSec - sectionStart));
    const id = `cr-${hashText([
      opening.lane, r6(opening.startBeat), r6(opening.endBeat), answerSource.setId,
      sourceStartSec, sourceEndSec,
    ].join('|'))}`;
    const sentence = [
      opening.factsSentence,
      `Answer: ${answerLabel}'s "${phrase.text}" (${fmt(answerBeats)} beats) in the `
        + `${fmt(openingBeats)}-beat space after ${callLabel}'s "${opening.callPhrase.text}", `
        + `with ${breathWords(breath)} breath, ${tailSentence(tailBeats, opening.bound, labelFor, callLane)}.`,
      stretch === 'natural' ? 'It plays at its own speed (no stretch).' : '',
    ].filter(Boolean).join(' ');
    return {
      id,
      opening: {
        lane: opening.lane,
        startBeat: r6(opening.startBeat),
        endBeat: r6(opening.endBeat),
        fromBar: Math.floor(opening.startBeat / beatsPerBar),
        toBar: Math.ceil(opening.endBeat / beatsPerBar),
      },
      callPhrase: {
        lane: opening.lane,
        startBeat: r6(opening.callPhrase.startBeat),
        endBeat: r6(opening.callPhrase.endBeat),
        text: opening.callPhrase.text,
      },
      answerPhrase: {
        stemSetId: answerSource.setId,
        sourceStartSec,
        sourceEndSec: r6(sourceEndSec),
        text: phrase.text,
        meanConfidence: phrase.meanConfidence,
      },
      place: {
        trackIndex: answerLane,
        assetId: bedClip.assetId,
        timelineStartBeat: startBeat,
        durationBeats: answerBeats,
        sourceOffsetSec,
        fadeInBeats: r6(fades.fadeInBeats),
        fadeOutBeats: r6(fades.fadeOutBeats),
        stretch,
      },
      fit: {
        answerBeats, openingBeats, ratio, breathBeats: breath, tailBeats,
      },
      facts: opening.facts,
      sentence,
      score,
    };
  };

  /**
   * Did the answer voice already sing this phrase within REUSE_WINDOW_BARS of
   * the opening? Measured by source-span overlap against the placed phrases of
   * the answer source, at the same beat-to-source conversion vocalMap uses.
   */
  function phraseReusedNear(opening, phrase) {
    const window = REUSE_WINDOW_BARS * beatsPerBar;
    const span = phrase.endSec - phrase.startSec;
    if (!(span > 0)) return false;
    const entry = matrix.lanes.find((l) => l.index === answerLane);
    for (const clip of byLane.get(answerLane) ?? []) {
      if (setOfClip.get(clip.id) !== answerSource.setId) continue;
      const asset = state.assets?.[clip.assetId];
      if (!asset) continue;
      const rate = rateOf(clip, asset, bpm);
      if (rate == null) continue;
      const origin = sectionStartOf(asset) + clip.sourceOffsetSec;
      for (const placed of entry?.phrases ?? []) {
        if (placed.clipId !== clip.id) continue;
        if (Math.abs(placed.startBeat - opening.startBeat) >= window) continue;
        const from = origin + (placed.startBeat - clip.timelineStartBeat) * rate * secPerBeat(bpm);
        const to = from + (placed.endBeat - placed.startBeat) * rate * secPerBeat(bpm);
        const overlap = Math.min(to, phrase.endSec) - Math.max(from, phrase.startSec);
        if (overlap >= span * 0.5 - EPSILON) return true;
      }
    }
    return false;
  }

  // --- enumerate openings after the call's phrases --------------------------
  const proposals = [];
  for (const callPhrase of callPhrases) {
    considered.openings += 1;
    let callClipEnd = 0;
    for (const clip of callClips) {
      const clipEnd = clip.timelineStartBeat + clip.durationBeats;
      if (clip.timelineStartBeat < callPhrase.endBeat - EPSILON && clipEnd > callPhrase.startBeat + EPSILON) {
        callClipEnd = Math.max(callClipEnd, clipEnd);
      }
    }
    // The opening ends at the earliest of the next phrase on ANY vocal lane, the
    // end of the call lane's clips, or the song end. On a tie the phrase wins, so
    // the sentence names the singer who returns.
    let endBeat = songEnd;
    let bound = { kind: 'song', lane: null };
    const next = phraseStarts.find((p) => p.beat > callPhrase.endBeat + EPSILON);
    if (next && next.beat < endBeat - EPSILON) {
      endBeat = next.beat;
      bound = { kind: 'phrase', lane: next.lane };
    }
    if (callClipEnd > 0 && callClipEnd < endBeat - EPSILON) {
      endBeat = callClipEnd;
      bound = { kind: 'clip', lane: callLane };
    }
    const openingBeats = endBeat - callPhrase.endBeat;
    // Rule 3, clarified. An opening begins at the call phrase's last word end and
    // ends where the next singer begins, so the partial beat cells at its two
    // edges hold those phrases' own audio: the call's last word runs right up to
    // the phrase end, and the answering singer is already sounding in the cell it
    // starts in. Those edge cells belong to the bounding phrases, so the
    // measured-free reading covers ONLY the whole beat cells inside the opening:
    // ceil(start) to floor(end). With no whole cell there is nothing honest to
    // read, and an opening is never an unread space.
    const cellFrom = Math.ceil(callPhrase.endBeat - EPSILON);
    const cellTo = Math.floor(endBeat + EPSILON);
    if (!(cellTo > cellFrom)) { reject('opening_too_short'); continue; }
    if (!(openingBeats >= MIN_OPENING_BEATS - EPSILON)) { reject('opening_too_short'); continue; }
    // ONE reading, over that whole-cell window: facts, sentence and the
    // cell-by-cell free check all come from explainOpening's beat mode. The
    // proposal keeps the true transcript edges below, for placement and breath.
    const explained = explainOpening(matrix, { lane: callLane, fromBeat: cellFrom, toBeat: cellTo });
    const failure = openingFailure(explained.facts);
    if (failure) { reject(failure); continue; }
    const opening = {
      lane: callLane,
      startBeat: r6(callPhrase.endBeat),
      endBeat: r6(endBeat),
      facts: explained.facts,
      factsSentence: explained.sentence,
      callPhrase,
      bound,
    };
    for (const phrase of answerPhrasesOfSource) {
      const proposal = evaluate(opening, phrase);
      if (proposal) proposals.push(proposal);
    }
  }

  if (!proposals.length) {
    return decline('NO_CONVINCING_ANSWER',
      declineReason({ callLabel, answerLabel, considered }),
      considered, chosen);
  }

  proposals.sort((a, b) => (
    b.score - a.score
    || a.opening.startBeat - b.opening.startBeat
    || a.answerPhrase.sourceStartSec - b.answerPhrase.sourceStartSec
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  ));
  const seen = new Set();
  const best = [];
  for (const proposal of proposals) {
    if (seen.has(proposal.id)) continue;
    seen.add(proposal.id);
    best.push(proposal);
    if (best.length >= limit) break;
  }

  return {
    version: CALL_RESPONSE_VERSION,
    call: chosen.call,
    answer: chosen.answer,
    proposals: best,
    declined: null,
  };
}
