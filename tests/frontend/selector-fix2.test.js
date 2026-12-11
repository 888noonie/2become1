// tests/frontend/selector-fix2.test.js — THE SELECTOR, Phase 1.5, fix round 2.
//
// The real arrangement panel, Producer and control registry over jsdom with
// /api/producer/* scripted. Each test names the Codex sweep-2 finding it closes
// and fails on the code before that fix. Item G is a confirmation test: the
// browser already sends model and think on Converse, and this pins it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';
import { planTurn, runFree, runConfirmed } from '../../src/twobecomeone/studio_static/js/arrangement/action-registry.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const SR = 48000;
const SHARED = new Float32Array(30 * SR).map((_, i) => 0.3 * Math.sin(i / 20));
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const stemsFor = (g, trackId) => ['vocals', 'drums', 'bass', 'other'].map((role) => ({
  role, url: `/api/stems/set${g}/audio?name=${role}&start=30&duration=30`, stemSetId: `set${g}`, trackId,
}));
const MODELS = {
  default: 'deep:cloud',
  models: [
    { name: 'deep:cloud', cloud: true, tools: true, thinking: ['on'], usable: true, reason: null, tested: true },
    { name: 'gpt-oss:cloud', cloud: true, tools: true, thinking: ['low', 'medium', 'high'], usable: true, reason: null, tested: false },
  ],
};
const control = (name, args = {}, why = 'because') => ({ type: 'control', name, args, why });
const answer = (actions, extra = {}) => ({ status: 200, body: { reply: 'MODEL WORDS', steps: [], actions, model: 'deep:cloud', think: 'off', seconds: 1, ...extra } });
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });

async function mounted({ onAgent = () => answer([]), modelInfo = { agent: true }, models = MODELS, saved = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url === '/api/producer/model') return reply(200, { provider: 'ollama', model: 'deep:cloud', local: false, available: true, note: 'ok', ...modelInfo });
    if (url === '/api/producer/models') return reply(200, models);
    if (url === '/api/producer/agent') { const out = await onAgent(JSON.parse(init.body), calls); return reply(out.status, out.body); }
    if (url === '/api/producer/converse') return reply(200, { intent: { action: 'none', reply: 'plain' }, resolved: {}, model: { name: 'm', local: true, elapsedMs: 1 } });
    if (url === '/api/arrangements') return reply(200, { items: saved });
    if (url.startsWith('/api/arrangements/') && (init.method ?? 'GET') === 'GET') return reply(404, { error: { code: 'NOT_FOUND', message: 'no such arrangement' } });
    if (url.endsWith('/listening')) return reply(404, { error: { code: 'NOT_ANALYSED', message: 'not yet' } });
    return reply(200, {});
  };
  const s = new DawSession({
    fetchImpl, decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }),
    createContext: () => { throw new Error('no audio in this test'); },
    RealtimeEngine: class {}, renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  const container = document.getElementById('main');
  const api = mountArrangementPanel({
    container, session: s, listTracks: async () => ({ items: [] }),
    fetchJson: async (url) => ({ id: url.split('/').pop(), name: 'T', bpm: 63.8 }),
    listStems: async () => ({ variants: [] }),
    producer: (o) => mountArrangementProducer({ ...o }),
  });
  const info = { A: ['tA', 'Looking For Love', 63], B: ['tB', 'Need To Feel Loved', 63.8] };
  for (const g of ['A', 'B']) {
    const [trackId, title, bpm] = info[g];
    await s.importGroup(g, { trackId, title, bpm, section: { startSec: 30, seconds: 30 }, stems: stemsFor(g, trackId) });
  }
  api.render();
  await wait(30);
  const prod = container.querySelector('.daw__producer');
  const input = () => prod.querySelector('.daw__talk-input');
  const tell = async (text) => {
    input().value = text;
    prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await wait();
    for (let i = 0; i < 80 && (input().form.getAttribute('aria-busy') === 'true'); i += 1) await wait();
    await wait();
    return [...prod.querySelectorAll('.daw__talk-log > li')].map((li) => li.firstChild?.textContent ?? '');
  };
  const btn = (text) => [...prod.querySelectorAll('button')].find((b) => b.textContent === text);
  const clip = (lane) => s.state.clips.find((c) => c.trackIndex === lane);
  const status = () => prod.querySelector('.daw__producer-status').textContent;
  return { s, calls, prod, tell, btn, clip, status, api };
}
const agentCalls = (calls) => calls.filter((c) => c.url === '/api/producer/agent');
const converseCalls = (calls) => calls.filter((c) => c.url === '/api/producer/converse');
const putCalls = (calls) => calls.filter((c) => c.method === 'PUT' && c.url.startsWith('/api/arrangements/'));

// ------------------------------------------------------------------ A (new defect 2)

test('A (new defect 2): a waiting idea expires when a song it touches is replaced, and nothing is applied', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 }), control('lane_mute', { lane: 'A1', mute: true })]) });
  await m.tell('move the B vocal to bar 3 and mute A1');
  assert.ok(m.btn('Hear it') && !m.btn('Hear it').disabled, 'the idea waits behind Hear it');
  // Replace song A through the session's own import path, as the musician would.
  await m.s.importGroup('A', { trackId: 'tC', title: 'Replacement Song', bpm: 64, section: { startSec: 30, seconds: 30 }, stems: stemsFor('A', 'tC') });
  const beforeHear = m.s.edit.serialize();
  m.btn('Hear it').click();
  assert.equal(m.s.edit.serialize(), beforeHear, 'the replacement is not muted or moved by the old idea');
  assert.equal(m.s.state.tracks[0].mute, false);
  assert.equal(m.clip(4).timelineStartBeat, 0);
  assert.match(m.status(), /songs on the lanes changed|set (?:that|this) idea aside/i);
  assert.ok(m.btn('Hear it')?.disabled, 'the expired idea is no longer offered');
});

test('A (new defect 2): a waiting idea on B survives an untouched song A being replaced', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 })]) });
  await m.tell('move the B vocal to bar 3');
  await m.s.importGroup('A', { trackId: 'tC', title: 'Replacement Song', bpm: 64, section: { startSec: 30, seconds: 30 }, stems: stemsFor('A', 'tC') });
  m.btn('Hear it').click();
  assert.equal(m.clip(4).timelineStartBeat, 8, 'the idea touched only B, so it still applies');
});

// ------------------------------------------------------------------ B (new defect 3)

test('B (new defect 3): master level in a mixed idea is applied by Hear it and restored by Hear mine', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 }), control('master_volume', { db: -6 })]) });
  const out = await m.tell('move the vocal to bar 3 and set the master to -6 dB');
  const ideaLine = out.find((l) => /^Idea:/.test(l)) ?? '';
  assert.match(ideaLine, /master/i, 'the idea sentence names the master change');
  const fields = [...m.prod.querySelectorAll('[data-field]')].map((li) => li.dataset.field);
  assert.ok(fields.includes('master:volumeDb'), `the master is a real idea field: ${fields.join(', ')}`);
  assert.equal(m.s.state.master?.volumeDb ?? 0, 0, 'nothing before Hear it');
  m.btn('Hear it').click();
  assert.equal(m.s.state.master.volumeDb, -6);
  assert.equal(m.clip(4).timelineStartBeat, 8);
  m.btn('Hear mine').click();
  assert.equal(m.s.state.master?.volumeDb ?? 0, 0);
  assert.equal(m.clip(4).timelineStartBeat, 0);
});

test('B (new defect 3): a musician master move after the idea arrives stays theirs through the flip', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 }), control('master_volume', { db: -6 })]) });
  await m.tell('move it and set the master to -6 dB');
  m.s.apply({ name: 'setMasterVolume', args: { volumeDb: -10 } }); // the musician's own move
  m.btn('Hear it').click();
  assert.equal(m.s.state.master.volumeDb, -10, 'the musician’s master is not overwritten');
  assert.equal(m.clip(4).timelineStartBeat, 8);
  m.btn('Hear mine').click();
  assert.equal(m.s.state.master.volumeDb, -10);
  assert.equal(m.clip(4).timelineStartBeat, 0);
});

test('B (new defect 3): a master level already set is not advertised as a change', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 }), control('master_volume', { db: 0 })]) });
  m.s.apply({ name: 'setMasterVolume', args: { volumeDb: 0 } }); // already at 0 dB
  const out = await m.tell('move the vocal and leave the master at 0');
  const ideaLine = out.find((l) => /^Idea:/.test(l)) ?? '';
  assert.ok(ideaLine, out.join(' | '));
  assert.doesNotMatch(ideaLine, /master/i, `only what will apply is said: ${ideaLine}`);
});

// ------------------------------------------------------------------ C (new defect 4)

test('C (new defect 4): split then anything is built against the evolving draft; a split at bar 2 is accepted and heard', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_split', { clip: id, bar: 2 })]) });
  const before = m.s.state.clips.length;
  const full = m.clip(4).durationBeats;
  const out = await m.tell('split the B vocal at bar 2');
  assert.ok(out.some((l) => /^Idea:/.test(l)), out.join(' | '));
  assert.equal(m.s.state.clips.length, before, 'nothing is split before Hear it');
  const depth = m.s.edit.historyDepth.past;
  m.btn('Hear it').click();
  assert.equal(m.s.state.clips.length, before + 1);
  assert.equal(m.s.state.clips.find((c) => c.id === id).durationBeats, 4);
  assert.equal(m.s.edit.historyDepth.past, depth + 1, 'one undo step');
  m.btn('Hear mine').click();
  assert.equal(m.s.state.clips.length, before, 'Hear mine removes the new half');
  assert.equal(m.s.state.clips.find((c) => c.id === id).durationBeats, full);
});

test('C (new defect 4): split then gain in one turn is one idea built on the evolving draft', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_split', { clip: id, bar: 2 }), control('clip_gain', { clip: id, db: -3 })]) });
  const before = m.s.state.clips.length;
  const out = await m.tell('split the vocal at bar 2 and take the first half down 3 dB');
  assert.ok(out.some((l) => /^Idea:/.test(l)), out.join(' | '));
  m.btn('Hear it').click();
  assert.equal(m.s.state.clips.length, before + 1);
  assert.equal(m.s.state.clips.find((c) => c.id === id).clipGainDb, -3);
});

// ------------------------------------------------------------------ D (new defect 5)

test('D (new defect 5): a one-sided fade after a trim resolves the omitted side from the trimmed clip', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_trim', { clip: id, edge: 'end', bars: -4 }), control('clip_fades', { clip: id, fade_out_bars: 0.5 })]) });
  m.s.edit.setClipFades(id, 16, 0); // a long fade in, four bars
  const out = await m.tell('trim four bars off the end and fade out half a bar');
  assert.ok(out.some((l) => /^Idea:/.test(l)), out.join(' | '));
  m.btn('Hear it').click();
  const c = m.clip(4);
  assert.ok(c.durationBeats < 16, 'the clip was trimmed');
  assert.equal(c.fadeOutBeats, 2);
  assert.ok(c.fadeInBeats + c.fadeOutBeats <= c.durationBeats + 1e-9, 'the accepted fades fit the trimmed clip');
});

// ------------------------------------------------------------------ E (new defect 6)

const trimOneBar = (probe) => {
  const id = probe.clip(4).id;
  return { id };
};

test('E (new defect 6): an Undo that cannot restore keeps the idea and says plainly why', async () => {
  const probe = await mounted();
  const { id } = trimOneBar(probe);
  const m = await mounted({ onAgent: () => answer([control('clip_trim', { clip: id, edge: 'end', bars: -1 })]) });
  const full = m.clip(4).durationBeats;
  await m.tell('trim one bar');
  m.btn('Hear it').click();
  assert.ok(m.clip(4).durationBeats < full);
  m.btn('Keep it').click();
  assert.equal(m.btn('Undo')?.textContent, 'Undo');
  m.s.apply({ name: 'slipClip', args: { clipId: id, sourceOffsetSec: 2 } }); // the musician slips it by hand
  m.btn('Undo').click();
  assert.doesNotMatch(m.status(), /Back to your version/i);
  assert.match(m.status(), /could not put your version back/i);
  assert.match(m.status(), /not enough of that recording/i);
  assert.ok(m.btn('Undo'), 'the idea is still offered after a failed restore');
  assert.equal(m.btn('Undo').disabled, false);
});

test('E (new defect 6): a Hear mine that cannot restore stays on the idea and explains', async () => {
  const probe = await mounted();
  const { id } = trimOneBar(probe);
  const m = await mounted({ onAgent: () => answer([control('clip_trim', { clip: id, edge: 'end', bars: -1 })]) });
  const full = m.clip(4).durationBeats;
  await m.tell('trim one bar');
  m.btn('Hear it').click();
  m.s.apply({ name: 'slipClip', args: { clipId: id, sourceOffsetSec: 2 } });
  m.btn('Hear mine').click();
  assert.doesNotMatch(m.status(), /Hearing your version/i);
  assert.match(m.status(), /could not put your version back/i);
  assert.equal(m.clip(4).durationBeats < full, true, 'the idea stays heard');
  assert.equal(m.btn('Hear mine')?.textContent, 'Hear mine', 'the idea is still hearing');
});

test('E (new defect 6): a Reject that cannot restore keeps the idea and reports the conflict', async () => {
  const probe = await mounted();
  const { id } = trimOneBar(probe);
  const m = await mounted({ onAgent: () => answer([control('clip_trim', { clip: id, edge: 'end', bars: -1 })]) });
  await m.tell('trim one bar');
  m.btn('Hear it').click();
  m.s.apply({ name: 'slipClip', args: { clipId: id, sourceOffsetSec: 2 } });
  m.btn('Reject').click();
  assert.doesNotMatch(m.status(), /as it was/i);
  assert.match(m.status(), /could not put your version back/i);
  assert.ok(m.btn('Hear mine'), 'the idea is still waiting to be judged');
});

// ------------------------------------------------------------------ F (sweep-1 #13 partial + race 8)

class HeldEngine {
  static last = null;
  constructor(ctx, plan, buffers, options) {
    this.options = options;
    this.phase = 'starting';
    this.played = false;
    this.loop = null;
    this._prep = new Promise((r) => { this.releasePrep = r; });
    HeldEngine.last = this;
  }
  state() { return { phase: this.phase, loop: this.loop }; }
  async prepare() { await this._prep; this.phase = 'stopped'; }
  replacePlan() { return { refused: false }; }
  setLoop(loop) { this.loop = loop; }
  play() { this.played = true; this.phase = 'playing'; }
  outputDelaySec() { return 0; }
  playheadAt() { return 0; }
  dispose() { this.phase = 'stopped'; }
}

function fakeContext() {
  return {
    state: 'running', currentTime: 0, destination: {},
    createGain: () => ({ gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} }),
    resume: async () => {}, close: async () => {},
  };
}

test('F (sweep-1 #13): a free-tier Play does not start after its turn is retired during engine preparation', async () => {
  HeldEngine.last = null;
  const s = new DawSession({
    fetchImpl: async () => reply(200, {}),
    decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }),
    createContext: fakeContext, RealtimeEngine: HeldEngine,
    renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  await s.importGroup('A', { trackId: 'tA', title: 'Song A', bpm: 120, section: { startSec: 0, seconds: 30 }, stems: stemsFor('A', 'tA') });
  const token = s.claim(['A']);
  let retired = false;
  const played = s.play({ token, alive: () => !retired });
  for (let i = 0; i < 80 && !HeldEngine.last; i += 1) await wait();
  assert.ok(HeldEngine.last, 'the engine is preparing');
  retired = true; // Stop or a newer Send retires the turn
  HeldEngine.last.releasePrep();
  assert.equal(await played, false);
  assert.equal(HeldEngine.last.played, false, 'the engine never started');
  assert.equal(s.isPlaying(), false);
});

test('F (sweep-1 #13): a free Save as does not PUT when its turn is retired during the new-id lookup', async () => {
  const puts = [];
  const s = new DawSession({
    fetchImpl: async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'PUT') puts.push(url);
      return reply(200, {});
    },
    decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }),
    createContext: () => { throw new Error('no audio'); }, RealtimeEngine: class {},
    renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  let calls = 0;
  let release;
  const held = new Promise((r) => { release = r; });
  s.listSaved = async () => {
    calls += 1;
    if (calls === 3) await held; // session.save's own new-id availability lookup
    return [];
  };
  const token = s.claim(['A']);
  const plan = await planTurn([control('save', { name: 'New Take' })], { session: s });
  let retired = false;
  const guard = { status: () => (retired ? 'retired' : 'ok') };
  const run = runFree(plan.free, { session: s, token, guard });
  for (let i = 0; i < 40 && calls < 3; i += 1) await wait();
  assert.equal(calls, 3, 'the new-id lookup is pending');
  retired = true;
  release();
  const out = await run;
  assert.deepEqual(puts, [], 'no PUT after the turn retired');
  assert.equal(out[0].ok, false);
  assert.doesNotMatch(out[0].said, /^Saved/);
  assert.match(out[0].said, /did not save|moved on/i);
});

test('F (race 8): a confirmed save-over does not PUT when its turn is retired after the lookup', async () => {
  const puts = [];
  const s = new DawSession({
    fetchImpl: async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'PUT') puts.push(url);
      return reply(200, {});
    },
    decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }),
    createContext: () => { throw new Error('no audio'); }, RealtimeEngine: class {},
    renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  let release;
  const held = new Promise((r) => { release = r; });
  let called = false;
  s.listSaved = async () => { called = true; await held; return [{ id: 'id-take', name: 'take' }]; };
  const token = s.claim(['A', 'B']);
  const item = { tier: 'confirm', kind: 'save', name: 'save', saveName: 'Take', saveId: 'id-take', said: 'Saved “Take”.' };
  let alive = true;
  const run = runConfirmed(item, { session: s, token, alive: () => alive });
  for (let i = 0; i < 40 && !called; i += 1) await wait();
  alive = false;
  release();
  const out = await run;
  assert.deepEqual(puts, [], 'no PUT after the confirmation retired');
  assert.equal(out.ok, false);
  assert.match(out.said, /did not save|moved on/i);
});

test('F (race 8): a later Send retires a pending confirmed save-over at the Producer', async () => {
  const m = await mounted({ saved: [{ id: 'id-take', name: 'Take' }], onAgent: () => answer([control('save', { name: 'Take' })]) });
  await m.tell('save over Take');
  const card = m.btn('Save over it');
  assert.ok(card, 'the confirm card is offered');
  let release;
  const held = new Promise((r) => { release = r; });
  let calls = 0;
  m.s.listSaved = async () => {
    calls += 1;
    if (calls === 1) await held; // the press's destination lookup
    return [{ id: 'id-take', name: 'take' }];
  };
  card.click();
  for (let i = 0; i < 40 && calls < 1; i += 1) await wait();
  assert.equal(calls, 1, 'the destination lookup is pending');
  await m.tell('what else can you do'); // a later Send
  release();
  await wait(40);
  assert.deepEqual(putCalls(m.calls), [], 'the stale confirmation did not PUT');
  assert.match(m.prod.querySelector('.daw__talk-log').textContent, /did not save|moved on/i);
  assert.doesNotMatch(m.prod.querySelector('.daw__talk-log').textContent, /Saved “Take”/);
});

// ------------------------------------------------------------------ G (sweep-1 #10, browser half)

const pickModel = async (m, name) => {
  await wait(30);
  const select = m.prod.querySelector('select[aria-label="Producer model"]');
  select.value = name;
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
};

test('G (sweep-1 #10): Converse carries model and think when the Selector agent is off', async () => {
  const m = await mounted({ modelInfo: { agent: false, agentOff: true } });
  await pickModel(m, 'gpt-oss:cloud');
  const think = m.prod.querySelector('select[aria-label="Thinking"]');
  think.value = 'high';
  think.dispatchEvent(new window.Event('change', { bubbles: true }));
  await m.tell('what do you think');
  assert.equal(agentCalls(m.calls).length, 0, 'the Selector is off');
  const body = converseCalls(m.calls)[0]?.body;
  assert.ok(body, 'Converse was asked');
  assert.equal(body.model, 'gpt-oss:cloud');
  assert.equal(body.think, 'high');
});
