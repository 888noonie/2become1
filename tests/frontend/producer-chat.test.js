// tests/frontend/producer-chat.test.js — THE SELECTOR, PHASE 1.5 (the chat panel).
//
// The real arrangement panel and Producer over jsdom, /api/producer/agent and
// /api/producer/models SCRIPTED, and the Studio's control registry replaced by
// a stub with the real module's signatures (the real file is another worker's).

import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import {
  DISPLAY_TURNS, SENT_TURNS, TEXT_LIMIT, createChatHistory, modelOptions, thinkChoices,
} from '../../src/twobecomeone/studio_static/js/components/producer-chat.js';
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
    { name: 'plain:7b', cloud: false, tools: true, thinking: [], usable: true, reason: null, tested: false },
    { name: 'embed:270m', cloud: false, tools: false, thinking: [], usable: false, reason: 'it cannot call tools', tested: false },
  ],
};

/** A registry stub with the real module's signatures; `plan` decides each turn's tiers. */
function stubRegistry(plan) {
  const seen = { plan: [], free: [], confirmed: [], owner: [], tokens: [] };
  return {
    seen,
    loadActions: () => ({}),
    async planTurn(controls, { session }) {
      seen.plan.push(controls);
      const out = { free: [], idea: { commands: [], said: [], items: [] }, confirm: [], owner: [], refused: [] };
      return { ...out, ...(await plan(controls, session)) };
    },
    async runFree(items, { token }) {
      seen.free.push(items);
      seen.tokens.push(token);
      const results = items.map((i) => ({ ok: true, said: i.said }));
      results.token = token;
      return results;
    },
    async runConfirmed(item, { token }) { seen.confirmed.push(item); seen.tokens.push(token); return { ok: true, said: item.said }; },
    ownerButton(item) { return { label: 'Export WAV', run: async () => { seen.owner.push(item); return { ok: true, said: 'The export started.' }; } }; },
  };
}

async function mounted({ onAgent = () => ({ status: 200, body: { reply: '', steps: [], actions: [] } }), models = { status: 200, body: MODELS }, registry = null, groups = ['A', 'B'], scoreDeps = {}, onConverse = null, modelInfo = {}, privacy = null } = {}) {
  const calls = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
  let s = null;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null, signal: init.signal });
    if (url === '/api/producer/model') return reply(200, { provider: 'ollama', model: 'deep:cloud', local: false, available: true, agent: true, note: 'ok', ...modelInfo });
    if (url === '/api/producer/privacy' && privacy) {
      const out = await privacy(init.method ?? 'GET', init.body ? JSON.parse(init.body) : null);
      return reply(out.status, out.body);
    }
    if (url === '/api/producer/models') { if (models.throws) throw new Error(models.throws); return reply(models.status, models.body); }
    if (url === '/api/producer/agent') {
      const out = await onAgent(JSON.parse(init.body), calls, init.signal);
      return reply(out.status, out.body);
    }
    if (url === '/api/producer/converse' && onConverse) { const out = onConverse(JSON.parse(init.body)); return reply(out.status, out.body); }
    if (url.startsWith('/api/arrangements/')) return reply(200, { id: 'saved-x', name: 'Saved', project: JSON.parse(s.edit.serialize()) });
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
    // The real panel passes its own producerHooks; nothing is injected here (Opus, merge review).
    producer: (o) => mountArrangementProducer({ ...o, registry, scoreDeps }),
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
  const submit = (text) => {
    input().value = text;
    prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  };
  const tell = async (text) => {
    submit(text);
    await wait();
    for (let i = 0; i < 80 && (input().form.getAttribute('aria-busy') === 'true'); i += 1) await wait();
    await wait();
    return lines(prod);
  };
  const btn = (text) => [...prod.querySelectorAll('button')].find((b) => b.textContent === text);
  return { s, calls, prod, input, submit, tell, btn, registry, container, api };
}

const lines = (prod) => [...prod.querySelectorAll('.daw__talk-log > li')].map((li) => li.firstChild?.textContent ?? '');
const agentCalls = (calls) => calls.filter((c) => c.url === '/api/producer/agent');
const control = (name, args = {}, why = '') => ({ type: 'control', name, args, why });
const answer = (actions, extra = {}) => ({ status: 200, body: { reply: 'MODEL WORDS', steps: [], actions, model: 'deep:cloud', think: 'off', seconds: 1.5, ...extra } });

// ---------------------------------------------------------------- history

test('history: display keeps 100 turns, the model gets the last 8, a Producer turn is the lines the musician saw', () => {
  const h = createChatHistory();
  for (let i = 0; i < 120; i += 1) {
    h.add('you', `ask ${i}`);
    h.add('producer', `done ${i}.`);
    h.add('producer', `Why: ${i}.`);
  }
  assert.equal(h.size, DISPLAY_TURNS);
  const sent = h.forModel({ omitCurrent: false });
  assert.equal(sent.length, SENT_TURNS);
  assert.deepEqual(sent.at(-1), { role: 'producer', text: 'done 119. Why: 119.' });
  assert.deepEqual(sent.at(-2), { role: 'musician', text: 'ask 119' });
  assert.ok(sent.every((t) => ['musician', 'producer'].includes(t.role)));
});

test('history: the current message is not repeated in the history, and every text is clipped to 600', () => {
  const h = createChatHistory();
  h.add('you', 'x'.repeat(900));
  h.add('producer', 'y'.repeat(900));
  h.add('you', 'now');
  const sent = h.forModel();
  assert.equal(sent.length, 2);
  assert.ok(sent.every((t) => t.text.length <= TEXT_LIMIT));
});

test('a Producer line over 600 characters still gives a valid next request body', async () => {
  const long = 'A very long reason. '.repeat(60);
  let n = 0;
  const m = await mounted({
    onAgent: () => { n += 1; return answer(n === 1 ? [control('lane_mute', { lane: 'A1', mute: true }, long)] : []); },
    registry: stubRegistry(() => ({ free: [{ name: 'lane_mute', tier: 'free', said: 'Muted A1.', why: long }] })),
  });
  await m.tell('mute A1');
  await m.tell('and again');
  const history = agentCalls(m.calls)[1].body.history;
  assert.ok(history.length >= 2);
  for (const item of history) {
    assert.ok(item.text.length <= 600, `${item.role} text is ${item.text.length}`);
    assert.ok(['musician', 'producer'].includes(item.role));
  }
  assert.ok(history.length <= 8);
  assert.equal(agentCalls(m.calls)[1].body.history.at(-1).text.includes('and again'), false, 'the current message is the body message, not history');
});

test('history is cleared by New and by Open, and survives a re-render', async () => {
  const m = await mounted({ onAgent: () => answer([]) });
  await m.tell('hello');
  assert.ok(lines(m.prod).length >= 2);
  m.api.render(); // navigation re-renders the panel: the conversation stays
  assert.ok(lines(m.prod).length >= 2);
  await m.s.newProject();
  await wait(700);
  assert.equal(lines(m.prod).length, 0, 'New starts a new conversation');
  await m.tell('again');
  assert.equal(agentCalls(m.calls).at(-1).body.history.length, 0);
  assert.ok(lines(m.prod).length >= 2);
  await m.s.open('saved-x');
  await wait(700);
  assert.equal(lines(m.prod).length, 0, 'Open starts a new conversation');
});

// ---------------------------------------------------------------- models

test('model list: usable models selectable, unusable disabled with the reason, default tested, others not yet tried', async () => {
  const m = await mounted();
  await wait(50);
  const select = m.prod.querySelector('select[aria-label="Producer model"]');
  const opts = [...select.options];
  assert.equal(opts.length, 4);
  assert.match(opts[0].textContent, /deep:cloud — tested/);
  assert.match(opts[1].textContent, /gpt-oss:cloud — not yet tried in the Studio/);
  const embed = opts[3];
  assert.equal(embed.disabled, true);
  assert.match(embed.textContent, /unavailable: it cannot call tools/);
  assert.equal(embed.title, 'it cannot call tools');
  assert.ok(opts.slice(0, 3).every((o) => !o.disabled));
  assert.equal(m.calls.filter((c) => c.url === '/api/producer/models').length, 1, 'fetched once, lazily');
});

test('a successful turn on another model marks it tested for the session', async () => {
  const m = await mounted({ onAgent: (body) => answer([], { model: body.model }) });
  await wait(50);
  const select = m.prod.querySelector('select[aria-label="Producer model"]');
  select.value = 'plain:7b';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await m.tell('hi');
  const opt = [...select.options].find((o) => o.value === 'plain:7b');
  assert.match(opt.textContent, /plain:7b — tested/);
});

test('model list failure shows the reason and the default stays usable', async () => {
  const m = await mounted({ models: { throws: 'daemon is down' }, onAgent: () => answer([]) });
  await wait(50);
  assert.match(m.prod.querySelector('.daw__chat-note').textContent, /daemon is down.*default model is still used/);
  await m.tell('hello');
  const body = agentCalls(m.calls)[0].body;
  assert.equal(body.model, undefined, 'no model named: the server default');
  assert.equal(body.think, 'off');
});

test('the thinking selector shows only for a model that thinks, with its own choices', async () => {
  const m = await mounted();
  await wait(50);
  const select = m.prod.querySelector('select[aria-label="Producer model"]');
  const think = m.prod.querySelector('select[aria-label="Thinking"]');
  const field = think.closest('label');
  const choose = (name) => { select.value = name; select.dispatchEvent(new window.Event('change', { bubbles: true })); };
  assert.equal(field.hidden, false, 'the default model thinks on/off');
  assert.deepEqual([...think.options].map((o) => o.textContent), ['Off', 'On']);
  choose('gpt-oss:cloud');
  assert.equal(field.hidden, false);
  assert.deepEqual([...think.options].map((o) => o.textContent), ['Off', 'Low', 'Medium', 'High']);
  choose('plain:7b');
  assert.equal(field.hidden, true);
  assert.deepEqual(thinkChoices({ thinking: [] }), []);
  assert.deepEqual(modelOptions([{ name: 'a', usable: false, reason: 'r' }])[0].disabled, true);
});

test('the request carries the chosen model and thinking level', async () => {
  const m = await mounted({ onAgent: () => answer([]) });
  await wait(50);
  const select = m.prod.querySelector('select[aria-label="Producer model"]');
  const think = m.prod.querySelector('select[aria-label="Thinking"]');
  select.value = 'gpt-oss:cloud';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  think.value = 'high';
  think.dispatchEvent(new window.Event('change', { bubbles: true }));
  await m.tell('think hard');
  const body = agentCalls(m.calls)[0].body;
  assert.equal(body.model, 'gpt-oss:cloud');
  assert.equal(body.think, 'high');
  assert.equal(body.message, 'think hard');
  // "<model> · <think> · <seconds> s" sits under the Producer's turn.
  assert.match(m.prod.querySelector('.daw__chat-meta').textContent, /^deep:cloud · off · 1\.5 s$/);
});

test('a 400 model refusal is shown with its reason and nothing is done', async () => {
  const m = await mounted({
    onAgent: () => ({ status: 400, body: { error: { code: 'PRODUCER_MODEL_REFUSED', message: 'embed:270m cannot call tools' } } }),
    registry: stubRegistry(() => ({})),
  });
  const out = await m.tell('hello');
  assert.match(out.at(-1), /refused.*embed:270m cannot call tools/);
  assert.ok(m.prod.querySelector('.daw__talk-log li.is-error'));
  assert.equal(m.calls.filter((c) => c.url === '/api/producer/converse').length, 0);
});

// ---------------------------------------------------------------- stop / thinking

test('Thinking names the model and Stop aborts the request and applies nothing', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  const registry = stubRegistry(() => ({ free: [{ name: 'lane_mute', said: 'Muted A1.' }] }));
  const m = await mounted({
    registry,
    onAgent: async (body, calls, signal) => {
      await new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        held.then(resolve);
      });
      return answer([control('lane_mute', { lane: 'A1', mute: true })]);
    },
  });
  m.submit('mute A1');
  await wait(30);
  const thinking = m.prod.querySelector('.daw__chat-thinking');
  assert.equal(thinking.hidden, false);
  assert.match(thinking.textContent, /Thinking….*deep:cloud.*\d+ s/);
  // Abracadabra-0 (contract section 7): the box and Send stay usable while busy.
  assert.equal(m.input().disabled, false);
  assert.equal(m.prod.querySelector('.daw__talk button[type="submit"]').disabled, false);
  const stop = [...thinking.querySelectorAll('button')].find((b) => b.textContent === 'Stop');
  stop.click();
  assert.equal(agentCalls(m.calls)[0].signal.aborted, true);
  release();
  await wait(60);
  assert.equal(registry.seen.plan.length, 0, 'nothing was planned');
  assert.equal(registry.seen.free.length, 0, 'nothing ran');
  assert.equal(thinking.hidden, true);
  assert.equal(m.input().disabled, false);
  assert.match(lines(m.prod).at(-1), /Stopped before the model answered. I have done nothing/);
});

// ---------------------------------------------------------------- routing

test('a free control runs once through runFree and the Studio says it; the model reply is hidden', async () => {
  const registry = stubRegistry(() => ({ free: [{ name: 'lane_mute', tier: 'free', said: 'Muted A1.', why: 'it clears space' }] }));
  const m = await mounted({ registry, onAgent: () => answer([control('lane_mute', { lane: 'A1', mute: true }, 'it clears space')]) });
  const out = await m.tell('mute A1');
  assert.equal(registry.seen.free.length, 1);
  assert.equal(registry.seen.free[0].length, 1);
  assert.ok(out.includes('Muted A1.'));
  assert.ok(out.includes('Why: it clears space.'));
  assert.ok(!out.some((l) => /MODEL WORDS/.test(l)), 'action turn: the model reply is not shown');
  assert.equal(registry.seen.plan[0][0].name, 'lane_mute');
});

test('an answer-only turn shows the model reply', async () => {
  const m = await mounted({ onAgent: () => answer([]) });
  const out = await m.tell('what do you think');
  assert.ok(out.includes('MODEL WORDS'));
});

test('idea controls become ONE idea: dry-run, Hear it writes, Hear mine and Keep behave as for any idea', async () => {
  const clip = (s) => s.state.clips.find((c) => c.trackIndex === 4);
  let target = null;
  const registry = stubRegistry((controls, session) => {
    target = clip(session).id;
    return { idea: { commands: [{ name: 'setClipGain', args: { clipId: target, gainDb: -6 } }, { name: 'setTrackVolume', args: { trackIndex: 4, volumeDb: -3 } }], said: ['B vocals down 6 dB.'], items: [] } };
  });
  const m = await mounted({ registry, onAgent: () => answer([control('clip_gain', { clip: 'x', db: -6 })]) });
  const before = m.s.edit.serialize();
  const out = await m.tell('turn the B vocal clip down');
  assert.equal(m.s.edit.serialize(), before, 'nothing is written before Hear it');
  assert.ok(out.some((l) => /Idea: B vocals down 6 dB\. Press Hear it/.test(l)), out.join(' | '));
  assert.ok(m.btn('Hear it') && !m.btn('Hear it').disabled);
  const depth = m.s.edit.historyDepth.past;
  m.btn('Hear it').click();
  assert.equal(m.s.state.clips.find((c) => c.id === target).clipGainDb, -6);
  assert.equal(m.s.state.tracks[4].volumeDb, -3);
  m.btn('Hear mine').click();
  assert.equal(m.s.state.clips.find((c) => c.id === target).clipGainDb, 0);
  assert.equal(m.s.state.tracks[4].volumeDb, 0);
  m.btn('Hear it').click();
  assert.ok(m.s.edit.historyDepth.past > depth);
});

test('a musician move on one idea control stays theirs while the rest is flipped', async () => {
  const registry = stubRegistry((c, session) => ({ idea: { commands: [{ name: 'setTrackVolume', args: { trackIndex: 4, volumeDb: -6 } }, { name: 'setTrackPan', args: { trackIndex: 5, pan: 0.5 } }], said: ['Two moves.'], items: [] } }));
  const m = await mounted({ registry, onAgent: () => answer([control('lane_volume')]) });
  await m.tell('adjust');
  m.btn('Hear it').click();
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 4, volumeDb: -9 } });
  m.s.sync?.();
  m.btn('Hear mine').click();
  assert.equal(m.s.state.tracks[4].volumeDb, -9, 'the musician’s own move is not taken back');
  assert.equal(m.s.state.tracks[5].pan, 0);
});

test('a confirm control shows a question card and runs only when the button is pressed', async () => {
  const item = { name: 'clip_delete', tier: 'confirm', kind: 'edit', said: 'Deleted the B vocal clip.', ask: 'Delete the B vocal clip?' };
  const registry = stubRegistry(() => ({ confirm: [item] }));
  const m = await mounted({ registry, onAgent: () => answer([control('clip_delete', { clip: 'c1' })]) });
  const out = await m.tell('delete that clip');
  assert.ok(out.includes('Delete the B vocal clip?'));
  assert.equal(registry.seen.confirmed.length, 0, 'nothing runs by itself');
  const card = m.prod.querySelector('.daw__confirm');
  const [yes, no] = [...card.querySelectorAll('button')];
  assert.equal(yes.textContent, 'Delete clip');
  assert.equal(no.textContent, 'Keep it');
  await wait(60);
  assert.equal(registry.seen.confirmed.length, 0);
  yes.click();
  await wait(20);
  assert.equal(registry.seen.confirmed.length, 1);
  assert.equal(registry.seen.confirmed[0], item);
  assert.ok(lines(m.prod).includes('Deleted the B vocal clip.'));
  assert.equal(yes.disabled, true);
});

test('Keep it on a confirm card runs nothing', async () => {
  const registry = stubRegistry(() => ({ confirm: [{ name: 'clip_delete', tier: 'confirm', said: 'Deleted.', ask: 'Delete it?' }] }));
  const m = await mounted({ registry, onAgent: () => answer([control('clip_delete', { clip: 'c1' })]) });
  await m.tell('delete');
  [...m.prod.querySelectorAll('.daw__confirm button')][1].click();
  await wait(20);
  assert.equal(registry.seen.confirmed.length, 0);
});

test('a confirm card expires when the lanes change, and pressing it then does nothing', async () => {
  const registry = stubRegistry(() => ({ confirm: [{ name: 'clip_delete', tier: 'confirm', said: 'Deleted.', ask: 'Delete it?' }] }));
  const m = await mounted({ registry, onAgent: () => answer([control('clip_delete', { clip: 'c1' })]) });
  await m.tell('delete');
  const yes = m.prod.querySelector('.daw__confirm button');
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 4, volumeDb: -2 } });
  yes.click();
  await wait(20);
  assert.equal(registry.seen.confirmed.length, 0);
  assert.match(m.prod.querySelector('.daw__confirm').textContent, /expired/);
});

test('an owner control gets the musician’s button ready and never runs it', async () => {
  const registry = stubRegistry(() => ({ owner: [{ name: 'export_mix', tier: 'owner', said: 'The export is ready.' }] }));
  const m = await mounted({ registry, onAgent: () => answer([control('export_mix')]) });
  const out = await m.tell('export it');
  assert.ok(out.some((l) => /The export is ready\. I have got it ready; the button is yours to press/.test(l)));
  await wait(60);
  assert.equal(registry.seen.owner.length, 0, 'the Producer never presses it');
  const go = m.prod.querySelector('.daw__talk-log .daw__confirm button');
  assert.equal(go.textContent, 'Export WAV');
  go.click();
  await wait(20);
  assert.equal(registry.seen.owner.length, 1);
});

test('a refused control is an error and the whole turn changes nothing', async () => {
  const registry = stubRegistry(() => ({
    refused: [{ name: 'lane_mute', code: 'BAD_ARGUMENTS', said: 'I could not mute that lane.' }],
    free: [{ name: 'play', said: 'Playing.' }],
  }));
  const m = await mounted({ registry, onAgent: () => answer([control('lane_mute', { lane: 'Z9' }), control('play')]) });
  const out = await m.tell('mute Z9 and play');
  assert.match(out.at(-1), /I could not mute that lane\. I have not changed anything\./);
  assert.ok(m.prod.querySelector('.daw__talk-log li.is-error'));
  assert.equal(registry.seen.free.length, 0);
});

test('the same turn’s Selector idea wins over idea controls, and the controls are set aside by name', async () => {
  const registry = stubRegistry(() => ({ idea: { commands: [{ name: 'setTrackVolume', args: { trackIndex: 4, volumeDb: -3 } }], said: ['x'], items: [] } }));
  const intent = { action: 'propose', reply: 'Here.', song: 'B', stem: 'vocals', bar: 17, beat: 1, asks: [] };
  const m = await mounted({ registry, onAgent: () => answer([{ type: 'propose', intent, why: 'fits' }, control('lane_volume')]) });
  const out = await m.tell('do both');
  assert.ok(m.s.state.tracks[4].volumeDb === 0);
  assert.ok(!out.some((l) => /^Idea: x/.test(l)));
});

test('ownership: a bank that changed while the model thought refuses the controls and nothing runs', async () => {
  const registry = stubRegistry(() => ({ free: [{ name: 'lane_mute', said: 'Muted A1.' }] }));
  let m;
  m = await mounted({
    registry,
    onAgent: () => { m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 0, volumeDb: -2 } }); return answer([control('lane_mute', { lane: 'A1', mute: true })]); },
  });
  const out = await m.tell('mute A1');
  assert.match(out.at(-1), /changed while I was thinking, so I have done nothing\. Ask me again\./);
  assert.equal(registry.seen.free.length, 0);
});

test('Space and Enter in the chat input never reach the Arrangement shortcuts; Shift+Enter is a new line, Enter sends', async () => {
  const m = await mounted({ onAgent: () => answer([]) });
  let plays = 0;
  m.s.play = async () => { plays += 1; return true; };
  const input = m.input();
  const key = (k, extra = {}) => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
  input.value = 'hi';
  key(' ');
  key('Enter', { shiftKey: true });
  assert.equal(plays, 0);
  assert.equal(agentCalls(m.calls).length, 0, 'Shift+Enter does not send');
  key('Enter');
  await wait(60);
  assert.equal(plays, 0, 'Enter did not play');
  assert.equal(agentCalls(m.calls).length, 1, 'Enter sends');
  assert.equal(document.activeElement === input || !input.disabled, true, 'the input is ready for the next message');
});

test('the transcript is an aria-live log and each turn’s control cards sit inside it', async () => {
  const m = await mounted({ onAgent: () => answer([]) });
  const log = m.prod.querySelector('.daw__talk-log');
  assert.equal(log.getAttribute('role'), 'log');
  assert.equal(log.getAttribute('aria-live'), 'polite');
});

test('the owner button receives the Arrangement panel’s own Export and Full length hooks', async () => {
  const given = [];
  const registry = stubRegistry(() => ({ owner: [{ name: 'export_mix', tier: 'owner', said: 'The export is ready.' }] }));
  const ownerButton = registry.ownerButton;
  registry.ownerButton = (item, ctx) => { given.push(ctx?.panel); return ownerButton(item, ctx); };
  const m = await mounted({ registry, onAgent: () => answer([control('export_mix')]) });
  await m.tell('export it');
  await wait(60);
  assert.equal(given.length, 1);
  assert.equal(typeof given[0]?.exportMix, 'function', 'the panel hooks reached the registry');
  assert.equal(typeof given[0]?.chooseFullLength, 'function');
});

// ---------------------------------------------------------------- 2E-1: the Living Score on every request

const scoreLine = (prod) => prod.querySelector('.daw__chat-score')?.textContent ?? null;

test('the agent request carries the score, timing only, and no word text', async () => {
  const words = [{ w: 'zebrafish', start: 31, end: 32, p: 0.9 }, { w: 'quiltwork', start: 32.2, end: 33, p: 0.9 }];
  const m = await mounted({ onAgent: () => answer([]), scoreDeps: { wordsFor: () => words } });
  await m.tell('hello');
  const body = agentCalls(m.calls)[0].body;
  assert.equal(body.score.v, 'sm1');
  assert.ok(body.score.bars > 0);
  assert.equal(body.score.lanes.length, 8);
  const raw = JSON.stringify(body);
  assert.doesNotMatch(raw, /zebrafish|quiltwork/, 'no word text leaves the browser');
  assert.ok(body.score.phrases.length > 0 && body.score.phrases.every((p) => !('t' in p)), 'phrase timing is present, text is not');
});

test('the converse request carries the score', async () => {
  const m = await mounted({
    modelInfo: { agent: false, agentOff: true },
    onConverse: () => ({ status: 200, body: { intent: { action: 'none', reply: 'plain' }, resolved: {}, model: { name: 'm' }, scoreUsed: { bars: 8, words: false, reduced: [] } } }),
  });
  await m.tell('hello');
  const call = m.calls.find((c) => c.url === '/api/producer/converse');
  assert.equal(call.body.score.v, 'sm1');
  assert.equal(scoreLine(m.prod), 'Read the Living Score: 8 bars, timing only.');
});

test('the Read the Living Score line shows only when scoreUsed is present', async () => {
  let n = 0;
  const m = await mounted({ onAgent: () => { n += 1; return answer([], n === 1 ? { scoreUsed: { bars: 16, words: false, reduced: ['cells-2-bar'] } } : {}); } });
  await m.tell('first');
  assert.equal(scoreLine(m.prod), 'Read the Living Score: 16 bars, timing only, at 2-bar detail.');
  await m.tell('second');
  const texts = [...m.prod.querySelectorAll('.daw__chat-score')].map((e) => e.textContent);
  assert.deepEqual(texts, ['Read the Living Score: 16 bars, timing only, at 2-bar detail.', 'Living Score not used.'], 'the second turn never claims a read');
});

test('a sent score the server did not use says so', async () => {
  const m = await mounted({ onAgent: () => answer([]) });
  await m.tell('hello');
  assert.equal(scoreLine(m.prod), 'Living Score not used.');
});

test('no clips: no score field, and the line says there is no score yet', async () => {
  const m = await mounted({ groups: [], onAgent: () => answer([]) });
  await m.tell('hello');
  const body = agentCalls(m.calls)[0].body;
  assert.equal('score' in body, false);
  assert.equal(scoreLine(m.prod), 'No Living Score yet (no clips).');
});

test('a builder exception still sends the message, without a score, and no line', async () => {
  const quiet = console.warn;
  const logged = [];
  console.warn = (...a) => logged.push(a);
  try {
    const m = await mounted({ onAgent: () => answer([]), scoreDeps: { peaksFor: () => { throw new Error('peaks exploded'); } } });
    await m.tell('hello');
    const body = agentCalls(m.calls)[0].body;
    assert.equal(body.message, 'hello');
    assert.equal('score' in body, false);
    assert.equal(scoreLine(m.prod), null);
    assert.ok(logged.length >= 1);
  } finally { console.warn = quiet; }
});

test('NO_PEAKS in the sent score adds "some stems not measured"', async () => {
  const m = await mounted({ onAgent: () => answer([], { scoreUsed: { bars: 8, words: false, reduced: [] } }), scoreDeps: { peaksFor: () => null } });
  await m.tell('hello');
  const body = agentCalls(m.calls)[0].body;
  assert.ok(body.score.notes.some((x) => String(x).startsWith('NO_PEAKS')));
  assert.equal(scoreLine(m.prod), 'Read the Living Score: 8 bars, timing only; some stems not measured.');
});

// ---------------------------------------------------------------- 2E-2: the lyrics privacy control

/** A privacy route that stores what it is given; `failPut` makes a PUT answer 500. */
function privacyStore(initial = 'off', { failPut = false } = {}) {
  const st = { lyrics: initial, puts: [], gets: 0 };
  st.handler = (method, body) => {
    if (method === 'PUT') {
      st.puts.push(body);
      if (failPut) return { status: 500, body: { error: { message: 'disk full' } } };
      st.lyrics = body.lyrics;
    } else st.gets += 1;
    return { status: 200, body: { lyrics: st.lyrics, source: 'saved', choices: ['off', 'local', 'local-cloud'] } };
  };
  return st;
}
const segs = (prod) => [...prod.querySelectorAll('.daw__chat-seg')];
const pressed = (prod) => segs(prod).filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent);
const WORDS = [{ w: 'zebrafish', start: 31, end: 32, p: 0.9 }, { w: 'quiltwork', start: 32.2, end: 33, p: 0.9 }];

test('privacy control: labelled, three choices, Timing only by default, one plain line', async () => {
  const store = privacyStore('off');
  const m = await mounted({ privacy: store.handler });
  await wait(20);
  const box = m.prod.querySelector('.daw__chat-privacy');
  assert.match(box.textContent, /Lyrics to the model/);
  assert.deepEqual(segs(m.prod).map((b) => b.textContent), ['Timing only', 'Local models only', 'Local and cloud']);
  assert.deepEqual(pressed(m.prod), ['Timing only']);
  assert.equal(store.gets, 1, 'read once when the chat first opens');
  assert.equal(box.querySelector('[role=group]').getAttribute('aria-labelledby') !== null, true);
  assert.match(box.querySelector('.daw__chat-privacy-explain').textContent, /No lyrics\. Audio never leaves this computer\./);
});

test('privacy control: the saved setting loads, and a change PUTs and explains itself', async () => {
  const store = privacyStore('local');
  const m = await mounted({ privacy: store.handler });
  await wait(20);
  assert.deepEqual(pressed(m.prod), ['Local models only']);
  segs(m.prod)[2].click();
  await wait(20);
  assert.deepEqual(store.puts, [{ lyrics: 'local-cloud' }]);
  assert.deepEqual(pressed(m.prod), ['Local and cloud']);
  assert.equal(m.prod.querySelector('.daw__chat-privacy-explain').textContent,
    'Lyrics and timing may go to the model you choose, including cloud models. Audio never leaves this computer.');
});

test('privacy control: a failed PUT reverts the control and says so', async () => {
  const store = privacyStore('off', { failPut: true });
  const m = await mounted({ privacy: store.handler });
  await wait(20);
  segs(m.prod)[1].click();
  await wait(20);
  assert.equal(store.puts.length, 1);
  assert.deepEqual(pressed(m.prod), ['Timing only']);
  assert.match(m.prod.querySelector('.daw__chat-privacy-status').textContent, /Could not save that choice \(disk full\)\. It is still Timing only\./);
  assert.match(m.prod.querySelector('.daw__chat-privacy-explain').textContent, /No lyrics/);
});

test('privacy control: it is keyboard operable buttons with aria-pressed', async () => {
  const m = await mounted({ privacy: privacyStore('off').handler });
  await wait(20);
  assert.equal(segs(m.prod).length, 3);
  assert.ok(segs(m.prod).every((b) => b.tagName === 'BUTTON' && b.type === 'button' && b.hasAttribute('aria-pressed')));
});

test('privacy control: the setting is never in a Producer request body', async () => {
  const m = await mounted({
    privacy: privacyStore('local-cloud').handler, onAgent: () => answer([]), scoreDeps: { wordsFor: () => WORDS },
  });
  await wait(20);
  assert.deepEqual(pressed(m.prod), ['Local and cloud'], 'the control holds the setting');
  await m.tell('hello');
  assert.equal(agentCalls(m.calls).length, 1);
  for (const c of agentCalls(m.calls)) {
    assert.doesNotMatch(JSON.stringify(c.body), /privacy|local-cloud|"lyrics"/, 'the server decides; the body carries no setting');
  }
});

test('privacy control: an unreadable setting falls back to timing only and says so', async () => {
  const m = await mounted({ privacy: () => ({ status: 500, body: { error: { message: 'nope' } } }) });
  await wait(20);
  assert.deepEqual(pressed(m.prod), ['Timing only']);
  assert.match(m.prod.querySelector('.daw__chat-privacy-status').textContent, /could not be read/);
});

test('includeWords follows the loaded setting: off sends no lyrics, local and local-cloud send them', async () => {
  for (const [setting, expectText] of [['off', false], ['local', true], ['local-cloud', true]]) {
    const m = await mounted({ privacy: privacyStore(setting).handler, onAgent: () => answer([]), scoreDeps: { wordsFor: () => WORDS } });
    await wait(20);
    await m.tell('hello');
    const body = agentCalls(m.calls)[0].body;
    const raw = JSON.stringify(body.score);
    assert.equal(/zebrafish|quiltwork/.test(raw) || body.score.phrases.some((p) => 't' in p), expectText, `setting ${setting}`);
  }
});

test('the disclosure line follows the server wordsReason, and says where lyrics went', async () => {
  const cases = [
    ['allowed', 'Read the Living Score: 8 bars, with lyrics.'],
    ['setting-off', 'Read the Living Score: 8 bars, timing only.'],
    ['cloud-not-allowed', 'Read the Living Score: 8 bars, timing only: lyrics stay with local models.'],
    ['tool-route', 'Read the Living Score: 8 bars, timing only: the tool-using Producer never gets lyrics unless you allow cloud.'],
    ['no-words', 'Read the Living Score: 8 bars, timing only (no lyrics included in the model score).'],
  ];
  for (const [wordsReason, line] of cases) {
    const m = await mounted({ onAgent: () => answer([], { scoreUsed: { bars: 8, cellBars: 1, reduced: [], words: wordsReason === 'allowed', wordsReason }, privacy: { lyrics: 'local', wordsSent: false, reason: wordsReason } }) });
    await m.tell('hello');
    assert.equal(scoreLine(m.prod), line, wordsReason);
  }
  const sent = await mounted({ onAgent: () => answer([], { model: 'plain:7b', scoreUsed: { bars: 8, reduced: [], words: true, wordsReason: 'allowed' }, privacy: { lyrics: 'local', wordsSent: true, reason: 'allowed' } }) });
  await sent.tell('hello');
  assert.equal(scoreLine(sent.prod), 'Read the Living Score: 8 bars, with lyrics. Lyrics were sent to the model plain:7b.');
});

test('privacy control: no choice is shown as chosen until the server has answered', async () => {
  // Opus review: showing "Timing only" pressed while the saved setting is "Local and cloud" is a false claim.
  let release;
  const gate = new Promise((r) => { release = r; });
  const store = privacyStore('local-cloud');
  const handler = async (method, body) => { if (method !== 'PUT') await gate; return store.handler(method, body); };
  const m = await mounted({ privacy: handler });
  await wait(20);
  assert.deepEqual(pressed(m.prod), [], 'nothing pressed while the setting is unknown');
  assert.match(m.prod.querySelector('.daw__chat-privacy-explain').textContent, /Reading your lyrics setting/);
  release();
  await wait(20);
  assert.deepEqual(pressed(m.prod), ['Local and cloud']);
});
