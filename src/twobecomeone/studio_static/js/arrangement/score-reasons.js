// js/arrangement/score-reasons.js — the Living Score, sent to the Producer and
// read back as reasons.
//
// OPERATION: 2E-1. Pure: no DOM, no network, no audio.
//
//   producerScoreFor(session, deps)  the ONE builder of the `score` field that
//                                    every Producer request carries.
//   scoreUsedLine(scoreUsed)         the musician's view of what the model was told.
//   explainOpening(matrix, window)   why an opening is an opening, as FACTS and a
//                                    sentence built from those facts only (never
//                                    from model text). Call & Response builds on it.
//
// Everything here is an estimate from peaks and project state, as the matrix
// says. A missing reading (NO_PEAKS) or a lane that is not heard (MUTED) is never
// called space.
import { buildScore, toProducerScore, NO_CELL, SCORE_VERSION } from './score-matrix.js';

const EPS = 1e-6;

/**
 * The compact score for a Producer request, or null when there is nothing honest
 * to send. Built at send time from the live project, never cached. It never
 * throws: a failure is logged and the message goes without a score. Words stay
 * out unless the owner's lyrics setting is not `off` (`includeWords: true`); the server still
 * strips them per model, this only avoids a needless reduction.
 *
 * @param {{state: object}} session
 * @param {{peaksFor?: Function, wordsFor?: Function, includeWords?: boolean, log?: Function}} deps
 *   the SAME peaksFor / wordsFor the canvas uses.
 */
export function producerScoreFor(session, { peaksFor, wordsFor, includeWords = false, log = (...a) => console.warn(...a) } = {}) {
  try {
    const state = session?.state;
    if (!state || !Array.isArray(state.clips) || state.clips.length === 0) return null;
    const matrix = buildScore(state, { mode: 'arrangement', resolution: 'bar', peaksFor, wordsFor });
    const payload = toProducerScore(matrix, { includeWords: includeWords === true, maxBytes: includeWords === true ? 8192 : 4096 });
    if (!payload || payload.error) return null;
    return payload;
  } catch (err) {
    try { log('Living Score was not sent to the Producer:', err); } catch { /* logging never breaks the chat */ }
    return null;
  }
}

const REDUCTION_WORDS = {
  'cells-2-bar': 'at 2-bar detail',
  'cells-4-bar': 'at 4-bar detail',
  'phrases-per-bar': 'with phrases merged per bar',
  'phrase-text': 'with lyrics omitted from the model score to fit the size limit',
};

/**
 * The musician's disclosure line, built ONLY from the server's `scoreUsed` (what
 * actually reached the model after sanitizing) and what this client sent.
 *
 * @param {object|null} scoreUsed the response's `scoreUsed`
 * @param {{score?: object|null, noClips?: boolean}|null} sent what was attached to the request
 *   (omit it to describe `scoreUsed` alone)
 * @param {{privacy?: object|null, model?: string}} [meta] the response's `privacy` and the model that answered
 */
export function scoreUsedLine(scoreUsed, sent = undefined, meta = undefined) {
  const used = scoreUsed && typeof scoreUsed === 'object' ? scoreUsed : null;
  if (sent !== undefined) {
    if (!sent || !sent.score) {
      return !used && sent?.noClips ? 'No Living Score yet (no clips).' : (used ? baseLine(used, null, meta) : '');
    }
    if (!used) return 'Living Score not used.';
  }
  return used ? baseLine(used, sent?.score ?? null, meta) : '';
}

const WORDS_PHRASE = {
  allowed: 'with lyrics',
  'setting-off': 'timing only',
  'cloud-not-allowed': 'timing only: lyrics stay with local models',
  'tool-route': 'timing only: the tool-using Producer never gets lyrics unless you allow cloud',
  'no-words': 'timing only (no lyrics included in the model score)',
};

function baseLine(used, sentScore, meta) {
  const bars = Number(used.bars);
  const count = Number.isFinite(bars) ? `${bars} bar${bars === 1 ? '' : 's'}, ` : '';
  const words = used.wordsReason === 'no-words' && Array.isArray(used.reduced) && used.reduced.includes('phrase-text')
    ? 'timing only'
    : WORDS_PHRASE[used.wordsReason] ?? (used.words === true ? 'with words' : 'timing only');
  const reduced = Array.isArray(used.reduced) && used.reduced.length
    ? `, ${used.reduced.map((r) => REDUCTION_WORDS[r] ?? r).join(', ')}`
    : '';
  const unmeasured = Array.isArray(sentScore?.notes) && sentScore.notes.some((n) => String(n).startsWith('NO_PEAKS'))
    ? '; some stems not measured'
    : '';
  const sentTo = meta?.privacy?.wordsSent === true
    ? ` Lyrics were sent to ${meta.model ? `the model ${meta.model}` : 'the model'}.`
    : '';
  return `Read the Living Score: ${count}${words}${reduced}${unmeasured}.${sentTo}`;
}

const roundTo = (n, places = 1) => Math.round(n * 10 ** places) / 10 ** places;

function barRange(from, to) {
  return to - from === 1 ? `Bar ${from + 1}` : `Bars ${from + 1}–${to}`;
}

function listBars(bars) {
  const nums = bars.map((b) => b + 1);
  if (nums.length === 1) return `bar ${nums[0]}`;
  return `bars ${nums.slice(0, -1).join(', ')} and ${nums.at(-1)}`;
}

function labelsOf(lanes) {
  const base = (lane) => {
    const role = lane.role ?? null;
    const group = lane.track?.group ?? null;
    if (role === 'vocals') return group ? `${group} vocals` : 'vocals';
    if (role) return role;
    return lane.track?.name ?? `lane ${lane.index}`;
  };
  const counts = new Map();
  for (const lane of lanes) counts.set(base(lane), (counts.get(base(lane)) ?? 0) + 1);
  const out = new Map();
  for (const lane of lanes) {
    const label = base(lane);
    const group = lane.track?.group ?? null;
    const dup = (counts.get(label) ?? 0) > 1 && group && !label.startsWith(`${group} `);
    out.set(lane.index, dup ? `${group} ${label}` : label);
  }
  return out;
}

function windowStats(cells, from, to) {
  const level = cells.level;
  const density = cells.density;
  let n = 0;
  let sumL = 0;
  let sumD = 0;
  let peakBar = null;
  let peakLevel = -1;
  const unmeasured = [];
  for (let bar = from; bar < to; bar += 1) {
    if (level[bar] === NO_CELL || density[bar] === NO_CELL) { unmeasured.push(bar); continue; }
    n += 1;
    sumL += level[bar];
    sumD += density[bar];
    if (level[bar] > peakLevel) { peakLevel = level[bar]; peakBar = bar; }
  }
  return {
    meanLevel: n ? roundTo(sumL / n) : null,
    meanDensity: n ? roundTo(sumD / n) : null,
    peakBar,
    unmeasured,
  };
}

// Only what level and density prove. No musical character is ever claimed.
function describeOther(o, label) {
  if (o.muted) return `${label} muted`;
  if (o.meanLevel === null) return `${label} not measured`;
  if (o.meanLevel === 0 && o.meanDensity === 0) return `${label} silent (measured)`;
  const lv = Math.round(o.meanLevel);
  const dn = Math.round(o.meanDensity);
  return `${label} ${o.meanDensity >= 6 ? 'busy' : 'sparse'} (level ${lv}, density ${dn})`;
}

/**
 * Why a window on one lane is an opening, from real phrase boundaries,
 * instrument activity and space.
 *
 * @param {object} matrix a buildScore matrix at bar resolution
 * @param {{lane: number, fromBar: number, toBar: number}} win 0-based bars, toBar exclusive
 *   (clamped to the song's length)
 * @returns {{facts: object, sentence: string}}
 */
export function explainOpening(matrix, { lane, fromBar, toBar } = {}) {
  if (!matrix || matrix.version !== SCORE_VERSION) throw new RangeError('explainOpening needs a score-matrix/v1 matrix');
  if (matrix.resolution !== 'bar') throw new RangeError('explainOpening needs a bar-resolution matrix');
  const target = matrix.lanes.find((l) => l.index === lane);
  if (!target) throw new RangeError(`lane ${lane} is not in the matrix`);
  if (!Number.isInteger(fromBar) || !Number.isInteger(toBar) || fromBar < 0 || toBar <= fromBar) {
    throw new RangeError('fromBar and toBar must be whole bars with fromBar < toBar');
  }
  const bpb = matrix.beatsPerBar;
  const songBars = target.cells.level.length;
  const to = Math.min(toBar, songBars);
  if (fromBar >= to) throw new RangeError('the window lies outside the song');
  const fromBeat = fromBar * bpb;
  const toBeat = to * bpb;

  const labels = labelsOf(matrix.lanes);
  const name = labels.get(target.index);

  // Phrase boundaries: bars are 1-based for people, but facts keep 0-based `bar`.
  const phrases = target.phrases ?? [];
  let before = null;
  for (const p of phrases) if (p.endBeat <= fromBeat + EPS && (!before || p.endBeat > before.endBeat)) before = p;
  let after = null;
  for (const p of phrases) if (p.startBeat >= toBeat - EPS && (!after || p.startBeat < after.startBeat)) after = p;
  const shape = (p, bar) => ({ endBeat: p.endBeat, startBeat: p.startBeat, bar, ...(typeof p.text === 'string' && p.text ? { text: p.text } : {}) });
  const phraseBefore = before ? shape(before, Math.max(0, Math.ceil(before.endBeat / bpb - EPS) - 1)) : null;
  const phraseAfter = after ? shape(after, Math.floor(after.startBeat / bpb + EPS)) : null;

  // The target lane over the window.
  const mine = windowStats(target.cells, fromBar, to);
  const mutedTarget = target.track?.audible === false && (target.clips?.length ?? 0) > 0;
  let activeBars = [];
  for (let bar = fromBar; bar < to; bar += 1) {
    const lv = target.cells.level[bar];
    const dn = target.cells.density[bar];
    if (lv !== NO_CELL && dn !== NO_CELL && (lv !== 0 || dn !== 0)) activeBars.push(bar);
  }
  const measuredFree = !mutedTarget && mine.unmeasured.length === 0 && activeBars.length === 0;

  const notes = [];
  if (mutedTarget) notes.push({ code: 'MUTED', lane: target.index });
  else if (mine.unmeasured.length) notes.push({ code: 'NO_PEAKS', lane: target.index, bars: mine.unmeasured });

  // Transcription is a third thing, apart from silence and from NO_PEAKS: a
  // vocal lane with no phrases was not transcribed; it is never "the singer is silent".
  const noTranscriptNote = (idx) => (matrix.notes ?? []).some((n) => n.code === 'NO_TRANSCRIPT' && n.lane === idx);
  const untranscribed = (l) => (l.role === 'vocals' || (l.phrases?.length ?? 0) > 0 || noTranscriptNote(l.index))
    && ((l.phrases?.length ?? 0) === 0 || noTranscriptNote(l.index));
  const transcript = { lane: target.index, available: !untranscribed(target) };
  if (!transcript.available) notes.push({ code: 'NO_TRANSCRIPT', lane: target.index });

  // Every other lane that has clips.
  const others = [];
  const onsetLanes = [];
  let othersUnmeasured = false;
  let vocalActive = false;
  let instrumentActive = false;
  for (const other of matrix.lanes) {
    if (other.index === target.index || (other.clips?.length ?? 0) === 0) continue;
    const st = windowStats(other.cells, fromBar, to);
    const muted = other.track?.audible === false;
    const free = !muted && st.unmeasured.length === 0 && st.meanLevel === 0 && st.meanDensity === 0;
    others.push({
      lane: other.index, role: other.role ?? null,
      meanLevel: st.meanLevel, meanDensity: st.meanDensity, peakBar: st.peakBar, muted,
    });
    if (muted) notes.push({ code: 'MUTED', lane: other.index });
    else if (st.unmeasured.length) { notes.push({ code: 'NO_PEAKS', lane: other.index, bars: st.unmeasured }); othersUnmeasured = true; }
    else if (!free) { if (other.role === 'vocals') vocalActive = true; else instrumentActive = true; }
    if (untranscribed(other)) notes.push({ code: 'NO_TRANSCRIPT', lane: other.index });
    if (Array.isArray(other.onsets)) onsetLanes.push(other);
  }
  let drums = null;
  if (onsetLanes.length) {
    drums = 0;
    for (const l of onsetLanes) for (const o of l.onsets) if (o.beat >= fromBeat - EPS && o.beat < toBeat - EPS) drums += 1;
  }

  // The kind of opening, from measurement only.
  const targetVocal = target.role === 'vocals';
  let kind;
  if (!measuredFree || othersUnmeasured || vocalActive) kind = 'unknown';
  else if (!instrumentActive) kind = 'full-break';
  else kind = targetVocal ? 'vocal-opening' : 'instrumental-opening';

  const facts = {
    kind,
    lane: target.index,
    fromBar,
    toBar: to,
    phraseBefore,
    phraseAfter,
    freeBars: to - fromBar,
    measuredFree,
    others,
    drums,
    transcript,
    notes,
  };

  // ---- the sentence: facts only.
  const range = barRange(fromBar, to);
  const LEAD = {
    'vocal-opening': 'room for another singer',
    'instrumental-opening': 'room for a solo or an instrumental answer',
    'full-break': 'the whole arrangement drops out',
    unknown: "can't confirm this space",
  };
  const parts = [`${range}: ${LEAD[kind]}.`];
  const limits = [];
  if (!transcript.available) {
    limits.push('there is no transcription for this lane, so phrase edges are not known');
  } else {
    limits.push(phraseBefore
      ? `the phrase before ends in bar ${phraseBefore.bar + 1}`
      : (fromBar === 0 ? 'it is the start of the song' : 'the transcription shows no earlier phrase'));
    limits.push(phraseAfter
      ? `the next starts in bar ${phraseAfter.bar + 1}`
      : (to >= songBars ? 'it runs to the end of the song' : 'the transcription shows no later phrase'));
  }
  const boundary = limits.join(' and ');
  if (mutedTarget) {
    parts.push(`Not measured free: ${name} is muted, so its bars are not heard; that is not the same as empty.`);
  } else if (mine.unmeasured.length) {
    parts.push(`Not measured free: no waveform is loaded for ${listBars(mine.unmeasured)} on ${name}.`);
  } else if (activeBars.length) {
    parts.push(`Not measured free: ${listBars(activeBars)} on ${name} ${activeBars.length === 1 ? 'has' : 'have'} activity.`);
  } else {
    parts.push(`${name} measures free here (level 0, density 0); ${boundary}.`);
  }
  const elsewhere = others.map((o) => describeOther(o, labels.get(o.lane)));
  if (elsewhere.length) parts.push(`Elsewhere: ${elsewhere.join('; ')}.`);
  if (drums !== null) parts.push(`Drum onsets estimated in the window: ${drums}.`);
  return { facts, sentence: parts.join(' ') };
}
