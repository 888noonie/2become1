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
async function mounted({ agent = true, onAgent = () => ({ status: 200, body: { reply: '', steps: [], actions: [] } }), groups = ['A', 'B'], converse = [] } = {}) {
  const calls = [];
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
    if (url === '/api/tracks/tA/listening') return reply(404, { error: { code: 'NOT_ANALYSED', message: 'not yet' } });
    return reply(200, {});
  };
  const s = new DawSession({
    fetchImpl, decodeAudio,
    createContext: () => { throw new Error('no audio in this test'); },
    RealtimeEngine: class {}, renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  const container = document.getElementById('main');
  let spy = async (group, args) => {
    bringInCalls.push({ group, args });
    await s.importGroup(group, {
      trackId: args.trackId, title: 'Need To Feel Loved', bpm: 63.8, section: { startSec: args.startSec, seconds: args.seconds },
      stems: stemsFor(group, args.trackId),
    });
    return { ok: true, title: 'Need To Feel Loved' };
  };
  const api = mountArrangementPanel({
    container, session: s, listTracks: async () => ({ items: [] }), listStems: async () => ({ variants: [] }),
    producer: (o) => mountArrangementProducer({ ...o, bringIn: (g, a) => spy(g, a) }),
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
  return { api, s, calls, bringInCalls, prod, btn, tell, submit, setSpy: (f) => { spy = f; } };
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

test('an occupied group without replace wording is not imported, and the reply says why', async () => {
  const { s, bringInCalls, tell, calls } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Something brighter exists.', steps: [], actions: [{ ...BRING_B, replace: true }, { type: 'propose', intent: HEADLINE }] } }),
  });
  const before = s.edit.serialize();
  const lines = await tell('put something brighter on B');
  assert.equal(bringInCalls.length, 0);
  assert.equal(s.edit.serialize(), before);
  const last = lines.at(-1);
  assert.match(last, /B already holds “Need To Feel Loved”/);
  assert.match(last, /replace B with it/);
  assert.match(last, /Undo brings the old one back/);
  assert.ok(!lines.some((l) => /Something brighter exists/.test(l)), 'the agent reply is not shown when its bring_in was refused');
  assert.equal(agentCalls(calls).length, 1);
});

test('replace:true is honoured only when the musician said replace, swap, instead or change', async () => {
  const { bringInCalls, tell, s } = await mounted({
    onAgent: () => ({ status: 200, body: { reply: 'Swapping.', steps: [], actions: [{ ...BRING_B, replace: true, track_id: 'tC' }, { type: 'propose', intent: HEADLINE }] } }),
  });
  await tell('swap B for something brighter');
  assert.equal(bringInCalls.length, 1);
  assert.equal(bringInCalls[0].args.trackId, 'tC');
  assert.ok(s.groups().B);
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
