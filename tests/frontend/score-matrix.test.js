// tests/frontend/score-matrix.test.js — the Living Score matrix (score-matrix/v1).
//
// Pure: no audio, no DOM, no model, no server. Peaks and words are injected.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import * as scoreMatrix from '../../src/twobecomeone/studio_static/js/arrangement/score-matrix.js';
import {
  BASIS,
  LABEL,
  LEVEL_FLOOR_DBFS,
  LEVEL_STEP_DB,
  MAX_ONSETS_PER_LANE,
  NO_CELL,
  SCORE_VERSION,
  buildScore,
  cellString,
  levelDigit,
  normalisePeaks,
  scoreDetail,
  toProducerScore,
} from '../../src/twobecomeone/studio_static/js/arrangement/score-matrix.js';
import { gainLinearAtBeat, gainLinearAtBeatDbLerp } from '../../src/twobecomeone/studio_static/js/arrangement/automation.js';
import { DawSession, computePeaks, peaksFor as studioPeaksFor } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';
import {
  createProject,
  makeAsset,
  makeClip,
} from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';
import { dbToLinear } from '../../src/twobecomeone/studio_static/js/arrangement/render-plan.js';

const MODULE_PATH = path.resolve(
  import.meta.dirname,
  '../../src/twobecomeone/studio_static/js/arrangement/score-matrix.js',
);
const SR = 48000;
const BUCKET = 256;

/** Synthetic browser peaks: constant `amp` in [fromSec, toSec), zero elsewhere. */
function peaks(seconds, amp = 1, { fromSec = 0, toSec = null, sr = SR, bucketFrames = BUCKET } = {}) {
  const n = Math.ceil((seconds * sr) / bucketFrames) + 1;
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = (i * bucketFrames) / sr;
    const a = t >= fromSec && (toSec == null || t < toSec) ? amp : 0;
    min[i] = -a;
    max[i] = a;
  }
  return { bucketFrames, sampleRate: sr, min, max };
}

function asset(id, {
  setId = 'S1', role = 'vocals', durationSec = 60, nativeBpm = null, section = null, trackId = 't1', title = 'Song',
} = {}) {
  return {
    ...makeAsset({ id, name: id, durationSec, bufferReference: `/api/stems/${setId}/audio?name=${role}`, nativeBpm }),
    source: { stemSetId: setId, role, trackId, title, ...(section ? { section } : {}) },
  };
}

function clip(id, assetId, trackIndex, o = {}) {
  return makeClip({
    id,
    trackIndex,
    assetId,
    timelineStartBeat: 0,
    durationBeats: 8,
    sourceOffsetSec: 0,
    stretchMode: 'manual',
    customStretchRatio: 1,
    ...o,
  });
}

function project({ assets = [], clips = [], bpm = 120, tracks = {} } = {}) {
  const state = createProject({ masterBpm: bpm });
  for (const a of assets) state.assets[a.id] = a;
  state.clips.push(...clips);
  for (const [index, patch] of Object.entries(tracks)) Object.assign(state.tracks[index], patch);
  return state;
}

const lookup = (table) => (id) => table[id] ?? [];
const W = (w, start, end, p = 0.9) => ({ w, start, end, p });
const digits = (matrix, lane = 0) => cellString(matrix.lanes[lane].cells.level);
const noteCodes = (matrix) => matrix.notes.map((n) => n.code);

/**
 * A drum-like source: silence except one bucket-wide hit of amplitude `amp`
 * every `stepSec` seconds from `offsetSec`, over [0, untilSec). `hitBuckets` is
 * the set of buckets that actually carry a hit.
 */
function hits(seconds, {
  stepSec = 0.25, offsetSec = 0.002, untilSec = seconds, amp = 1, sr = SR, bucketFrames = BUCKET,
} = {}) {
  const p = peaks(seconds, 0, { sr, bucketFrames });
  const spb = bucketFrames / sr;
  const hitBuckets = [];
  const count = Math.ceil((untilSec - offsetSec) / stepSec - 1e-9);
  for (let k = 0; k < count; k += 1) {
    const index = Math.round((offsetSec + k * stepSec) / spb);
    hitBuckets.push(index);
    p.min[index] = -amp;
    p.max[index] = amp;
  }
  return Object.assign(p, { hitBuckets });
}

/**
 * The buckets the pre-fix cellLevel read: eight sub-cell MIDPOINTS per cell,
 * converted to source time at the clip's rate. The hit series above is placed so
 * that none of these buckets carries a hit, which is what made a busy drum bar
 * read as near-silent.
 */
function pointSampleBuckets(resolution, {
  rate, durationBeats, beatsPerBar = 4, bpm = 120, spb = BUCKET / SR,
} = {}) {
  const stepBeats = resolution === 'bar' ? beatsPerBar : resolution === 'beat' ? 1 : 0.25;
  const cells = Math.ceil(durationBeats / stepBeats - 1e-9);
  const sourcePerBeat = (60 / bpm) * rate;
  const out = [];
  for (let c = 0; c < cells; c += 1) {
    for (let i = 0; i < 8; i += 1) {
      const beat = c * stepBeats + (stepBeats * (i + 0.5)) / 8;
      out.push(Math.floor((beat * sourcePerBeat) / spb));
    }
  }
  return out;
}

test('the matrix is labelled as an estimate and every field is labelled', () => {
  const state = project({
    assets: [asset('a')],
    clips: [clip('c1', 'a', 0)],
  });
  const matrix = buildScore(state, { peaksFor: () => peaks(60, 0.5), mode: 'arrangement', resolution: 'bar' });
  assert.equal(matrix.version, SCORE_VERSION);
  assert.equal(matrix.basis, BASIS);
  assert.equal(matrix.label, LABEL);
  assert.match(matrix.label, /estimated from peaks and project state/);
  assert.equal(matrix.peaks.source, 'browser-peaks');
  assert.equal(matrix.peaks.bucketFrames, BUCKET);
  assert.equal(matrix.peaks.sampleRate, SR);
  assert.equal(matrix.peaks.resolutionSec, Math.round((BUCKET / SR) * 1e6) / 1e6);
  assert.equal(matrix.lanes[0].cells.basis, BASIS);
  assert.equal(matrix.grid, 'project-bars');
  assert.equal(matrix.masterBpm, 120);
  assert.equal(matrix.beatsPerBar, 4);
});

test('source mode shows the file; arrangement mode applies mute and the solo law', () => {
  const loud = peaks(60, 0.5);
  const source = buildScore(project({ assets: [asset('a')], clips: [clip('c1', 'a', 0)] }), {
    peaksFor: () => loud,
    mode: 'source',
    resolution: 'bar',
    source: { stemSetId: 'S1', role: 'vocals', title: 'Song', durationSec: 60, nativeBpm: 120, assetId: 'a' },
  });
  assert.equal(source.grid, 'source-bars');
  assert.equal(source.gridBpm, 120);
  assert.equal(source.bars, 30);
  assert.equal(source.lanes.length, 1);
  assert.equal(source.lanes[0].clips.length, 0);
  assert.equal(source.lanes[0].track, null);
  assert.equal(digits(source), '7'.repeat(30));

  const fine = (resolution) => buildScore(project({ assets: [asset('a')] }), {
    peaksFor: () => loud,
    mode: 'source',
    resolution,
    source: { stemSetId: 'S1', role: 'vocals', durationSec: 60, nativeBpm: 120, assetId: 'a' },
  });
  assert.deepEqual([fine('beat').lanes[0].cells.stepBeats, fine('beat').lanes[0].cells.level.length], [1, 120]);
  assert.deepEqual([fine('quarter').lanes[0].cells.stepBeats, fine('quarter').lanes[0].cells.level.length], [0.25, 480]);

  const muted = project({
    assets: [asset('a'), asset('d', { setId: 'S2', role: 'drums' })],
    clips: [clip('c1', 'a', 0), clip('c2', 'd', 1)],
    tracks: { 0: { mute: true } },
  });
  const arranged = buildScore(muted, {
    peaksFor: () => loud, mode: 'arrangement', resolution: 'bar',
  });
  assert.equal(digits(arranged, 0), '..', 'a muted lane sounds nothing in the arrangement');
  assert.equal(digits(arranged, 1), '77');
  assert.equal(arranged.lanes[0].track.audible, false);
  assert.equal(arranged.lanes[0].clips.length, 1, 'the clip is still listed');

  const soloed = project({
    assets: [asset('a'), asset('d', { setId: 'S2', role: 'drums' })],
    clips: [clip('c1', 'a', 0), clip('c2', 'd', 1)],
    tracks: { 1: { solo: true } },
  });
  const law = buildScore(soloed, { peaksFor: () => loud, mode: 'arrangement', resolution: 'bar' });
  assert.equal(digits(law, 0), '..', 'anySolo silences a non-soloed lane');
  assert.equal(digits(law, 1), '77');
});

test('trim and slip move the source window; the section start does not', () => {
  // `peaksFor(bufferReference)` is the peaks of the DECODED buffer. This table
  // stands for the decoded cut: loud at 10..12 s OF THE CUT.
  const burst = peaks(60, 1, { fromSec: 10, toSec: 12 });
  const run = (o, section = null) => buildScore(project({
    assets: [asset('a', { section })],
    clips: [clip('c1', 'a', 0, o)],
  }), { peaksFor: () => burst, mode: 'arrangement', resolution: 'bar' });

  const slipped = run({ sourceOffsetSec: 10 });
  assert.equal(slipped.lanes[0].clips[0].sourceStartSec, 10);
  assert.equal(slipped.lanes[0].clips[0].sourceEndSec, 14);
  assert.equal(digits(slipped), '90', 'the slip reads cut 10..14 s, which is where the burst is');

  const cold = run({ sourceOffsetSec: 0 });
  assert.equal(digits(cold), '00', 'covered but below the floor is 0, not "."');

  // The same decoded cut taken 10 s into the stem: 0 s of `peaks` is still the
  // cut's first sample, so `section.startSec` must not move the bucket index.
  const sectioned = run({ sourceOffsetSec: 0 }, { startSec: 10, seconds: 60 });
  assert.equal(digits(sectioned), '00', 'the section start is NOT part of the peaks index');
  assert.equal(sectioned.lanes[0].clips[0].sourceStartSec, 10, 'provenance stays absolute file seconds');
  assert.equal(sectioned.lanes[0].clips[0].sourceEndSec, 14);

  // The cut's own loud first two seconds read loud, whatever section they came from.
  const cutTable = peaks(20, 1, { fromSec: 0, toSec: 2 });
  const cut = asset('c', { section: { startSec: 58.5, seconds: 20 } });
  const cutMatrix = buildScore(project({ assets: [cut], clips: [clip('c1', 'c', 0)] }), {
    peaksFor: () => cutTable, mode: 'arrangement', resolution: 'bar',
  });
  assert.equal(digits(cutMatrix), '90', 'a passage cut at 58.5 s reads its first bar');
  assert.equal(cutMatrix.lanes[0].clips[0].sourceStartSec, 58.5);

  const trimmed = run({ sourceOffsetSec: 10, durationBeats: 2 });
  assert.equal(trimmed.lanes[0].clips[0].endBeat, 2);
  assert.equal(trimmed.lanes[0].clips[0].sourceEndSec, 11);
  assert.equal(digits(trimmed), '9');
});

test('the same audio read as a full asset and as a cut at N s gives the same level and density', () => {
  // One 20 s cut of audio, loud in its first 4 s. A full asset decodes 20 s of
  // the stem whose first 4 s are this; a cut at 9 s decodes the same 20 s
  // starting 9 s later. Each decoded buffer starts at 0 s in its own peaks, so
  // all three must read identically.
  const audio = peaks(20, 0.9, { fromSec: 0, toSec: 4 });
  const full = asset('af');
  full.bufferReference = '/api/stems/S1/audio?name=vocals';
  const atZero = asset('a0', { section: { startSec: 0, seconds: 20 } });
  atZero.bufferReference = '/api/stems/S1/audio?name=vocals&start=0&duration=20';
  const atNine = asset('a9', { section: { startSec: 9, seconds: 20 } });
  atNine.bufferReference = '/api/stems/S1/audio?name=vocals&start=9&duration=20';
  const table = {
    [full.bufferReference]: audio,
    [atZero.bufferReference]: audio,
    [atNine.bufferReference]: audio,
  };
  const matrix = buildScore(project({
    assets: [full, atZero, atNine],
    clips: [clip('c0', 'af', 0), clip('c1', 'a0', 1), clip('c2', 'a9', 2)],
  }), { peaksFor: (ref) => table[ref] ?? null, mode: 'arrangement', resolution: 'bar' });

  assert.equal(digits(matrix), '88', 'the loud four seconds read as two loud bars');
  assert.equal(cellString(matrix.lanes[0].cells.density), '99');
  assert.equal(digits(matrix, 1), digits(matrix, 0), 'a cut at 0 matches the full asset');
  assert.equal(cellString(matrix.lanes[1].cells.density), cellString(matrix.lanes[0].cells.density));
  assert.equal(digits(matrix, 2), digits(matrix, 0), 'a cut at 9 s matches the full asset');
  assert.equal(cellString(matrix.lanes[2].cells.density), cellString(matrix.lanes[0].cells.density));
  assert.ok(!noteCodes(matrix).includes('NO_PEAKS'), 'a cut has peaks; it is never "not measured"');
});

test('a sounding bar of a cut is never offered to the Producer as free space', () => {
  // QA's scenario: the cut starts at 4 s into the vocal, the clip hears its first
  // four seconds, which are loud, and the words are already finished by beat 1.6.
  const cut = asset('a1', { section: { startSec: 4, seconds: 20 } });
  cut.bufferReference = '/api/stems/S1/audio?name=vocals&start=4&duration=20';
  const table = { [cut.bufferReference]: peaks(20, 0.9, { fromSec: 0, toSec: 6 }) };
  // Lens words are ABSOLUTE file seconds: 4.0..4.8 s is cut offset 0..0.8 s.
  const words = lookup({ S1: [W('hold', 4.0, 4.4), W('on', 4.4, 4.8)] });
  const state = project({
    assets: [cut],
    clips: [clip('c1', 'a1', 0, { timelineStartBeat: 0, durationBeats: 8 })],
  });
  const matrix = buildScore(state, {
    mode: 'arrangement',
    resolution: 'bar',
    peaksFor: (ref) => table[ref] ?? null,
    wordsFor: words,
  });
  assert.equal(digits(matrix), '88', 'the whole clip is loud: two bars at -0.9 dBFS');
  assert.equal(cellString(matrix.lanes[0].cells.density), '99');
  // The phrase really does end early, so the lane has one span of free beats...
  assert.deepEqual(
    matrix.lanes[0].gaps.map((g) => [g.startBeat, g.endBeat]),
    [[1.6, 8]],
    'the gap is real at beat resolution',
  );
  // ...and the bar it would offer is measured loud, so no gap reaches the Producer.
  assert.deepEqual(toProducerScore(matrix).gaps, [], 'a bar at -0.9 dBFS is not free space');
});

test('manual and beat_sync rates go through time-math; unknown native BPM is an error', () => {
  const state = project({
    assets: [asset('a')],
    clips: [clip('c1', 'a', 0, { customStretchRatio: 2 })],
  });
  const manual = buildScore(state, { peaksFor: () => peaks(60), mode: 'arrangement', resolution: 'bar' });
  assert.equal(manual.lanes[0].clips[0].rate, 2);
  assert.equal(manual.lanes[0].clips[0].sourceEndSec, 8, '8 beats at 2x source advance');
  // A rate is either known or the module throws; `rateKnown` would be a constant.
  assert.equal('rateKnown' in manual.lanes[0].clips[0], false, 'no dead rateKnown field');

  const synced = project({
    assets: [asset('a', { nativeBpm: 90 })],
    clips: [clip('c1', 'a', 0, { stretchMode: 'beat_sync', customStretchRatio: null })],
  });
  const beatSync = buildScore(synced, { peaksFor: () => peaks(60), mode: 'arrangement', resolution: 'bar' });
  assert.ok(Math.abs(beatSync.lanes[0].clips[0].rate - 120 / 90) < 1e-6);
  assert.equal(beatSync.lanes[0].clips[0].rateMode, 'beat_sync');
  assert.ok(Math.abs(beatSync.lanes[0].clips[0].sourceEndSec - 16 / 3) < 1e-6);

  const unknown = project({
    assets: [asset('a', { nativeBpm: null })],
    clips: [clip('c1', 'a', 0, { stretchMode: 'beat_sync', customStretchRatio: null })],
  });
  assert.throws(
    () => buildScore(unknown, { peaksFor: () => peaks(60), mode: 'arrangement', resolution: 'bar' }),
    RangeError,
    'beat_sync with no measured tempo must throw, never use rate 1.0',
  );
});

test('scoreDetail reads only its window: words, phrases, gaps and onsets', () => {
  const flat = peaks(30, 0.5);
  const words = lookup({
    S1: [
      W('early', 0.2, 0.6), // beats 0.4..1.2
      W('edge', 3.8, 4.2), // beats 7.6..8.4, straddles the window start
      W('mid', 4.5, 4.9), // beats 9..9.8
      W('late', 7.0, 7.4), // beats 14..14.8
    ],
  });
  const state = project({
    assets: [asset('a', { durationSec: 30 })],
    clips: [clip('c1', 'a', 0, { durationBeats: 16 })],
  });
  const detail = scoreDetail(state, {
    peaksFor: () => flat, wordsFor: words, mode: 'arrangement',
  }, { laneIndex: 0, fromBeat: 8, toBeat: 12 });
  const lane = detail.lanes[0];
  assert.equal(lane.cells.level.length, 16, 'the cells are the window (4 bars x 4 quarters)');
  assert.deepEqual(
    lane.words.map((w) => [w.w, w.startBeat, w.endBeat]),
    [['edge', 8, 8.4], ['mid', 9, 9.8]],
    'only the window comes back, and a word that straddles its start is clipped to it',
  );
  assert.ok(lane.phrases.length >= 1);
  assert.ok(
    lane.phrases.every((p) => p.startBeat >= 8 && p.endBeat <= 12),
    'phrases are inside the window',
  );
  assert.deepEqual(
    lane.gaps, [{ startBeat: 9.8, endBeat: 12 }],
    'gaps are clamped to [start, start + window], not to [0, window length]',
  );

  // Onsets are windowed too: a drums lane with hits at 1 s and 5 s (beats 2 and 10).
  const shots = peaks(30, 0);
  for (const sec of [1, 5]) {
    const first = Math.floor((sec * SR) / BUCKET);
    for (let i = first; i < first + 4; i += 1) {
      shots.min[i] = -1;
      shots.max[i] = 1;
    }
  }
  const drumDetail = scoreDetail(project({
    assets: [asset('d', { setId: 'S2', role: 'drums', durationSec: 30 })],
    clips: [clip('c1', 'd', 0, { durationBeats: 16 })],
  }), { peaksFor: () => shots }, { laneIndex: 0, fromBeat: 8, toBeat: 12 });
  assert.equal(drumDetail.lanes[0].onsets.length, 1, 'only the onset inside the window is returned');
  assert.ok(Math.abs(drumDetail.lanes[0].onsets[0].beat - 10) < 0.05);
  assert.ok(
    drumDetail.lanes[0].onsets.every((o) => o.beat >= 8 && o.beat <= 12),
    'no onset outside [8, 12]',
  );

  // The whole-song read is unchanged: the same lane, unscoped, still sees them all.
  const whole = buildScore(state, { peaksFor: () => flat, wordsFor: words, mode: 'arrangement', resolution: 'bar' });
  assert.equal(whole.lanes[0].words.length, 4, 'the matrix keeps the whole lane');
});

test('a muted or solo-silenced lane says so, and "." still means no clip', () => {
  const loud = peaks(60, 0.9);
  const muted = project({
    assets: [asset('d', { setId: 'S2', role: 'drums' })],
    clips: [clip('c1', 'd', 0)],
    tracks: { 0: { mute: true } },
  });
  const matrix = buildScore(muted, { peaksFor: () => loud, mode: 'arrangement', resolution: 'bar' });
  assert.equal(digits(matrix), '..', '"." keeps its documented meaning: no clip covers this cell');
  assert.ok(noteCodes(matrix).includes('MUTED'), 'the lane itself says it is not heard');
  const payload = toProducerScore(matrix);
  assert.equal(payload.lanes[0].m, 1, 'the producer payload says the lane is muted');
  assert.ok(payload.notes.includes('MUTED@lane0'));

  const soloed = project({
    assets: [asset('a'), asset('d', { setId: 'S2', role: 'drums' })],
    clips: [clip('c1', 'a', 0), clip('c2', 'd', 1)],
    tracks: { 1: { solo: true } },
  });
  const law = buildScore(soloed, { peaksFor: () => loud, mode: 'arrangement', resolution: 'bar' });
  const soloPayload = toProducerScore(law);
  assert.equal(soloPayload.lanes[0].m, 1, 'a lane silenced by another lane\'s solo is marked too');
  assert.equal('m' in soloPayload.lanes[1], false, 'the lane that is heard is not marked');
  assert.ok(soloPayload.notes.includes('MUTED@lane0'));

  // A lane that exists and holds no clip is empty, not muted.
  const sparse = buildScore(project({ assets: [asset('a')], clips: [clip('c1', 'a', 0)] }), {
    peaksFor: () => loud, mode: 'arrangement', resolution: 'bar', lanes: [0, 3],
  });
  assert.equal('m' in toProducerScore(sparse).lanes[1], false, 'an empty lane is not a muted lane');
});

test('a seconds-grid source matrix is refused by the producer payload, not called bars', () => {
  const build = (nativeBpm) => buildScore(project({ assets: [] }), {
    peaksFor: () => peaks(10, 0.5),
    mode: 'source',
    resolution: 'bar',
    source: { stemSetId: 'S1', role: 'vocals', durationSec: 10, nativeBpm, assetId: 'a' },
  });
  const seconds = build(null);
  assert.equal(seconds.grid, 'seconds');
  assert.deepEqual(
    toProducerScore(seconds), { error: 'GRID_NOT_BARS', grid: 'seconds' },
    '2-second cells cannot be announced as bars with bpm null',
  );

  const bars = build(120);
  assert.equal(bars.grid, 'source-bars');
  const payload = toProducerScore(bars);
  assert.equal(payload.res, 'bar');
  assert.equal(payload.bpm, 120, 'the file tempo is named, so a bar there means something');
  assert.equal(payload.cellBars, 1);
  assert.equal(payload.lanes[0].c.length, 5);
});

test('when the onset cap bites, the notes say the list was cut short', () => {
  const secs = 240;
  const p = peaks(secs, 0);
  const spb = BUCKET / SR;
  let hitCount = 0;
  for (let t = 0.05; t < secs - 0.1; t += 0.1) {
    const i = Math.round(t / spb);
    p.min[i] = -1;
    p.max[i] = 1;
    hitCount += 1;
  }
  const state = project({
    assets: [asset('a', { role: 'drums', durationSec: secs })],
    clips: [clip('c1', 'a', 0, { durationBeats: secs * 2 })], // 240 s at 120 BPM
  });
  const matrix = buildScore(state, { peaksFor: () => p, mode: 'arrangement', resolution: 'bar', onsets: true });
  assert.ok(hitCount > MAX_ONSETS_PER_LANE, `${hitCount} hits`);
  assert.equal(matrix.lanes[0].onsets.length, MAX_ONSETS_PER_LANE);
  assert.ok(noteCodes(matrix).includes('ONSETS_CAPPED'), 'the cap is stated, not silent');
  const capped = matrix.notes.find((n) => n.code === 'ONSETS_CAPPED');
  const found = Number(/(\d+) onset estimates/.exec(capped.text)?.[1]);
  assert.ok(found > MAX_ONSETS_PER_LANE, `the note names the real total: ${capped.text}`);
  assert.ok(matrix.lanes[0].onsets.at(-1).beat < matrix.beats / 2, 'the earliest markers are the ones kept');

  // A lane under the cap carries no ONSETS_CAPPED note.
  const few = peaks(secs, 0);
  for (const sec of [1, 60, 120]) {
    const i = Math.round(sec / spb);
    few.min[i] = -1;
    few.max[i] = 1;
  }
  const small = buildScore(state, { peaksFor: () => few, mode: 'arrangement', resolution: 'bar', onsets: true });
  assert.ok(small.lanes[0].onsets.length < MAX_ONSETS_PER_LANE);
  assert.ok(!noteCodes(small).includes('ONSETS_CAPPED'));
});

test('gaps are a vocal-lane reading, never a drum or bass lane\'s whole span', () => {
  const state = project({
    assets: [asset('d', { setId: 'S2', role: 'drums' }), asset('b', { setId: 'S3', role: 'bass' })],
    clips: [clip('c1', 'd', 0), clip('c2', 'b', 1)],
  });
  const matrix = buildScore(state, {
    peaksFor: () => peaks(60, 0.5), wordsFor: lookup({}), mode: 'arrangement', resolution: 'bar',
  });
  assert.deepEqual(matrix.lanes.map((lane) => lane.role), ['drums', 'bass']);
  assert.deepEqual(
    matrix.lanes.map((lane) => lane.gaps), [[], []],
    'a lane with no words has no free space to offer the Producer',
  );

  // A vocal lane with words still reports its gaps through the same path.
  const vocal = buildScore(project({ assets: [asset('v')], clips: [clip('c1', 'v', 0)] }), {
    peaksFor: () => peaks(60, 0.5),
    wordsFor: lookup({ S1: [W('a', 1, 1.4)] }), // beats 2..2.8
    mode: 'arrangement',
    resolution: 'bar',
  });
  assert.deepEqual(
    vocal.lanes[0].gaps.map((g) => [g.startBeat, g.endBeat]),
    [[0, 2], [2.8, 8]],
  );
});

test('clip gain, fades and lane automation produce the measured envelope', () => {
  const loud = peaks(60, 1);
  const gainOnly = buildScore(project({
    assets: [asset('a')],
    clips: [clip('c1', 'a', 0, { clipGainDb: -12 })],
  }), { peaksFor: () => loud, mode: 'arrangement', resolution: 'bar' });
  assert.equal(digits(gainOnly), String(levelDigit(dbToLinear(-12))).repeat(2));

  const faded = buildScore(project({
    assets: [asset('a')],
    clips: [clip('c1', 'a', 0, { fadeInBeats: 4, fadeOutBeats: 4 })],
  }), { peaksFor: () => loud, mode: 'arrangement', resolution: 'bar' });
  // Two bar cells. The loudest sub-cell midpoint of each is the one nearest the
  // clip's centre: beat 3.75 (7/8 of the way up a four-beat fade-in) and beat
  // 4.25 (likewise inside the fade-out), so both read 0.875 of full scale.
  assert.equal(digits(faded), String(levelDigit(0.875)).repeat(2));
  assert.ok(Number(digits(faded)[0]) < 9, 'a fade is not full scale');

  const track = { volumeDb: 0, gainPoints: [{ beat: 0, db: -60 }, { beat: 8, db: 0 }] };
  const automated = buildScore(project({
    assets: [asset('a')],
    clips: [clip('c1', 'a', 0)],
    tracks: { 0: track },
  }), { peaksFor: () => loud, mode: 'arrangement', resolution: 'bar' });
  assert.equal(automated.lanes[0].track.automation, true);
  // A flat source picks the sub-cell nearest each cell's middle (beats 1.75 and
  // 5.75). The amplitude lerp reads '68'; the defective dB lerp would read '11'.
  const expected = [1.75, 5.75].map((beat) => levelDigit(gainLinearAtBeat(track, beat)));
  assert.equal(digits(automated), expected.join(''));
  assert.equal(digits(automated), '68', 'linear-amplitude automation, not a dB lerp');
  const dbLerp = [1.75, 5.75].map((beat) => levelDigit(gainLinearAtBeatDbLerp(track, beat))).join('');
  assert.notEqual(digits(automated), dbLerp, 'the defective dB lerp must not be the matrix law');
});

test('one asset used twice is two independent clips, not one shared window', () => {
  const burst = peaks(60, 1, { fromSec: 10, toSec: 12 });
  const state = project({
    assets: [asset('a', { durationSec: 60 })],
    clips: [
      clip('c1', 'a', 0, { sourceOffsetSec: 10 }),
      clip('c2', 'a', 1, { sourceOffsetSec: 0 }),
    ],
  });
  const matrix = buildScore(state, { peaksFor: () => burst, mode: 'arrangement', resolution: 'bar' });
  assert.equal(matrix.lanes.length, 2);
  assert.equal(digits(matrix, 0), '90');
  assert.equal(digits(matrix, 1), '00');
  assert.deepEqual(matrix.lanes.map((l) => l.clips.map((c) => c.clipId)), [['c1'], ['c2']]);
});

test('the lanes option narrows the view without changing the song extent', () => {
  const full = peaks(60, 0.5);
  const state = project({
    assets: [asset('a'), asset('d', { setId: 'S2', role: 'drums' })],
    clips: [clip('c1', 'a', 0), clip('c2', 'd', 1, { timelineStartBeat: 4, durationBeats: 4 })],
  });
  const one = buildScore(state, { peaksFor: () => full, mode: 'arrangement', resolution: 'bar', lanes: [1] });
  assert.equal(one.lanes.length, 1);
  assert.equal(one.lanes[0].index, 1);
  assert.equal(one.lanes[0].cells.level.length, 2, 'the two-bar song extent is kept');
  assert.equal(digits(one), '.7');

  const silent = buildScore(state, { peaksFor: () => full, mode: 'arrangement', resolution: 'bar', lanes: [7] });
  assert.equal(digits(silent), '..', 'a requested lane with no clips is present and empty');
});

test('source mode with no measured tempo uses a seconds grid, not the project tempo', () => {
  const matrix = buildScore(project({ assets: [] }), {
    peaksFor: () => peaks(10, 0.5),
    mode: 'source',
    resolution: 'bar',
    source: { stemSetId: 'S1', role: 'vocals', durationSec: 10, nativeBpm: null, assetId: 'a' },
  });
  assert.equal(matrix.grid, 'seconds');
  assert.equal(matrix.gridBpm, null, 'the project tempo is not the file tempo');
  assert.equal(matrix.grid, 'seconds');
  assert.equal(matrix.bars, 5);
  assert.equal(digits(matrix), '77777', '5 cells of 2 s');
  assert.ok(noteCodes(matrix).includes('GRID_SECONDS'));
  const beat = buildScore(project({ assets: [] }), {
    peaksFor: () => peaks(10, 0.5),
    mode: 'source',
    resolution: 'beat',
    source: { stemSetId: 'S1', role: 'vocals', durationSec: 10, nativeBpm: null, assetId: 'a' },
  });
  assert.deepEqual([beat.lanes[0].cells.stepBeats, beat.lanes[0].cells.level.length], [2, 10], '1 s cells at 120 BPM');
});

test('a vocal clip with no transcript is not offered as free space', () => {
  const state = project({ assets: [asset('a')], clips: [clip('c1', 'a', 0)] });
  const matrix = buildScore(state, {
    peaksFor: () => peaks(60, 0.5),
    wordsFor: lookup({}),
    mode: 'arrangement',
    resolution: 'bar',
  });
  assert.deepEqual(matrix.lanes[0].gaps, [], 'unknown words are not "available space"');
  assert.ok(noteCodes(matrix).includes('NO_TRANSCRIPT'));
});

test('missing peaks are "." cells plus NO_PEAKS, never silence', () => {
  const matrix = buildScore(project({
    assets: [asset('a')],
    clips: [clip('c1', 'a', 0)],
  }), { peaksFor: () => null, mode: 'arrangement', resolution: 'bar' });
  assert.equal(digits(matrix), '..');
  assert.equal(matrix.lanes[0].cells.level[0], NO_CELL);
  assert.ok(noteCodes(matrix).includes('NO_PEAKS'));
  assert.equal(matrix.peaks.source, 'none');

  const source = buildScore(project({ assets: [asset('a')] }), {
    peaksFor: () => null,
    mode: 'source',
    source: { stemSetId: 'S1', role: 'vocals', durationSec: 8, nativeBpm: 120 },
  });
  assert.ok(noteCodes(source).includes('NO_PEAKS'));
  assert.equal(digits(source), '....');
});

test('resolutions are bar, beat and quarter, with quarter finer than beat', () => {
  const state = project({ assets: [asset('a')], clips: [clip('c1', 'a', 0)] });
  const at = (resolution) => buildScore(state, { peaksFor: () => peaks(60), mode: 'arrangement', resolution });
  const bar = at('bar');
  const beat = at('beat');
  const quarter = at('quarter');
  assert.deepEqual([bar.lanes[0].cells.stepBeats, bar.lanes[0].cells.level.length], [4, 2]);
  assert.deepEqual([beat.lanes[0].cells.stepBeats, beat.lanes[0].cells.level.length], [1, 8]);
  assert.deepEqual([quarter.lanes[0].cells.stepBeats, quarter.lanes[0].cells.level.length], [0.25, 32]);
  assert.equal(bar.bars, 2);
  assert.equal(beat.beats, 8);
  assert.equal(quarter.beats, 8);
  assert.throws(
    () => buildScore(state, { peaksFor: () => peaks(60), mode: 'arrangement', resolution: 'sixteenth' }),
    RangeError,
  );
});

test('scoreDetail is one lane, one window, quarter cells and labelled onsets', () => {
  const shots = peaks(60, 1, { fromSec: 1, toSec: 1.02 });
  const state = project({
    assets: [asset('a', { role: 'drums' })],
    clips: [clip('c1', 'a', 0, { durationBeats: 16 })],
  });
  const detail = scoreDetail(state, { peaksFor: () => shots }, { laneIndex: 0, fromBeat: 2.1, toBeat: 3.6 });
  assert.equal(detail.lanes.length, 1);
  assert.equal(detail.resolution, 'quarter');
  assert.equal(detail.lanes[0].index, 0);
  assert.equal(detail.lanes[0].cells.stepBeats, 0.25);
  assert.equal(detail.lanes[0].cells.level.length, 7, '2.0..3.75 snapped outward');
  assert.equal(detail.beats, 1.75);
  assert.ok(Array.isArray(detail.lanes[0].onsets));
  assert.ok(detail.lanes[0].onsets.every((o) => typeof o.beat === 'number' && typeof o.strength === 'number'));
  assert.ok(noteCodes(detail).includes('ONSET_ESTIMATE'));

  const vocals = scoreDetail(
    project({ assets: [asset('a')], clips: [clip('c1', 'a', 0, { durationBeats: 16 })] }),
    { peaksFor: () => shots },
    { laneIndex: 0, fromBeat: 0, toBeat: 4 },
  );
  assert.equal(vocals.lanes[0].onsets, null, 'onsets are for drums/percussion only');

  assert.throws(() => scoreDetail(state, { peaksFor: () => shots }, { laneIndex: 0, fromBeat: 4, toBeat: 4 }), RangeError);
});

test('the producer payload is words-free by default and carries no paths or audio', () => {
  const words = lookup({ S1: [W('running', 1, 1.4), W('home', 1.4, 1.8), W('again', 3, 3.4)] });
  const state = project({
    assets: [asset('a', { title: 'Owner recording' })],
    clips: [clip('c1', 'a', 0)],
  });
  const matrix = buildScore(state, {
    peaksFor: () => peaks(60, 0.5),
    wordsFor: words,
    mode: 'arrangement',
    resolution: 'bar',
  });
  assert.deepEqual(matrix.lanes[0].phrases.map((p) => p.text), ['running home', 'again']);
  assert.deepEqual(
    matrix.lanes[0].gaps.map((g) => [g.startBeat, g.endBeat]),
    [[0, 2], [3.6, 6], [6.8, 8]],
    'gaps are the clip present with no phrase sounding',
  );

  const cold = toProducerScore(matrix);
  const coldJson = JSON.stringify(cold);
  assert.ok(!coldJson.includes('running'), 'words are absent by default');
  assert.ok(!coldJson.includes('home'));
  assert.ok(!coldJson.includes('again'));
  assert.ok(cold.phrases.length >= 1, 'phrase timing is still available');
  assert.ok(cold.phrases.every((p) => !('t' in p)));

  const hot = toProducerScore(matrix, { includeWords: true });
  assert.ok(JSON.stringify(hot).includes('running home'), 'the caller must opt in');

  for (const json of [coldJson, JSON.stringify(hot)]) {
    assert.ok(!json.includes('/api/'), 'no URLs');
    assert.ok(!json.includes('bufferReference'));
    assert.ok(!json.includes('stemSet'));
    assert.ok(!/"min"|"max"|"pcm"|"samples"|"channelData"/.test(json), 'no audio samples');
    assert.equal(json.includes('Owner recording'), false, 'no titles');
  }
});

test('the whole 90-bar, eight-lane payload fits the 4 kB budget', (t) => {
  const full = peaks(200, 0.6);
  const assets = [];
  const clips = [];
  const roles = ['vocals', 'drums', 'bass', 'other', 'vocals', 'drums', 'bass', 'other'];
  for (let i = 0; i < 8; i += 1) {
    assets.push(asset(`a${i}`, { setId: `S${i}`, role: roles[i], durationSec: 200 }));
    clips.push(clip(`c${i}`, `a${i}`, i, { durationBeats: 360 }));
  }
  const words = lookup({
    S0: [W('one', 1, 1.3), W('two', 1.3, 1.7), W('three', 20, 20.5), W('four', 40, 40.4), W('five', 60, 60.5)],
  });
  const state = project({ assets, clips });
  const matrix = buildScore(state, {
    peaksFor: () => full, wordsFor: words, mode: 'arrangement', resolution: 'bar',
  });
  assert.equal(matrix.bars, 90);
  assert.equal(matrix.lanes.length, 8);
  assert.ok(matrix.lanes.every((lane) => lane.cells.level.length === 90));
  const payload = toProducerScore(matrix);
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  assert.ok(!payload.error, JSON.stringify(payload));
  assert.ok(bytes < 4096, `payload is ${bytes} bytes`);
  t.diagnostic(`90 bars x 8 lanes payload: ${bytes} bytes`);
});

test('a non-bar matrix is refused by the producer payload, and an oversized one is not truncated', () => {
  const state = project({ assets: [asset('a')], clips: [clip('c1', 'a', 0)] });
  const beat = buildScore(state, { peaksFor: () => peaks(60), mode: 'arrangement', resolution: 'beat' });
  assert.deepEqual(toProducerScore(beat), { error: 'RESOLUTION_NOT_BAR', res: 'beat' });
  const bar = buildScore(state, { peaksFor: () => peaks(60), mode: 'arrangement', resolution: 'bar' });
  const refusal = toProducerScore(bar, { maxBytes: 10 });
  assert.equal(refusal.error, 'TOO_LARGE');
  assert.ok(refusal.bytes > 10);
});

test('overlaps are summed and labelled an upper bound', () => {
  const half = peaks(60, 0.5, { fromSec: 0, toSec: 8 });
  const state = project({
    assets: [asset('a', { durationSec: 60 })],
    clips: [
      clip('c1', 'a', 0, { durationBeats: 8 }),
      clip('c2', 'a', 0, { timelineStartBeat: 4, durationBeats: 8 }),
    ],
  });
  const matrix = buildScore(state, { peaksFor: () => half, mode: 'arrangement', resolution: 'bar' });
  assert.ok(noteCodes(matrix).includes('OVERLAP_UPPER_BOUND'));
  const solo = buildScore(project({
    assets: [asset('a')],
    clips: [clip('c1', 'a', 0)],
  }), { peaksFor: () => peaks(60, 0.5, { fromSec: 0, toSec: 8 }), mode: 'arrangement', resolution: 'bar' });
  assert.equal(digits(matrix)[0], digits(solo)[0]);
  assert.ok(Number(digits(matrix)[1]) > Number(digits(solo)[1]), 'the summed cell reads louder than one clip');
});

test('onsets are an energy-rise estimate on drum lanes, with strength', () => {
  const shots = peaks(60, 0);
  // Two full-scale bursts: 1.0 s and 2.0 s (beats 2 and 4 at 120 BPM).
  for (const sec of [1, 2]) {
    const first = Math.floor((sec * SR) / BUCKET);
    for (let i = first; i < first + 4; i += 1) {
      shots.min[i] = -1;
      shots.max[i] = 1;
    }
  }
  const state = project({
    assets: [asset('a', { role: 'drums' }), asset('b', { setId: 'S2', role: 'vocals' })],
    clips: [clip('c1', 'a', 0), clip('c2', 'b', 1)],
  });
  const matrix = buildScore(state, {
    peaksFor: () => shots, mode: 'arrangement', resolution: 'beat', onsets: true,
  });
  assert.ok(matrix.lanes[0].onsets.length >= 2);
  for (const onset of matrix.lanes[0].onsets) {
    assert.ok(onset.strength > 0 && onset.strength <= 1);
  }
  assert.equal(matrix.lanes[1].onsets, null);
  assert.ok(noteCodes(matrix).includes('ONSET_ESTIMATE'));
  const off = buildScore(state, { peaksFor: () => shots, mode: 'arrangement', resolution: 'beat' });
  assert.equal(off.lanes[0].onsets, null, 'onsets are only on request');
});

test('the server peak pairs are accepted and labelled with their resolution', () => {
  const raw = { version: 1, bins: 4, peaks: [[-0.5, 0.5], [0, 0], [0, 0], [0, 0]] };
  const norm = normalisePeaks(raw, 8);
  assert.equal(norm.source, 'server-peaks');
  assert.equal(norm.resolutionSec, 2);
  const matrix = buildScore(project({ assets: [asset('a', { durationSec: 8 })], clips: [clip('c1', 'a', 0)] }), {
    peaksFor: () => raw, mode: 'arrangement', resolution: 'bar',
  });
  assert.equal(matrix.peaks.source, 'server-peaks');
  assert.equal(matrix.peaks.resolutionSec, 2);
  assert.equal(digits(matrix), '70', 'the 0..2 s bucket is loud, the next is silent');
});

test('deterministic: the same inputs give identical JSON and never mutate state', () => {
  const state = createProject({ masterBpm: 120 });
  state.assets.a = asset('a');
  state.clips.push(clip('c1', 'a', 0), clip('c2', 'a', 1, { timelineStartBeat: 4, sourceOffsetSec: 1 }));
  state.tracks[0].gainPoints = [{ beat: 0, db: -6 }, { beat: 8, db: 0 }];
  const before = JSON.stringify(state);
  const opts = {
    peaksFor: () => peaks(60, 0.7),
    wordsFor: lookup({ S1: [W('x', 1, 1.2)] }),
    mode: 'arrangement',
    resolution: 'quarter',
    onsets: true,
  };
  const a = buildScore(state, opts);
  const b = buildScore(state, opts);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(JSON.stringify(state), before, 'buildScore must not touch ProjectState');
  assert.deepEqual(
    a.lanes.map((l) => [l.index, l.role, l.clips.map((c) => c.clipId)]),
    [[0, 'vocals', ['c1']], [1, 'vocals', ['c2']]],
  );
});

test('a drum-like clip reads its whole window: no hit is missed at any resolution and no false gap is offered', () => {
  const RATE = 2; // 1 beat of timeline = 1 s of source, so a quarter cell is one 0.25 s hit window
  const BEATS = 16;
  // One bucket-wide hit every half beat of SOURCE time (0.25 s at 120 BPM), and
  // deliberately none of the 8 point samples the old cellLevel read.
  const drum = hits(60, { stepSec: 0.25, untilSec: 16 });
  const state = project({
    assets: [asset('a', { durationSec: 60 })],
    clips: [clip('c1', 'a', 0, { durationBeats: BEATS, customStretchRatio: RATE })],
  });
  // The role is vocals only so the Producer's gap surface (phrases against clip
  // spans) is exercised; the peaks are the drum-like material under test, and
  // this word is sung through the whole clip.
  const words = lookup({ S1: [W('x', 0.25, 15.75)] });
  const at = (resolution) => buildScore(state, {
    peaksFor: () => drum, wordsFor: words, mode: 'arrangement', resolution,
  });
  const cellsOf = { bar: BEATS / 4, beat: BEATS, quarter: BEATS * 4 };

  const hitSet = new Set(drum.hitBuckets);
  for (const resolution of ['bar', 'beat', 'quarter']) {
    for (const bucket of pointSampleBuckets(resolution, { rate: RATE, durationBeats: BEATS })) {
      assert.equal(hitSet.has(bucket), false,
        `${resolution}: no hit may coincide with a point sample; both sit in bucket ${bucket}`);
    }
    const matrix = at(resolution);
    const row = cellString(matrix.lanes[0].cells.level);
    assert.equal(row.length, cellsOf[resolution]);
    assert.equal(row, '9'.repeat(cellsOf[resolution]), `${resolution}: every covered cell reads the hit, not silence: ${row}`);
    assert.equal(matrix.lanes[0].cells.level.filter((b) => b === 0).length, 0, `${resolution}: no cell is 0`);
  }
  const bar = at('bar');
  assert.equal(cellString(bar.lanes[0].cells.level), '9999');
  const payload = toProducerScore(bar);
  assert.equal(payload.lanes[0].c, '9999');
  assert.deepEqual(
    payload.gaps.filter((gap) => gap[0] === 0), [],
    'a busy drum-like lane must not be offered to the Producer as an instrumental pocket',
  );
});

test('a genuinely silent bar inside the same clip still reads 0 and is still a gap', () => {
  const RATE = 2;
  const BEATS = 16;
  // The same clip; the hits stop after the first bar's four seconds of source.
  const drum = hits(60, { stepSec: 0.25, untilSec: 4 });
  const state = project({
    assets: [asset('a', { durationSec: 60 })],
    clips: [clip('c1', 'a', 0, { durationBeats: BEATS, customStretchRatio: RATE })],
  });
  const words = lookup({ S1: [W('x', 0.25, 1.75)] }); // sung in the first bar only
  const at = (resolution) => buildScore(state, {
    peaksFor: () => drum, wordsFor: words, mode: 'arrangement', resolution,
  });

  const bar = at('bar');
  assert.equal(cellString(bar.lanes[0].cells.level), '9000');
  assert.equal(bar.lanes[0].cells.level[1], 0, 'a silent bar is 0, not ".": the clip is present and silent');
  assert.equal(cellString(at('beat').lanes[0].cells.level), `${'9'.repeat(4)}${'0'.repeat(12)}`);
  assert.equal(cellString(at('quarter').lanes[0].cells.level), `${'9'.repeat(16)}${'0'.repeat(48)}`);

  const payload = toProducerScore(bar);
  assert.deepEqual(payload.gaps, [[0, 1, 4]], 'the silent bars are the whole free space the Producer is offered');
});

test('every reading path reads the whole window: the off-grid drum clip', () => {
  const RATE = 2;
  const BEATS = 16;
  // The previous round's off-grid drum: one bucket-wide hit every 0.25 s of
  // source time, deliberately on none of the eight point samples any path used
  // to take. At RATE 2 one timeline beat is one source second.
  const drum = hits(60, { stepSec: 0.25, untilSec: 16 });
  const state = project({
    assets: [asset('a', { durationSec: 60 })],
    clips: [clip('c1', 'a', 0, { durationBeats: BEATS, customStretchRatio: RATE })],
  });
  const words = lookup({ S1: [W('x', 0.25, 15.75)] });

  // 1. Arrangement cells (bar, beat, quarter) read every bucket in the cell.
  for (const resolution of ['bar', 'beat', 'quarter']) {
    const matrix = buildScore(state, { peaksFor: () => drum, wordsFor: words, mode: 'arrangement', resolution });
    const cells = BEATS / (resolution === 'bar' ? 4 : resolution === 'beat' ? 1 : 0.25);
    const row = cellString(matrix.lanes[0].cells.level);
    assert.equal(row, '9'.repeat(cells), `${resolution} cells: every covered cell reads the hit`);
    assert.equal(matrix.lanes[0].cells.density.length, cells, `${resolution} cells carry a density digit per cell`);
    assert.ok([...matrix.lanes[0].cells.density].every((d) => d <= 9), `${resolution}: density is a digit beside the level`);
  }

  // 2. Source-mode cells read the whole file, not eight midpoints of it.
  const source = (resolution) => buildScore(project({ assets: [] }), {
    peaksFor: () => drum,
    mode: 'source',
    resolution,
    source: {
      stemSetId: 'S1', role: 'vocals', durationSec: 16, nativeBpm: 120,
      bufferReference: '/api/stems/S1/audio?name=vocals',
    },
  });
  const sourceBar = source('bar');
  assert.equal(cellString(sourceBar.lanes[0].cells.level), '9'.repeat(8), 'source bars read every bucket');
  assert.equal(sourceBar.lanes[0].cells.density.length, 8);
  assert.equal(cellString(source('beat').lanes[0].cells.level), '9'.repeat(32), 'source beats too');

  // 3. scoreDetail reads the window per quarter cell.
  const detail = scoreDetail(state, { peaksFor: () => drum }, { laneIndex: 0, fromBeat: 0, toBeat: 4 });
  assert.equal(cellString(detail.lanes[0].cells.level), '9'.repeat(16), 'detail quarter cells read the hit');
  assert.equal(detail.lanes[0].cells.density.length, 16, 'detail carries density beside level');

  // 4. Onsets read every bucket of the clip's source window.
  const drumState = project({
    assets: [asset('a', { role: 'drums' })],
    clips: [clip('c1', 'a', 0, { durationBeats: BEATS, customStretchRatio: RATE })],
  });
  const onsets = buildScore(drumState, {
    peaksFor: () => drum, mode: 'arrangement', resolution: 'bar', onsets: true,
  });
  assert.ok(onsets.lanes[0].onsets.length >= 60, `64 hits produce onsets: ${onsets.lanes[0].onsets.length}`);

  // 5. Gaps: a busy lane is not free space, silence is, and a low peak with
  //    continuous activity is not either. Density 0 is required, not just a low peak.
  const firstBarOnly = hits(60, { stepSec: 0.25, untilSec: 4 });
  const gapState = project({
    assets: [asset('a', { durationSec: 60 })],
    clips: [clip('c1', 'a', 0, { durationBeats: BEATS, customStretchRatio: RATE })],
  });
  const gapWords = lookup({ S1: [W('x', 0.25, 1.75)] });
  const busyThenSilent = buildScore(gapState, {
    peaksFor: () => firstBarOnly, wordsFor: gapWords, mode: 'arrangement', resolution: 'bar',
  });
  assert.equal(digits(busyThenSilent), '9000');
  assert.deepEqual(toProducerScore(busyThenSilent).gaps, [[0, 1, 4]], 'silent bars with density 0 are offered');
  const hum = peaks(60, 0.02);
  const quiet = buildScore(gapState, { peaksFor: () => hum, wordsFor: gapWords, mode: 'arrangement', resolution: 'bar' });
  assert.ok(Number(digits(quiet)[3]) > 0 && Number(digits(quiet)[3]) < 9, 'a low but continuous bar has a low peak');
  assert.ok(quiet.lanes[0].cells.density[3] >= 8, 'and a high density');
  assert.deepEqual(toProducerScore(quiet).gaps, [], 'a measured, active lane is never offered as free space');
});

test('density sits beside peak: an isolated accent, a sustain and silence are distinguishable', () => {
  const p = peaks(10, 0);
  const spb = BUCKET / SR;
  const fill = (fromSec, toSec, amp) => {
    const b0 = Math.floor(fromSec / spb);
    const b1 = Math.ceil(toSec / spb);
    for (let i = b0; i < b1; i += 1) { p.min[i] = -amp; p.max[i] = amp; }
  };
  fill(0, 2, 0.8); // bar 0: sustained, every bucket active
  const hit = Math.round(3 / spb); // bar 1: one full-scale accent, nothing else
  p.min[hit] = -1;
  p.max[hit] = 1;
  // bar 2 (4..6 s) stays silent.
  const state = project({
    assets: [asset('a', { durationSec: 10 })],
    clips: [clip('c1', 'a', 0, { durationBeats: 12 })],
  });
  const matrix = buildScore(state, { peaksFor: () => p, mode: 'arrangement', resolution: 'bar' });
  assert.equal(digits(matrix), '890', 'peak: sustain, accent, silence');
  assert.deepEqual([...matrix.lanes[0].cells.density], [9, 0, 0], 'density: sustain, accent, silence');

  const payload = toProducerScore(matrix);
  assert.equal(payload.lanes[0].c, '890');
  assert.equal(payload.lanes[0].density, '900', 'the accent is peak-high and density-0');

  assert.equal(scoreMatrix.densityDigit(0), 0);
  assert.equal(scoreMatrix.densityDigit(0.049), 0);
  assert.equal(scoreMatrix.densityDigit(0.05), 1);
  assert.equal(scoreMatrix.densityDigit(0.899), 8);
  assert.equal(scoreMatrix.densityDigit(0.9), 9);
  assert.equal(scoreMatrix.densityDigit(1), 9);
  assert.equal(scoreMatrix.DENSITY_FLOOR_DBFS, -36);
});

test('a loaded arrangement reads the Studio\'s real peak cache, keyed by bufferReference', async () => {
  const url = '/api/stems/S-real/audio?name=vocals&start=0&duration=30';
  const length = 10 * SR;
  const ch = new Float32Array(length).fill(1);
  // Silence after the fourth second.
  for (let i = 4 * SR; i < length; i += 1) ch[i] = 0;
  const session = new DawSession({
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }),
    decodeAudio: async () => ({
      sampleRate: SR, numberOfChannels: 1, length, getChannelData: () => ch,
    }),
  });
  const record = await session.loadSource(url);
  assert.ok(record && !record.retired);
  const cached = studioPeaksFor(url);
  assert.ok(cached, 'loadSource published real peaks under the bufferReference');
  assert.equal(cached.bucketFrames, 256);
  // The module uses the DAW's own cache function, from real decoded PCM.
  const same = computePeaks([ch, ch]);
  assert.equal(cached.max.length, same.max.length);
  assert.equal(cached.max[0], 1);
  assert.equal(studioPeaksFor('real-asset'), null, 'the asset id is not a cache key');

  const real = asset('real-asset', { setId: 'S-real', durationSec: 10 });
  real.bufferReference = url;
  const state = project({
    assets: [real],
    clips: [clip('c1', 'real-asset', 0, { durationBeats: 16 })],
  });
  const matrix = buildScore(state, { peaksFor: studioPeaksFor, mode: 'arrangement', resolution: 'bar' });
  assert.equal(matrix.peaks.source, 'browser-peaks');
  assert.equal(digits(matrix), '9900', 'four real seconds of full-scale audio read as two loud bars');
  assert.equal(matrix.lanes[0].cells.level[2], 0, 'the real silent half reads 0, not "."');
  assert.equal(matrix.lanes[0].cells.density[0], 9);
  assert.ok(!noteCodes(matrix).includes('NO_PEAKS'), 'the real cache is read, not NO_PEAKS');
});

test('the producer never loses the overview: the reduction ladder keeps 90 bars and 8 lanes', (t) => {
  const full = peaks(200, 0.6);
  const assets = [];
  const clips = [];
  for (let i = 0; i < 8; i += 1) {
    assets.push(asset(`a${i}`, { setId: `S${i}`, role: i < 4 ? 'vocals' : 'other', durationSec: 200 }));
    clips.push(clip(`c${i}`, `a${i}`, i, { durationBeats: 360 }));
  }
  // Four vocalists with a phrase every half bar for 90 bars, repeated words.
  const table = {};
  for (let v = 0; v < 4; v += 1) {
    const list = [];
    for (let bar = 0; bar < 90; bar += 1) {
      for (const half of [0, 2]) {
        const beat = bar * 4 + half;
        list.push(W(half === 0 ? 'hold' : 'on', beat * 0.5, beat * 0.5 + 0.2, 0.82));
      }
    }
    table[`S${v}`] = list;
  }
  const state = project({ assets, clips });
  const matrix = buildScore(state, {
    peaksFor: () => full, wordsFor: lookup(table), mode: 'arrangement', resolution: 'bar',
  });
  assert.equal(matrix.bars, 90);
  assert.equal(matrix.lanes.length, 8);
  assert.equal(matrix.lanes[0].phrases.length, 180, 'the full phrase list is far too big for the payload');

  const cold = toProducerScore(matrix);
  assert.ok(!JSON.stringify(cold).includes('hold'), 'the default stays words-free');

  const hot = toProducerScore(matrix, { includeWords: true });
  const bytes = new TextEncoder().encode(JSON.stringify(hot)).length;
  assert.ok(!hot.error, JSON.stringify(hot).slice(0, 200));
  assert.ok(bytes <= 4096, `reduced payload is ${bytes} bytes`);
  assert.equal(hot.bars, 90);
  assert.equal(hot.lanes.length, 8);
  for (const lane of hot.lanes) {
    assert.ok(lane.c.length * hot.cellBars >= 90, `lane ${lane.i} still covers all 90 bars`);
    assert.equal(lane.density.length, lane.c.length, 'density is reduced with the level cells');
  }
  assert.ok(Array.isArray(hot.reduced) && hot.reduced.length > 0, 'the payload names its reductions');
  assert.ok(hot.reduced.includes('phrase-text'), `reductions: ${hot.reduced.join(', ')}`);
  assert.ok(!JSON.stringify(hot).includes('hold'), 'the words were given up first');
  t.diagnostic(`90 bars x 8 lanes, 4 vocalists with 720 phrases, includeWords: ${bytes} bytes, reduced: ${hot.reduced.join(', ')}, cellBars=${hot.cellBars}`);
});

test('quarter resolution over 8 lanes x 90 bars builds in one pass, well under 50 ms', (t) => {
  const full = peaks(200, 0.6);
  const assets = [];
  const clips = [];
  for (let i = 0; i < 8; i += 1) {
    assets.push(asset(`a${i}`, { setId: `S${i}`, role: i % 2 ? 'drums' : 'vocals', durationSec: 200 }));
    clips.push(clip(`c${i}`, `a${i}`, i, { durationBeats: 360 }));
  }
  // Dense automation (the 48-point lane cap) on every lane is the expensive
  // case: the gain must not be re-sorted eight times per cell.
  const tracks = {};
  for (let i = 0; i < 8; i += 1) {
    tracks[i] = { gainPoints: Array.from({ length: 48 }, (_, k) => ({ beat: (k * 360) / 48, db: -24 + (k % 5) * 6 })) };
  }
  const state = project({ assets, clips, tracks });
  const opts = { peaksFor: () => full, mode: 'arrangement', resolution: 'quarter' };
  buildScore(state, opts); // warm the JIT and the peaks normalisation path
  // Best of five: the budget is about the code, not a loaded test machine.
  let matrix = null;
  let elapsed = Infinity;
  for (let run = 0; run < 5; run += 1) {
    const started = performance.now();
    matrix = buildScore(state, opts);
    elapsed = Math.min(elapsed, performance.now() - started);
  }
  assert.equal(matrix.lanes.length, 8);
  assert.equal(matrix.lanes[0].cells.level.length, 1440);
  assert.ok(elapsed < 50, `buildScore took ${elapsed.toFixed(1)} ms`);
  t.diagnostic(`8 lanes x 90 bars at quarter resolution (48-point automation each): ${elapsed.toFixed(1)} ms`);
});

test('bar resolution over a four-minute clip on 8 lanes reads each window once, under 50 ms', (t) => {
  const seconds = 4 * 60;
  // Real browser peaks: 256 frames per bucket at 48 kHz (~5.33 ms), so a four
  // minute stem is one 45 000-bucket array read over a whole bar's span.
  const full = peaks(seconds, 0.6);
  const assets = [];
  const clips = [];
  for (let i = 0; i < 8; i += 1) {
    assets.push(asset(`a${i}`, { setId: `S${i}`, role: i % 2 ? 'drums' : 'vocals', durationSec: seconds }));
    clips.push(clip(`c${i}`, `a${i}`, i, { durationBeats: (seconds / 60) * 120 }));
  }
  const state = project({ assets, clips });
  const opts = { peaksFor: () => full, mode: 'arrangement', resolution: 'bar' };
  buildScore(state, opts); // warm the JIT and the peaks normalisation path
  // Best of five: the budget is about the code, not a loaded test machine.
  let matrix = null;
  let elapsed = Infinity;
  for (let run = 0; run < 5; run += 1) {
    const started = performance.now();
    matrix = buildScore(state, opts);
    elapsed = Math.min(elapsed, performance.now() - started);
  }
  assert.equal(matrix.bars, 120);
  assert.ok(matrix.lanes.every((lane) => lane.cells.level.length === 120));
  assert.ok(elapsed < 50, `buildScore took ${elapsed.toFixed(1)} ms`);
  t.diagnostic(`8 lanes x 120 bars over a 4 min clip (${full.max.length} buckets each): ${elapsed.toFixed(1)} ms`);
});

test('the module is pure: no DOM, audio context, network, model or randomness', () => {
  const text = fs.readFileSync(MODULE_PATH, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const forbidden of [
    'AudioContext', 'OfflineAudioContext', 'AudioBuffer', 'AudioWorklet',
    'document.', 'window.', 'globalThis.', 'fetch(', 'XMLHttpRequest',
    'localStorage', 'Math.random', 'Date.now', 'performance.now',
    'import(', 'producer', 'listening',
  ]) {
    assert.equal(text.includes(forbidden), false, `score-matrix.js must not use ${forbidden}`);
  }
  assert.equal(LEVEL_FLOOR_DBFS, -48);
  assert.equal(LEVEL_STEP_DB, 6);
  assert.equal(levelDigit(0), 0);
  assert.equal(levelDigit(dbToLinear(-48)), 0);
  assert.equal(levelDigit(dbToLinear(-41)), 2);
  assert.equal(levelDigit(1), 9);
});
