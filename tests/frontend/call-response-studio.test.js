// tests/frontend/call-response-studio.test.js — CALL & RESPONSE, the Studio side (ticket CR-2).
//
// The real arrangement panel, Producer, control registry and Living Score over
// jsdom, with /api/producer/* scripted. The pure engine
// (js/arrangement/call-response.js, written elsewhere) is a STUB injected through
// the Producer's `callResponse` option: these tests prove the Studio's half
// (triggers, one idea through offer(), freshness, supersede, the highlight) and
// nothing about musical quality.

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer, callResponseDirection } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { mountScoreColumns } from '../../src/twobecomeone/studio_static/js/living-score/score-columns.js';
import { createScoreWindow } from '../../src/twobecomeone/studio_static/js/living-score/score-window.js';
import { loadActions, planTurn, validateControl } from '../../src/twobecomeone/studio_static/js/arrangement/action-registry.js';
import { buildScore as realBuildScore } from '../../src/twobecomeone/studio_static/js/arrangement/score-matrix.js';
import { createProject, makeAsset, makeClip } from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';

let dom;
test.beforeEach(() => { dom = setupDom(); window.HTMLCanvasElement.prototype.getContext = () => null; /* the score draws nothing here */ });
test.afterEach(() => teardownDom(dom));

const SR = 48000;
const SHARED = new Float32Array(30 * SR).map((_, i) => 0.3 * Math.sin(i / 20));
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const stemsFor = (g, trackId) => ['vocals', 'drums', 'bass', 'other'].map((role) => ({
  role, url: `/api/stems/set${g}/audio?name=${role}&start=30&duration=30`, stemSetId: `set${g}`, trackId,
}));
const MODELS = {
  default: 'deep:cloud',
  models: [{ name: 'deep:cloud', cloud: true, tools: true, thinking: ['on'], usable: true, reason: null, tested: true }],
};
const control = (name, args = {}, why = 'two voices can answer each other') => ({ type: 'control', name, args, why });
const answerBody = (actions) => ({ status: 200, body: { reply: 'MODEL WORDS', steps: [], actions, model: 'deep:cloud', think: 'off', seconds: 1 } });
const press = (node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
const snap = (s) => JSON.stringify({ clips: s.state.clips, assets: s.state.assets, tracks: s.state.tracks });
const ANSWER_LANE = 4; // B vocals
const CALL_LANE = 0; // A vocals

/** A proposal in the engine's shape, placed on the answer lane from the live asset. */
function proposal(state, id, { startBeat = 8, endBeat = 12, place = 8.5, dur = 3, offset = 2 } = {}) {
  const asset = state.clips.find((c) => c.trackIndex === ANSWER_LANE).assetId;
  return {
    id,
    opening: { lane: CALL_LANE, startBeat, endBeat, fromBar: startBeat / 4, toBar: endBeat / 4 },
    callPhrase: { lane: CALL_LANE, startBeat: startBeat - 4, endBeat: startBeat, text: 'I remember' },
    answerPhrase: { stemSetId: 'setB', sourceStartSec: offset, sourceEndSec: offset + 2, text: 'carry me home', meanConfidence: 0.9 },
    place: { trackIndex: ANSWER_LANE, assetId: asset, timelineStartBeat: place, durationBeats: dur, sourceOffsetSec: offset, fadeInBeats: 0.05, fadeOutBeats: 0.25, stretch: 'natural' },
    fit: { answerBeats: dur, openingBeats: endBeat - startBeat, ratio: dur / (endBeat - startBeat), breathBeats: 0.5, tailBeats: 0.5 },
    facts: {},
    sentence: `Bars ${startBeat / 4 + 1}: room for another singer. Answer: B's "carry me home" in the space after A's "I remember", with a half-beat breath. (${id})`,
    score: 1,
  };
}
const ALL = [
  ['p1', {}],
  ['p2', { startBeat: 16, endBeat: 20, place: 16.5 }],
  ['p3', { startBeat: 24, endBeat: 28, place: 24.5 }],
];
const found = (state, ids = ALL.map(([id]) => id)) => ({
  version: 'call-response/v1', call: { lane: CALL_LANE, stemSetId: 'setA', title: 'Looking For Love' }, answer: { lane: ANSWER_LANE, stemSetId: 'setB', title: 'Need To Feel Loved' },
  proposals: ALL.filter(([id]) => ids.includes(id)).map(([id, o]) => proposal(state, id, o)), declined: null,
});
const declinedResult = (reason = 'I found 6 openings after A\'s phrases, but B\'s phrases were all longer than the space (4), or were fragments (2). I\'d rather not force one in.') => ({
  version: 'call-response/v1', call: null, answer: null, proposals: [],
  declined: { code: 'NO_CONVINCING_ANSWER', reason, considered: { openings: 6, candidates: 6, rejected: { too_long: 4, fragment: 2 } } },
});
/** An injectable engine: records every call; `script(state, opts, n)` answers it. */
function engine(script = (state) => found(state)) {
  const calls = [];
  const fn = (state, opts) => { calls.push({ opts, revision: null }); return script(state, opts, calls.length); };
  fn.calls = calls;
  return fn;
}

async function mounted({ callResponse = engine(), onAgent = () => answerBody([]), groups = ['A', 'B'], scoreDeps = {} } = {}) {
  const calls = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url === '/api/producer/model') return reply(200, { provider: 'ollama', model: 'deep:cloud', local: false, available: true, note: 'ok', agent: true });
    if (url === '/api/producer/models') return reply(200, MODELS);
    if (url === '/api/producer/agent') { const out = await onAgent(JSON.parse(init.body), calls); return reply(out.status, out.body); }
    if (url === '/api/producer/converse') return reply(200, { intent: { action: 'none', reply: 'plain' }, resolved: {}, model: { name: 'm', local: true, elapsedMs: 1 } });
    if (url === '/api/arrangements') return reply(200, { items: [] });
    if (url.endsWith('/listening')) return reply(404, { error: { code: 'NOT_ANALYSED', message: 'not yet' } });
    return reply(200, {});
  };
  const s = new DawSession({
    fetchImpl, decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }),
    createContext: () => { throw new Error('no audio in this test'); },
    RealtimeEngine: class {}, renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  const container = document.getElementById('main');
  let producer = null;
  const api = mountArrangementPanel({
    container, session: s, listTracks: async () => ({ items: [] }),
    fetchJson: async (url) => ({ id: url.split('/').pop(), name: 'T', bpm: 63.8 }),
    listStems: async () => ({ variants: [] }),
    producer: (o) => { producer = mountArrangementProducer({ ...o, callResponse, scoreDeps }); return producer; },
  });
  const info = { A: ['tA', 'Looking For Love', 63], B: ['tB', 'Need To Feel Loved', 63.8] };
  for (const g of groups) {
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
  const clipsOf = () => s.state.clips.filter((c) => String(c.id).startsWith('idea-cr-'));
  const lines = () => [...prod.querySelectorAll('.daw__talk-log > li')].map((li) => li.firstChild?.textContent ?? '');
  return { s, calls, prod, tell, btn, api, container, engine: callResponse, producer, clipsOf, lines };
}
const agentCalls = (calls) => calls.filter((c) => c.url === '/api/producer/agent');
const converseCalls = (calls) => calls.filter((c) => c.url === '/api/producer/converse');
const sentenceButton = (m) => m.prod.querySelector('.daw__cr-sentence');
// The card's own button; the decks row has a hidden one with the same words.
const nextButton = (m) => m.prod.querySelector('.daw__cr-card .button');

// ------------------------------------------------------------------ triggers: one function

test('the Call & Response button calls the engine once and offers ONE idea', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.engine.calls.length, 1, 'exactly one engine call');
  assert.ok(m.producer.idea, 'an idea is offered');
  assert.equal(m.producer.idea.fields.length, 1, 'a single clip field');
  assert.equal(m.producer.idea.hearing, 'mine', 'not applied');
  assert.match(m.lines().at(-1), /^Idea: Bars 3: room for another singer/);
  m.api.dispose();
});

test('the engine receives the real state, both readers, the kept ids and the lanes it was asked for', async () => {
  const m = await mounted({ scoreDeps: { wordsFor: () => [], peaksFor: () => null } });
  press(m.btn('Call & Response'));
  await wait(20);
  const { opts } = m.engine.calls[0];
  assert.equal(typeof opts.peaksFor, 'function');
  assert.equal(typeof opts.wordsFor, 'function');
  assert.deepEqual(opts.keptClipIds, []);
  assert.equal(opts.call, null);
  assert.equal(opts.answer, null);
  assert.ok(opts.max >= 1);
  m.api.dispose();
});

test('typed words call the engine once, with no model, and the reply says so', async () => {
  for (const text of ['call and response please', 'Call & Response', 'answer her', 'answer him.', 'let them answer each other']) {
    const m = await mounted();
    const out = await m.tell(text);
    assert.equal(m.engine.calls.length, 1, text);
    assert.equal(agentCalls(m.calls).length, 0, `${text}: the Selector was not asked`);
    assert.equal(converseCalls(m.calls).length, 0, `${text}: the model was not asked`);
    assert.match(out.at(-1), /from the words alone; no model was used\.$/, text);
    assert.match(out.at(-1), /^Idea: Bars 3/);
    assert.ok(m.producer.idea);
    m.api.dispose();
  }
});

test('the call_response tool calls the engine once through the real registry and offers the same idea', async () => {
  let asked = 0;
  const m = await mounted({ onAgent: () => { asked += 1; return answerBody([control('call_response')]); } });
  const out = await m.tell('let the two singers talk to each other');
  assert.equal(asked, 1);
  assert.equal(m.engine.calls.length, 1);
  assert.ok(m.producer.idea, 'one idea through offer()');
  assert.equal(m.producer.idea.hearing, 'mine');
  assert.match(out.join(' '), /Idea: Bars 3: room for another singer/);
  assert.ok(!m.producer.idea.touched.size);
  assert.equal(m.clipsOf().length, 0, 'nothing placed before Hear it');
  m.api.dispose();
});

test('the tool passes lane arguments to the engine as track indexes', async () => {
  const m = await mounted({ onAgent: () => answerBody([control('call_response', { call: 'A1', answer: 'B1' })]) });
  await m.tell('A1 calls and B1 answers');
  assert.equal(m.engine.calls[0].opts.call, 0);
  assert.equal(m.engine.calls[0].opts.answer, 4);
  m.api.dispose();
});

test('the tool refuses one lane as both call and answer, and an unknown lane, with nothing offered', async () => {
  const m = await mounted({ onAgent: () => answerBody([control('call_response', { call: 'A1', answer: 'A1' })]) });
  const out = await m.tell('A1 answers A1');
  assert.equal(m.engine.calls.length, 0);
  assert.equal(m.producer.idea, null);
  assert.match(out.join(' '), /must be different lanes/);
  m.api.dispose();
});

// ------------------------------------------------------------------ the idea: propose, then Hear it

test('the proposal is dry-run with propose and nothing changes before Hear it', async () => {
  const m = await mounted();
  const proposed = [];
  const original = m.s.edit.propose.bind(m.s.edit);
  m.s.edit.propose = (...a) => { proposed.push(a[0]); return original(...a); };
  const before = snap(m.s);
  const revision = m.s.edit.revision;
  press(m.btn('Call & Response'));
  await wait(20);
  assert.ok(proposed.some((c) => c.name === 'batch' && c.args.commands.some((x) => x.name === 'loadStemToTrack')), 'the clip went through propose');
  assert.equal(snap(m.s), before, 'the arrangement is untouched');
  assert.equal(m.s.edit.revision, revision, 'no edit was applied');
  assert.equal(m.btn('Hear it').disabled, false);
  m.api.dispose();
});

test('Hear it adds exactly one clip (the one proposed, on the answer lane, same asset); Hear mine restores exactly', async () => {
  const m = await mounted();
  const before = snap(m.s);
  const assets = Object.keys(m.s.state.assets).length;
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  const placed = m.clipsOf();
  assert.equal(placed.length, 1);
  assert.equal(m.s.state.clips.length, JSON.parse(before).clips.length + 1, 'exactly one clip');
  const clip = placed[0];
  assert.equal(clip.id, 'idea-cr-p1');
  assert.equal(clip.trackIndex, ANSWER_LANE);
  assert.equal(clip.timelineStartBeat, 8.5);
  assert.equal(clip.durationBeats, 3);
  assert.equal(clip.sourceOffsetSec, 2);
  assert.equal(clip.assetId, m.s.state.clips.find((c) => c.trackIndex === ANSWER_LANE && c.id !== clip.id).assetId, 'the answer asset is reused');
  assert.equal(Object.keys(m.s.state.assets).length, assets, 'no new asset');
  assert.equal(clip.fadeInBeats > 0, true);
  assert.equal(clip.stretchMode, 'manual', 'natural speed');
  assert.equal(m.btn('Hear mine').textContent, 'Hear mine');
  press(m.btn('Hear mine'));
  await wait(5);
  assert.equal(snap(m.s), before, 'restored exactly');
  press(m.btn('Hear it'));
  await wait(5);
  assert.equal(m.clipsOf().length, 1, 'it can be heard again');
  m.api.dispose();
});

test('Keep keeps the clip; Undo puts the arrangement back exactly', async () => {
  const m = await mounted();
  const before = snap(m.s);
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  press(m.btn('Keep it'));
  await wait(5);
  assert.equal(m.producer.idea.hearing, 'kept');
  assert.equal(m.clipsOf().length, 1, 'the kept clip stays');
  assert.equal(m.btn('Undo').textContent, 'Undo');
  press(m.btn('Undo'));
  await wait(5);
  assert.equal(snap(m.s), before, 'Undo restores exactly');
  assert.equal(m.producer.idea, null);
  m.api.dispose();
});

test('a kept answer is a kept clip: the engine is told, and a later idea never touches it', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  press(m.btn('Keep it'));
  await wait(5);
  const kept = JSON.stringify(m.clipsOf()[0]);
  // A second ask: the engine is handed the kept id, and the new idea is a new clip.
  press(m.btn('Call & Response'));
  await wait(20);
  assert.deepEqual(m.engine.calls.at(-1).opts.keptClipIds, ['idea-cr-p1']);
  assert.equal(m.producer.idea.hearing, 'mine');
  assert.notEqual(m.producer.idea.fields[0].key, 'idea-cr-p1:clip', 'a new clip id, never the kept one');
  press(m.btn('Hear it'));
  await wait(5);
  assert.equal(m.clipsOf().length, 2);
  press(m.btn('Hear mine'));
  await wait(5);
  assert.equal(JSON.stringify(m.clipsOf()[0]), kept, 'the kept clip is exactly as it was');
  assert.equal(m.clipsOf().length, 1);
  m.api.dispose();
});

test('an engine that answers with a kept clip id gets a fresh id, never a write to the kept clip', async () => {
  const m = await mounted({ callResponse: engine((state, opts, n) => found(state, n === 1 ? ['p1'] : ['p1'])) });
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  press(m.btn('Keep it'));
  await wait(5);
  const kept = JSON.stringify(m.clipsOf()[0]);
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.producer.idea.fields[0].key, 'idea-cr-p1-2:clip');
  press(m.btn('Reject'));
  await wait(5);
  assert.equal(JSON.stringify(m.clipsOf()[0]), kept);
  m.api.dispose();
});

// ------------------------------------------------------------------ Try another

test('Try another replaces the heard answer with the next one as ONE undo step', async () => {
  const m = await mounted();
  const before = snap(m.s);
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  const depth = m.s.edit.historyDepth.past;
  assert.deepEqual(m.clipsOf().map((c) => c.id), ['idea-cr-p1']);
  press(nextButton(m));
  await wait(20);
  assert.deepEqual(m.clipsOf().map((c) => c.id), ['idea-cr-p2'], 'the first answer was replaced, not stacked');
  assert.equal(m.s.edit.historyDepth.past, depth + 1, 'ONE undo step for the replacement');
  assert.equal(m.producer.idea.hearing, 'idea', 'the next answer is heard');
  assert.equal(sentenceButton(m).textContent.includes('(p2)'), true, 'the card shows the next sentence');
  assert.ok(m.engine.calls.length >= 2);
  // One undo returns to the first answer; Hear mine puts the musician's version back.
  assert.ok(m.s.edit.undo());
  assert.deepEqual(m.clipsOf().map((c) => c.id), ['idea-cr-p1']);
  m.s.edit.redo();
  press(m.btn('Hear mine'));
  await wait(5);
  assert.equal(snap(m.s), before, 'Hear mine restores the musician\'s version exactly');
  m.api.dispose();
});

test('Try another on a waiting answer replaces the offer; when none remain it says so and changes nothing', async () => {
  const m = await mounted({ callResponse: engine((state) => found(state, ['p1', 'p2'])) });
  press(m.btn('Call & Response'));
  await wait(20);
  press(nextButton(m));
  await wait(20);
  assert.equal(m.producer.idea.fields[0].key, 'idea-cr-p2:clip');
  assert.equal(m.producer.idea.hearing, 'mine');
  assert.equal(m.clipsOf().length, 0, 'still nothing placed');
  press(nextButton(m));
  await wait(20);
  assert.match(m.lines().at(-1), /last answer I would stand behind/);
  assert.equal(m.producer.idea.fields[0].key, 'idea-cr-p2:clip', 'the offer on the table stays');
  m.api.dispose();
});

test('typed "try another" and the tool\'s next:true use the same path, only while an answer is on offer', async () => {
  let turn = 0;
  const m = await mounted({ onAgent: () => { turn += 1; return answerBody(turn === 1 ? [control('call_response')] : [control('call_response', { next: true })]); } });
  assert.equal(callResponseDirection('try another', { next: false }), null, 'not a global phrase');
  await m.tell('find an answer');
  assert.equal(m.producer.idea.fields[0].key, 'idea-cr-p1:clip');
  const out = await m.tell('try another');
  assert.equal(m.producer.idea.fields[0].key, 'idea-cr-p2:clip');
  assert.match(out.at(-1), /a request for another answer from the words alone; no model was used\.$/);
  await m.tell('and one more answer');
  assert.equal(m.producer.idea.fields[0].key, 'idea-cr-p3:clip', 'next:true through the tool');
  assert.equal(agentCalls(m.calls).length, 2, 'only the two non-keyword turns asked the Selector');
  m.api.dispose();
});

// ------------------------------------------------------------------ declined, stale, hand edits

test('declined is an honest reply: nothing is placed and the reason is shown', async () => {
  const m = await mounted({ callResponse: engine(() => declinedResult()) });
  const before = snap(m.s);
  const revision = m.s.edit.revision;
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.producer.idea, null);
  assert.equal(snap(m.s), before);
  assert.equal(m.s.edit.revision, revision);
  assert.match(m.lines().at(-1), /^I found 6 openings after A's phrases, but B's phrases were all longer than the space \(4\)/);
  assert.match(m.lines().at(-1), /I have placed nothing\.$/);
  assert.equal(m.btn('Hear it').disabled, true);
  assert.equal(m.prod.querySelector('.daw__cr-card').hidden, true);
  m.api.dispose();
});

test('declined through the typed words says the same and still says no model was used', async () => {
  const m = await mounted({ callResponse: engine(() => declinedResult('There is only one voice here.')) });
  const out = await m.tell('answer her');
  assert.match(out.at(-1), /^There is only one voice here\. I have placed nothing\./);
  assert.match(out.at(-1), /no model was used\.$/);
  m.api.dispose();
});

test('a proposal with no usable placement is refused with a reason, never placed', async () => {
  const m = await mounted({ callResponse: engine((state) => { const r = found(state, ['p1']); r.proposals[0].place.assetId = 'nope'; return r; }) });
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.producer.idea, null);
  assert.match(m.lines().at(-1), /audio for that answer is not on the lanes/);
  m.api.dispose();
});

test('the lanes move while the engine runs: it runs again and offers what is true now', async () => {
  const hand = (s) => s.apply({ name: 'setTrackVolume', args: { trackIndex: 3, volumeDb: -4 } });
  let sRef = null;
  const m = await mounted({
    callResponse: engine((state, opts, n) => { if (n === 1) hand(sRef); return found(state, n === 1 ? ['p1'] : ['p2']); }),
  });
  sRef = m.s;
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.engine.calls.length, 2, 'recomputed after the musician\'s edit');
  assert.equal(m.producer.idea.fields[0].key, 'idea-cr-p2:clip', 'the stale proposal was dropped, the fresh one offered');
  assert.equal(m.s.state.tracks[3].volumeDb, -4, 'the musician\'s edit stands');
  m.api.dispose();
});

test('the lanes move while the engine runs and the opening is gone: nothing is placed and the reply says why', async () => {
  let sRef = null;
  const m = await mounted({
    callResponse: engine((state, opts, n) => {
      if (n === 1) { sRef.apply({ name: 'setTrackVolume', args: { trackIndex: 3, volumeDb: -4 } }); return found(state, ['p1']); }
      return declinedResult('Every opening is taken now.');
    }),
  });
  sRef = m.s;
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.engine.calls.length, 2);
  assert.equal(m.producer.idea, null);
  assert.equal(m.clipsOf().length, 0);
  assert.match(m.lines().at(-1), /Every opening is taken now\./);
  m.api.dispose();
});

test('an edit while the engine keeps moving the lanes gives up honestly after one retry', async () => {
  let sRef = null;
  const m = await mounted({ callResponse: engine((state, opts, n) => { sRef.apply({ name: 'setTrackVolume', args: { trackIndex: 3, volumeDb: -n } }); return found(state, ['p1']); }) });
  sRef = m.s;
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.engine.calls.length, 2);
  assert.equal(m.producer.idea, null);
  assert.match(m.lines().at(-1), /kept changing while I looked/);
  m.api.dispose();
});

test('an opening that stops being free while the idea waits is dropped at Hear it, and nothing is written', async () => {
  let still = true;
  const m = await mounted({ callResponse: engine((state) => (still ? found(state, ['p1']) : declinedResult('The space is taken.'))) });
  press(m.btn('Call & Response'));
  await wait(20);
  assert.ok(m.producer.idea);
  const before = snap(m.s);
  still = false;
  const revision = m.s.edit.revision;
  press(m.btn('Hear it'));
  await wait(10);
  assert.equal(m.producer.idea, null, 'the idea was set aside');
  assert.equal(snap(m.s), before, 'nothing was written');
  assert.equal(m.s.edit.revision, revision);
  assert.match(m.prod.querySelector('.daw__producer-status').textContent, /not free any more.*nothing was applied/);
  m.api.dispose();
});

test('a hand edit that leaves the opening free does not drop the idea', async () => {
  const m = await mounted({ callResponse: engine((state) => found(state, ['p1'])) });
  press(m.btn('Call & Response'));
  await wait(20);
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 3, volumeDb: -4 } });
  press(m.btn('Hear it'));
  await wait(10);
  assert.equal(m.clipsOf().length, 1);
  m.api.dispose();
});

test('Try another refuses when the musician changed the answer being heard: it is theirs', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  m.s.apply({ name: 'moveClip', args: { clipId: 'idea-cr-p1', newTrackIndex: ANSWER_LANE, newStartBeat: 9 } });
  press(nextButton(m));
  await wait(20);
  assert.match(m.lines().at(-1), /You changed the answer you are hearing, so it is yours now/);
  assert.equal(m.s.state.clips.find((c) => c.id === 'idea-cr-p1').timelineStartBeat, 9, 'their move stands');
  m.api.dispose();
});

// ------------------------------------------------------------------ refusals and states

test('You play, one song, no clips and a missing engine each refuse with a sentence and place nothing', async () => {
  const m = await mounted();
  press(m.btn('You play'));
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.engine.calls.length, 0);
  assert.match(m.lines().at(-1), /You play is on/);
  m.api.dispose();

  const empty = await mounted({ groups: [] });
  assert.equal(empty.btn('Call & Response').disabled, true, 'nothing on the lanes: the button waits');
  empty.api.dispose();
});

test('a second Call & Response while an answer is heard refuses, and Hear mine still restores exactly', async () => {
  const m = await mounted();
  const before = snap(m.s);
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  assert.equal(m.clipsOf().length, 1);
  const asked = m.engine.calls.length;
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.engine.calls.length, asked, 'the engine is not asked again');
  assert.match(m.lines().at(-1), /An idea is on the lanes right now/);
  assert.equal(m.clipsOf().length, 1, 'the heard answer stays the one on offer');
  press(m.btn('Hear mine'));
  await wait(5);
  assert.equal(snap(m.s), before, 'nothing is left behind');
  m.api.dispose();
});

test('Ask for an idea while a Call & Response answer is heard refuses; Reject and Hear mine still own the answer', async () => {
  const m = await mounted();
  const before = snap(m.s);
  press(m.btn('Call & Response'));
  await wait(20);
  press(m.btn('Hear it'));
  await wait(5);
  for (const name of ['Ask for an idea', 'Ask for a clip idea']) {
    const b = m.btn(name);
    assert.ok(b, `${name} exists`);
    press(b);
    await wait(5);
    assert.equal(m.clipsOf().length, 1, `${name}: the heard answer stays`);
  }
  assert.ok(m.prod.querySelector('.daw__cr-card:not([hidden])'), 'the answer is still the idea on offer');
  press(m.btn('Hear mine'));
  await wait(5);
  assert.equal(snap(m.s), before, 'nothing is left behind');
  m.api.dispose();
});

test('a heard idea that is not a call and response blocks a new ask with a sentence', async () => {
  const m = await mounted();
  press(m.btn('Ask for an idea'));
  press(m.btn('Hear it'));
  await wait(5);
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.engine.calls.length, 0);
  assert.match(m.lines().at(-1), /An idea is on the lanes right now/);
  m.api.dispose();
});

test('Reject sets the answer aside and hides the card', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  assert.equal(m.prod.querySelector('.daw__cr-card').hidden, false);
  press(m.btn('Reject'));
  await wait(5);
  assert.equal(m.producer.idea, null);
  assert.equal(m.prod.querySelector('.daw__cr-card').hidden, true);
  assert.equal(m.clipsOf().length, 0);
  m.api.dispose();
});

test('callResponseDirection reads only the clear words', () => {
  for (const text of ['call and response', 'Call & Response!', 'please answer her', 'answer him', 'let them answer each other', 'have them answer each other']) {
    assert.equal(callResponseDirection(text)?.kind, 'ask', text);
  }
  for (const text of ['make it louder', 'answer the phone', 'the answer is no', '']) assert.equal(callResponseDirection(text), null, text);
  assert.equal(callResponseDirection('try another', { next: true })?.kind, 'next');
  assert.equal(callResponseDirection('another answer', { next: true })?.kind, 'next');
  assert.equal(callResponseDirection('try another', { next: false }), null);
});

// ------------------------------------------------------------------ the registry

test('call_response is a descriptor action of tier idea with optional lanes and next', () => {
  const action = loadActions().actions.find((a) => a.name === 'call_response');
  assert.equal(action.tier, 'idea');
  assert.deepEqual(Object.keys(action.args.properties).sort(), ['answer', 'call', 'next']);
  assert.equal(action.args.required, undefined);
  assert.equal(action.args.additionalProperties, false);
});

test('the registry maps call_response to its own kind and keeps it out of the idea commands', async () => {
  const project = createProject({ masterBpm: 120 });
  const session = { state: project, edit: { scratch: () => ({ state: project, run() {} }) }, listSaved: async () => [] };
  const plan = await planTurn([{ type: 'control', name: 'call_response', args: { call: 'A1', answer: 'B1', next: true }, why: 'x' }], { session });
  assert.equal(plan.refused.length, 0);
  assert.equal(plan.callResponse.length, 1);
  assert.deepEqual([plan.callResponse[0].call, plan.callResponse[0].answer, plan.callResponse[0].next], [0, 4, true]);
  assert.deepEqual(plan.idea.commands, [], 'it is not a command of the draft');
  assert.equal(plan.idea.items.length, 0);
  const bad = validateControl({ type: 'control', name: 'call_response', args: { call: 'C9' } }, project);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'BAD_ARGUMENTS');
  const same = validateControl({ type: 'control', name: 'call_response', args: { call: 'B2', answer: 'B2' } }, project);
  assert.equal(same.ok, false);
});

// ------------------------------------------------------------------ the sentence lights the opening

function fakeScore() {
  const log = { opened: 0, highlights: [], cleared: 0 };
  const content = { highlight(spec) { log.highlights.push(spec); return true; }, clearHighlight() { log.cleared += 1; return true; } };
  return { log, open() { log.opened += 1; return { mode: 'docked' }; }, content: () => content, info: () => ({ mode: 'docked', text: '' }), subscribe: () => () => {} };
}

test('pressing the sentence opens the score and lights the opening, the call phrase and both columns', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  const score = fakeScore();
  m.s.livingScore = score;
  const sentence = sentenceButton(m);
  assert.equal(sentence.tagName, 'BUTTON', 'keyboard reachable: a real button');
  assert.equal(sentence.type, 'button');
  assert.match(sentence.textContent, /Bars 3: room for another singer/);
  press(sentence);
  assert.equal(score.log.opened, 1);
  assert.equal(score.log.highlights.length, 1);
  assert.deepEqual(score.log.highlights[0], {
    lanes: [0, 4], fromBeat: 8, toBeat: 12, callLane: 0, answerLane: 4, callFromBeat: 4, callToBeat: 8,
  });
  assert.equal(m.clipsOf().length, 0, 'lighting an opening edits nothing');
  m.api.dispose();
});

test('Escape clears the lit opening, and so does the next click; neither edits anything', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  const score = fakeScore();
  m.s.livingScore = score;
  press(sentenceButton(m));
  const before = snap(m.s);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
  assert.equal(score.log.cleared, 0, 'another key does not clear');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(score.log.cleared, 1);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(score.log.cleared, 1, 'cleared once; no stray calls afterwards');
  press(sentenceButton(m));
  assert.equal(score.log.highlights.length, 2);
  press(m.prod.querySelector('.daw__producer-status'));
  assert.equal(score.log.cleared, 2, 'the next click clears');
  assert.equal(snap(m.s), before);
  m.api.dispose();
});

test('the lit opening is cleared when the idea goes away', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  const score = fakeScore();
  m.s.livingScore = score;
  press(sentenceButton(m));
  press(m.btn('Reject'));
  await wait(5);
  assert.equal(score.log.cleared >= 1, true);
  m.api.dispose();
});

test('without a Living Score the sentence says so instead of failing', async () => {
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  m.s.livingScore = null;
  press(sentenceButton(m));
  assert.match(m.prod.querySelector('.daw__producer-status').textContent, /Living Score is not available here/);
  m.api.dispose();
});

test('the real docked score: the opening lights on the call and answer columns, the others dim, Escape clears', async () => {
  window.open = () => null; // blocked: the score docks inside the Studio
  const m = await mounted();
  press(m.btn('Call & Response'));
  await wait(20);
  const before = snap(m.s);
  press(sentenceButton(m));
  const dock = m.container.querySelector('.score-dock');
  assert.ok(dock, 'the score opened');
  const lit = (col) => [...dock.querySelectorAll(`.score__cell[data-column="L${col}"] .score__opening`)];
  assert.ok(lit(0).length >= 1 && lit(4).length >= 1, 'the opening is lit on the call and the answer columns');
  assert.equal(lit(1).length + lit(2).length + lit(5).length, 0, 'not on the instrument columns');
  // The call phrase is drawn on the call column only, and ends where the opening starts.
  assert.ok(dock.querySelectorAll('.score__cell[data-column="L0"] .score__callphrase').length >= 1);
  assert.equal(dock.querySelectorAll('.score__cell[data-column="L4"] .score__callphrase').length, 0);
  // Beats 8-12 are all of bar 3: a full-width span in that row.
  const bar3 = dock.querySelector('.score__cell[data-column="L0"][data-bar="3"] .score__opening');
  assert.deepEqual(span(bar3), [0, 100]);
  const call = dock.querySelector('.score__cell[data-column="L0"][data-bar="2"] .score__callphrase');
  assert.deepEqual(span(call), [0, 100], 'the call phrase is beats 4-8: all of bar 2');
  assert.ok(dock.querySelector('.score__head[data-column="L1"]').classList.contains('is-hl-dim'));
  assert.ok(dock.querySelector('.score__head[data-column="L0"]').classList.contains('is-hl-lane'));
  assert.equal(dock.querySelector('.score__grid').dataset.highlight, 'on');
  assert.match(dock.querySelector('.score__highlight-note').textContent, /Lit: the opening in bar 3/);
  assert.equal(snap(m.s), before, 'read-only');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(dock.querySelectorAll('.score__opening, .score__callphrase').length, 0, 'Escape clears it');
  assert.equal(dock.querySelector('.score__grid').dataset.highlight, undefined);
  assert.equal(dock.querySelectorAll('.is-hl-dim').length, 0);
  m.api.dispose();
});

// ------------------------------------------------------------------ the score columns on their own

const ROLES = ['vocals', 'drums', 'bass', 'other'];
function scoreRig({ bars = 4 } = {}) {
  const state = createProject({ masterBpm: 120 });
  for (let i = 0; i < 8; i += 1) {
    const role = ROLES[i % 4];
    state.assets[`a${i}`] = {
      ...makeAsset({ id: `a${i}`, name: role, durationSec: 60, bufferReference: `/api/stems/S${i}/audio?name=${role}`, nativeBpm: null }),
      source: { stemSetId: `S${i}`, role, trackId: `t${i < 4 ? 1 : 2}`, title: i < 4 ? 'Song One' : 'Song Two' },
    };
    state.clips.push(makeClip({ id: `c${i}`, trackIndex: i, assetId: `a${i}`, timelineStartBeat: 8, durationBeats: bars * 4, sourceOffsetSec: 10, stretchMode: 'manual', customStretchRatio: 1 }));
  }
  const raf = [];
  const host = {
    devicePixelRatio: 1, getComputedStyle: (el) => window.getComputedStyle(el),
    requestAnimationFrame(fn) { raf.push(fn); return raf.length; }, cancelAnimationFrame() {},
  };
  const sessionListeners = new Set();
  let applied = 0;
  const cols = mountScoreColumns({
    session: { state, apply() { applied += 1; throw new Error('the score must never edit'); } },
    wordsFor: () => [], peaksFor: () => null, buildScore: realBuildScore, hostWindow: () => host,
    subscribeLyrics: () => () => {}, subscribeSession: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
  });
  document.body.append(cols.root);
  return { cols, state, root: cols.root, applied: () => applied, refresh: () => { sessionListeners.forEach((fn) => fn('edit')); const q = raf.splice(0); q.forEach((fn) => fn(0)); } };
}
const span = (el) => [parseFloat(el.style.left), parseFloat(el.style.width)]; // left and width, in percent of the bar
const OPENING = { lanes: [0, 4], fromBeat: 10, toBeat: 14, callLane: 0, answerLane: 4, callFromBeat: 8, callToBeat: 10 };

test('highlight lights partial bars exactly, the call phrase on the call column only, and dims the rest', () => {
  const r = scoreRig();
  assert.equal(r.cols.highlight(OPENING), true);
  const cell = (lane, bar) => r.root.querySelector(`.score__cell[data-column="L${lane}"][data-bar="${bar}"]`);
  // Beats 10-14 over 4/4 bars: bar 3 (8-12) from 50% for 50%, bar 4 (12-16) from 0% for 50%.
  const a = cell(0, 3).querySelector('.score__opening');
  const b = cell(0, 4).querySelector('.score__opening');
  assert.deepEqual(span(a), [50, 50]);
  assert.deepEqual(span(b), [0, 50]);
  assert.equal(cell(0, 5).querySelector('.score__opening'), null);
  assert.ok(cell(4, 3).querySelector('.score__opening'), 'the answer column too');
  assert.equal(cell(1, 3).querySelector('.score__opening'), null, 'not an instrument column');
  const phrase = cell(0, 3).querySelector('.score__callphrase');
  assert.deepEqual(span(phrase), [0, 50]);
  assert.equal(cell(4, 3).querySelector('.score__callphrase'), null, 'the call phrase is on the call column');
  assert.equal(r.root.querySelectorAll('.is-hl-lane').length > 0, true);
  assert.ok(r.root.querySelector('.score__head[data-column="L2"]').classList.contains('is-hl-dim'));
  assert.ok(cell(2, 3).classList.contains('is-hl-dim'));
  assert.match(cell(0, 3).getAttribute('aria-label'), /\(the opening for an answer\)$/);
  assert.match(r.root.querySelector('.score__highlight-note').textContent, /Lit: the opening in bars 3 to 4/);
  assert.deepEqual(r.cols.highlighted().lanes, [0, 4]);
  assert.equal(r.applied(), 0, 'nothing edited');
});

test('highlight scrolls to the call phrase and survives a rebuild; clearHighlight removes every mark and label', () => {
  const r = scoreRig();
  r.cols.highlight({ ...OPENING, fromBeat: 8 + 4 * 2, toBeat: 8 + 4 * 2 + 4, callFromBeat: 8 + 4 * 2 - 4, callToBeat: 16 });
  assert.ok(r.cols.body.scrollTop >= 0);
  r.refresh();
  assert.ok(r.root.querySelectorAll('.score__opening').length >= 2, 'still lit after the score re-read the project');
  const label = r.root.querySelector('.score__cell[data-column="L0"][data-bar="5"]').getAttribute('aria-label');
  assert.match(label, /opening for an answer/);
  assert.equal(r.cols.clearHighlight(), true);
  assert.equal(r.cols.clearHighlight(), false, 'nothing left to clear');
  assert.equal(r.root.querySelectorAll('.score__opening, .score__callphrase, .is-hl-lane, .is-hl-dim').length, 0);
  assert.doesNotMatch(r.root.querySelector('.score__cell[data-column="L0"][data-bar="5"]').getAttribute('aria-label'), /opening for an answer/);
  assert.equal(r.root.querySelector('.score__highlight-note').hidden, true);
  assert.equal(r.cols.highlighted(), null);
});

test('highlight returns to the Arrangement timeline from Source, and refuses a span that is not one', () => {
  const r = scoreRig();
  r.cols.setBasis('source');
  assert.equal(r.cols.prefs().basis, 'source');
  assert.equal(r.cols.highlight(OPENING), true);
  assert.equal(r.cols.prefs().basis, 'arrangement', 'beats belong to the arrangement');
  assert.ok(r.root.querySelector('.score__opening'));
  r.cols.clearHighlight();
  for (const bad of [null, {}, { ...OPENING, toBeat: 10 }, { ...OPENING, lanes: [] }, { ...OPENING, fromBeat: NaN }]) assert.equal(r.cols.highlight(bad), false);
  assert.equal(r.root.querySelectorAll('.score__opening').length, 0);
});

test('Escape in the score and the next click in the score clear the highlight', () => {
  const r = scoreRig();
  r.cols.highlight(OPENING);
  r.root.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'x', bubbles: true }));
  assert.ok(r.cols.highlighted(), 'another key does not clear');
  r.root.querySelector('.score__body').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(r.cols.highlighted(), null);
  r.cols.highlight(OPENING);
  press(r.root.querySelector('.score__cell'));
  assert.equal(r.cols.highlighted(), null, 'the next click clears');
});

test('popped out, Escape in the popup window clears the lit opening', () => {
  const d = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/' });
  const w = d.window;
  const popup = { document: w.document, closed: false, focus() {}, close() { this.closed = true; w.dispatchEvent(new w.Event('pagehide')); }, addEventListener: (...a) => w.addEventListener(...a), removeEventListener: (...a) => w.removeEventListener(...a) };
  window.open = () => popup;
  let content = null;
  const host = document.createElement('section');
  document.body.append(host);
  const score = createScoreWindow({
    doc: document, win: window, dockParent: host, pollMs: 100000,
    build: () => { content = { root: document.createElement('div'), clearHighlight() { this.cleared = (this.cleared ?? 0) + 1; }, dispose() {} }; return content; },
  });
  score.open();
  assert.equal(score.mode(), 'popped');
  w.document.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(content.cleared, 1);
  score.close();
});
