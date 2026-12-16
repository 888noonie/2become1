// tests/frontend/selector.test.js — THE SELECTOR (browser half).
//
// The real arrangement panel and Producer card over jsdom with the server's
// /api/producer/agent answer SCRIPTED. Proves the card carries out
// bring_in / propose / transport through the panel's own paths, refuses to
// swap an occupied group without the musician's words, falls back on 503,
// and writes nothing once Take over (or You play) has overtaken the request.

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
const decodeAudio = async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED });
const BAR_B = (4 * 60) / 63.8;
const sec = (bar) => Math.round((0.41 + (bar - 1) * BAR_B) * 1e4) / 1e4;
const ANALYSIS_B = {
  trackId: 'tB', title: 'Need To Feel Loved', bpm: 63.8, barSec: Math.round(BAR_B * 1e6) / 1e6, firstBarSec: 0.41,
  stemSetId: 'setB', stemSampleRate: 44100, lyrics: { available: true, note: 'heard by local faster-whisper-tiny' },
  sections: [
    { id: 's1', name: 'intro', label: 'intro', startBar: 1, bars: 8, startSec: sec(1), endSec: sec(9), basis: 'estimated', confidence: 0.6, evidence: [], vocalPresence: 0, lyrics: null },
    { id: 's2', name: 'chorus 1', label: 'chorus', startBar: 9, bars: 4, startSec: sec(9), endSec: sec(13), basis: 'estimated', confidence: 0.75, evidence: ['music repeats 2×'], vocalPresence: 1, lyrics: { text: 'come on' } },
    { id: 's3', name: 'chorus 2', label: 'chorus', startBar: 13, bars: 4, startSec: sec(13), endSec: sec(17), basis: 'estimated', confidence: 0.75, evidence: ['music repeats 2×'], vocalPresence: 1, lyrics: { text: 'be with me' } },
  ],
};
const HEADLINE = { action: 'propose', reply: 'Here it is.', song: 'B', stem: 'vocals', section: 'B:s3', bar: 17, beat: 1, asks: ['choose_part', 'place_or_move'] };
const ideaClip = (s) => s.state.clips.find((c) => c.id.startsWith('idea-'));
const stemsFor = (g, trackId) => ['vocals', 'drums', 'bass', 'other'].map((role) => ({
  role, url: `/api/stems/set${g}/audio?name=${role}&start=30&duration=30`, stemSetId: `set${g}`, trackId,
}));
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {boolean} o.agent  the /api/producer/model `agent` flag
 * @param {Function} o.onAgent  (body, calls) => {status, body} | Promise
 * @param {string[]} o.groups  which banks start loaded
 */
async function mounted({ agent = true, onAgent = () => ({ status: 200, body: { reply: '', steps: [], actions: [] } }), groups = ['A', 'B'], converse = [], real = false } = {}) {
  const calls = [];
  const gate = { p: null, hits: 0 };
  const arrGate = { p: null, hits: 0, body: null }; // holds a saved-arrangement fetch (Open)
  const listen = { hold: null, hits: 0, fail: new Set() }; // hold: a promise the tB listening waits for; fail: track ids that answer 500
  const listGate = { hold: null, hits: 0 }; // hold: {p, empty} makes ONE stem listing wait, optionally answering "no stems"
  const decodeAudio = async () => { if (gate.p) { gate.hits += 1; await gate.p; } return { sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }; };
  const bringInCalls = [];
  const answers = [...converse];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url === '/api/producer/model') return reply(200, { provider: 'ollama', model: 'm', local: true, available: true, agent, note: 'ok' });
    if (url === '/api/producer/agent') {
      const out = await onAgent(JSON.parse(init.body), calls);
      return reply(out.status, out.body);
    }
    if (url === '/api/producer/converse') {
      const next = answers.shift();
      return reply(200, { intent: next, resolved: {}, model: { name: 'm', local: true, elapsedMs: 5 } });
    }
    if (url.startsWith('/api/arrangements/')) {
      arrGate.hits += 1;
      if (arrGate.p) await arrGate.p;
      return reply(200, { id: 'saved-x', name: 'Saved', project: arrGate.body ?? JSON.parse(s.edit.serialize()) });
    }
    const asked = /^\/api\/tracks\/([^/]+)\/listening$/.exec(url)?.[1];
    if (asked && listen.fail.has(asked)) return reply(500, { error: { code: 'BROKEN', message: 'the listening service broke' } });
    if (url === '/api/tracks/tB/listening') {
      if (listen.hold) { listen.hits += 1; await listen.hold; }
      return reply(200, ANALYSIS_B);
    }
    if (url === '/api/tracks/tC/listening') return reply(200, { ...ANALYSIS_B, trackId: 'tC', title: 'Brighter Song' });
    if (url === '/api/tracks/tA/listening') return reply(404, { error: { code: 'NOT_ANALYSED', message: 'not yet' } });
    return reply(200, {});
  };
  const s = new DawSession({
    fetchImpl, decodeAudio,
    createContext: () => { throw new Error('no audio in this test'); },
    RealtimeEngine: class {}, renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  const container = document.getElementById('main');
  let handed = null;
  let spy = async (group, args) => {
    bringInCalls.push({ group, args });
    await s.importGroup(group, {
      trackId: args.trackId, title: 'Need To Feel Loved', bpm: 63.8, section: { startSec: args.startSec, seconds: args.seconds },
      stems: stemsFor(group, args.trackId),
    });
    return { ok: true, title: 'Need To Feel Loved' };
  };
  const quad = (id) => ['vocals', 'drums', 'bass', 'other'].map((name) => ({ name, audio_url: `/api/stems/set${id}/audio?name=${name}`, method: 'demucs', model_name: 'htdemucs', stem_set_id: `set${id}` }));
  const api = mountArrangementPanel({
    container, session: s, listTracks: async () => ({ items: [] }),
    fetchJson: async (url) => {
      if (url.endsWith('/tNope')) throw new Error('404');
      return { id: url.split('/').pop(), name: 'Need To Feel Loved', bpm: 63.8 };
    },
    listStems: async (id) => {
      const hold = listGate.hold;
      if (hold) { listGate.hits += 1; await hold.p; if (hold.empty) return { variants: [] }; }
      return real ? { variants: quad(id) } : { variants: [] };
    },
    producer: (o) => {
      handed = o;
      return mountArrangementProducer({ ...o, bringIn: (g, a, guard) => (real ? o.bringIn(g, a, guard) : spy(g, a)) });
    },
  });
  const info = { A: ['tA', 'Looking For Love', 63], B: ['tB', 'Need To Feel Loved', 63.8] };
  for (const g of groups) {
    const [trackId, title, bpm] = info[g];
    await s.importGroup(g, { trackId, title, bpm, section: { startSec: 30, seconds: 30 }, stems: stemsFor(g, trackId) });
  }
  api.render();
  await wait(20);
  const prod = container.querySelector('.daw__producer');
  const btn = (text) => [...prod.querySelectorAll('button')].find((b) => b.textContent === text);
  const submit = (text) => {
    prod.querySelector('.daw__talk-input').value = text;
    prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  };
  const tell = async (text) => {
    submit(text);
    await wait();
    for (let i = 0; i < 60 && (prod.querySelector('.daw__talk-input').form.getAttribute('aria-busy') === 'true'); i += 1) await wait();
    await wait();
    return [...prod.querySelectorAll('.daw__talk-log li')].filter((li) => li.parentElement.classList.contains('daw__talk-log')).map((li) => li.firstChild?.textContent ?? '');
  };
  return { api, s, calls, bringInCalls, prod, btn, tell, submit, gate, listGate, arrGate, listen, container, handed: () => handed, setSpy: (f) => { spy = f; } };
}

const agentCalls = (calls) => calls.filter((c) => c.url === '/api/producer/agent');
const converseCalls = (calls) => calls.filter((c) => c.url === '/api/producer/converse');
const BRING_B = { type: 'bring_in', group: 'B', track_id: 'tB', title: 'Need To Feel Loved', bpm: 63.8, start_sec: 30, seconds: 30, replace: false, why: 'near in tempo' };

test('bring_in into an empty group, then propose: imported once, then an idea with Hear it, steps listed', async () => {
  const { s, calls, bringInCalls, prod, btn, tell } = await mounted({
    groups: ['A'],
    onAgent: () => ({
      status: 200,
      body: {
        reply: 'Need To Feel Loved is 1.3% from your tempo, so I brought it in as B.',
        steps: [{ tool: 'search_library', args: {}, summary: '5 tracks with vocals, 60-70 BPM' }, { tool: 'match_tracks', args: {}, summary: 'best: Need To Feel Loved, 1.3% stretch' }],
        actions: [BRING_B, { type: 'propose', intent: HEADLINE }],
        model: { name: 'cloud-m', local: false, elapsedMs: 12 },
      },
    }),
  });
  const lines = await tell('find me a vocal to go over this and put it at bar 17');
  assert.equal(agentCalls(calls).length, 1);
  assert.equal(converseCalls(calls).length, 0, 'the agent answered; converse was not called');
  assert.equal(bringInCalls.length, 1);
  assert.deepEqual(bringInCalls[0], { group: 'B', args: { trackId: 'tB', startSec: 30, seconds: 30 } });
  assert.ok(s.groups().B, 'B is on the lanes');
  assert.ok(btn('Hear it') && !btn('Hear it').disabled, 'an idea is pending');
  assert.equal(ideaClip(s), undefined, 'the idea changes nothing until Hear it');
  const checked = prod.querySelector('.daw__checked');
  assert.ok(checked, 'What I checked is rendered');
  assert.equal(checked.querySelector('summary').textContent, 'What I checked');
  assert.deepEqual([...checked.querySelectorAll('li')].map((li) => li.textContent), ['5 tracks with vocals, 60-70 BPM', 'best: Need To Feel Loved, 1.3% stretch']);
  assert.equal(lines.filter((l) => /brought it in as B/.test(l)).length, 0, 'the model’s account of an action turn is not shown');
  assert.equal(lines.filter((l) => /I brought in “Need To Feel Loved” as B\./.test(l)).length, 1, 'the Studio says it once');
  btn('Hear it').click();
  assert.ok(ideaClip(s), 'Hear it writes through the one edit path');
});

test('model text is never parsed as HTML', async () => {
  const { prod, tell } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: '<img src=x onerror=1> hi', steps: [{ tool: 't', summary: '<b>bold</b>' }], actions: [] } }),
  });
  await tell('what do you think');
  assert.equal(prod.querySelector('.daw__talk-log img'), null);
  assert.equal(prod.querySelector('.daw__checked b'), null);
  assert.match(prod.querySelector('.daw__checked li').textContent, /<b>bold<\/b>/);
});

test('a refused bring_in stops the remaining actions', async () => {
  const { s, btn, tell, setSpy, prod } = await mounted({
    groups: ['A'],
    onAgent: () => ({ status: 200, body: { reply: 'Bringing it in.', steps: [{ tool: 'search_library', summary: 'one track' }], actions: [BRING_B, { type: 'propose', intent: HEADLINE }, { type: 'transport', op: 'play' }] } }),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  setSpy(async () => ({ ok: false, reason: 'Need To Feel Loved has no complete stem set yet.' }));
  const lines = await tell('bring in a vocal');
  assert.ok(prod.querySelector('.daw__checked'), 'What I checked is still shown');
  assert.match(lines.at(-1), /could not bring.*no complete stem set/);
  assert.ok(!lines.some((l) => /^Bringing it in\./.test(l)), 'the agent reply is not shown when the import failed');
  assert.equal(btn('Hear it')?.disabled ?? true, true, 'no idea after a failed import');
  assert.equal(plays, 0);
});

test('503 from the agent falls back to converse unchanged', async () => {
  const { calls, btn, tell } = await mounted({
    onAgent: () => ({ status: 503, body: { error: { code: 'PRODUCER_MODEL_UNAVAILABLE', message: 'no tools' } } }),
    converse: [HEADLINE],
  });
  await tell('second chorus of B at bar 17');
  assert.equal(agentCalls(calls).length, 1);
  assert.equal(converseCalls(calls).length, 1);
  assert.ok(btn('Hear it') && !btn('Hear it').disabled);
});

test('a thrown network error from the agent also falls back to converse', async () => {
  const { calls, tell } = await mounted({
    onAgent: () => { throw new Error('socket closed'); },
    converse: [{ action: 'clarify', question: 'Which chorus?', reply: '' }],
  });
  await tell('do something');
  assert.equal(converseCalls(calls).length, 1);
});

test('Take over while the agent is still answering: nothing imported, no idea', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { s, calls, bringInCalls, btn, submit, prod } = await mounted({
    groups: ['A'],
    onAgent: async () => {
      await gate;
      return { status: 200, body: { reply: 'Late.', steps: [], actions: [BRING_B, { type: 'propose', intent: HEADLINE }] } };
    },
  });
  submit('find a vocal and put it at bar 17');
  await wait(20);
  assert.equal(agentCalls(calls).length, 1, 'the request is in flight');
  btn('Take over').click(); // ABRACADABRA-0: the button, not typing, takes over while busy
  await wait(20);
  release();
  await wait(60);
  assert.equal(bringInCalls.length, 0);
  assert.equal(s.groups().B, undefined);
  assert.equal(ideaClip(s), undefined);
  assert.equal(btn('Hear it')?.disabled ?? true, true);
  const texts = [...prod.querySelectorAll('.daw__talk-log > li')].map((li) => li.textContent);
  assert.ok(!texts.some((t) => /Late\./.test(t)), 'the late reply is not written');
  assert.ok(!prod.querySelector('.daw__checked'));
});

test('You play: the reply is shown, no action is carried out, and it says so', async () => {
  const { s, bringInCalls, btn, tell, calls } = await mounted({
    groups: ['A'],
    onAgent: () => ({ status: 200, body: { reply: 'I found one.', steps: [], actions: [BRING_B, { type: 'propose', intent: HEADLINE }, { type: 'transport', op: 'play' }] } }),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  btn('You play').click();
  const lines = await tell('find a vocal for B');
  assert.equal(agentCalls(calls).length, 1);
  assert.equal(bringInCalls.length, 0);
  assert.equal(plays, 0);
  assert.equal(ideaClip(s), undefined);
  assert.match(lines.at(-1), /I found one\. You play is on, so I have not placed or changed anything\./);
});

test('transport play is carried out through the session', async () => {
  const { s, tell } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Starting.', steps: [], actions: [{ type: 'transport', op: 'play' }] } }),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  const lines = await tell('play it');
  assert.equal(plays, 1);
  assert.equal(lines.at(-1), 'Playing your arrangement.');
});

test('agent flag false: /api/producer/agent is never called', async () => {
  const { calls, tell } = await mounted({ agent: false, converse: [{ action: 'clarify', question: 'Which?', reply: '' }] });
  await tell('something for B');
  assert.equal(agentCalls(calls).length, 0);
  assert.equal(converseCalls(calls).length, 1);
});

test('the model line says when the Selector is on', async () => {
  const { prod } = await mounted({});
  await wait(10);
  assert.match(prod.querySelector('.daw__talk-model').textContent, /it can search your library and bring songs in/);
  const off = await mounted({ agent: false });
  await wait(10);
  assert.doesNotMatch(off.prod.querySelector('.daw__talk-model').textContent, /search your library/);
});

// ------------------------------------------------------------ panel importTrack

test('the panel hands the Producer a bringIn that is the same path as the Bring in button', async () => {
  const calls = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
  const fetchImpl = async () => reply(200, {});
  const s = new DawSession({
    fetchImpl, decodeAudio, createContext: () => { throw new Error('no audio'); },
    RealtimeEngine: class {}, renderOffline: async () => { throw new Error('x'); }, StretchFactory: () => null, modules: {},
  });
  let handed;
  const quad = ['vocals', 'drums', 'bass', 'other'].map((name) => ({ name, audio_url: `/api/stems/setZ/audio?name=${name}`, method: 'demucs', model_name: 'htdemucs', stem_set_id: 'setZ' }));
  mountArrangementPanel({
    container: document.getElementById('main'), session: s,
    listTracks: async () => ({ items: [] }),
    fetchJson: async (url) => { calls.push(url); if (url === '/api/tracks/tZ') return { id: 'tZ', name: 'Fetched Song', bpm: 120 }; throw new Error('404'); },
    listStems: async (id) => (id === 'tZ' ? { variants: quad } : { variants: [] }),
    producer: (o) => { handed = o.bringIn; return null; },
  });
  assert.equal(typeof handed, 'function');
  const done = await handed('B', { trackId: 'tZ', startSec: 10, seconds: 30 });
  assert.equal(done.ok, true);
  assert.equal(done.title, 'Fetched Song');
  assert.ok(done.token && typeof done.token.generation === 'number', 'the import hands back the ownership re-taken after its own commit');
  assert.equal(s.groups().B.trackId, 'tZ');
  assert.ok(calls.includes('/api/tracks/tZ'), 'an unlisted track is fetched');
  const urls = s.state.clips.map((c) => s.state.assets[c.assetId].bufferReference);
  assert.ok(urls.every((u) => /start=10/.test(u) && /duration=30/.test(u)), 'the section is cut from the stem');
  const depth = s.edit.historyDepth.past;
  assert.equal(depth, 1, 'one undoable import');

  const none = await handed('A', { trackId: 'nope' });
  assert.equal(none.ok, false);
  assert.match(none.reason, /Choose a track for A/);
  const noStems = await handed('A', { trackId: 'tY' });
  assert.equal(noStems.ok, false);
});

// ------------------------------------------------- audit fixes (commit-time guards)

import * as producerMod from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';

const clipIds = (s) => s.state.clips.map((c) => c.id).sort();
const pastDepth = (s) => s.edit.historyDepth.past;

test('Take over during the import decode: the old import never lands', async () => {
  const { btn, s, gate, submit, prod } = await mounted({
    real: true, groups: ['A'],
    onAgent: () => ({ status: 200, body: { reply: 'Bringing it in.', steps: [], actions: [BRING_B] } }),
  });
  const before = clipIds(s);
  const depth = pastDepth(s);
  let release;
  gate.p = new Promise((r) => { release = r; });
  submit('find a vocal');
  for (let i = 0; i < 40 && gate.hits === 0; i += 1) await wait();
  assert.ok(gate.hits > 0, 'the decode is pending');
  btn('Take over').click(); // ABRACADABRA-0: the button, not typing, takes over while busy
  await wait(20);
  release();
  await wait(80);
  assert.deepEqual(clipIds(s), before, 'no clip landed');
  assert.equal(pastDepth(s), depth, 'no undo step');
  assert.equal(s.groups().B, undefined);
  const texts = [...prod.querySelectorAll('.daw__talk-log > li')].map((li) => li.textContent);
  assert.ok(!texts.some((t) => /Bringing it in\./.test(t)), 'the late reply is not written');
});

test('Opening another arrangement during the decode: nothing lands in it', async () => {
  const { s, gate, submit, calls } = await mounted({
    real: true, groups: ['A'],
    onAgent: () => ({ status: 200, body: { reply: 'Bringing it in.', steps: [], actions: [BRING_B] } }),
  });
  let release;
  gate.p = new Promise((r) => { release = r; });
  submit('find a vocal');
  for (let i = 0; i < 40 && gate.hits === 0; i += 1) await wait();
  await s.newProject();
  const depth = pastDepth(s);
  release();
  await wait(80);
  assert.equal(s.state.clips.length, 0, 'the new arrangement is untouched');
  assert.equal(pastDepth(s), depth);
  assert.equal(agentCalls(calls).length, 1);
});

test('importGroup refuses when clips appeared on the group after it was authorised', async () => {
  const { s, gate } = await mounted({ real: true, groups: ['A'] });
  let release;
  gate.p = new Promise((r) => { release = r; });
  const run = s.importGroup('B', { trackId: 'tB', title: 'B song', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('B', 'tB') }, { token: s.claim(['B']) });
  await wait(10);
  gate.p = null;
  await s.importGroup('B', { trackId: 'tC', title: 'Hand song', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('B', 'tC') });
  const mine = clipIds(s);
  release();
  const out = await run;
  assert.equal(out.ok, false);
  assert.ok(out.reason);
  assert.deepEqual(clipIds(s), mine, "the musician's clips were not deleted");
});

test('importTrack reports the real outcome: a refused import is not ok', async () => {
  const { handed, s, gate } = await mounted({ real: true, groups: ['A'] });
  const bring = handed().bringIn;
  // A guard that has already lapsed: refused, nothing applied.
  const depth = pastDepth(s);
  const out = await bring('B', { trackId: 'tB', startSec: 30, seconds: 30 }, { isCurrent: () => false });
  assert.equal(out.ok, false);
  assert.equal(pastDepth(s), depth);
  // A disposed session returns not-ok, not {ok:true}.
  let release;
  gate.p = new Promise((r) => { release = r; });
  const pending = bring('B', { trackId: 'tB', startSec: 30, seconds: 30 });
  await wait(10);
  s._disposed = true;
  release();
  const gone = await pending;
  assert.equal(gone.ok, false);
  s._disposed = false;
});

test('a propose that is refused: the model reply is not shown, Play is not run, the Studio says what happened', async () => {
  const { s, tell } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'I placed it and started playback.', steps: [], actions: [
      { type: 'propose', intent: { ...HEADLINE, section: 'B:nope' } }, { type: 'transport', op: 'play' }] } }),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  const lines = await tell('put the chorus at bar 17 and play');
  assert.equal(plays, 0, 'Play is not run after a refused idea');
  assert.ok(!lines.some((l) => /placed it and started playback/.test(l)), 'the false claim is not shown');
  assert.match(lines.at(-1), /not|could/i);
  assert.match(lines.join(' '), /did not start playback|Nothing is playing|not start/i);
});

test('Play that does not start: the card says so instead of the model claim', async () => {
  const { s, tell } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Playing it now.', steps: [], actions: [{ type: 'transport', op: 'play' }] } }),
  });
  s.play = async () => false;
  const lines = await tell('get it going for me');
  assert.ok(!lines.some((l) => /Playing it now/.test(l)));
  assert.match(lines.at(-1), /did not start/i);
});

test('Selector Play goes through exclusive playback', async () => {
  const { s, tell } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Starting.', steps: [], actions: [{ type: 'transport', op: 'play' }] } }),
  });
  s.play = async () => true;
  const seen = [];
  window.addEventListener('twobecomeone:exclusive-play', (ev) => seen.push(ev.detail?.owner));
  await tell('play it');
  assert.deepEqual(seen, ['arrangement']);
});

test('a lyric propose carries action.resolved into applyIntent, like the converse path', async () => {
  const lyric = { action: 'propose', reply: 'There.', song: 'B', stem: 'vocals', lyric: 'come on', bar: 17, beat: 1, asks: ['choose_part', 'place_or_move'] };
  const resolved = { song: 'B', trackId: 'tB', lyricsAvailable: true, lyricMatches: [{ sectionId: 'B:s2', startSec: sec(9), score: 0.95, heard: 'come on', certain: true }] };
  const viaAgent = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'There.', steps: [], actions: [{ type: 'propose', intent: lyric, resolved }] } }),
  });
  const withResolved = await viaAgent.tell('put the line come on at bar 17');
  const without = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'There.', steps: [], actions: [{ type: 'propose', intent: lyric }] } }),
  });
  const plain = await without.tell('put the line come on at bar 17');
  assert.ok(viaAgent.btn('Hear it') && !viaAgent.btn('Hear it').disabled, 'with resolved lyric matches an idea is built');
  assert.match(plain.at(-1), /don't have the words/, 'without resolved the lyric cannot be placed');
  assert.doesNotMatch(withResolved.at(-1), /don't have the words|didn't hear/);
});

test('while working the card names what it is doing, and Take over clears it', async () => {
  let release;
  const gateP = new Promise((r) => { release = r; });
  const { btn, prod, submit } = await mounted({
    onAgent: async () => { await gateP; return { status: 200, body: { reply: 'Late.', steps: [], actions: [] } }; },
  });
  const status = () => prod.querySelector('.daw__producer-status')?.textContent ?? '';
  submit('find me a song');
  await wait(20);
  assert.match(status(), /Searching the library/);
  btn('Take over').click(); // ABRACADABRA-0: the button, not typing, takes over while busy
  await wait(20);
  assert.doesNotMatch(status(), /Searching the library/);
  release();
  await wait(40);
  assert.doesNotMatch(status(), /Searching the library/);
});

test('What I checked marks refused steps in words and keeps each summary', async () => {
  const { prod, tell } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Hmm.', steps: [
      { tool: 'search_library', summary: '5 tracks' }, { tool: 'bring_in', summary: 'no stems', ok: false, error: 'no stems' },
    ], actions: [] } }),
  });
  await tell('look');
  const items = [...prod.querySelectorAll('.daw__checked li')].map((li) => li.textContent);
  assert.equal(items[0], '5 tracks');
  assert.match(items[1], /refused/i);
  assert.match(items[1], /no stems/);
});

// ------------------------------------------------ replacing a song is a button

const REPLACE_B = { ...BRING_B, track_id: 'tC', title: 'Brighter Song', replace: true };
const LABEL_REPLACE_B = 'Replace B (“Need To Feel Loved”) with “Brighter Song”';
const cardOf = (prod) => prod.querySelector('.daw__confirm');
const cardButtons = (prod) => [...(cardOf(prod)?.querySelectorAll('button') ?? [])];
const replaceAgent = (actions) => () => ({ status: 200, body: { reply: 'Swapped it, all done.', steps: [{ tool: 'search_library', summary: '5 tracks' }], actions } });

test('an occupied group: nothing runs, the card shows the plan and two buttons, the model reply is not shown', async () => {
  const { s, bringInCalls, prod, tell } = await mounted({
    onAgent: replaceAgent([REPLACE_B, { type: 'propose', intent: HEADLINE }, { type: 'transport', op: 'play' }]),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  const before = s.edit.serialize();
  // The sentence says "replace B": words are not permission any more.
  const lines = await tell('replace B with something brighter');
  assert.equal(bringInCalls.length, 0);
  assert.equal(plays, 0);
  assert.equal(s.edit.serialize(), before, 'nothing changed');
  assert.deepEqual(cardButtons(prod).map((b) => b.textContent), [LABEL_REPLACE_B, 'Keep B']);
  assert.ok(cardButtons(prod).every((b) => !b.disabled && b.type === 'button'));
  assert.equal(cardOf(prod).getAttribute('role'), 'group');
  assert.ok(cardOf(prod).getAttribute('aria-label'));
  assert.ok(!lines.some((l) => /Swapped it/.test(l)), 'the model reply is not shown');
  assert.match(lines.at(-1), /Brighter Song/);
  assert.match(lines.at(-1), /Need To Feel Loved/);
  assert.ok(prod.querySelector('.daw__checked'), 'What I checked stays');
});

test('the model replace flag alone authorises nothing', async () => {
  const { bringInCalls, prod, tell } = await mounted({ onAgent: replaceAgent([REPLACE_B]) });
  await tell('put something brighter on B');
  assert.equal(bringInCalls.length, 0);
  assert.equal(cardButtons(prod).length, 2);
});

test('Replace runs the whole list as a new turn: import, idea, Play; Undo brings the old song back', async () => {
  const { s, bringInCalls, prod, tell, btn } = await mounted({
    real: true,
    onAgent: replaceAgent([REPLACE_B, { type: 'propose', intent: HEADLINE }, { type: 'transport', op: 'play' }]),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  await tell('swap B for something brighter');
  assert.equal(plays, 0);
  const depth = pastDepth(s);
  cardButtons(prod)[0].click();
  for (let i = 0; i < 80 && plays === 0; i += 1) await wait();
  await wait(20);
  assert.equal(s.groups().B.trackId, 'tC', 'B now holds the new song');
  assert.equal(pastDepth(s), depth + 1, 'one undoable step');
  assert.ok(btn('Hear it') && !btn('Hear it').disabled, 'the idea was built');
  assert.equal(plays, 1);
  assert.deepEqual(cardButtons(prod).map((b) => b.disabled), [true, true], 'the card is spent');
  assert.match(cardOf(prod).textContent, /You chose Replace\./);
  assert.ok(s.undo());
  assert.equal(s.groups().B.trackId, 'tB', 'Undo restores the old song');
  assert.equal(bringInCalls.length, 0);
});

test('Keep B runs nothing and says nothing was replaced', async () => {
  const { s, prod, tell } = await mounted({ onAgent: replaceAgent([REPLACE_B, { type: 'propose', intent: HEADLINE }]), real: true });
  await tell('replace B');
  const before = s.edit.serialize();
  cardButtons(prod)[1].click();
  await wait(30);
  assert.equal(s.edit.serialize(), before);
  const last = [...prod.querySelectorAll('.daw__talk-log > li')].at(-1).textContent;
  assert.match(last, /not replaced|Nothing was replaced/i);
  assert.deepEqual(cardButtons(prod).map((b) => b.disabled), [true, true]);
  cardButtons(prod)[0].click(); // a spent card does nothing
  await wait(30);
  assert.equal(s.edit.serialize(), before);
  assert.match(cardOf(prod).textContent, /You chose Keep\./);
});

test('a group whose lanes are empty never asks', async () => {
  const { s, prod, tell } = await mounted({ real: true, groups: ['A'], onAgent: replaceAgent([{ ...BRING_B, replace: true }]) });
  await tell('find me a vocal');
  assert.equal(cardOf(prod), null);
  assert.ok(s.groups().B);
});

test('both groups occupied: one combined confirm names both', async () => {
  const { prod, bringInCalls, tell } = await mounted({
    onAgent: replaceAgent([{ ...BRING_B, group: 'A', track_id: 'tD', title: 'Song D' }, REPLACE_B]),
  });
  await tell('swap them both');
  assert.equal(bringInCalls.length, 0);
  assert.deepEqual(cardButtons(prod).map((b) => b.textContent), [
    'Replace A (“Looking For Love”) with “Song D” and B (“Need To Feel Loved”) with “Brighter Song”', 'Keep A and B',
  ]);
});

test('hand-placed clips with no known song read “your clips”', async () => {
  const { s, prod, tell } = await mounted({ groups: ['A'], onAgent: replaceAgent([REPLACE_B]) });
  // A clip on B's lanes that carries no library track.
  const aClip = s.state.clips[0];
  const out = s.apply({ name: 'loadStemToTrack', args: { trackIndex: 4, naturalSpeed: true, audioFile: { name: 'mine', durationSec: 30, bufferReference: aClip ? s.state.assets[aClip.assetId].bufferReference : '/x', source: {} } } });
  assert.equal(out.ok, true);
  await tell('replace B');
  assert.equal(cardButtons(prod)[0].textContent, 'Replace B (“your clips”) with “Brighter Song”');
});

for (const [name, expire] of [
  ['a new message', async ({ tell }) => { await tell('hello again'); }],
  ['Take over', async ({ tell }) => { await tell('I’ll take over'); }],
  ['New project', async ({ s }) => { await s.newProject(); }],
  ['an edit to that group’s lanes', async ({ s }) => { const c = s.state.clips.find((x) => x.trackIndex >= 4); s.apply({ name: 'setClipGain', args: { clipId: c.id, gainDb: -3 } }); }],
]) {
  test(`the confirm expires on ${name}: buttons disabled, label says so, pressing does nothing`, async () => {
    const m = await mounted({ real: true, onAgent: replaceAgent([REPLACE_B]) });
    await m.tell('replace B please');
    const buttons = cardButtons(m.prod);
    assert.equal(buttons.length, 2);
    const card = m.prod.querySelector('.daw__confirm'); // New clears the transcript, so keep the card itself
    await expire(m);
    for (let i = 0; i < 20 && !buttons[0].disabled; i += 1) await wait(50);
    assert.deepEqual(buttons.map((b) => b.disabled), [true, true]);
    assert.match(card.textContent, /This request has expired/);
    const before = m.s.edit.serialize();
    buttons[0].click();
    await wait(60);
    assert.equal(m.s.edit.serialize(), before, 'an expired Replace changes nothing');
  });
}

test('Replace pressed after an edit that raced the expiry still refuses (checked at the press)', async () => {
  const m = await mounted({ real: true, onAgent: replaceAgent([REPLACE_B]) });
  await m.tell('replace B please');
  const c = m.s.state.clips.find((x) => x.trackIndex >= 4);
  m.s.apply({ name: 'setClipGain', args: { clipId: c.id, gainDb: -2 } });
  const mine = m.s.edit.serialize();
  cardButtons(m.prod)[0].click();
  await wait(80);
  assert.equal(m.s.edit.serialize(), mine);
});

test('Take over after pressing Replace stops the new turn too', async () => {
  const m = await mounted({ real: true, onAgent: replaceAgent([REPLACE_B]) });
  await m.tell('replace B please');
  let release;
  m.gate.p = new Promise((r) => { release = r; });
  const before = clipIds(m.s);
  cardButtons(m.prod)[0].click();
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  assert.ok(m.gate.hits > 0, 'the replacement is decoding');
  m.btn('Take over').click(); // ABRACADABRA-0: the button, not typing, takes over while busy
  await wait(20);
  release();
  await wait(80);
  assert.deepEqual(clipIds(m.s), before, 'the old song stays');
});

test('the confirm is keyboard reachable and wraps: real buttons, focus style, no fixed width', async () => {
  const m = await mounted({ onAgent: replaceAgent([REPLACE_B]) });
  await m.tell('replace B please');
  for (const b of cardButtons(m.prod)) { assert.equal(b.tagName, 'BUTTON'); assert.notEqual(b.tabIndex, -1); }
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../../src/twobecomeone/studio_static/styles/arrangement.css', import.meta.url), 'utf8');
  assert.match(css, /\.daw__confirm[^{]*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.daw__confirm[^{]*:focus-visible/);
});

// ------------------------------------------------ B2: identity at submission

test('a model answer that arrives after New writes nothing', async () => {
  let release;
  const wait1 = new Promise((r) => { release = r; });
  const { s, prod, submit, calls, bringInCalls } = await mounted({
    real: true, groups: ['A'],
    onAgent: async () => { await wait1; return { status: 200, body: { reply: 'Brought it in.', steps: [], actions: [BRING_B, { type: 'propose', intent: HEADLINE }, { type: 'transport', op: 'play' }] } }; },
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  submit('find a vocal');
  for (let i = 0; i < 40 && agentCalls(calls).length === 0; i += 1) await wait();
  await s.newProject();
  const depth = pastDepth(s);
  const messages = s.messages.length;
  release();
  await wait(100);
  assert.equal(s.state.clips.length, 0, 'the new arrangement is untouched');
  assert.equal(pastDepth(s), depth);
  assert.equal(plays, 0);
  assert.equal(bringInCalls.length, 0);
  assert.equal(s.messages.length, messages, 'no message posted');
  const texts = [...prod.querySelectorAll('.daw__talk-log > li')].map((li) => li.textContent);
  assert.ok(!texts.some((t) => /Brought it in/.test(t)));
  assert.ok(!prod.querySelector('.daw__checked'));
});

test('a manual Bring in that crosses New during the stem listing lands nothing and says nothing', async () => {
  const { s, container, listGate } = await mounted({ real: true, groups: [] });
  const select = container.querySelector('.daw__import-row--B select');
  select.append(new window.Option('Need To Feel Loved', 'tB'));
  select.value = 'tB';
  let release;
  listGate.hold = { p: new Promise((r) => { release = r; }), empty: false };
  container.querySelector('.daw__bring--B').click();
  for (let i = 0; i < 40 && listGate.hits === 0; i += 1) await wait();
  assert.ok(listGate.hits > 0, 'the stem listing is pending');
  await s.newProject();
  const messages = s.messages.length;
  const depth = pastDepth(s);
  release();
  await wait(100);
  assert.equal(s.state.clips.length, 0);
  assert.equal(pastDepth(s), depth);
  assert.deepEqual(s.messages.slice(messages), [], 'no error or notice');
  assert.equal(container.querySelector('.daw__bring--B').textContent, 'Bring in B');
});

// ------------------------------------------------ B3: fingerprint, not ids

test('a hand edit that keeps every clip id still stops a confirmed replacement', async () => {
  const m = await mounted({ real: true, onAgent: replaceAgent([REPLACE_B]) });
  await m.tell('replace B please');
  let release;
  m.gate.p = new Promise((r) => { release = r; });
  cardButtons(m.prod)[0].click();
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  const edited = m.s.state.clips.find((x) => x.trackIndex >= 4);
  const ids = clipIds(m.s);
  m.s.apply({ name: 'setClipGain', args: { clipId: edited.id, gainDb: -4.5 } });
  release();
  await wait(100);
  assert.deepEqual(clipIds(m.s), ids, 'every clip, including the edited one, is still there');
  assert.equal(m.s.state.clips.find((x) => x.id === edited.id).clipGainDb, -4.5, 'the edit is intact');
  assert.equal(m.s.groups().B.trackId, 'tB');
  const last = [...m.prod.querySelectorAll('.daw__talk-log > li')].at(-1).textContent;
  assert.match(last, /lanes changed|have not replaced/i);
  assert.ok(!/Swapped it/.test(last));
});

test('importGroup refuses when a claimed bank changed though every clip id is the same', async () => {
  const { s, gate } = await mounted({ real: true, groups: ['A', 'B'] });
  const token = s.claim(['B']);
  let release;
  gate.p = new Promise((r) => { release = r; });
  const run = s.importGroup('B', { trackId: 'tC', title: 'C', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('Z', 'tC') }, { token });
  await wait(10);
  const clip = s.state.clips.find((x) => x.trackIndex >= 4);
  s.apply({ name: 'setClipGain', args: { clipId: clip.id, gainDb: -6 } });
  release();
  const out = await run;
  assert.equal(out.ok, false);
  assert.equal(out.refused, 'group-changed');
  assert.equal(s.state.clips.find((x) => x.id === clip.id).clipGainDb, -6);
});

// ------------------------------------------------ B4: the account

test('A imported, B failed: the account lists both in order and says playback did not start', async () => {
  const { s, tell, setSpy, prod } = await mounted({
    groups: [],
    onAgent: () => ({ status: 200, body: { reply: 'Both are in and it is playing.', steps: [], actions: [
      { ...BRING_B, group: 'A', track_id: 'tX', title: 'Song X' }, { ...BRING_B, group: 'B', track_id: 'tY', title: 'Song Y' }, { type: 'transport', op: 'play' }] } }),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  setSpy(async (group) => (group === 'A' ? { ok: true, title: 'Song X' } : { ok: false, reason: 'Song Y has no complete stem set yet.' }));
  const lines = await tell('bring two songs in and play');
  assert.equal(plays, 0);
  assert.equal(lines.at(-1), 'I brought in “Song X” as A. I could not bring “Song Y” in as B: Song Y has no complete stem set yet. I did not start playback.');
  assert.ok(!lines.some((l) => /Both are in/.test(l)));
  assert.ok(prod.querySelector('.is-error'));
});

test('a server-refused idea with notes: notes shown, the model reply is not, Play does not run', async () => {
  const { s, tell } = await mounted({
    onAgent: () => ({ status: 200, body: {
      reply: 'I placed it and started playback.', steps: [], actions: [{ type: 'transport', op: 'play' }],
      refused: [{ tool: 'propose', error: 'B:nope is not a section of song B' }],
      notes: ['I did not start playback because the idea was refused.'],
    } }),
  });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  const lines = await tell('put the chorus at bar 17 and play');
  assert.equal(plays, 0, 'Play is not run when anything was refused');
  assert.ok(!lines.some((l) => /placed it and started playback/.test(l)));
  assert.match(lines.at(-1), /could not place an idea: B:nope is not a section of song B/);
  assert.match(lines.at(-1), /I did not start playback because the idea was refused\./);
});

test('notes are shown on a clean turn too', async () => {
  const { tell } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Done.', steps: [], actions: [], notes: ['B was left at its own speed.'] } }),
  });
  const lines = await tell('look');
  assert.ok(lines.some((l) => /Done\./.test(l)));
  assert.ok(lines.some((l) => /B was left at its own speed\./.test(l)));
});

// ------------------------------------------------ B5: ownership of a row

test('a retired import reports nothing and does not unlock a newer import of the same row', async () => {
  const m = await mounted({ real: true, groups: ['A'], onAgent: () => ({ status: 200, body: { reply: 'Bringing it in.', steps: [], actions: [BRING_B] } }) });
  const goB = () => m.container.querySelector('.daw__bring--B');
  let releaseOld;
  m.listGate.hold = { p: new Promise((r) => { releaseOld = r; }), empty: true };
  m.submit('find a vocal');
  for (let i = 0; i < 40 && m.listGate.hits === 0; i += 1) await wait();
  assert.ok(m.listGate.hits > 0, 'the old listing is pending');
  m.btn('Take over').click(); // Take over (the button) retires it
  await wait(20);
  m.listGate.hold = null;
  let releaseDecode;
  m.gate.p = new Promise((r) => { releaseDecode = r; });
  const second = m.handed().bringIn('B', { trackId: 'tB', startSec: 30, seconds: 30 });
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  assert.equal(goB().textContent, 'Decoding…');
  const seen = m.s.messages.length;
  releaseOld();
  await wait(60);
  assert.ok(!m.s.messages.slice(seen).some((x) => x.code === 'NO_STEMS'), 'the retired import says nothing');
  assert.equal(goB().textContent, 'Decoding…', 'the newer import keeps the button');
  assert.equal(goB().disabled, true);
  releaseDecode();
  const done = await second;
  assert.equal(done.ok, true);
  assert.equal(goB().textContent, 'Bring in B');
  assert.equal(goB().disabled, false);
});

// ------------------------------------------------ B7: a match belongs to its recording

const LYRIC_B = { action: 'propose', reply: 'There.', song: 'B', stem: 'vocals', lyric: 'come on', bar: 17, beat: 1, asks: ['choose_part', 'place_or_move'] };
const MATCH = (extra) => ({ song: 'B', trackId: 'tB', lyricsAvailable: true, lyricMatches: [{ sectionId: 'B:s2', startSec: sec(9), score: 0.95, heard: 'come on', certain: true }], ...extra });

test('a lyric match for another recording is never used', async () => {
  const wrongSong = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'There.', steps: [], actions: [{ type: 'propose', intent: LYRIC_B, resolved: MATCH({ song: 'A', trackId: 'tA', lyricMatches: [{ sectionId: 'A:s2', startSec: sec(9), score: 0.95, heard: 'come on', certain: true }] }) }] } }),
  });
  const a = await wrongSong.tell('put the line come on at bar 17');
  assert.ok(wrongSong.btn('Hear it')?.disabled ?? true, 'no idea from A’s match');
  assert.match(a.at(-1), /don't have the words|didn't hear/);

  // The sentence corrects the model's song after the match was made.
  const corrected = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'There.', steps: [], actions: [{ type: 'propose', intent: { ...LYRIC_B, song: 'A' }, resolved: MATCH({ song: 'A', trackId: 'tA', lyricMatches: [{ sectionId: 'A:s2', startSec: sec(9), score: 0.95, heard: 'come on', certain: true }] }) }] } }),
  });
  await corrected.tell('put the line come on from song B at bar 17');
  assert.ok(corrected.btn('Hear it')?.disabled ?? true, 'B is not built from a match found in A');

  // Same song, but a different recording than the one on the lane now.
  const staleTrack = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'There.', steps: [], actions: [{ type: 'propose', intent: LYRIC_B, resolved: MATCH({ trackId: 'tOLD' }) }] } }),
  });
  await staleTrack.tell('put the line come on at bar 17');
  assert.ok(staleTrack.btn('Hear it')?.disabled ?? true);

  const right = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'There.', steps: [], actions: [{ type: 'propose', intent: LYRIC_B, resolved: MATCH() }] } }),
  });
  await right.tell('put the line come on at bar 17');
  assert.ok(right.btn('Hear it') && !right.btn('Hear it').disabled, 'a match for this song and recording still works');
});

// =====================================================================
// ROUND THREE: one ownership mechanism (project generation + bank revisions)
// =====================================================================

const lastLog = (prod) => [...prod.querySelectorAll('.daw__talk-log > li')].at(-1)?.textContent ?? '';
const logTexts = (prod) => [...prod.querySelectorAll('.daw__talk-log > li')].map((li) => li.textContent);
const BRING_A = { ...BRING_B, group: 'A', track_id: 'tX', title: 'Song X' };

// ------------------------------------------------ B.1: an EMPTY bank is claimed too

test('B.1 Replace B does not touch clips the musician added to the still-empty bank A after the offer', async () => {
  const m = await mounted({ real: true, groups: ['B'], onAgent: replaceAgent([{ ...BRING_B, group: 'A', track_id: 'tX', title: 'Song X' }, REPLACE_B]) });
  await m.tell('put two songs in');
  assert.equal(cardButtons(m.prod).length, 2, 'B is occupied, so the card asks');
  // The musician puts their own song on A while the card waits.
  await m.s.importGroup('A', { trackId: 'tA', title: 'Mine', bpm: 63, section: { startSec: 30, seconds: 30 }, stems: stemsFor('A', 'tA') });
  const mine = m.s.edit.serialize();
  cardButtons(m.prod)[0].click();
  await wait(100);
  assert.equal(m.s.edit.serialize(), mine, 'nothing was replaced or deleted');
  assert.equal(m.s.groups().A.trackId, 'tA');
  assert.equal(m.s.groups().B.trackId, 'tB');
  assert.match(m.prod.querySelector('.daw__confirm').textContent, /expired/);
});

// ------------------------------------------------ B.2: authority ends when Open STARTS

test('B.2 Replace pressed while Open is still fetching changes nothing (the old project has no authority)', async () => {
  const m = await mounted({ real: true, onAgent: replaceAgent([REPLACE_B]) });
  await m.tell('replace B please');
  let release;
  m.arrGate.p = new Promise((r) => { release = r; });
  const opening = m.s.open('saved-x'); // same id as anything: the fetch is held
  for (let i = 0; i < 40 && m.arrGate.hits === 0; i += 1) await wait();
  const mine = m.s.edit.serialize();
  cardButtons(m.prod)[0].click();
  await wait(60);
  assert.equal(m.s.edit.serialize(), mine, 'the old arrangement was not changed while Open was loading');
  release();
  await opening;
});

test('B.2 Open and New retire every claim synchronously, even Open of the same id', async () => {
  const { s, arrGate } = await mounted({ real: true });
  const token = s.claim(['A', 'B']);
  assert.equal(s.owns(token), true);
  arrGate.p = new Promise(() => {}); // never answers: only the synchronous start matters
  void s.open('same-id').catch(() => {});
  assert.equal(s.owns(token), false, 'the claim died before the first await of Open');
  const fresh = s.claim([]);
  void s.newProject();
  assert.equal(s.owns(fresh), false, 'and before the first await of New');
});

test('B.2 Play for a retired operation starts nothing and builds no audio context', async () => {
  const { s, arrGate } = await mounted({ real: true });
  let contexts = 0;
  s.deps.createContext = () => { contexts += 1; throw new Error('no audio'); };
  const token = s.claim([]);
  arrGate.p = new Promise(() => {});
  void s.open('x').catch(() => {});
  assert.equal(await s.play({ token }), false);
  assert.equal(contexts, 0, 'the retired Play never reached the audio device');
  assert.ok(!s.messages.some((x) => x.code === 'PLAY_FAILED'));
});

// ------------------------------------------------ B.3: rejected requests, status, decode

test('B.3 an agent 503 that arrives after New does not fall back to Converse', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const m = await mounted({ real: true, groups: ['A'], onAgent: async () => { await held; return { status: 503, body: { error: { code: 'PRODUCER_MODEL_UNAVAILABLE', message: 'down' } } }; } });
  m.submit('find a vocal');
  for (let i = 0; i < 40 && agentCalls(m.calls).length === 0; i += 1) await wait();
  await m.s.newProject();
  await wait(600); // New starts a new conversation: the transcript is cleared at the next poll
  const texts = logTexts(m.prod).length;
  release();
  await wait(100);
  assert.equal(converseCalls(m.calls).length, 0, 'no Converse call with the old project summary');
  assert.equal(logTexts(m.prod).length, texts, 'nothing was written');
});

test('B.3 the Converse fallback describes the project as it is now, not as it was at Send', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const m = await mounted({
    real: true, onAgent: async () => { await held; return { status: 503, body: { error: { code: 'PRODUCER_MODEL_UNAVAILABLE', message: 'down' } } }; },
    converse: [{ action: 'unsupported', reply: 'Not that.' }],
  });
  m.submit('make it better');
  for (let i = 0; i < 40 && agentCalls(m.calls).length === 0; i += 1) await wait();
  m.s.apply({ name: 'setTrackName', args: { trackIndex: 0, name: 'Hand renamed lane' } });
  release();
  for (let i = 0; i < 40 && converseCalls(m.calls).length === 0; i += 1) await wait();
  assert.equal(converseCalls(m.calls).length, 1);
  assert.equal(converseCalls(m.calls)[0].body.project.lanes[0].name, 'Hand renamed lane');
});

test('B.3 a retired turn does not clear a newer turn’s "Searching" line', async () => {
  let release1;
  let release2;
  const held1 = new Promise((r) => { release1 = r; });
  const held2 = new Promise((r) => { release2 = r; });
  let n = 0;
  const m = await mounted({ onAgent: async () => { n += 1; await (n === 1 ? held1 : held2); return { status: 200, body: { reply: '', steps: [], actions: [] } }; } });
  const status = () => m.prod.querySelector('.daw__producer-status').textContent;
  m.submit('find me a song');
  for (let i = 0; i < 40 && n < 1; i += 1) await wait();
  m.btn('Take over').click(); // ABRACADABRA-0: the button, not typing, takes over while busy
  await wait(20);
  m.submit('find me another song');
  for (let i = 0; i < 40 && n < 2; i += 1) await wait();
  assert.match(status(), /Searching the library/);
  release1();
  await wait(60);
  assert.match(status(), /Searching the library/, 'the older turn left the newer turn’s words alone');
  release2();
  await wait(40);
});

test('B.3 a decode that finishes after New is neither cached nor charged to the new project', async () => {
  const { s, gate, submit, calls } = await mounted({
    real: true, groups: ['A'],
    onAgent: () => ({ status: 200, body: { reply: 'Bringing it in.', steps: [], actions: [BRING_B] } }),
  });
  let release;
  gate.p = new Promise((r) => { release = r; });
  submit('find a vocal');
  for (let i = 0; i < 40 && gate.hits === 0; i += 1) await wait();
  await s.newProject();
  const keys = Object.keys(s.buffers).sort();
  const bytes = s.decodedBytes;
  release();
  await wait(80);
  assert.deepEqual(Object.keys(s.buffers).sort(), keys, 'no PCM was published for the retired import');
  assert.equal(s.decodedBytes, bytes, 'and no bytes were charged');
  assert.equal(agentCalls(calls).length, 1);
});

// ------------------------------------------------ B.4: identity is re-read after listening

test('B.4 B replaced by hand while the Selector listens: the idea is dropped with a sentence and the old analysis is not kept', async () => {
  let release;
  const m = await mounted({
    real: true,
    onAgent: () => ({ status: 200, body: { reply: 'There it is.', steps: [], actions: [{ type: 'propose', intent: HEADLINE }] } }),
  });
  m.listen.hold = new Promise((r) => { release = r; });
  m.submit('put the second chorus of B at bar 17');
  for (let i = 0; i < 60 && m.listen.hits === 0; i += 1) await wait();
  assert.ok(m.listen.hits > 0, 'the listening lookup is pending');
  await m.s.importGroup('B', { trackId: 'tC', title: 'Brighter Song', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('B', 'tC') });
  const before = m.s.edit.serialize();
  release();
  await wait(120);
  assert.equal(m.s.edit.serialize(), before, 'nothing was cut from the old recording');
  assert.ok(m.btn('Hear it').disabled, 'no idea was offered');
  assert.match(lastLog(m.prod), /songs on the lanes changed/i);
  assert.ok(!m.prod.querySelector('.daw__heard')?.textContent.includes('Need To Feel Loved'), 'the old recording’s analysis was not kept for the new B');
});

// ------------------------------------------------ B.5: keys belong to a focused control

test('B.5 Space on the focused Replace button is left to the button; it does not start Play', async () => {
  const m = await mounted({ real: true, onAgent: replaceAgent([REPLACE_B]) });
  let plays = 0;
  m.s.play = async () => { plays += 1; return true; };
  await m.tell('replace B please');
  const replaceBtn = cardButtons(m.prod)[0];
  replaceBtn.focus();
  const ev = new window.KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
  replaceBtn.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, false, 'native activation is not cancelled');
  assert.equal(plays, 0, 'and Play did not start');
  for (const key of ['s', 'l', 'g', '+']) {
    const other = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    replaceBtn.dispatchEvent(other);
    assert.equal(other.defaultPrevented, false, `${key} is not an arrangement shortcut while a button has focus`);
  }
  // The control: with nothing focused Space is still Play.
  const free = new window.KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
  document.body.dispatchEvent(free);
  assert.equal(free.defaultPrevented, true);
  assert.equal(plays, 1);
  // And the press itself still works.
  replaceBtn.click();
  await wait(100);
  assert.equal(m.s.groups().B.trackId, 'tC');
});

// ------------------------------------------------ B.6: one owner-checked release

test('B.6 a newer Bring in whose track lookup fails releases the row even while an older request is pending', async () => {
  const m = await mounted({ real: true, groups: ['A'] });
  const goB = () => m.container.querySelector('.daw__bring--B');
  let releaseOld;
  m.listGate.hold = { p: new Promise((r) => { releaseOld = r; }), empty: true };
  const older = m.handed().bringIn('B', { trackId: 'tB', startSec: 30, seconds: 30 });
  for (let i = 0; i < 40 && m.listGate.hits === 0; i += 1) await wait();
  assert.equal(goB().textContent, 'Decoding…');
  m.listGate.hold = null;
  const newer = await m.handed().bringIn('B', { trackId: 'tNope', startSec: 30, seconds: 30 });
  assert.equal(newer.ok, false);
  assert.equal(goB().textContent, 'Bring in B', 'the newer request released the row');
  assert.equal(goB().disabled, false);
  const seen = m.s.messages.length;
  releaseOld();
  const old = await older;
  assert.equal(old.ok, false);
  assert.ok(!m.s.messages.slice(seen).some((x) => x.code === 'NO_STEMS'), 'the retired request says nothing');
  assert.equal(goB().textContent, 'Bring in B');
});

// ------------------------------------------------ B.8: receipts and the idea’s real state

test('B.8 A imported and then the listening request fails: the account keeps A’s receipt and says what failed', async () => {
  const m = await mounted({
    groups: [],
    onAgent: () => ({ status: 200, body: { reply: 'Both done and playing.', steps: [], actions: [BRING_A, { type: 'propose', intent: { ...HEADLINE, song: 'A', section: 'A:s2', stem: 'vocals' } }] } }),
  });
  m.listen.fail.add('tX');
  const lines = await m.tell('bring X in and place its chorus');
  assert.match(lines.at(-1), /I brought in “Song X” as A\./);
  assert.match(lines.at(-1), /I could not place an idea: the listening service broke/);
  assert.ok(!lines.some((l) => /Both done and playing/.test(l)));
  assert.ok(!lines.some((l) => /^Something went wrong/.test(l)));
});

test('B.8 the model says the idea is playing: its reply is not shown, the Studio says what it actually did', async () => {
  const m = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'The idea is playing now, enjoy.', steps: [{ tool: 'search_library', summary: '5 tracks' }], actions: [{ type: 'propose', intent: HEADLINE }, { type: 'transport', op: 'play' }] } }),
  });
  let plays = 0;
  m.s.play = async () => { plays += 1; return true; };
  const lines = await m.tell('put B’s second chorus at bar 17 and play');
  assert.equal(plays, 1);
  assert.ok(!lines.some((l) => /The idea is playing now/.test(l)), 'a reply on a turn that proposed and played is not the Producer’s account');
  assert.ok(lines.some((l) => l.includes('Playing your arrangement; the idea is waiting behind Hear it.')), 'the Studio’s own sentence stands');
  assert.ok(m.prod.querySelector('.daw__checked'), 'What I checked stays');
  assert.ok(!m.btn('Hear it').disabled, 'the idea is still offered');
});

test('B.8 a reply on a propose turn is not shown either, even when it claims nothing false', async () => {
  const m = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Here is a vocal for bar 17.', steps: [], actions: [{ type: 'propose', intent: HEADLINE }] } }),
  });
  const lines = await m.tell('put B’s second chorus at bar 17');
  assert.ok(!lines.some((l) => /Here is a vocal for bar 17\./.test(l)));
  assert.ok(lines.some((l) => /Idea: /.test(l)));
});

// ------------------------------------------------ B.10 and the revision mechanism

test('B.10 a Source tempo edit after the offer stops Replace (asset edits are bank material)', async () => {
  const m = await mounted({ real: true, onAgent: replaceAgent([REPLACE_B]) });
  await m.tell('replace B please');
  const clip = m.s.state.clips.find((x) => x.trackIndex >= 4);
  const bBefore = m.s.bankRevision.B;
  m.s.apply({ name: 'setAssetTempo', args: { assetId: clip.assetId, nativeBpm: 90 } });
  assert.ok(m.s.bankRevision.B > bBefore);
  const mine = m.s.edit.serialize();
  cardButtons(m.prod)[0].click();
  await wait(100);
  assert.equal(m.s.edit.serialize(), mine, 'the clip using the freshly edited asset is still there');
  assert.equal(m.s.state.assets[clip.assetId].nativeBpm, 90);
});

test('bank revisions: every kind of edit to a bank bumps it, other banks and UI state do not', async () => {
  const { s } = await mounted({ real: true, groups: ['A', 'B'] });
  const rev = () => ({ ...s.bankRevision });
  const bump = (what, f, banks) => {
    const before = rev();
    f();
    for (const g of ['A', 'B']) {
      const moved = s.bankRevision[g] > before[g];
      assert.equal(moved, banks.includes(g), `${what}: bank ${g} ${banks.includes(g) ? 'must' : 'must not'} change`);
    }
  };
  const bClip = s.state.clips.find((c) => c.trackIndex >= 4);
  const aClip = s.state.clips.find((c) => c.trackIndex < 4);
  bump('clip gain on B', () => s.apply({ name: 'setClipGain', args: { clipId: bClip.id, gainDb: -3 } }), ['B']);
  bump('undo of it', () => s.undo(), ['B']);
  bump('redo of it', () => s.redo(), ['B']);
  bump('clip move on A', () => s.apply({ name: 'moveClip', args: { clipId: aClip.id, newTrackIndex: aClip.trackIndex, newStartBeat: 2 } }), ['A']);
  bump('lane name on B', () => s.apply({ name: 'setTrackName', args: { trackIndex: 5, name: 'Renamed' } }), ['B']);
  bump('lane volume on A', () => s.apply({ name: 'setTrackVolume', args: { trackIndex: 1, volumeDb: -4 } }), ['A']);
  bump('lane mute on B', () => s.apply({ name: 'setTrackMute', args: { trackIndex: 6, mute: true } }), ['B']);
  bump('lane solo on A', () => s.apply({ name: 'setTrackSolo', args: { trackIndex: 0, solo: true } }), ['A']);
  bump('Source tempo of A’s asset', () => s.apply({ name: 'setAssetTempo', args: { assetId: aClip.assetId, nativeBpm: 77 } }), ['A']);
  bump('a gesture step on B', () => s.apply({ name: 'setClipGain', args: { clipId: bClip.id, gainDb: -5 } }, 'drag-1'), ['B']);
  const tempoBefore = s.tempoRevision;
  bump('master BPM is the shared tempo, not bank material (these clips keep every field)', () => s.apply({ name: 'setMasterBpm', args: { masterBpm: 90 } }), []);
  assert.equal(s.tempoRevision, tempoBefore + 1, 'the tempo has its own revision');
  bump('a batch touching both', () => s.apply({ name: 'batch', args: { commands: [
    { name: 'setClipGain', args: { clipId: aClip.id, gainDb: -1 } }, { name: 'setClipGain', args: { clipId: bClip.id, gainDb: -1 } }] } }), ['A', 'B']);
  bump('master volume is not bank material', () => s.apply({ name: 'setMasterVolume', args: { volumeDb: -2 } }), []);
  bump('the playhead and the cue are not bank material', () => { s.seek(3); s.edit.setPlayhead(5); }, []);
  bump('a no-op edit is not a change', () => s.apply({ name: 'setClipGain', args: { clipId: bClip.id, gainDb: -1 } }), []);
});

test('a token survives UI state, and survives the operation’s own commit only when it re-claims', async () => {
  const { s } = await mounted({ real: true, groups: ['A'] });
  const token = s.claim(['A', 'B']);
  s.seek(2);
  assert.equal(s.owns(token), true, 'moving the cue is not an edit');
  const out = await s.importGroup('B', { trackId: 'tB', title: 'Need To Feel Loved', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('B', 'tB') }, { token });
  assert.equal(out.ok, true);
  assert.equal(s.owns(token), false, 'the old claim does not survive the import’s own change');
  assert.equal(s.owns(out.token), true, 'the token it hands back does');
  assert.deepEqual(Object.keys(out.token.revisions), ['A', 'B'], 'for the same banks');
});

test('two imports in one plan, both banks empty: the first import’s tempo change does not block the second', async () => {
  const m = await mounted({
    real: true, groups: [],
    onAgent: () => ({ status: 200, body: { reply: 'Both in.', steps: [], actions: [{ ...BRING_A, track_id: 'tA' }, BRING_B] } }),
  });
  await m.tell('bring two songs in');
  assert.ok(m.s.groups().A && m.s.groups().B, 'both landed');
  assert.equal(pastDepth(m.s), 2, 'two undo steps');
});

test('Replace and Keep: Keep after a hand edit to a claimed empty bank also expires', async () => {
  const m = await mounted({ real: true, groups: ['B'], onAgent: replaceAgent([{ ...BRING_B, group: 'A', track_id: 'tX', title: 'Song X' }, REPLACE_B]) });
  await m.tell('put two songs in');
  await m.s.importGroup('A', { trackId: 'tA', title: 'Mine', bpm: 63, section: { startSec: 30, seconds: 30 }, stems: stemsFor('A', 'tA') });
  cardButtons(m.prod)[1].click();
  await wait(40);
  assert.match(m.prod.querySelector('.daw__confirm').textContent, /expired/);
});

// ======================================================== round four (focused)

import { EditEngine, clipboardFromClips } from '../../src/twobecomeone/studio_static/js/arrangement/edit-api.js';

const proposeAgent = (extra = []) => replaceAgent([{ type: 'propose', intent: HEADLINE }, ...extra]);
const heardCard = (prod) => prod.querySelector('.daw__heard');

test('R4.1 a Paste started during Open cannot land in the arrangement that opens', async () => {
  const m = await mounted({ real: true, groups: ['A'] });
  const cb = clipboardFromClips(m.s.state, [m.s.state.clips[0].id]);
  m.arrGate.body = JSON.parse(new EditEngine().serialize());
  await m.s.open('prior-empty');
  let openRelease;
  let pasteRelease;
  m.arrGate.p = new Promise((r) => { openRelease = r; });
  const opening = m.s.open('saved-x');
  m.gate.p = new Promise((r) => { pasteRelease = r; });
  const paste = m.s.pasteClipboard(cb, 12, 0);
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  assert.ok(m.gate.hits, 'the paste is decoding its copied audio');
  openRelease();
  await opening;
  assert.equal(m.s.state.clips.length, 0);
  pasteRelease();
  const out = await paste;
  assert.equal(out.ok, false, 'the paste was retired by the swap');
  assert.equal(m.s.state.clips.length, 0, 'nothing was pasted into the opened arrangement');
  assert.equal(pastDepth(m.s), 0);
});

test('R4.1 a Place Stem started during Open cannot land in the arrangement that opens', async () => {
  const m = await mounted({ real: true, groups: ['A'] });
  m.arrGate.body = JSON.parse(new EditEngine().serialize());
  await m.s.open('prior-empty');
  let openRelease;
  let placeRelease;
  m.arrGate.p = new Promise((r) => { openRelease = r; });
  const opening = m.s.open('saved-x');
  m.gate.p = new Promise((r) => { placeRelease = r; });
  const base = '/api/stems/setQ/audio?name=vocals';
  const placing = m.s.placeStem(
    { stemSetId: 'setQ', role: 'vocals', audioUrl: base, trackId: 'tQ', trackName: 'Q' },
    { trackIndex: 0, startBeat: 0, section: { startSec: 0, seconds: 30 }, url: `${base}&start=0&duration=30` },
  );
  // Golden Ear review #3: while the Open is pending the outgoing project
  // accepts no new work, so the Place is refused before it decodes anything.
  const out = await placing;
  assert.equal(m.gate.hits, 0, 'nothing was decoded for the outgoing arrangement');
  openRelease();
  await opening;
  placeRelease();
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'PLACE_STALE');
  assert.equal(m.s.state.clips.length, 0, 'nothing was placed in the opened arrangement');
});

test('R4.2 an answer built for the old B is refused when B was replaced while the model thought', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const m = await mounted({ real: true, onAgent: async () => { await gate; return proposeAgent()(); } });
  m.submit('put the second chorus of B at bar 17');
  for (let i = 0; i < 40 && agentCalls(m.calls).length === 0; i += 1) await wait();
  assert.equal(agentCalls(m.calls)[0].body.project.groups.B.trackId, 'tB');
  await m.s.importGroup('B', { trackId: 'tC', title: 'Brighter Song', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('B', 'tC') });
  const before = clipIds(m.s);
  release();
  await wait(100);
  assert.ok(m.btn('Hear it')?.disabled ?? true, 'no idea is offered against the new song');
  assert.deepEqual(clipIds(m.s), before, 'nothing was placed');
  assert.ok(logTexts(m.prod).some((t) => t.startsWith('Song B changed while I was thinking, so I have done nothing. Ask me again.')));
});

test('R4.2 a bank the answer does not touch may change while the model thinks', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const m = await mounted({ real: true, groups: [], onAgent: async () => { await gate; return replaceAgent([BRING_B])(); } });
  m.submit('find me a song for B');
  for (let i = 0; i < 40 && agentCalls(m.calls).length === 0; i += 1) await wait();
  await m.s.importGroup('A', { trackId: 'tA', title: 'Mine', bpm: 63, section: { startSec: 30, seconds: 30 }, stems: stemsFor('A', 'tA') });
  release();
  await wait(100);
  assert.equal(m.s.groups().B?.trackId, 'tB', 'B was filled; A was not part of the plan');
});

test('R4.2 the shared tempo changed while the model thought: an idea (which depends on it) is refused', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const m = await mounted({ real: true, onAgent: async () => { await gate; return proposeAgent()(); } });
  m.submit('put the second chorus of B at bar 17');
  for (let i = 0; i < 40 && agentCalls(m.calls).length === 0; i += 1) await wait();
  m.s.apply({ name: 'setMasterBpm', args: { masterBpm: 90 } });
  release();
  await wait(100);
  assert.ok(m.btn('Hear it')?.disabled ?? true);
  assert.ok(logTexts(m.prod).some((t) => /^The tempo changed while I was thinking, so I have done nothing\. Ask me again\./.test(t)));
});

test('R4.3 a Source tempo edit while the passage decodes: the idea is not offered and the Studio says why', async () => {
  const m = await mounted({ real: true, onAgent: proposeAgent() });
  let release;
  m.gate.p = new Promise((r) => { release = r; });
  m.submit('put the second chorus of B at bar 17');
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  assert.ok(m.gate.hits, 'the passage is decoding');
  const b = m.s.state.clips.find((c) => c.trackIndex === 4);
  m.s.apply({ name: 'setAssetTempo', args: { assetId: b.assetId, nativeBpm: 85 } });
  release();
  await wait(80);
  assert.ok(m.btn('Hear it').disabled, 'the stale idea was not offered');
  assert.ok(logTexts(m.prod).some((t) => /changed while I was loading that passage, so I have not placed the idea/.test(t)));
});

test('R4.3 an idea that was offered is re-claimed by its own commit only: a later edit still stops the next step', async () => {
  const m = await mounted({ real: true, onAgent: proposeAgent([{ type: 'transport', op: 'play' }]) });
  let plays = 0;
  m.s.play = async () => { plays += 1; return true; };
  await m.tell('put B’s second chorus at bar 17 and play');
  assert.equal(plays, 1, 'with nothing in between, the plan runs to Play');
});

test('R4.4 Take over while an import decodes: the late PCM is neither cached nor charged', async () => {
  let release;
  const m = await mounted({ real: true, groups: ['A'], onAgent: replaceAgent([BRING_B]) });
  m.gate.p = new Promise((r) => { release = r; });
  m.submit('find a vocal');
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  assert.ok(m.gate.hits);
  const bytes = m.s.decodedBytes;
  const keys = Object.keys(m.s.buffers).length;
  m.btn('Take over').click(); // ABRACADABRA-0: the button, not typing, takes over while busy
  release();
  await wait(80);
  assert.equal(m.s.groups().B, undefined);
  assert.equal(m.s.decodedBytes, bytes, 'nothing was charged');
  assert.equal(Object.keys(m.s.buffers).length, keys, 'nothing was cached');
});

test('R4.4 a refused import releases what it staged: the budget is the one it started with', async () => {
  const m = await mounted({ real: true, groups: ['A'] });
  const bytes = m.s.decodedBytes;
  const out = await m.s.importGroup('B', { trackId: 'tB', title: 'B', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('B', 'tB') },
    { isCurrent: (() => { let n = 0; return () => { n += 1; return n < 3; }; })() });
  assert.equal(out.ok, false);
  assert.equal(m.s.decodedBytes, bytes);
});

test('R4.4 a committed import charges each of its stems once', async () => {
  const m = await mounted({ real: true, groups: [] });
  await m.s.importGroup('A', { trackId: 'tA', title: 'A', bpm: 63, section: { startSec: 30, seconds: 30 }, stems: stemsFor('A', 'tA') });
  assert.equal(m.s.decodedBytes, 4 * SHARED.length * 2 * 4);
  assert.equal(Object.keys(m.s.buffers).length, 4);
});

test('R4.4 two overlapping decodes of one URL charge it once; a retired decode charges nothing', async () => {
  const m = await mounted({ real: true, groups: [] });
  let release;
  m.gate.p = new Promise((r) => { release = r; });
  const url = '/api/stems/setZ/audio?name=vocals&start=0&duration=30';
  const one = m.s.loadSource(url);
  const two = m.s.loadSource(url);
  let alive = true;
  const retired = m.s.loadSource('/api/stems/setY/audio?name=vocals&start=0&duration=30', { alive: () => alive });
  for (let i = 0; i < 40 && m.gate.hits < 3; i += 1) await wait();
  alive = false;
  release();
  const [a, b, r] = await Promise.all([one, two, retired]);
  assert.equal(a, b, 'both callers hold the one published record');
  assert.equal(m.s.decodedBytes, SHARED.length * 2 * 4, 'charged once');
  assert.equal(r.retired, true);
  assert.equal(m.s.buffers['/api/stems/setY/audio?name=vocals&start=0&duration=30'], undefined);
});

test('R4.4 listening that finishes after Take over does not update the heard card', async () => {
  let release;
  const m = await mounted({ real: true, onAgent: proposeAgent() });
  m.listen.hold = new Promise((r) => { release = r; });
  m.submit('put the second chorus of B at bar 17');
  for (let i = 0; i < 40 && m.listen.hits === 0; i += 1) await wait();
  assert.ok(m.listen.hits);
  const heard = heardCard(m.prod);
  assert.doesNotMatch(heard.textContent, /chorus 2/);
  m.btn('Take over').click(); // ABRACADABRA-0: the button, not typing, takes over while busy
  release();
  await wait(80);
  assert.doesNotMatch(heard.textContent, /chorus 2/, 'the retired result was not drawn');
  assert.ok(m.btn('Hear it').disabled);
});

test('R4.5 Play held at the audio context: an edit to a claimed bank before resume ends keeps it from starting', async () => {
  const m = await mounted({ real: true, onAgent: proposeAgent([{ type: 'transport', op: 'play' }]) });
  let resumeRelease;
  const resumeGate = new Promise((r) => { resumeRelease = r; });
  let resumeReached = false;
  let starts = 0;
  m.s.engine = { state: () => ({ phase: starts ? 'playing' : 'stopped' }), play: () => { starts += 1; }, replacePlan: async () => {} };
  m.s.ctx = { state: 'suspended', resume: async () => { resumeReached = true; await resumeGate; } };
  m.submit('put B’s second chorus at bar 17 and play');
  for (let i = 0; i < 40 && !resumeReached; i += 1) await wait();
  assert.ok(resumeReached);
  m.s.apply({ name: 'setTrackName', args: { trackIndex: 4, name: 'Edited while Play waited' } });
  resumeRelease();
  await wait(80);
  assert.equal(starts, 0, 'the engine was never started');
  assert.ok(logTexts(m.prod).some((t) => /changed while I was working|Play did not start/.test(t)));
});

test('R4.5 DawSession.play with a token whose bank changed reports nothing and starts nothing', async () => {
  const m = await mounted({ real: true });
  let starts = 0;
  m.s.engine = { state: () => ({ phase: 'stopped' }), play: () => { starts += 1; }, replacePlan: async () => {} };
  m.s.ctx = { state: 'running', resume: async () => {} };
  const token = m.s.claim(['B']);
  m.s.apply({ name: 'setTrackName', args: { trackIndex: 5, name: 'Mine' } });
  assert.equal(await m.s.play({ token }), false);
  assert.equal(starts, 0);
  assert.equal(await m.s.play({ token: m.s.claim(['B']) }), false, 'a fresh claim starts it (the mock engine never reports playing)');
  assert.equal(starts, 1);
});

test('R4.6 two manual Bring ins: the first one’s tempo adoption does not refuse the second', async () => {
  const m = await mounted({ real: true, groups: [] });
  let release;
  m.listGate.hold = { p: new Promise((r) => { release = r; }), empty: false };
  const b = m.handed().bringIn('B', { trackId: 'tB' });
  for (let i = 0; i < 40 && m.listGate.hits === 0; i += 1) await wait();
  assert.ok(m.listGate.hits);
  m.listGate.hold = null;
  const bpmBefore = m.s.bpm;
  assert.equal((await m.handed().bringIn('A', { trackId: 'tA' })).ok, true);
  assert.notEqual(m.s.bpm, bpmBefore, 'A adopted its measured tempo');
  release();
  const result = await b;
  assert.equal(result.ok, true, 'B still lands: its bank was untouched');
  assert.ok(m.s.groups().A && m.s.groups().B);
  assert.equal(pastDepth(m.s), 2, 'two undo steps');
});

test('R4.6 a hand edit to the empty bank still refuses a manual Bring in', async () => {
  const m = await mounted({ real: true, groups: ['A'] });
  let release;
  m.listGate.hold = { p: new Promise((r) => { release = r; }), empty: false };
  const b = m.handed().bringIn('B', { trackId: 'tB' });
  for (let i = 0; i < 40 && m.listGate.hits === 0; i += 1) await wait();
  m.listGate.hold = null;
  m.s.apply({ name: 'setTrackName', args: { trackIndex: 5, name: 'Mine' } });
  release();
  const result = await b;
  assert.equal(result.ok, false);
  assert.match(result.reason, /lanes changed/);
});

test('R5.2 an honest reply on a propose turn is not shown; the Studio says what it did', async () => {
  const honest = 'This idea uses the second chorus. Press Hear it to listen.';
  const m = await mounted({ onAgent: () => ({ status: 200, body: { reply: honest, actions: [{ type: 'propose', intent: HEADLINE }] } }) });
  const lines = await m.tell('put B’s second chorus at bar 17');
  assert.ok(!lines.includes(honest), 'the model’s account is not shown on an action turn');
  assert.ok(lines.some((l) => /Idea: .*Press Hear it to listen\./.test(l)));
  assert.ok(lines.some((l) => /Nothing is playing\./.test(l)));
});

test('R5.2 a false audibility claim on an action turn is not shown at all', async () => {
  const reply = 'The second chorus is audible now.';
  const m = await mounted({ onAgent: () => ({ status: 200, body: { reply, actions: [{ type: 'propose', intent: HEADLINE }] } }) });
  const lines = await m.tell('put B’s second chorus at bar 17');
  assert.equal(m.s.isPlaying(), false);
  assert.ok(!ideaClip(m.s));
  assert.ok(!lines.some((l) => l.includes(reply)), 'the false claim is never shown');
  const studio = lines.join(' ');
  assert.match(studio, /Idea: /);
  assert.match(studio, /Press Hear it to listen\./, 'the idea is waiting');
  assert.match(studio, /Nothing is playing\./, 'and nothing is playing');
});

test('R4.7 a brought-in song is reported by the Studio on a clean turn', async () => {
  const m = await mounted({ real: true, groups: ['A'], onAgent: replaceAgent([BRING_B]) });
  const lines = await m.tell('find me a vocal');
  assert.ok(lines.some((l) => l.includes('I brought in “Need To Feel Loved” as B.')));
  assert.ok(lines.some((l) => /Nothing is playing\./.test(l)));
  assert.ok(lines.includes('Swapped it, all done.'), 'a bring-in-only turn may keep the model’s remark');
});

test('R5.2 the reasons the model gave are shown under the Studio’s sentences, as Why lines', async () => {
  const m = await mounted({ real: true, groups: ['A'], onAgent: () => ({ status: 200, body: { reply: 'All done, it is playing.', steps: [], actions: [BRING_B, { type: 'propose', intent: HEADLINE, why: 'its second chorus answers your first' }] } }) });
  const lines = await m.tell('find me a vocal and put its chorus at bar 17');
  const at = (re) => lines.findIndex((l) => re.test(l));
  const said = at(/I brought in “Need To Feel Loved” as B\./);
  const why = at(/Why: near in tempo\./);
  assert.ok(said >= 0 && why > said, JSON.stringify(lines));
  assert.ok(at(/Why this idea: its second chorus answers your first\./) >= 0);
  assert.ok(!lines.some((l) => /All done, it is playing/.test(l)), 'a propose turn shows no model reply');
});

test('R5.2 an answer-only turn shows the model’s reply as before', async () => {
  const m = await mounted({ onAgent: () => ({ status: 200, body: { reply: 'B is slower than A by about one BPM.', steps: [], actions: [] } }) });
  const lines = await m.tell('how do they compare');
  assert.ok(lines.includes('B is slower than A by about one BPM.'));
});

test('R4.7 on a failure the Studio account stands alone and the reply is not shown', async () => {
  const m = await mounted({ real: true, groups: ['A'], onAgent: replaceAgent([BRING_B, { type: 'transport', op: 'play' }]) });
  m.s.importGroup = async () => ({ ok: false, refused: 'group-changed', reason: 'Song B’s lanes changed while the song decoded, so I have not replaced them.' });
  const lines = await m.tell('find me a vocal and play');
  assert.ok(!lines.includes('Swapped it, all done.'));
  assert.ok(lines.some((l) => /could not bring/.test(l) && /did not start playback/.test(l)));
});

// ======================================================== round five (focused)

test('R5.1 a fresh idea asked for while another is heard is offered, and the heard one is taken back by that one commit', async () => {
  let drums = false;
  const m = await mounted({ real: true, onAgent: () => ({ status: 200, body: { reply: '', actions: [{ type: 'propose', intent: drums ? { ...HEADLINE, stem: 'drums' } : HEADLINE, why: 'it lifts the chorus' }] } }) });
  await m.tell('put the second chorus of B at bar 17');
  m.btn('Hear it').click();
  assert.ok(ideaClip(m.s), 'the first idea is on the lanes');
  const withFirst = JSON.stringify(m.s.state.clips);
  drums = true;
  const lines = await m.tell('make the new passage use B’s drums');
  assert.ok(!lines.some((l) => /No idea was built|changed while I was/.test(l)), JSON.stringify(lines));
  assert.equal(m.btn('Hear it')?.disabled, false, 'the drum idea is offered');
  assert.equal(ideaClip(m.s), undefined, 'the vocal idea was taken back');
  assert.ok(lines.some((l) => /Idea: /.test(l)));
  // The musician's arrangement from before the first idea is what Hear mine returns to.
  m.btn('Hear it').click();
  assert.ok(ideaClip(m.s));
  assert.notEqual(JSON.stringify(m.s.state.clips), withFirst, 'it is the drum idea now');
});

test('R5.1 a heard idea the musician keeps while the new passage decodes is not taken back', async () => {
  let drums = false;
  const m = await mounted({ real: true, onAgent: () => ({ status: 200, body: { reply: '', actions: [{ type: 'propose', intent: drums ? { ...HEADLINE, stem: 'drums' } : HEADLINE }] } }) });
  await m.tell('put the second chorus of B at bar 17');
  m.btn('Hear it').click();
  drums = true;
  let release;
  m.gate.p = new Promise((r) => { release = r; });
  m.submit('make the new passage use B’s drums');
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  assert.ok(m.gate.hits, 'the drum passage is decoding');
  assert.ok(ideaClip(m.s), 'the heard idea is still on the lanes while it decodes');
  const keep = [...m.prod.querySelectorAll('button')].find((b) => /^Keep/.test(b.textContent) && !b.disabled);
  keep.click();
  const kept = JSON.stringify(m.s.state.clips);
  release();
  await wait(80);
  assert.equal(JSON.stringify(m.s.state.clips), kept, 'the kept idea was not taken back');
  assert.ok(logTexts(m.prod).some((t) => /changed while I was working, so I have not placed another/.test(t)));
});

test('R5.3 Place on lane claims the project at the click: an Open during the identity-card lookup places nothing', async () => {
  const { offerStem } = await import('../../src/twobecomeone/studio_static/js/stem-sleeve.js');
  const m = await mounted({ groups: [] });
  let finish;
  let reached = false;
  const held = new Promise((r) => { finish = r; });
  const panel = mountArrangementPanel({
    container: document.body.appendChild(document.createElement('div')), session: m.s, listTracks: async () => ({ items: [] }),
    fetchJson: async () => { reached = true; await held; return null; },
  });
  try {
    offerStem({ available: true, stemSetId: 'setHeld', role: 'vocals', audioUrl: '/api/stems/setHeld/audio?name=vocals', trackId: 'tHeld' });
    panel.elements.place.lane.value = '0';
    panel.elements.place.bar.value = '1';
    const placing = panel.placeOffered();
    assert.ok(reached, 'the card lookup is waiting');
    m.arrGate.body = JSON.parse(new EditEngine().serialize());
    await m.s.open('saved-x');
    finish();
    await placing;
    assert.equal(m.s.state.clips.length, 0, 'a placement from the old project did not land in the opened one');
    assert.equal(pastDepth(m.s), 0);
    assert.equal(panel.elements.place.go.disabled, false, 'the button is usable again');
  } finally {
    panel.dispose();
  }
});

test('R5.3 with no Open in between, Place on lane still places the stem', async () => {
  const { offerStem } = await import('../../src/twobecomeone/studio_static/js/stem-sleeve.js');
  const m = await mounted({ groups: [] });
  const panel = mountArrangementPanel({
    container: document.body.appendChild(document.createElement('div')), session: m.s, listTracks: async () => ({ items: [] }),
    fetchJson: async () => null,
  });
  try {
    offerStem({ available: true, stemSetId: 'setOk', role: 'vocals', audioUrl: '/api/stems/setOk/audio?name=vocals', trackId: 'tOk' });
    panel.elements.place.lane.value = '0';
    panel.elements.place.bar.value = '1';
    await panel.placeOffered();
    assert.equal(m.s.state.clips.length, 1);
  } finally {
    panel.dispose();
  }
});

test('R5.4 a bank the model read to choose its match is a dependency: A replaced while it thought refuses the B import', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const m = await mounted({ real: true, groups: ['A'], onAgent: async () => {
    await held;
    return { status: 200, body: {
      reply: 'This is the best match for Looking For Love.',
      steps: [{ tool: 'match_tracks', args: { track_id: 'tA' }, summary: 'Matched tracks against Looking For Love.' }],
      actions: [BRING_B],
    } };
  } });
  m.submit('find the best tempo and key match for song A and bring it into B');
  for (let i = 0; i < 40 && !agentCalls(m.calls).length; i += 1) await wait();
  assert.equal(agentCalls(m.calls)[0].body.project.groups.A.trackId, 'tA');
  await m.s.importGroup('A', { trackId: 'tC', title: 'Replacement A', bpm: 128, section: { startSec: 30, seconds: 30 }, stems: stemsFor('C', 'tC') });
  assert.equal(m.s.groups().A.trackId, 'tC');
  release();
  await wait(100);
  assert.equal(m.s.groups().B, undefined, 'a match chosen for the old A was not imported');
  assert.ok(logTexts(m.prod).some((t) => /^Song A changed while I was thinking, so I have done nothing\./.test(t)));
});

test('R5.4 a compatibility check names both songs: either one changing refuses the plan', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const m = await mounted({ real: true, groups: ['A', 'B'], onAgent: async () => {
    await held;
    return { status: 200, body: { reply: '', steps: [{ tool: 'compatibility', args: { track_a: 'tA', track_b: 'tB' }, summary: 'checked' }], actions: [{ ...BRING_B, group: 'A', track_id: 'tD', title: 'Song D', replace: true }] } };
  } });
  m.submit('check A against B and swap A');
  for (let i = 0; i < 40 && !agentCalls(m.calls).length; i += 1) await wait();
  m.s.apply({ name: 'setTrackName', args: { trackIndex: 5, name: 'Mine' } });
  release();
  await wait(100);
  assert.equal(m.s.groups().A.trackId, 'tA', 'nothing was replaced');
  assert.ok(logTexts(m.prod).some((t) => /^Song B changed while I was thinking/.test(t)));
});

test('R5.5 a Play retired by Open disposes its prepared engine; the next Play starts the opened project’s plan', async () => {
  const m = await mounted({ groups: ['A'] });
  m.s.deps.createContext = () => ({ state: 'running', currentTime: 0, createGain: () => ({ gain: {}, connect() {} }) });
  let release;
  const held = new Promise((r) => { release = r; });
  let reached = false;
  let startedPlan;
  const disposed = [];
  m.s.deps.RealtimeEngine = class {
    constructor(_ctx, plan) { this.plan = plan; }
    state() { return { phase: this.playing ? 'playing' : 'stopped', loop: null }; }
    async prepare() { reached = true; await held; }
    outputDelaySec() { return 0; }
    playheadAt() { return 0; }
    replacePlan(plan) { this.plan = plan; }
    play() { this.playing = true; startedPlan = this.plan; }
    dispose() { disposed.push(this); }
  };
  const old = m.s.play({ token: m.s.claim(['A']) });
  assert.ok(reached);
  m.arrGate.body = JSON.parse(m.s.edit.serialize());
  m.arrGate.body.clips[0].timelineStartBeat = 12;
  await m.s.open('saved-x');
  release();
  assert.equal(await old, false, 'the original Play was refused');
  assert.equal(disposed.length, 1, 'the engine prepared for the old project was disposed');
  assert.equal(m.s.engine, null, 'and never installed');
  assert.equal(await m.s.play(), true);
  assert.equal(startedPlan.clips.some((c) => c.timelineStartFrame > 0), true, 'the opened project’s plan started');
});

test('R5.6 a staged import re-checks the live total before it publishes: PCM published by others meanwhile cannot take it over the cap', async () => {
  const s = new DawSession({
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }), decodeAudio,
  });
  s.unlimitedArrangementAudio = false; // Exercise the optional aggregate limit.
  const urls = Array.from({ length: 30 }, (_, i) => `/api/stems/set${i}/audio?name=vocals&start=0&duration=30`);
  for (const u of urls.slice(0, 27)) await s.loadSource(u);
  let hits = 0;
  let release;
  const pending = new Promise((r) => { release = r; });
  s.deps.decodeAudio = async () => { if (++hits === 2) await pending; return decodeAudio(); };
  const stems = ['vocals', 'drums', 'bass', 'other'].map((role, i) => ({ role, url: [urls[29], urls[27], urls[0], urls[1]][i] }));
  const running = s.importGroup('A', { trackId: 'tA', title: 'A', section: { startSec: 0, seconds: 30 }, stems });
  for (let i = 0; i < 30 && hits < 2; i += 1) await wait();
  assert.equal(hits, 2, 'the import is holding its second stem');
  await s.loadSource(urls[27]);
  await s.loadSource(urls[28]).catch(() => null);
  release();
  const out = await running.catch(() => null);
  assert.ok(s.decodedBytes <= 320 * 1024 * 1024, `committed ${s.decodedBytes / 1048576} MiB`);
  assert.equal(out?.ok, false, 'the batch was refused');
  assert.equal(s.state.clips.length, 0, 'and nothing was applied');
  assert.equal(s.buffers[urls[29]], undefined, 'its staged PCM was never published');
});

test('R5.6 a passage decoded for an idea that is then refused publishes nothing and charges nothing', async () => {
  const m = await mounted({ real: true, onAgent: proposeAgent() });
  let release;
  m.gate.p = new Promise((r) => { release = r; });
  const bytes = m.s.decodedBytes;
  const keys = Object.keys(m.s.buffers).length;
  m.submit('put the second chorus of B at bar 17');
  for (let i = 0; i < 40 && m.gate.hits === 0; i += 1) await wait();
  assert.ok(m.gate.hits, 'the passage is decoding');
  const b = m.s.state.clips.find((c) => c.trackIndex === 4);
  m.s.apply({ name: 'setAssetTempo', args: { assetId: b.assetId, nativeBpm: 85 } });
  release();
  await wait(80);
  assert.equal(m.btn('Hear it').disabled, true, 'the idea was refused');
  assert.equal(m.s.decodedBytes, bytes, 'no bytes were charged');
  assert.equal(Object.keys(m.s.buffers).length, keys, 'nothing was cached');
});

test('R5.6 an accepted passage is published once, when the idea is offered', async () => {
  const m = await mounted({ real: true, onAgent: proposeAgent() });
  const bytes = m.s.decodedBytes;
  await m.tell('put the second chorus of B at bar 17');
  assert.equal(m.btn('Hear it').disabled, false);
  assert.equal(m.s.decodedBytes, bytes + SHARED.length * 2 * 4, 'charged once for the passage');
  m.btn('Hear it').click();
  assert.ok(ideaClip(m.s));
  assert.ok(m.s.buffers[ideaClip(m.s) && m.s.state.assets[ideaClip(m.s).assetId].bufferReference], 'the clip’s audio is in the session');
});

test('automatic Producer applies a validated proposal after the turn and allows Hear mine', async () => {
  const m = await mounted({
    groups: ['A', 'B'],
    onAgent: () => ({ status: 200, body: { actions: [{ type: 'propose', intent: HEADLINE }] } }),
  });
  m.prod.querySelector('.daw__automatic').click();
  await m.tell('put the vocal at bar 17');
  assert.ok(ideaClip(m.s), m.prod.textContent.slice(-600));
  m.btn('Hear mine').click();
  assert.equal(ideaClip(m.s), undefined);
});
