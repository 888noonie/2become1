// Pure vocal map and vocal plan. No audio, no model, no DOM.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createProject, makeAsset, makeClip } from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';
import { EditEngine } from '../../src/twobecomeone/studio_static/js/arrangement/edit-api.js';
import { vocalMap, vocalPlan } from '../../src/twobecomeone/studio_static/js/arrangement/vocal-map.js';

function asset(id, setId, role = 'vocals', nativeBpm = null) {
  return { ...makeAsset({ id, name: id, durationSec: 60, bufferReference: `/api/stems/${setId}/audio?name=${role}`, nativeBpm }),
    source: { stemSetId: setId, role, trackId: 't', title: 'T' } };
}

function clip(id, assetId, trackIndex, o = {}) {
  return makeClip({ id, trackIndex, assetId, timelineStartBeat: 8, durationBeats: 16, sourceOffsetSec: 10,
    stretchMode: 'manual', customStretchRatio: 1, ...o });
}

function project(assets, clips) {
  const s = createProject({ masterBpm: 120 });
  for (const a of assets) s.assets[a.id] = a;
  s.clips.push(...clips);
  return s;
}

const W = (w, start, end, p = 0.9) => ({ w, start, end, p });
const lookup = (table) => (id) => table[id] ?? [];

test('words land on beats from the clip start, in-point and rate', () => {
  const s = project([asset('a', 'S1')], [clip('c1', 'a', 0)]);
  const [m] = vocalMap(s, lookup({ S1: [W('hi', 12, 12.5), W('before', 5, 6), W('after', 30, 31)] }));
  assert.equal(m.clipId, 'c1');
  assert.equal(m.stemSetId, 'S1');
  assert.deepEqual(m.words, [{ w: 'hi', startBeat: 12, endBeat: 13, p: 0.9 }]);
});

test('rate 2 halves the timeline distance; slip moves the window', () => {
  const fast = project([asset('a', 'S1')], [clip('c1', 'a', 0, { customStretchRatio: 2 })]);
  const words = lookup({ S1: [W('x', 12, 13)] });
  assert.deepEqual(vocalMap(fast, words)[0].words.map((x) => [x.startBeat, x.endBeat]), [[10, 11]]);
  const slipped = project([asset('a', 'S1')], [clip('c1', 'a', 0, { sourceOffsetSec: 12 })]);
  assert.deepEqual(vocalMap(slipped, words)[0].words.map((x) => x.startBeat), [8]);
});

test('a trimmed clip drops outside words and clips a cut word to the edge', () => {
  const s = project([asset('a', 'S1')], [clip('c1', 'a', 0, { durationBeats: 4 })]); // window 10..12
  const [m] = vocalMap(s, lookup({ S1: [W('in', 10.5, 11), W('cut', 11.5, 12.5), W('out', 12, 13)] }));
  assert.deepEqual(m.words.map((x) => [x.w, x.startBeat, x.endBeat]), [['in', 9, 10], ['cut', 11, 12]]);
});

test('only vocal clips are mapped; unknown tempo and missing words say why', () => {
  const s = project(
    [asset('a', 'S1'), asset('d', 'S1', 'drums'), asset('b', 'S2', 'vocals', null)],
    [clip('c1', 'a', 0), clip('c2', 'd', 1), clip('c3', 'b', 2, { stretchMode: 'beat_sync', customStretchRatio: null })],
  );
  const map = vocalMap(s, lookup({ S1: [W('a', 11, 11.5)] }));
  assert.deepEqual(map.map((m) => m.clipId), ['c1', 'c3']);
  assert.match(map[1].note, /rate unknown/);
  assert.equal(vocalMap(project([asset('a', 'S9')], [clip('c1', 'a', 0)]), lookup({}))[0].note, 'no transcript for this stem');
});

function twoVocals(extra = {}) {
  const s = project([asset('a', 'S1'), asset('b', 'S2')], [clip('lead', 'a', 0), clip('back', 'b', 1, extra)]);
  const words = lookup({
    S1: [W('one', 10, 10.5), W('two', 10.5, 11), W('three', 14, 14.5)],
    S2: [W('ooh', 10.5, 11), W('ah', 16, 16.5)],
  });
  return { s, words };
}

test('lead mode ducks and softens backing, and every command is valid and reversible', () => {
  const { s, words } = twoVocals();
  const plan = vocalPlan(s, words, 'lead', 'lead');
  assert.deepEqual(plan.commands.map((c) => c.name), ['setClipGain', 'setClipFades', 'setTrackGainEnvelope']);
  assert.equal(plan.commands[0].args.clipId, 'back');
  assert.equal(plan.commands[0].args.gainDb, -4);
  assert.ok(plan.lines.length >= 3);
  const engine = new EditEngine({ project: s });
  const before = engine.snapshot();
  engine.run({ name: 'batch', args: { commands: plan.commands } });
  assert.equal(engine.snapshot().clips.find((c) => c.id === 'back').clipGainDb, -4);
  engine.undo();
  assert.deepEqual(engine.snapshot(), before);
});

test('lead mode is idempotent once applied and never touches the lead', () => {
  const { s, words } = twoVocals({ clipGainDb: -6, fadeInBeats: 2, fadeOutBeats: 2 });
  s.tracks[1].gainPoints = [{ beat: 1, db: -1 }];
  const plan = vocalPlan(s, words, 'lead', 'lead');
  assert.deepEqual(plan.commands, []);
  assert.match(plan.lines.at(-1), /No edit is needed/);
});

test('duet matches level, pans lanes apart and keeps automation and pans it finds', () => {
  const { s, words } = twoVocals({ clipGainDb: -5 });
  const plan = vocalPlan(s, words, 'duet', 'lead');
  assert.deepEqual(plan.commands.map((c) => c.name), ['setClipGain', 'setTrackPan', 'setTrackPan']);
  assert.deepEqual(plan.commands.slice(1).map((c) => [c.args.trackIndex, c.args.pan]), [[0, -0.35], [1, 0.35]]);
  new EditEngine({ project: s }).run({ name: 'batch', args: { commands: plan.commands } });

  s.tracks[1].panPoints = [{ beat: 0, pan: 0.2 }];
  const kept = vocalPlan(s, words, 'duet', 'lead');
  assert.ok(!kept.commands.some((c) => c.name === 'setTrackPan' && c.args.trackIndex === 1));
  assert.ok(kept.lines.some((l) => /keeps its pan/.test(l)));
});

test('duet on one lane moves the partner to an empty lane at the same beat', () => {
  const s = project([asset('a', 'S1'), asset('b', 'S2')], [clip('lead', 'a', 0), clip('back', 'b', 0)]);
  const plan = vocalPlan(s, lookup({ S1: [W('x', 10, 11)], S2: [W('y', 10, 11)] }), 'duet', 'lead');
  assert.deepEqual(plan.commands[0], { name: 'moveClip', args: { clipId: 'back', newTrackIndex: 1, newStartBeat: 8 } });
  assert.ok(plan.lines.some((l) => /overlap for/.test(l)));
  new EditEngine({ project: s }).run({ name: 'batch', args: { commands: plan.commands } });
});

test('refusals: one vocal clip, wrong lead, bad mode', () => {
  const s = project([asset('a', 'S1')], [clip('lead', 'a', 0)]);
  assert.deepEqual(vocalPlan(s, lookup({}), 'duet', 'lead').commands, []);
  assert.match(vocalPlan(s, lookup({}), 'duet', 'nope').lines[0], /not a vocal clip/);
  assert.match(vocalPlan(s, lookup({}), 'chorus', 'lead').lines[0], /Unknown mode/);
  assert.match(vocalPlan(createProject(), lookup({}), 'lead').lines[0], /no vocal clips/);
});

test('section origin and clip slip both offset absolute word times', () => {
  const a = asset('a', 'S1');
  a.source.section = { startSec: 30, seconds: 60 };
  const s = project([a], [clip('c1', 'a', 0)]);
  const [m] = vocalMap(s, lookup({ S1: [W('wrong', 10, 11), W('right', 40, 41)] }));
  assert.deepEqual(m.words, [{ w: 'right', startBeat: 8, endBeat: 10, p: 0.9 }]);
});

test('duet switches foreground on overlapping phrases and preserves existing automation', () => {
  const { s } = twoVocals();
  const words = () => [W('one', 10, 11), W('two', 13, 14)];
  const curves = () => vocalPlan(s, words, 'duet', 'lead').commands.filter(c => c.name === 'setTrackGainEnvelope');
  assert.deepEqual(curves().map(c => [c.args.trackIndex, c.args.points[1].beat]), [[1, 8], [0, 14]]);
  s.tracks[1].gainPoints = [{ beat: 0, db: -3 }];
  assert.deepEqual(curves().map(c => c.args.trackIndex), [0]);
  s.assets.b.source.stemSetId = 'S1';
  assert.deepEqual(vocalPlan(s, words, 'duet', 'lead').commands, []);
});
