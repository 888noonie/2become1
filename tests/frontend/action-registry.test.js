// tests/frontend/action-registry.test.js — THE SELECTOR, Phase 1.5: the bridge.
//
// The browser half of actions.json: validation, bar-to-beat conversion through
// the project's meter, tiering, and carrying out free / confirmed items through
// the real DawSession and EditEngine. Nothing here touches a network; the
// session's fetch is a fake that stores saved arrangements in memory.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  loadActions, validateControl, planTurn, runFree, runConfirmed, ownerButton,
} from '../../src/twobecomeone/studio_static/js/arrangement/action-registry.js';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';
import { createProject } from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';
import { EditEngine } from '../../src/twobecomeone/studio_static/js/arrangement/edit-api.js';
import { setupDom, teardownDom } from './helpers/dom.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { FakeAudioContext, installFakeWorkletGlobal } from './arrangement/helpers/fake-audio.js';

installFakeWorkletGlobal();

const SR = 48000;
const stem = (name = 'B Drums', durationSec = 60) => ({ name, durationSec, nativeBpm: 120, bufferReference: `/api/stems/s/audio?name=${name}` });
const ctl = (name, args = {}, why = 'because') => ({ type: 'control', name, args, why });

/** A session over an in-memory "server" of saved arrangements and a fake engine. */
function make({ saved = [], clips = true, timeSignature = null } = {}) {
  // The in-memory "server": saved arrangements by id (the first ones are id-0, id-1 ...).
  const store = new Map(saved.map((n, i) => [`id-${i}`, n]));
  const puts = [];
  const engines = [];
  class FakeEngine {
    constructor(ctx, plan, buffers, options) { this.options = options; this.phase = 'stopped'; engines.push(this); }
    async prepare() { this.options.onParked?.(0); }
    state() { return { phase: this.phase, loop: null, epoch: 0 }; }
    play() { this.phase = 'playing'; }
    stop() { this.phase = 'stopped'; }
    pause() { this.phase = 'stopped'; }
    seek() {}
    setLoop() {}
    outputDelaySec() { return 0; }
    playheadAt() { return 0; }
    async replacePlan() { return { reseeked: false }; }
    dispose() {}
  }
  const fetchImpl = async (url, init = {}) => {
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
    if (url === '/api/arrangements') return reply(200, { items: [...store.entries()].map(([id, name]) => ({ id, name, clipCount: 0 })) });
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      const id = url.split('/').pop();
      puts.push({ url, id, name: body.name });
      store.set(id, body.name); // a PUT to an existing id REPLACES that arrangement, as the server does
      return reply(200, {});
    }
    return reply(404, {});
  };
  const s = new DawSession({
    fetchImpl,
    decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 1, length: SR, getChannelData: () => new Float32Array(SR) }),
    createContext: () => new FakeAudioContext(),
    RealtimeEngine: FakeEngine, renderOffline: async () => { throw new Error('unused'); },
    StretchFactory: () => null, modules: {}, randomId: () => 'r1',
  });
  if (timeSignature) s.edit = new EditEngine({ project: createProject({ timeSignature }) });
  if (clips) {
    s.edit.run({ name: 'setTrackName', args: { trackIndex: 5, name: 'B Drums' } });
    s.edit.run({ name: 'setTrackName', args: { trackIndex: 0, name: 'A Vocals' } });
    s.edit.loadStemToTrack(5, stem(), undefined);
    s.edit.loadStemToTrack(0, stem('A Vocals'), undefined);
  }
  return { s, puts, engines, store };
}
const firstClip = (s) => s.state.clips.find((c) => c.trackIndex === 5);

// ------------------------------------------------------------------ descriptor coverage

/** Smallest valid argument value for a schema, so every action can be tried. */
function sample(schema, ctx) {
  if (schema.$ref === '#/lanes') return 'B2';
  if (schema.oneOf) return sample(schema.oneOf[0], ctx);
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case 'object': {
      const out = {};
      for (const key of schema.required ?? []) out[key] = key === 'clip' ? ctx.clip : sample(schema.properties[key], ctx);
      return out;
    }
    case 'array': return [];
    case 'string': return 'x'.repeat(Math.max(1, schema.minLength ?? 1));
    case 'boolean': return true;
    case 'number': case 'integer': {
      if (schema.exclusiveMinimum !== undefined) return schema.exclusiveMinimum + 1;
      if (schema.minimum !== undefined) return Math.max(schema.minimum, Math.min(schema.maximum ?? Infinity, schema.minimum <= 0 && (schema.maximum ?? 1) >= 0 ? 0 : schema.minimum));
      return 1;
    }
    default: throw new Error(`no sample for ${JSON.stringify(schema)}`);
  }
}

test('every descriptor action has a browser mapping (a new action without one fails here)', () => {
  const { s } = make();
  const ctx = { clip: firstClip(s).id };
  const { actions } = loadActions();
  assert.ok(actions.length >= 30);
  for (const action of actions) {
    const extra = action.name === 'lane_eq' ? { low_db: 0 } : {}; // at least one band is the one cross-field rule
    const out = validateControl({ type: 'control', name: action.name, args: { ...sample(action.args, ctx), ...extra }, why: 'x' }, s.state);
    assert.equal(out.ok, true, `${action.name}: ${JSON.stringify(out)}`);
    assert.equal(out.item.tier, action.tier, `${action.name} tier comes from the descriptor`);
    // every edit-command mapping names a command the real engine knows
    if (out.item.kind === 'edit') {
      const dry = s.edit.propose(out.item.command);
      assert.notEqual(dry.errors?.[0]?.code, 'UNKNOWN_COMMAND', `${action.name} -> ${out.item.command.name}`);
    }
  }
});

// ------------------------------------------------------------------ conversions

test('bars convert through the project meter: 4/4, fractional bars, and 3/4', () => {
  const four = make();
  const id = firstClip(four.s).id;
  const item = (name, args, s = four.s) => validateControl(ctl(name, args), s.state).item;
  assert.equal(item('seek', { bar: 9 }).beat, 32);
  assert.equal(item('seek', { bar: 9.5 }).beat, 34);
  assert.deepEqual(item('clip_move', { clip: id, bar: 3, lane: 'A1' }).command.args, { clipId: id, newTrackIndex: 0, newStartBeat: 8 });
  assert.deepEqual(item('set_loop', { from_bar: 2, to_bar: 4 }).command, { name: 'setLoopRange', args: { startBeat: 4, endBeat: 12 } });

  const three = make({ timeSignature: [3, 4] });
  const tid = firstClip(three.s).id;
  const t3 = (name, args) => item(name, args, three.s);
  assert.equal(t3('seek', { bar: 3 }).beat, 6);
  assert.equal(t3('seek', { bar: 3.5 }).beat, 7.5);
  assert.equal(t3('set_loop', { from_bar: 2, to_bar: 5 }).command.args.endBeat, 12);
  assert.deepEqual(t3('clip_trim', { clip: tid, edge: 'start', bars: 2 }).command.args, { clipId: tid, edge: 'start', deltaBeats: 6 });
  assert.deepEqual(t3('clip_trim', { clip: tid, edge: 'end', bars: -1.5 }).command.args, { clipId: tid, edge: 'end', deltaBeats: -4.5 });
  assert.equal(t3('clip_split', { clip: tid, bar: 4 }).command.args.splitBeat, 9);
  assert.deepEqual(t3('clip_fades', { clip: tid, fade_in_bars: 1, fade_out_bars: 0.5 }).command.args, { clipId: tid, fadeInBeats: 3, fadeOutBeats: 1.5 });
  assert.deepEqual(t3('lane_gain_curve', { lane: 'B2', points: [{ bar: 1, db: -6 }, { bar: 3, db: 0 }] }).command.args,
    { trackIndex: 5, points: [{ beat: 0, db: -6 }, { beat: 6, db: 0 }] });
  assert.deepEqual(t3('lane_pan_curve', { lane: 'A1', points: [{ bar: 2, pan: 0.5 }] }).command.args, { trackIndex: 0, points: [{ beat: 3, pan: 0.5 }] });
});

test('argument mapping: EQ bands left out stay out, ratio "auto" stays "auto", lanes are track indexes, omitted fades keep the clip\'s own', () => {
  const { s } = make();
  const id = firstClip(s).id;
  const item = (name, args) => validateControl(ctl(name, args), s.state).item;
  assert.deepEqual(item('lane_eq', { lane: 'B1', mid_db: -3 }).command.args, { trackIndex: 4, eq: { midGainDb: -3 } });
  assert.deepEqual(item('lane_eq', { lane: 'A4', low_db: 2, high_db: -1 }).command.args, { trackIndex: 3, eq: { lowGainDb: 2, highGainDb: -1 } });
  assert.equal(item('clip_fit_tempo', { clip: id, ratio: 'auto' }).command.args.ratioOrAuto, 'auto');
  assert.equal(item('clip_fit_tempo', { clip: id, ratio: 1.25 }).command.args.ratioOrAuto, 1.25);
  assert.equal(item('clip_stretch_keep_source', { clip: id, ratio: 'auto' }).command.name, 'stretchClipKeepingSource');
  assert.deepEqual(item('lane_mute', { lane: 'B4', mute: true }).command, { name: 'setTrackMute', args: { trackIndex: 7, mute: true } });
  s.edit.setClipFades(id, 1, 2);
  assert.deepEqual(item('clip_fades', { clip: id, fade_out_bars: 0.25 }).command.args, { clipId: id, fadeInBeats: 1, fadeOutBeats: 1 });
  assert.equal(item('project_tempo', { bpm: 100 }).command.args.masterBpm, 100);
  assert.equal(item('clip_slip', { clip: id, source_sec: 2.5 }).command.args.sourceOffsetSec, 2.5);
  const loopClear = item('set_loop', { from_bar: 3, to_bar: 3 });
  assert.equal(loopClear.command.args.startBeat, null);
  assert.equal(loopClear.command.args.endBeat, null);
});

// ------------------------------------------------------------------ validateControl

test('validateControl refuses what the server would refuse, with a code and a sentence', () => {
  const { s } = make();
  const id = firstClip(s).id;
  const bad = (control, code) => {
    const out = validateControl(control, s.state);
    assert.equal(out.ok, false, JSON.stringify(control));
    assert.equal(out.code, code, JSON.stringify(out));
    assert.match(out.said, /\.$/);
    assert.equal(typeof out.name, 'string');
    return out;
  };
  bad(ctl('make_it_louder'), 'UNKNOWN_ACTION');
  bad({ type: 'control', name: 7, args: {} }, 'UNKNOWN_ACTION');
  bad(ctl('lane_volume', { lane: 'B2', db: 12 }), 'BAD_ARGUMENTS');
  bad(ctl('lane_volume', { lane: 'B2', db: 'loud' }), 'BAD_ARGUMENTS');
  bad(ctl('lane_volume', { lane: 'B2', db: NaN }), 'BAD_ARGUMENTS');
  bad(ctl('lane_volume', { lane: 'C1', db: -3 }), 'BAD_ARGUMENTS');
  bad(ctl('lane_volume', { lane: 'B2' }), 'BAD_ARGUMENTS');
  bad(ctl('lane_volume', { lane: 'B2', db: -3, extra: 1 }), 'BAD_ARGUMENTS');
  bad(ctl('lane_mute', { lane: 'B2', mute: 'yes' }), 'BAD_ARGUMENTS');
  bad(ctl('seek', { bar: 0 }), 'BAD_ARGUMENTS');
  bad(ctl('clip_fit_tempo', { clip: id, ratio: 0 }), 'BAD_ARGUMENTS');
  bad(ctl('clip_fit_tempo', { clip: id, ratio: 'fast' }), 'BAD_ARGUMENTS');
  bad(ctl('lane_gain_curve', { lane: 'B2', points: [{ bar: 1 }] }), 'BAD_ARGUMENTS');
  bad(ctl('lane_gain_curve', { lane: 'B2', points: Array.from({ length: 49 }, (_, i) => ({ bar: i + 1, db: 0 })) }), 'BAD_ARGUMENTS');
  bad(ctl('lane_name', { lane: 'B2', name: '   ' }), 'BAD_ARGUMENTS');
  bad(ctl('lane_name', { lane: 'B2', name: 'x'.repeat(61) }), 'BAD_ARGUMENTS');
  bad(ctl('lane_eq', { lane: 'B2' }), 'BAD_ARGUMENTS');
  bad(ctl('set_loop', { from_bar: 5, to_bar: 3 }), 'BAD_ARGUMENTS');
  bad(ctl('clip_gain', { clip: 'nope', db: 1 }), 'CLIP_NOT_FOUND');
  bad(ctl('clip_delete', { clip: 'nope' }), 'CLIP_NOT_FOUND');
  bad({ type: 'reply', name: 'play', args: {} }, 'BAD_CONTROL');
  assert.equal(validateControl(ctl('play'), s.state).ok, true);
  assert.equal(validateControl({ type: 'control', name: 'play' }, s.state).ok, true, 'missing args means no args');
});

// ------------------------------------------------------------------ planTurn

test('planTurn tiers a turn from the descriptor and collects refusals', async () => {
  const { s } = make();
  const id = firstClip(s).id;
  const past0 = s.edit.historyDepth.past;
  const plan = await planTurn([
    ctl('lane_mute', { lane: 'B2', mute: true }),
    ctl('seek', { bar: 5 }),
    ctl('clip_gain', { clip: id, db: -3 }, 'quieter'),
    ctl('project_tempo', { bpm: 90 }),
    ctl('clip_delete', { clip: id }),
    ctl('new_project'),
    ctl('export_mix'),
    ctl('full_length'),
    ctl('lane_volume', { lane: 'B2', db: 99 }),
    ctl('save', { name: 'Fresh take' }),
  ], { session: s });
  // The turn holds idea-tier controls, so its free mixer edit joins the idea (in the order given); transport and save stay free.
  assert.deepEqual(plan.free.map((i) => i.name), ['seek', 'save']);
  assert.deepEqual(plan.idea.commands.map((c) => c.name), ['setTrackMute', 'setClipGain', 'setMasterBpm']);
  assert.equal(plan.idea.said.length, 3);
  assert.deepEqual(plan.confirm.map((i) => i.name), ['clip_delete', 'new_project']);
  assert.deepEqual(plan.owner.map((i) => i.name), ['export_mix', 'full_length']);
  assert.deepEqual(plan.refused.map((r) => r.code), ['BAD_ARGUMENTS']);
  assert.equal(plan.idea.items[0].why, 'because');
  assert.equal(plan.idea.items[1].why, 'quieter');
  assert.equal(plan.confirm[0].ask, 'Delete the B2 drum clip at bar 1?');
  // nothing was applied by planning
  assert.equal(s.edit.historyDepth.past, past0);
});

test('a save over an existing saved name becomes a confirm item; a new name stays free', async () => {
  const { s } = make({ saved: ['Verse Idea'] });
  const plan = await planTurn([ctl('save', { name: ' verse idea ' }), ctl('save', { name: 'Chorus Idea' })], { session: s });
  assert.deepEqual(plan.confirm.map((i) => [i.name, i.tier, i.saveName]), [['save', 'confirm', 'verse idea']]);
  assert.deepEqual(plan.free.map((i) => [i.saveName, i.tier]), [['Chorus Idea', 'free']]);
});

test('a save whose saved list cannot be read is asked about, not run', async () => {
  const { s } = make();
  s.listSaved = async () => { throw new Error('offline'); };
  const plan = await planTurn([ctl('save', { name: 'Anything' })], { session: s });
  assert.equal(plan.free.length, 0);
  assert.equal(plan.confirm.length, 1);
  assert.match(plan.confirm[0].ask, /could not tell/);
});

test('the musician sentence names the lane by its current name and the validated values, never the model\'s words', async () => {
  const { s } = make();
  const said = async (name, args) => (await planTurn([ctl(name, args, 'MODEL SAYS HELLO')], { session: s })).free[0].said;
  assert.equal(await said('lane_mute', { lane: 'B2', mute: true }), 'Muted B2 (Drums).');
  assert.equal(await said('lane_volume', { lane: 'A1', db: -6 }), 'Set A1 (Vocals) to -6 dB.');
  assert.equal(await said('lane_volume', { lane: 'B4', db: 3 }), 'Set B4 to +3 dB.', 'an unnamed lane is its id');
  assert.equal(await said('lane_eq', { lane: 'B2', low_db: -4 }), 'Set the B2 (Drums) EQ: low -4 dB.');
  assert.equal(await said('seek', { bar: 9.5 }), 'Moved the play cue to bar 9.5.');
  assert.equal(await said('set_loop', { from_bar: 9, to_bar: 13 }), 'Looped bar 9 to bar 13.');
  assert.equal(await said('lane_pan', { lane: 'A1', pan: -0.4 }), 'Panned A1 (Vocals) to 40% left.');
  s.edit.run({ name: 'setTrackName', args: { trackIndex: 5, name: 'Kick loop' } });
  assert.equal(await said('lane_solo', { lane: 'B2', solo: true }), 'Soloed B2 (Kick loop).', 'the lane\'s current name');
  const plan = await planTurn([ctl('lane_mute', { lane: 'B2', mute: false }, 'MODEL SAYS HELLO')], { session: s });
  assert.ok(!JSON.stringify(plan.free[0].said).includes('MODEL'));
  assert.equal(plan.free[0].why, 'MODEL SAYS HELLO', 'why travels beside the sentence, for the panel to show as the model\'s');
});

// ------------------------------------------------------------------ runFree

test('runFree applies every edit item as ONE undo step through DawSession.apply', async () => {
  const { s } = make();
  const token = s.claim(['A', 'B']);
  const before = s.edit.historyDepth.past;
  const plan = await planTurn([
    ctl('lane_mute', { lane: 'B2', mute: true }), ctl('lane_volume', { lane: 'A1', db: -6 }), ctl('master_volume', { db: -2 }), ctl('lane_eq', { lane: 'B1', high_db: 3 }),
  ], { session: s });
  const out = await runFree(plan.free, { session: s, token });
  assert.deepEqual(out.map((r) => r.ok), [true, true, true, true]);
  assert.equal(out[0].said, 'Muted B2 (Drums).');
  assert.equal(s.edit.historyDepth.past, before + 1, 'one batch, one step');
  assert.equal(s.state.tracks[5].mute, true);
  assert.equal(s.state.tracks[0].volumeDb, -6);
  assert.equal(s.state.master.volumeDb, -2);
  assert.equal(s.state.tracks[4].eq.highGainDb, 3);
  assert.equal(s.state.tracks[4].eq.lowGainDb, 0, 'an omitted band keeps its value');
  assert.ok(s.owns(out.token), 'the returned token owns what the turn did');
  assert.equal(s.owns(token), false, 'the old token does not');
  s.undo();
  assert.equal(s.state.tracks[5].mute, false);
  assert.equal(s.state.tracks[0].volumeDb, 0);
  assert.equal(s.edit.historyDepth.past, before);
});

test('an invalid batch applies nothing and every item reports why', async () => {
  const { s } = make();
  const token = s.claim(['A', 'B']);
  const past = s.edit.historyDepth.past;
  const items = [
    { name: 'a', tier: 'free', kind: 'edit', command: { name: 'setTrackMute', args: { trackIndex: 5, mute: true } }, said: 'Muted.' },
    { name: 'b', tier: 'free', kind: 'edit', command: { name: 'setTrackVolume', args: { trackIndex: 0, volumeDb: 99 } }, said: 'Loud.' },
    { name: 'seek', tier: 'free', kind: 'transport', op: 'seek', beat: 8, said: 'Moved.' },
  ];
  const out = await runFree(items, { session: s, token });
  assert.equal(out.length, 3);
  for (const r of out) { assert.equal(r.ok, false); assert.equal(r.code, 'OUT_OF_RANGE'); assert.match(r.said, /^Nothing was changed/); }
  assert.equal(s.state.tracks[5].mute, false, 'the valid mute was not applied');
  assert.equal(s.edit.historyDepth.past, past);
  assert.equal(s.cueBeat, 0, 'a later transport item was not run');
  assert.ok(s.owns(token), 'a failed batch changed nothing, so the token still owns');
});

test('a stale token refuses every item and changes nothing', async () => {
  const { s } = make();
  const token = s.claim(['A', 'B']);
  s.apply({ name: 'setTrackPan', args: { trackIndex: 0, pan: 0.5 } }); // the musician moved a claimed bank
  const past = s.edit.historyDepth.past;
  const plan = await planTurn([ctl('lane_mute', { lane: 'B2', mute: true }), ctl('seek', { bar: 3 })], { session: s });
  const out = await runFree(plan.free, { session: s, token });
  assert.deepEqual(out.map((r) => r.code), ['STALE', 'STALE']);
  assert.match(out[0].said, /changed while I was working/);
  assert.equal(s.state.tracks[5].mute, false);
  assert.equal(s.edit.historyDepth.past, past);
  assert.equal(s.cueBeat, 0);
  // a turn for a project that has since been replaced is stale too
  const t2 = s.claim(['A']);
  await s.newProject();
  assert.equal((await runFree(plan.free, { session: s, token: t2 }))[0].code, 'STALE');
});

test('runFree never applies an idea- or confirm-tier item', async () => {
  const { s } = make();
  const id = firstClip(s).id;
  const token = s.claim(['A', 'B']);
  const plan = await planTurn([ctl('clip_gain', { clip: id, db: -9 }), ctl('clip_delete', { clip: id })], { session: s });
  const past = s.edit.historyDepth.past;
  const out = await runFree([...plan.idea.items, ...plan.confirm], { session: s, token });
  assert.deepEqual(out.map((r) => r.code), ['NOT_FREE', 'NOT_FREE']);
  assert.equal(s.edit.historyDepth.past, past);
  assert.equal(s.state.clips.length, 2);
});

test('transport items run in order after the batch: bars convert, the loop sets and clears, play carries the turn\'s token', async () => {
  const { s, engines } = make();
  const token = s.claim(['A', 'B']);
  const plan = await planTurn([
    ctl('lane_mute', { lane: 'A1', mute: true }), ctl('seek', { bar: 3 }), ctl('set_loop', { from_bar: 2, to_bar: 4 }), ctl('play'),
  ], { session: s });
  const out = await runFree(plan.free, { session: s, token });
  assert.deepEqual(out.map((r) => r.ok), [true, true, true, true], JSON.stringify(out));
  assert.equal(s.cueBeat, 8);
  assert.deepEqual(s.state.transport.loopRange, [4, 12]);
  assert.equal(engines.at(-1).phase, 'playing', 'play worked after the batch because the token was re-claimed');
  const clear = await runFree((await planTurn([ctl('set_loop', { from_bar: 5, to_bar: 5 }), ctl('pause'), ctl('stop')], { session: s })).free, { session: s, token: out.token });
  assert.deepEqual(clear.map((r) => r.ok), [true, true, true]);
  assert.equal(s.state.transport.loopRange, null);
});

test('play with nothing on the lanes reports the Studio\'s own reason', async () => {
  const { s } = make({ clips: false });
  const token = s.claim([]);
  const out = await runFree((await planTurn([ctl('play')], { session: s })).free, { session: s, token });
  assert.equal(out[0].ok, false);
  assert.equal(out[0].code, 'NOTHING_TO_PLAY');
});

test('save runs through DawSession.save; a name that became taken is not overwritten by runFree', async () => {
  const { s, puts, store } = make();
  const token = s.claim([]);
  const plan = await planTurn([ctl('save', { name: 'Night Take' })], { session: s });
  assert.equal(plan.free.length, 1);
  const out = await runFree(plan.free, { session: s, token });
  assert.deepEqual({ ...out[0] }, { ok: true, said: 'Saved “Night Take”.' });
  assert.deepEqual(puts.map((p) => p.name), ['Night Take']);
  // the name is now taken (it raced in after planning): free refuses
  store.set('id-x', 'Another');
  const racy = [{ ...plan.free[0], saveName: 'Another' }];
  const refused = await runFree(racy, { session: s, token });
  assert.equal(refused[0].code, 'NEEDS_CONFIRM');
  assert.equal(puts.length, 1);
});

// ------------------------------------------------------------------ runConfirmed

test('runConfirmed deletes a clip through apply (undoable) only after an owns check', async () => {
  const { s } = make();
  const id = firstClip(s).id;
  const token = s.claim(['A', 'B']);
  const [item] = (await planTurn([ctl('clip_delete', { clip: id })], { session: s })).confirm;
  s.apply({ name: 'setTrackPan', args: { trackIndex: 0, pan: 0.3 } }); // something changed after the turn started
  const stale = await runConfirmed(item, { session: s, token });
  assert.equal(stale.code, 'STALE');
  assert.equal(s.state.clips.length, 2);
  const fresh = s.claim(['A', 'B']);
  const done = await runConfirmed(item, { session: s, token: fresh });
  assert.equal(done.ok, true);
  assert.equal(done.said, 'Deleted the B2 drum clip at bar 1.');
  assert.equal(s.state.clips.length, 1);
  assert.ok(s.owns(done.token));
  s.undo();
  assert.equal(s.state.clips.length, 2);
});

test('runConfirmed handles save-over, New and Open through the existing methods, and refuses a non-confirm item', async () => {
  const { s, puts } = make({ saved: ['Verse Idea'] });
  const plan = await planTurn([ctl('save', { name: 'Verse Idea' }), ctl('new_project'), ctl('open_arrangement', { id: 'id-0' })], { session: s });
  assert.deepEqual(plan.confirm.map((i) => i.kind), ['save', 'newProject', 'open']);
  const [save, fresh] = plan.confirm;
  const token = s.claim([]);
  assert.equal((await runConfirmed(save, { session: s, token })).ok, true);
  assert.deepEqual(puts.map((p) => p.name), ['Verse Idea']);
  assert.equal((await runConfirmed({ ...save, tier: 'free' }, { session: s, token })).code, 'NOT_CONFIRM');
  assert.equal((await runConfirmed(fresh, { session: s, token })).ok, true);
  assert.equal(s.state.clips.length, 0);
  assert.equal(s.owns(token), false, 'New retired the old claim');
  assert.equal((await runConfirmed(save, { session: s, token })).code, 'STALE');
  // Open of an id the server does not have reports a sentence, not a throw
  const open = await runConfirmed(plan.confirm[2], { session: s, token: s.claim([]) });
  assert.equal(open.ok, false);
  assert.match(open.said, /\.$/);
});

// ------------------------------------------------------------------ owner

test('an owner item only becomes a button; nothing runs until the musician presses it', async () => {
  const { s } = make();
  let exported = 0;
  let full = 0;
  const hooks = { exportMix: async () => { exported += 1; return { ok: true, said: 'Exported.' }; }, chooseFullLength: async () => { full += 1; return { ok: true, said: 'Full.' }; } };
  const plan = await planTurn([ctl('export_mix'), ctl('full_length')], { session: s });
  assert.deepEqual(plan.owner.map((i) => i.name), ['export_mix', 'full_length']);
  const buttons = plan.owner.map((item) => ownerButton(item, { panel: { producerHooks: hooks } }));
  assert.deepEqual(buttons.map((b) => b.label), ['Export WAV', 'Use Full length']);
  assert.equal(await runFree(plan.owner, { session: s, token: s.claim([]) }).then((r) => r.map((x) => x.code).join()), 'NOT_FREE,NOT_FREE');
  assert.deepEqual([exported, full], [0, 0], 'building the buttons and running the turn pressed nothing');
  assert.equal((await buttons[0].run()).ok, true);
  assert.deepEqual([exported, full], [1, 0]);
  await buttons[1].run();
  assert.deepEqual([exported, full], [1, 1]);
  // the hooks may be handed over directly, and a missing hook is reported
  assert.equal((await ownerButton(plan.owner[0], { panel: hooks }).run()).ok, true);
  assert.equal((await ownerButton(plan.owner[0], { panel: {} }).run()).code, 'UNAVAILABLE');
});

// ------------------------------------------------------------------ panel hooks

test('the panel hands its Producer the hooks; they run the existing handlers and nothing runs on mount', async () => {
  const dom = setupDom();
  try {
    const { s } = make({ clips: false });
    let ctx = null;
    const saved = [];
    const api = mountArrangementPanel({
      container: document.getElementById('main'), session: s,
      listTracks: async () => ({ items: [] }), listStems: async () => ({ variants: [] }),
      producer: (c) => { ctx = c; return () => {}; }, saveFile: (...a) => saved.push(a),
    });
    assert.ok(ctx.producerHooks && api.producerHooks === ctx.producerHooks);
    assert.equal(typeof ctx.producerHooks.exportMix, 'function');
    assert.equal(api.elements.exportBtn.disabled, true);
    assert.deepEqual(saved, [], 'mounting exported nothing');
    const refused = await ctx.producerHooks.exportMix();
    assert.equal(refused.code, 'NOTHING_TO_EXPORT');
    const full = await ctx.producerHooks.chooseFullLength();
    assert.equal(full.ok, true);
    assert.equal(api.elements.importRows.A.section.value, 'full');
    assert.equal(api.elements.importRows.B.section.value, 'full');
    assert.equal(api.elements.place.length.value, 'full');
    const btn = ownerButton({ name: 'full_length', tier: 'owner', kind: 'owner' }, { panel: ctx.producerHooks });
    assert.equal(btn.label, 'Use Full length');
    api.dispose();
  } finally { teardownDom(dom); }
});

// ------------------------------------------------------------------ fix round 1 (Codex sweep 1)

test('fix1 B: a Producer save under a new name is save-as: a NEW id, and the open arrangement\'s file is never written', async () => {
  const { s, puts, store } = make();
  await s.save('Original'); // the musician's own Save: the open arrangement's id
  const originalId = puts[0].id;
  assert.equal(s.projectId, originalId);
  const token = s.claim([]);
  const plan = await planTurn([ctl('save', { name: 'A new name' })], { session: s });
  assert.equal(plan.free.length, 1, 'a name nobody has needs no confirm');
  const out = await runFree(plan.free, { session: s, token });
  assert.equal(out[0].ok, true, JSON.stringify(out));
  assert.equal(puts.length, 2);
  assert.notEqual(puts[1].id, originalId, 'a different id');
  assert.equal(store.get(originalId), 'Original', 'the open arrangement\'s file keeps its name and content');
  assert.equal(store.get(puts[1].id), 'A new name');
  assert.equal(s.projectId, puts[1].id, 'the open arrangement is now the one just written');
});

test('fix1 B: DawSession.save { newId } refuses an id that exists; the musician\'s plain Save keeps its own id', async () => {
  const { s, puts, store } = make();
  store.set('taken-r1', 'Taken');
  await assert.rejects(() => s.save('Taken', { newId: true }), (e) => e.code === 'SAVE_EXISTS');
  assert.equal(puts.length, 0, 'create-only: nothing written');
  await s.save('First');
  const id = s.projectId;
  await s.save('Renamed by hand');
  assert.equal(puts.at(-1).id, id, 'the musician\'s Save still writes the open arrangement\'s own id');
});

test('fix1 B: a name that belongs to a saved arrangement is a confirm bound to THAT id, and the press writes that id', async () => {
  const { s, puts, store } = make({ saved: ['Verse Idea', 'Other'] });
  const plan = await planTurn([ctl('save', { name: 'other' })], { session: s });
  assert.equal(plan.confirm.length, 1);
  assert.equal(plan.confirm[0].saveId, 'id-1', 'the destination id is resolved at planning time');
  const done = await runConfirmed(plan.confirm[0], { session: s, token: s.claim([]) });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(puts.map((p) => p.id), ['id-1'], 'it overwrites that arrangement, not the open one');
  assert.equal(store.get('id-0'), 'Verse Idea');
});

test('fix1 B: if the name no longer points at that id when the card is pressed, the card expires and nothing is written', async () => {
  const { s, puts, store } = make({ saved: ['Verse Idea', 'Other'] });
  const plan = await planTurn([ctl('save', { name: 'Other' })], { session: s });
  store.delete('id-1'); // renamed or deleted since the question was asked
  store.set('id-9', 'Other');
  const out = await runConfirmed(plan.confirm[0], { session: s, token: s.claim([]) });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'EXPIRED');
  assert.equal(puts.length, 0);
});

test('fix1 B: two saved arrangements with one name are refused, never guessed', async () => {
  const { s } = make({ saved: ['Twin', 'Twin'] });
  const plan = await planTurn([ctl('save', { name: 'Twin' })], { session: s });
  assert.deepEqual(plan.refused.map((r) => r.code), ['SAVE_AMBIGUOUS']);
  assert.equal(plan.free.length + plan.confirm.length, 0);
});

test('fix1 D: a mixer move plus set_loop is ONE undo step through the edit engine\'s setLoopRange', async () => {
  const { s } = make();
  const token = s.claim(['A', 'B']);
  const plan = await planTurn([ctl('lane_mute', { lane: 'A1', mute: true }), ctl('set_loop', { from_bar: 2, to_bar: 4 })], { session: s });
  assert.deepEqual(plan.free.map((i) => i.kind), ['edit', 'edit'], 'the loop is an edit command, not a transport call');
  const depth = s.edit.historyDepth.past;
  const out = await runFree(plan.free, { session: s, token });
  assert.deepEqual(out.map((r) => r.ok), [true, true]);
  assert.equal(s.edit.historyDepth.past, depth + 1, 'one undo step for the turn');
  s.undo();
  assert.equal(s.state.tracks[0].mute, false);
  assert.equal(s.state.transport.loopRange, null, 'one Undo cleared both');
});

test('fix1 C: when a turn holds any idea control, its mixer and loop edits join the one idea; transport and save stay free', async () => {
  const { s } = make();
  const id = firstClip(s).id;
  const plan = await planTurn([
    ctl('lane_mute', { lane: 'A1', mute: true }), ctl('clip_gain', { clip: id, db: -3 }), ctl('set_loop', { from_bar: 2, to_bar: 3 }),
    ctl('lane_volume', { lane: 'B1', db: -2 }), ctl('play'), ctl('save', { name: 'New thing' }),
  ], { session: s });
  assert.deepEqual(plan.idea.commands.map((c) => c.name), ['setTrackMute', 'setClipGain', 'setLoopRange', 'setTrackVolume'], 'in the order given');
  assert.deepEqual(plan.free.map((i) => i.name), ['play', 'save']);
  // without an idea control the same mixer edits stay free (and immediate)
  const plain = await planTurn([ctl('lane_mute', { lane: 'A1', mute: true }), ctl('set_loop', { from_bar: 2, to_bar: 3 })], { session: s });
  assert.equal(plain.free.length, 2);
  assert.equal(plain.idea.commands.length, 0);
});

test('fix1 F: omitted fade fields resolve against the batch (two one-sided calls keep both), and the sentence says the validated values', async () => {
  const { s } = make();
  const id = firstClip(s).id;
  const plan = await planTurn([ctl('clip_fades', { clip: id, fade_in_bars: 1 }), ctl('clip_fades', { clip: id, fade_out_bars: 0.5 })], { session: s });
  assert.deepEqual(plan.idea.commands.map((c) => c.args), [
    { clipId: id, fadeInBeats: 4, fadeOutBeats: firstClip(s).fadeOutBeats }, { clipId: id, fadeInBeats: 4, fadeOutBeats: 2 },
  ]);
  const scratch = s.edit.scratch();
  scratch.run({ name: 'batch', args: { commands: plan.idea.commands } });
  const done = scratch.snapshot().clips.find((c) => c.id === id);
  assert.deepEqual([done.fadeInBeats, done.fadeOutBeats], [4, 2], 'both fades survive');
  assert.match(plan.idea.said[0], /fade-in 1 bar\b/);
  assert.doesNotMatch(plan.idea.said[0], /fade-out/);
  assert.match(plan.idea.said[1], /fade-out 0\.5 bars/);
  assert.doesNotMatch(plan.idea.said[1], /fade-in/);
});

test('fix1 F: a fade that is already what was asked is not mentioned', async () => {
  const { s } = make();
  const id = firstClip(s).id;
  s.edit.setClipFades(id, 1, 2); // beats: fade-in 0.25 bar, fade-out 0.5 bar
  const [item] = (await planTurn([ctl('clip_fades', { clip: id, fade_in_bars: 2, fade_out_bars: 0.5 })], { session: s })).idea.items;
  assert.match(item.said, /fade-in 2 bars/);
  assert.doesNotMatch(item.said, /fade-out/);
  const [same] = (await planTurn([ctl('clip_fades', { clip: id, fade_out_bars: 0.5 })], { session: s })).idea.items;
  assert.match(same.said, /Left the fades .* as they were/);
});

test('fix1 G: registry Play goes through the panel\'s own Play handler with the turn\'s token, not DawSession.play', async () => {
  const { s } = make();
  const token = s.claim(['A', 'B']);
  const calls = [];
  s.play = async () => { calls.push('session.play'); return true; };
  const play = async (arg) => { calls.push(['panel.play', arg.token === token]); return true; };
  const out = await runFree((await planTurn([ctl('play')], { session: s })).free, { session: s, token, play });
  assert.equal(out[0].ok, true);
  assert.deepEqual(calls, [['panel.play', true]]);
});

test('fix1 K: a turn retired while Play is held does nothing more (no seek after it), and says nothing', async () => {
  const { s } = make();
  const token = s.claim(['A', 'B']);
  let release;
  const held = new Promise((r) => { release = r; });
  let retired = false;
  const guard = { status: () => (retired ? 'retired' : 'ok') };
  const play = async () => { await held; return true; };
  s.cueBeat = 0;
  const plan = await planTurn([ctl('play'), ctl('seek', { bar: 5 })], { session: s });
  const run = runFree(plan.free, { session: s, token, play, guard });
  retired = true; // Stop or New while Play waits
  release();
  const out = await run;
  assert.deepEqual(out.map((r) => r.code), [undefined, 'RETIRED']);
  assert.equal(s.cueBeat, 0, 'the seek after Play did not run');
  assert.equal(out[1].said, '');
});

test('fix1 I: a clip is named by its lane, role and start bar, never by its id', async () => {
  const { s } = make();
  const id = firstClip(s).id;
  const ctx = { clip: id };
  let n = 0;
  for (const action of loadActions().actions.filter((a) => a.args.properties?.clip)) {
    const out = validateControl({ type: 'control', name: action.name, args: sample(action.args, ctx), why: 'x' }, s.state);
    assert.equal(out.ok, true, `${action.name}: ${JSON.stringify(out)}`);
    for (const text of [out.item.said, out.item.ask].filter(Boolean)) {
      assert.ok(!text.includes(id), `${action.name} names the clip by its id: ${text}`);
      assert.match(text, /the B2 drum clip at bar 1/, `${action.name}: ${text}`);
    }
    n += 1;
  }
  assert.ok(n >= 10);
  const move = validateControl(ctl('clip_move', { clip: id, bar: 3, lane: 'A1' }), s.state).item;
  assert.equal(move.said, 'Moved the B2 drum clip at bar 1 to bar 3 on A1 (Vocals).');
  s.edit.run({ name: 'setTrackName', args: { trackIndex: 5, name: 'B Vocals' } });
  assert.match(validateControl(ctl('clip_gain', { clip: id, db: -2 }), s.state).item.said, /the B2 vocal clip at bar 1/);
});
