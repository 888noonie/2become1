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
    if (url === '/api/tracks/tB/listening') return reply(200, ANALYSIS_B);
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
    fetchJson: async (url) => ({ id: url.split('/').pop(), name: 'Need To Feel Loved', bpm: 63.8 }),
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
    for (let i = 0; i < 60 && prod.querySelector('.daw__talk-input').disabled; i += 1) await wait();
    await wait();
    return [...prod.querySelectorAll('.daw__talk-log li')].filter((li) => li.parentElement.classList.contains('daw__talk-log')).map((li) => li.firstChild?.textContent ?? '');
  };
  return { api, s, calls, bringInCalls, prod, btn, tell, submit, gate, listGate, container, handed: () => handed, setSpy: (f) => { spy = f; } };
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
  assert.equal(lines.filter((l) => /brought it in as B/.test(l)).length, 1, 'the agent reply is printed once');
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
  submit('my turn');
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
  assert.equal(lines.at(-1), 'Playing.');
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
  assert.deepEqual(done, { ok: true, title: 'Fetched Song' });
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
  const { s, gate, submit, prod } = await mounted({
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
  submit('my turn');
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
  const run = s.importGroup('B', { trackId: 'tB', title: 'B song', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('B', 'tB') }, { expectedFingerprint: '[]' });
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
  const { prod, submit } = await mounted({
    onAgent: async () => { await gateP; return { status: 200, body: { reply: 'Late.', steps: [], actions: [] } }; },
  });
  const status = () => prod.querySelector('.daw__producer-status')?.textContent ?? '';
  submit('find me a song');
  await wait(20);
  assert.match(status(), /Searching the library/);
  submit('my turn');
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
    await expire(m);
    for (let i = 0; i < 20 && !buttons[0].disabled; i += 1) await wait(50);
    assert.deepEqual(buttons.map((b) => b.disabled), [true, true]);
    assert.match(m.prod.querySelector('.daw__confirm').textContent, /This request has expired/);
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
  m.submit('my turn');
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

test('importGroup refuses on a changed fingerprint though every clip id is the same', async () => {
  const { s, gate } = await mounted({ real: true, groups: ['A', 'B'] });
  const print = s.groupFingerprint('B');
  assert.equal(typeof print, 'string');
  let release;
  gate.p = new Promise((r) => { release = r; });
  const run = s.importGroup('B', { trackId: 'tC', title: 'C', bpm: 63.8, section: { startSec: 30, seconds: 30 }, stems: stemsFor('Z', 'tC') }, { expectedFingerprint: print });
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
  m.submit('my turn'); // Take over retires it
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
