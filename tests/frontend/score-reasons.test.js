// tests/frontend/score-reasons.test.js — 2E-1: explainOpening, producerScoreFor, scoreUsedLine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { explainOpening, producerScoreFor, scoreUsedLine } from '../../src/twobecomeone/studio_static/js/arrangement/score-reasons.js';
import { SCORE_VERSION, NO_CELL } from '../../src/twobecomeone/studio_static/js/arrangement/score-matrix.js';

const U = (digits) => Uint8Array.from([...digits].map((d) => (d === '.' ? NO_CELL : Number(d))));
function lane(index, role, group, level, density, extra = {}) {
  return {
    index, role,
    track: { name: `L${index}`, group, audible: extra.audible ?? true },
    clips: extra.clips ?? [{ clipId: `c${index}` }],
    cells: { level: U(level), density: U(density) },
    phrases: extra.phrases ?? [], onsets: extra.onsets ?? null,
  };
}
const matrixOf = (lanes, notes = []) => ({
  version: SCORE_VERSION, mode: 'arrangement', resolution: 'bar', beatsPerBar: 4, bars: lanes[0].cells.level.length, lanes, notes,
});
// 16-bar song. Vocal A: phrase ends bar 8 (beat 32), next starts bar 13 (beat 48), bars 9-12 empty.
const phrases = [{ startBeat: 0, endBeat: 32, text: 'hello world' }, { startBeat: 48, endBeat: 64, text: 'again' }];
const vocA = (over = {}) => lane(0, 'vocals', 'A', '9999999900009999', '9999999900009999', { phrases, ...over });
const drums = (over) => lane(1, 'drums', 'A', '7777777777777777', '8888888888888888', over);
const bass = () => lane(2, 'bass', 'A', '6666666666666666', '5555555555555555');
const vocB = () => lane(3, 'vocals', 'B', '0000000000000000', '0000000000000000', { phrases: [{ startBeat: 0, endBeat: 4, text: 'x' }] });

test('free window: vocal-opening, sentence matches facts, no musical character words', () => {
  const m = matrixOf([vocA(), drums(), bass(), vocB()]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(facts.kind, 'vocal-opening');
  assert.equal(facts.freeBars, 4);
  assert.equal(facts.measuredFree, true);
  assert.equal(facts.phraseBefore.bar, 7);
  assert.equal(facts.phraseAfter.bar, 12);
  assert.equal(facts.drums, null);
  assert.deepEqual(facts.others.map((o) => o.lane), [1, 2, 3]);
  assert.equal(facts.others[0].meanLevel, 7);
  assert.match(sentence, /^Bars 9–12: room for another singer\./);
  assert.match(sentence, /ends in bar 8 and the next starts in bar 13/);
  assert.match(sentence, /drums busy \(level 7, density 8\)/);
  assert.match(sentence, /bass sparse|bass busy/);
  assert.match(sentence, /B vocals silent \(measured\)/);
  assert.doesNotMatch(sentence, /sustain|groove/i);
  assert.equal(facts.phraseBefore.text, 'hello world');
});

test('density 6 is busy, 5 is sparse; silent needs level 0 and density 0', () => {
  const m = matrixOf([vocA(), lane(1, 'drums', 'A', '6666666666666666', '6666666666666666'), lane(2, 'bass', 'A', '5555555555555555', '5555555555555555'), lane(3, 'other', 'A', '0000000000000000', '0000000000000000')]);
  const { sentence } = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.match(sentence, /drums busy/);
  assert.match(sentence, /bass sparse/);
  assert.match(sentence, /other silent \(measured\)/);
});

test('busy window: unknown, says which bar has activity', () => {
  const m = matrixOf([vocA(), drums()]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBar: 6, toBar: 10 });
  assert.equal(facts.measuredFree, false);
  assert.equal(facts.kind, 'unknown');
  assert.match(sentence, /^Bars 7–10: can't confirm this space\./);
  assert.match(sentence, /Not measured free: bars 9, 10, 11 and 12 on A vocals have activity|Not measured free: .*bar/);
  assert.match(sentence, /^Bars 7\u201310: can't confirm this space\. Not measured free: bars? /);
});

test('instrumental-opening: every vocal lane free, target an instrument lane', () => {
  const m = matrixOf([lane(0, 'vocals', 'A', '0000000000000000', '0000000000000000', { phrases }), lane(1, 'drums', 'A', '0000000000000000', '0000000000000000'), bass()]);
  const r = explainOpening(m, { lane: 1, fromBar: 2, toBar: 4 });
  assert.equal(r.facts.kind, 'instrumental-opening');
  assert.match(r.sentence, /room for a solo or an instrumental answer/);
});

test('another vocal lane active: not a vocal opening', () => {
  const m = matrixOf([vocA(), lane(3, 'vocals', 'B', '9999999999999999', '9999999999999999', { phrases: [{ startBeat: 0, endBeat: 64, text: 'q' }] })]);
  assert.equal(explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 }).facts.kind, 'unknown');
});

test('full break: every lane measured free', () => {
  const z = '0000000000000000';
  const m = matrixOf([vocA(), lane(1, 'drums', 'A', z, z), lane(2, 'bass', 'A', z, z)]);
  const r = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(r.facts.kind, 'full-break');
  assert.match(r.sentence, /the whole arrangement drops out/);
});

test('NO_PEAKS on another lane: unknown, never called space', () => {
  const m = matrixOf([vocA(), lane(1, 'drums', 'A', '................', '................')], [{ code: 'NO_PEAKS', lane: 1 }]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(facts.kind, 'unknown');
  assert.equal(facts.measuredFree, true, 'the target lane itself measured free');
  assert.ok(facts.notes.some((n) => n.code === 'NO_PEAKS' && n.lane === 1));
  assert.equal(facts.others[0].meanLevel, null);
  assert.match(sentence, /drums not measured/);
  assert.doesNotMatch(sentence, /drums silent/);
});

test('NO_PEAKS on the target lane: not measured free, plainly', () => {
  const m = matrixOf([vocA({}), drums()]);
  m.lanes[0].cells.level[9] = NO_CELL; m.lanes[0].cells.density[9] = NO_CELL;
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(facts.measuredFree, false);
  assert.equal(facts.kind, 'unknown');
  assert.match(sentence, /Not measured free: no waveform is loaded for bar 10/);
});

test('muted lane is reported as muted, not empty', () => {
  const m = matrixOf([vocA(), lane(1, 'drums', 'A', '................', '................', { audible: false })], [{ code: 'MUTED', lane: 1 }]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(facts.others[0].muted, true);
  assert.ok(facts.notes.some((n) => n.code === 'MUTED' && n.lane === 1));
  assert.match(sentence, /drums muted/);
  const mt = matrixOf([vocA({ audible: false })]);
  const r = explainOpening(mt, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(r.facts.measuredFree, false);
  assert.match(r.sentence, /vocals is muted|is muted, so its bars are not heard/);
});

test('missing transcription is not silence', () => {
  const m = matrixOf([vocA({ phrases: [] }), drums()], [{ code: 'NO_TRANSCRIPT', lane: 0 }]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(facts.transcript.available, false);
  assert.equal(facts.phraseBefore, null);
  assert.ok(facts.notes.some((n) => n.code === 'NO_TRANSCRIPT'));
  assert.match(sentence, /no transcription for this lane/);
  assert.doesNotMatch(sentence, /silent|singer is/);
  // the lane measured free from level and density alone, so the kind still rests on peaks
  assert.equal(facts.measuredFree, true);
});

test('window at the song start and at the song end', () => {
  const start = matrixOf([lane(0, 'vocals', 'A', '0009999999999999', '0009999999999999', { phrases: [{ startBeat: 12, endBeat: 64, text: 'a' }] }), drums()]);
  const s = explainOpening(start, { lane: 0, fromBar: 0, toBar: 3 });
  assert.equal(s.facts.phraseBefore, null);
  assert.match(s.sentence, /start of the song/);
  assert.match(s.sentence, /next starts in bar 4/);
  const end = matrixOf([lane(0, 'vocals', 'A', '9999999999990000', '9999999999990000', { phrases: [{ startBeat: 0, endBeat: 48, text: 'a' }] }), drums()]);
  const e = explainOpening(end, { lane: 0, fromBar: 12, toBar: 20 });
  assert.equal(e.facts.toBar, 16, 'clamped to the song');
  assert.equal(e.facts.phraseAfter, null);
  assert.match(e.sentence, /ends in bar 12/);
  assert.match(e.sentence, /end of the song/);
});

test('onsets requested: drums count in the window, else null', () => {
  const onsets = [{ beat: 33 }, { beat: 40 }, { beat: 47.5 }, { beat: 50 }];
  const m = matrixOf([vocA(), drums({ onsets })]);
  const r = explainOpening(m, { lane: 0, fromBar: 8, toBar: 12 });
  assert.equal(r.facts.drums, 3);
  assert.match(r.sentence, /onsets estimated in the window: 3/);
});

test('bad input is refused', () => {
  const m = matrixOf([vocA()]);
  assert.throws(() => explainOpening(m, { lane: 9, fromBar: 0, toBar: 1 }), RangeError);
  assert.throws(() => explainOpening(m, { lane: 0, fromBar: 4, toBar: 4 }), RangeError);
  assert.throws(() => explainOpening({ ...m, resolution: 'beat' }, { lane: 0, fromBar: 0, toBar: 1 }), RangeError);
});

// ---- beat resolution: the opening's exact beats
const beatLane = (index, role, group, level, density, extra = {}) => ({
  index,
  role,
  track: { name: `L${index}`, group, audible: extra.audible ?? true },
  clips: extra.clips ?? [{ clipId: `c${index}`, startBeat: 0, endBeat: level.length }],
  cells: { stepBeats: 1, level: U(level), density: U(density) },
  phrases: extra.phrases ?? [],
  onsets: extra.onsets ?? null,
});
const beatMatrixOf = (lanes, notes = []) => ({
  version: SCORE_VERSION,
  mode: 'arrangement',
  resolution: 'beat',
  beatsPerBar: 4,
  beats: lanes[0].cells.level.length,
  bars: lanes[0].cells.level.length / 4,
  lanes,
  notes,
});
const freeA = (over = {}) => beatLane(0, 'vocals', 'A', '8888000088888888', '8888000088888888', {
  phrases: [{ startBeat: 0, endBeat: 4, text: 'hello world' }],
  ...over,
});

test('beat mode: free window, freeBeats, and positions in bar and beat', () => {
  const m = beatMatrixOf([
    freeA(),
    beatLane(1, 'drums', 'A', '7777777777777777', '8888888888888888'),
    beatLane(3, 'vocals', 'B', '0000000000000000', '0000000000000000', { phrases: [{ startBeat: 0, endBeat: 1, text: 'x' }] }),
  ]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBeat: 4, toBeat: 8 });
  assert.equal(facts.kind, 'vocal-opening');
  assert.equal(facts.fromBeat, 4);
  assert.equal(facts.toBeat, 8);
  assert.equal(facts.freeBeats, 4);
  assert.equal(facts.freeBars, undefined, 'beat facts speak beats, not bars');
  assert.equal(facts.measuredBeats, 4);
  assert.equal(facts.uncoveredBeats, 0);
  assert.equal(facts.measuredFree, true);
  assert.equal(facts.vocalLanesFree, true);
  assert.equal(facts.vocalLanesUnmeasured, false);
  assert.equal(facts.phraseBefore.bar, 1);
  assert.equal(facts.phraseBefore.beat, 0);
  assert.equal(facts.phraseBefore.at, 'bar 2');
  assert.match(sentence, /^Bar 2 to bar 3: room for another singer\./);
  assert.match(sentence, /the phrase before ends at bar 2/);
  assert.match(sentence, /B vocals silent \(measured\)/);
  assert.match(sentence, /drums busy \(level 7, density 8\)/);
  assert.doesNotMatch(sentence, /sustain|groove/i);
});

test('beat mode: activity is named at the exact beats', () => {
  const m = beatMatrixOf([beatLane(0, 'vocals', 'A', '8888088000000000', '8888099000000000'), beatLane(1, 'drums', 'A', '7777777777777777', '8888888888888888')]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBeat: 4, toBeat: 8 });
  assert.equal(facts.measuredFree, false);
  assert.equal(facts.kind, 'unknown');
  assert.match(sentence, /^Bar 2 to bar 3: can't confirm this space\./);
  assert.match(sentence, /Not measured free: bar 2, beats 2–3 on A vocals have activity\./);
});

test('beat mode: a half-beat start keeps the Studio wording, and a cross-bar run reads as two positions', () => {
  const m = beatMatrixOf([beatLane(0, 'vocals', 'A', '8888000000000000', '8888000000000000'), beatLane(1, 'drums', 'A', '7777777777777777', '8888888888888888')]);
  const free = explainOpening(m, { lane: 0, fromBeat: 7.5, toBeat: 12 });
  assert.equal(free.facts.freeBeats, 4.5);
  assert.match(free.sentence, /^Bar 2, beat 4½ to bar 4: room for another singer\./);
  const busy = explainOpening(beatMatrixOf([beatLane(0, 'vocals', 'A', '0008880000000000', '0008880000000000')]), { lane: 0, fromBeat: 0, toBeat: 8 });
  assert.match(busy.sentence, /Not measured free: bar 1, beat 4 to bar 2, beat 3 on A vocals have activity\./);
});

test('beat mode: "." under a clip is unmeasured; with no clip it is uncovered, not unmeasured', () => {
  const a = beatLane(0, 'vocals', 'A', '888800.0........', '888800.0........', {
    clips: [{ clipId: 'c0', startBeat: 0, endBeat: 8 }],
    phrases: [{ startBeat: 0, endBeat: 4, text: 'held' }],
  });
  const drums = beatLane(1, 'drums', 'A', '............7777', '............8888', {
    clips: [{ clipId: 'c1', startBeat: 12, endBeat: 16 }],
  });
  const m = beatMatrixOf([a, drums]);

  // Beat 6 is covered by A's clip and has no peaks: unmeasured, never space.
  const covered = explainOpening(m, { lane: 0, fromBeat: 4, toBeat: 8 });
  assert.equal(covered.facts.measuredFree, false);
  assert.ok(covered.facts.notes.some((n) => n.code === 'NO_PEAKS' && n.lane === 0 && n.beats.includes(6)));
  assert.match(covered.sentence, /no waveform is loaded for bar 2, beat 3 on A vocals/);

  // Beats 8-11 have no clip at all: nothing is placed, so nothing sounds, and
  // they are NOT called unmeasured. The drums have no clip there either: that is
  // not a measurement of silence, so it is never called "silent (measured)".
  const open = explainOpening(m, { lane: 0, fromBeat: 8, toBeat: 12 });
  assert.equal(open.facts.measuredFree, true);
  assert.equal(open.facts.kind, 'full-break');
  assert.equal(open.facts.measuredBeats, 0);
  assert.equal(open.facts.uncoveredBeats, 4);
  assert.ok(!open.facts.notes.some((n) => n.code === 'NO_PEAKS' && n.lane === 0));
  assert.match(open.sentence, /A vocals measures free here \(level 0, density 0\)/);
  const drumFacts = open.facts.others.find((o) => o.lane === 1);
  assert.equal(drumFacts.meanLevel, 0);
  assert.equal(drumFacts.unmeasured, false);
  assert.equal(drumFacts.measuredBeats, 0);
  assert.match(open.sentence, /drums has no clip here/);
  assert.doesNotMatch(open.sentence, /drums silent \(measured\)/);
  assert.doesNotMatch(open.sentence, /drums not measured/);
  // Where the drums DO have a measured silent cell, the measured wording stays.
  const later = explainOpening(beatMatrixOf([a, beatLane(1, 'drums', 'A', '................', '................', {
    clips: [{ clipId: 'c1', startBeat: 0, endBeat: 16 }],
  })].map((l, i) => (i === 1 ? { ...l, cells: { ...l.cells, level: U('0000000000000000'), density: U('0000000000000000') } } : l))), { lane: 0, fromBeat: 8, toBeat: 12 });
  assert.match(later.sentence, /drums silent \(measured\)/);
});

test('beat mode: a muted lane is unmeasured, never space', () => {
  const m = beatMatrixOf([
    freeA(),
    beatLane(1, 'drums', 'A', '................', '................', { audible: false }),
  ], [{ code: 'MUTED', lane: 1 }]);
  const { facts, sentence } = explainOpening(m, { lane: 0, fromBeat: 4, toBeat: 8 });
  assert.equal(facts.others[0].muted, true);
  assert.equal(facts.others[0].free, false);
  assert.equal(facts.kind, 'unknown');
  assert.match(sentence, /drums muted/);
});

test('beat mode refuses a bar window, an empty window and another resolution', () => {
  const m = beatMatrixOf([beatLane(0, 'vocals', 'A', '0000000000000000', '0000000000000000')]);
  assert.throws(() => explainOpening(m, { lane: 0, fromBar: 0, toBar: 1 }), RangeError);
  assert.throws(() => explainOpening(m, { lane: 0, fromBeat: 4, toBeat: 4 }), RangeError);
  assert.throws(() => explainOpening(m, { lane: 0, fromBeat: 20, toBeat: 24 }), RangeError);
  assert.throws(() => explainOpening({ ...m, resolution: 'quarter' }, { lane: 0, fromBeat: 0, toBeat: 1 }), RangeError);
});

// ---- producerScoreFor
test('producerScoreFor: no clips -> null; builder error -> null and logged; never throws', () => {
  assert.equal(producerScoreFor({ state: { clips: [] } }), null);
  const logged = [];
  const bad = { state: { clips: [{ id: 'c' }] } };
  assert.equal(producerScoreFor(bad, { log: (...a) => logged.push(a) }), null);
  assert.equal(logged.length, 1);
  assert.equal(producerScoreFor(null), null);
});

// ---- scoreUsedLine
test('scoreUsedLine: only from scoreUsed; words, reductions, unmeasured, not used, no clips', () => {
  assert.equal(scoreUsedLine(null), '');
  assert.equal(scoreUsedLine({ bars: 16, words: false, reduced: [] }), 'Read the Living Score: 16 bars, timing only.');
  assert.equal(scoreUsedLine({ bars: 1, words: true }), 'Read the Living Score: 1 bar, with words.');
  assert.match(scoreUsedLine({ bars: 64, words: false, reduced: ['cells-2-bar'] }), /timing only, at 2-bar detail\./);
  const sent = { score: { notes: ['NO_PEAKS@lane1'] }, noClips: false };
  assert.match(scoreUsedLine({ bars: 8, words: false, reduced: [] }, sent), /; some stems not measured\.$/);
  assert.equal(scoreUsedLine(null, sent), 'Living Score not used.');
  assert.equal(scoreUsedLine(undefined, { score: null, noClips: true }), 'No Living Score yet (no clips).');
  assert.equal(scoreUsedLine(undefined, { score: null, noClips: false }), '');
});

// ---- 2E-2: includeWords and the wordsReason wordings
test('scoreUsedLine: every wordsReason, from the server answer only', () => {
  const line = (wordsReason, extra = {}) => scoreUsedLine({ bars: 8, reduced: [], words: wordsReason === 'allowed', wordsReason, ...extra });
  assert.equal(line('allowed'), 'Read the Living Score: 8 bars, with lyrics.');
  assert.equal(line('setting-off'), 'Read the Living Score: 8 bars, timing only.');
  assert.equal(line('cloud-not-allowed'), 'Read the Living Score: 8 bars, timing only: lyrics stay with local models.');
  assert.equal(line('tool-route'), 'Read the Living Score: 8 bars, timing only: the tool-using Producer never gets lyrics unless you allow cloud.');
  assert.equal(line('no-words'), 'Read the Living Score: 8 bars, timing only (no lyrics included in the model score).');
  assert.equal(scoreUsedLine({ bars: 8, reduced: [], words: false, wordsReason: 'allowed' }), 'Read the Living Score: 8 bars, with lyrics.', 'the reason wins over the bare flag');
  assert.match(scoreUsedLine({ bars: 8, reduced: ['cells-2-bar'], wordsReason: 'allowed' }), /with lyrics, at 2-bar detail\.$/);
});

test('scoreUsedLine: wordsSent says lyrics went, and to which model; not sent says nothing more', () => {
  const used = { bars: 8, reduced: [], words: true, wordsReason: 'allowed' };
  assert.equal(scoreUsedLine(used, undefined, { privacy: { wordsSent: true }, model: 'gpt:cloud' }), 'Read the Living Score: 8 bars, with lyrics. Lyrics were sent to the model gpt:cloud.');
  assert.equal(scoreUsedLine(used, undefined, { privacy: { wordsSent: false }, model: 'gpt:cloud' }), 'Read the Living Score: 8 bars, with lyrics.');
  assert.equal(scoreUsedLine(used, undefined, { privacy: { wordsSent: true } }), 'Read the Living Score: 8 bars, with lyrics. Lyrics were sent to the model.');
});

test('a reduced model score can coexist with lyrics sent separately', () => {
  const line = scoreUsedLine({ bars: 155, wordsReason: 'no-words', reduced: ['phrase-text'] },
    undefined, { privacy: { wordsSent: true }, model: 'example' });
  assert.match(line, /lyrics omitted from the model score to fit the size limit/);
  assert.match(line, /Lyrics were sent to the model example/);
});
