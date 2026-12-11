// tests/frontend/selector-fix1.test.js — THE SELECTOR, Phase 1.5, fix round 1.
//
// The real arrangement panel, Producer and control registry over jsdom with
// /api/producer/* scripted. Each test names the Codex sweep finding it closes
// and fails on the code before that fix.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';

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

async function mounted({ onAgent = () => answer([]), modelInfo = { agent: true }, models = MODELS, saved = [] } = {}) {
  const calls = [];
  const gate = { open: null };
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
  let s = null;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url === '/api/producer/model') return reply(200, { provider: 'ollama', model: 'deep:cloud', local: false, available: true, note: 'ok', ...modelInfo });
    if (url === '/api/producer/models') return reply(200, models);
    if (url === '/api/producer/agent') { const out = await onAgent(JSON.parse(init.body), calls); return reply(out.status, out.body); }
    if (url === '/api/producer/converse') return reply(200, { intent: { action: 'none', reply: 'plain' }, resolved: {}, model: { name: 'm', local: true, elapsedMs: 1 } });
    if (url === '/api/arrangements') return reply(200, { items: saved });
    if (url.startsWith('/api/arrangements/') && (init.method ?? 'GET') === 'GET') {
      if (gate.open) await gate.open;
      return reply(404, { error: { code: 'NOT_FOUND', message: 'no such arrangement' } });
    }
    if (url.endsWith('/listening')) return reply(404, { error: { code: 'NOT_ANALYSED', message: 'not yet' } });
    return reply(200, {});
  };
  s = new DawSession({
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
  return { s, calls, prod, tell, btn, clip, gate, api };
}
const agentCalls = (calls) => calls.filter((c) => c.url === '/api/producer/agent');
const converseCalls = (calls) => calls.filter((c) => c.url === '/api/producer/converse');

// ------------------------------------------------------------------ A (finding 1, browser half)

test('A: the Producer\'s bring in refuses "full" (and anything but 30/60/90) before any stem is looked up', async () => {
  const looked = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
  const s = new DawSession({
    fetchImpl: async () => reply(200, {}), decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }),
    createContext: () => { throw new Error('no audio'); }, RealtimeEngine: class {}, renderOffline: async () => { throw new Error('x'); }, StretchFactory: () => null, modules: {},
  });
  let handed;
  const quad = ['vocals', 'drums', 'bass', 'other'].map((name) => ({ name, audio_url: `/api/stems/setZ/audio?name=${name}`, method: 'demucs', model_name: 'htdemucs', stem_set_id: 'setZ' }));
  mountArrangementPanel({
    container: document.getElementById('main'), session: s, listTracks: async () => ({ items: [] }),
    fetchJson: async (url) => { looked.push(['fetchJson', url]); return { id: 'tZ', name: 'Song', bpm: 120 }; },
    listStems: async (id) => { looked.push(['listStems', id]); return { variants: quad }; },
    producer: (o) => { handed = o.bringIn; return null; },
  });
  for (const seconds of ['full', true, 45, '60', null, 0]) {
    const out = await handed('B', { trackId: 'tZ', startSec: 0, seconds });
    assert.equal(out.ok, false, `seconds ${JSON.stringify(seconds)} must be refused`);
    assert.match(out.reason, /Full length is yours to choose/);
  }
  assert.deepEqual(looked, [], 'no stem was looked up, so nothing could be fetched at full length');
  assert.equal(s.state.clips.length, 0);
  const ok = await handed('B', { trackId: 'tZ', startSec: 0, seconds: 30 });
  assert.equal(ok.ok, true, 'a 30 second section still works');
  const urls = s.state.clips.map((c) => s.state.assets[c.assetId].bufferReference);
  assert.ok(urls.every((u) => /duration=30/.test(u)));
});

// ------------------------------------------------------------------ C (finding 5) and D, E, F, J

test('C+D: an idea turn holds the mixer and loop edits behind Hear it; Hear it applies all, Hear mine restores all', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id; // "clip-N" numbering is per session, so a second session names the same clip
  const m = await mounted({
    onAgent: () => answer([control('lane_mute', { lane: 'A1', mute: true }), control('clip_move', { clip: id, bar: 3 }), control('set_loop', { from_bar: 2, to_bar: 4 })]),
  });
  const before = m.s.edit.serialize();
  const out = await m.tell('move the B vocal to bar 3, mute A1 and loop 2 to 4');
  assert.equal(m.s.edit.serialize(), before, 'nothing, the mute and the loop included, changes before Hear it');
  assert.ok(out.some((l) => /Idea: .*Muted A1.*Press Hear it/.test(l)), out.join(' | '));
  const depth = m.s.edit.historyDepth.past;
  m.btn('Hear it').click();
  assert.equal(m.s.state.tracks[0].mute, true);
  assert.equal(m.clip(4).timelineStartBeat, 8);
  assert.deepEqual(m.s.state.transport.loopRange, [4, 12]);
  assert.equal(m.s.edit.historyDepth.past, depth + 1, 'one undo step');
  m.btn('Hear mine').click();
  assert.equal(m.s.state.tracks[0].mute, false);
  assert.equal(m.clip(4).timelineStartBeat, 0);
  assert.equal(m.s.state.transport.loopRange, null);
});

test('C: transport in an idea turn follows propose+play: Play runs, the idea still waits behind Hear it', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('lane_mute', { lane: 'A1', mute: true }), control('clip_gain', { clip: id, db: -6 }), control('play')]) });
  let played = 0;
  m.s.play = async () => { played += 1; return true; };
  await m.tell('quieter, mute A1 and play');
  assert.equal(played, 1);
  assert.equal(m.s.state.tracks[0].mute, false, 'the mute is part of the idea');
  assert.ok(m.btn('Hear it') && !m.btn('Hear it').disabled);
});

test('E: a hand gain change does not stop Hear mine restoring the clip\'s position', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 })]) });
  await m.tell('move the B vocal to bar 3');
  m.btn('Hear it').click();
  assert.equal(m.clip(4).timelineStartBeat, 8);
  m.s.apply({ name: 'setClipGain', args: { clipId: id, gainDb: -4 } }); // the musician's own move
  m.btn('Hear mine').click();
  assert.equal(m.clip(4).timelineStartBeat, 0, 'the position is restored');
  assert.equal(m.clip(4).clipGainDb, -4, 'the hand gain stays theirs');
});

test('E: independent clip controls are separate idea fields (position, gain, fades)', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 }), control('clip_gain', { clip: id, db: -6 }), control('clip_fades', { clip: id, fade_in_bars: 1 })]) });
  await m.tell('change that clip');
  const keys = [...m.prod.querySelectorAll('[data-field]')].map((li) => li.dataset.field);
  assert.deepEqual(keys, [`${id}:position`, `${id}:gain`, `${id}:fades`]);
});

test('E: a speed change is one grouped field and round-trips; a trim and a slip are their own fields', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const speed = await mounted({ onAgent: () => answer([control('clip_fit_tempo', { clip: id, ratio: 0.8 })]) });
  const startSpeed = speed.clip(4).customStretchRatio;
  await speed.tell('speed it up');
  assert.deepEqual([...speed.prod.querySelectorAll('[data-field]')].map((li) => li.dataset.field), [`${id}:speed`]);
  speed.btn('Hear it').click();
  assert.equal(speed.clip(4).customStretchRatio, 0.8);
  speed.btn('Hear mine').click();
  assert.equal(speed.clip(4).customStretchRatio, startSpeed);
  const cut = await mounted({ onAgent: () => answer([control('clip_trim', { clip: id, edge: 'end', bars: -1 }), control('clip_slip', { clip: id, source_sec: 2 })]) });
  const len = cut.clip(4).durationBeats;
  await cut.tell('shorten it and start later');
  assert.deepEqual([...cut.prod.querySelectorAll('[data-field]')].map((li) => li.dataset.field), [`${id}:length`, `${id}:slip`], 'a shorter clip is trimmed before it slips');
  cut.btn('Hear it').click();
  assert.equal(cut.clip(4).durationBeats, len - 4);
  assert.equal(cut.clip(4).sourceOffsetSec, 2);
  cut.s.apply({ name: 'setClipGain', args: { clipId: id, gainDb: -3 } });
  cut.btn('Hear mine').click();
  assert.equal(cut.clip(4).durationBeats, len);
  assert.equal(cut.clip(4).sourceOffsetSec, 0);
  assert.equal(cut.clip(4).clipGainDb, -3);
});

test('F: a pitch idea on a clip with preserveFormants false is offered (replay carries the clip\'s own setting)', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  assert.equal(probe.clip(4).preserveFormants, false);
  const m = await mounted({ onAgent: () => answer([control('clip_pitch', { clip: id, semitones: 2 })]) });
  const out = await m.tell('up two semitones');
  assert.ok(out.some((l) => /Idea: .*semitones/.test(l)), out.join(' | '));
  m.btn('Hear it').click();
  assert.equal(m.clip(4).pitchSemitones, 2);
  assert.equal(m.clip(4).preserveFormants, false, 'the clip\'s own setting is kept');
  m.btn('Hear mine').click();
  assert.equal(m.clip(4).pitchSemitones, 0);
});

test('F: two one-sided fade calls in one turn are both heard (Hear it applies both fades)', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_fades', { clip: id, fade_in_bars: 1 }), control('clip_fades', { clip: id, fade_out_bars: 0.5 })]) });
  await m.tell('fade in one bar and out half a bar');
  m.btn('Hear it').click();
  assert.deepEqual([m.clip(4).fadeInBeats, m.clip(4).fadeOutBeats], [4, 2]);
});

test('J: Hear it on a control idea refuses while an Open is pending, and the clip is not written', async () => {
  const probe = await mounted();
  const id = probe.clip(4).id;
  const m = await mounted({ onAgent: () => answer([control('clip_move', { clip: id, bar: 3 })]) });
  await m.tell('move the B vocal to bar 3');
  let release;
  m.gate.open = new Promise((r) => { release = r; });
  const opening = m.s.open('gone').catch(() => null); // bumps the generation at once, then waits on its fetch
  const before = m.s.edit.serialize();
  m.btn('Hear it').click();
  assert.equal(m.s.edit.serialize(), before, 'nothing was written into the project being replaced');
  assert.equal(m.clip(4).timelineStartBeat, 0);
  assert.match(m.prod.querySelector('.daw__producer-status').textContent, /opened or replaced/);
  release();
  await opening;
  m.btn('Hear it')?.click();
  assert.equal(m.clip(4).timelineStartBeat, 0, 'a failed Open does not revive the idea');
});

// ------------------------------------------------------------------ G (finding 9)

test('G: a model Play broadcasts exclusive-play through the panel\'s own Play', async () => {
  const m = await mounted({ onAgent: () => answer([control('play')]) });
  m.s.play = async () => true;
  const seen = [];
  window.addEventListener('twobecomeone:exclusive-play', (ev) => seen.push(ev.detail?.owner));
  const out = await m.tell('play it');
  assert.deepEqual(seen, ['arrangement']);
  assert.ok(out.some((l) => /Started playback/.test(l)), out.join(' | '));
});

test('G: a refused control standing in the turn stops Play', async () => {
  const m = await mounted({ onAgent: () => answer([control('play')], { refused: [{ tool: 'clip_move', error: 'there is no such clip' }] }) });
  let played = 0;
  m.s.play = async () => { played += 1; return true; };
  const out = await m.tell('move that and play');
  assert.equal(played, 0, 'Play did not run');
  assert.ok(out.some((l) => /I did not start playback/.test(l)), out.join(' | '));
});

// ------------------------------------------------------------------ H (finding 10)

const pickModel = async (m, name) => {
  await wait(30);
  const select = m.prod.querySelector('select[aria-label="Producer model"]');
  select.value = name;
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
};

test('H: Send uses the SELECTED model: the agent is asked with it even when the default\'s agent flag is false', async () => {
  const m = await mounted({ modelInfo: { agent: false }, onAgent: () => answer([]) });
  await pickModel(m, 'gpt-oss:cloud');
  await m.tell('what do you think');
  assert.equal(agentCalls(m.calls).length, 1);
  assert.equal(agentCalls(m.calls)[0].body.model, 'gpt-oss:cloud');
  assert.equal(converseCalls(m.calls).length, 0, 'not the default model\'s Converse route');
});

test('H: a failure on the selected model is shown in the chat and never falls back to another route', async () => {
  const m = await mounted({ onAgent: () => ({ status: 503, body: { error: { code: 'PRODUCER_MODEL_UNAVAILABLE', message: 'the daemon is down' } } }) });
  await pickModel(m, 'gpt-oss:cloud');
  const out = await m.tell('find a chorus');
  assert.equal(converseCalls(m.calls).length, 0, 'no silent fallback');
  assert.ok(out.some((l) => /isn.t answering \(the daemon is down\)/.test(l)), out.join(' | '));
});

test('H: when the server reports the Selector switched off, Converse carries the selected model and thinking level', async () => {
  const m = await mounted({ modelInfo: { agent: false, agentOff: true } });
  await pickModel(m, 'gpt-oss:cloud');
  await m.tell('what do you think');
  assert.equal(agentCalls(m.calls).length, 0);
  assert.equal(converseCalls(m.calls).length, 1);
  assert.equal(converseCalls(m.calls)[0].body.model, 'gpt-oss:cloud');
  assert.equal(converseCalls(m.calls)[0].body.think, 'off');
});
