// ABRACADABRA-0, contract section 7 and A9: the three urgent commands act within
// one event-loop tick, against a model fetch that never resolves, and never
// involve the model. The chat worker's producer-chat.js owns the typing side
// (classifyUrgent, the "Not sent" line); these tests drive `onUrgent` and
// `onSubmit` through the options mountArrangementProducer hands the chat
// (helpers/abracadabra.js records them via the `mountChat` option).
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { composeAnswer, mounted, wait } from './helpers/abracadabra.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const ASK = 'Put the second-chorus vocals of X over the drums from Y and the bass from Z.';
const reply = (body) => ({ ok: true, status: 200, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });

/** A model fetch that never resolves and ignores the abort signal (the worst case). */
function hung() {
  const seen = { signals: [], late: null };
  const fetchHook = (url, init) => {
    if (url !== '/api/producer/agent') return null;
    seen.signals.push(init.signal);
    return new Promise((resolve) => { seen.late = () => resolve(reply(composeAnswer().body)); });
  };
  return { seen, fetchHook };
}
function countStops(s) {
  const count = { n: 0 };
  const original = s.stop.bind(s);
  s.stop = () => { count.n += 1; return original(); };
  return count;
}
const busy = (m) => m.prod.querySelector('.daw__talk-input').form.getAttribute('aria-busy') === 'true';

test('A9: Stop playback stops the transport only: the turn and the idea carry on', async () => {
  const { seen, fetchHook } = hung();
  const m = await mounted({ fetchHook });
  const stops = countStops(m.s);
  void m.producer().converse(ASK);
  await wait(10);
  assert.equal(busy(m), true, 'a turn is running');
  m.chatOptions.onUrgent('stop'); // synchronous: nothing awaited below
  assert.equal(stops.n, 1);
  assert.equal(seen.signals[0].aborted, false, 'the model fetch is untouched');
  assert.equal(busy(m), true, 'the turn is still running');
  assert.match(m.lastLine(), /Stopped playback/);
  // The turn still completes when the model answers.
  seen.late();
  await wait(60);
  assert.ok(m.idea(), 'the idea arrived');
});

test('A9: Cancel aborts the model fetch and the turn within one tick; the transport is untouched', async () => {
  const { seen, fetchHook } = hung();
  const m = await mounted({ fetchHook });
  const stops = countStops(m.s);
  void m.producer().converse(ASK);
  await wait(10);
  m.chatOptions.onUrgent('cancel');
  assert.equal(seen.signals[0].aborted, true, 'the fetch was aborted');
  assert.equal(stops.n, 0, 'playback is untouched');
  assert.equal(busy(m), false, 'the chat is free again');
  assert.match(m.lastLine(), /Cancelled/);
  seen.late(); // the model answers anyway, late
  await wait(60);
  assert.equal(m.idea(), null, 'a late answer places nothing');
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.decodedBytes, 0);
  assert.equal(m.calls.filter((c) => c.url.startsWith('/api/stems/')).length, 0, 'not even a section was fetched');
});

test('A9: Stop everything stops playback AND retires the turn, within one tick', async () => {
  const { seen, fetchHook } = hung();
  const m = await mounted({ fetchHook });
  const stops = countStops(m.s);
  void m.producer().converse(ASK);
  await wait(10);
  m.chatOptions.onUrgent('stopEverything');
  assert.equal(stops.n, 1);
  assert.equal(seen.signals[0].aborted, true);
  assert.equal(busy(m), false);
  assert.match(m.lastLine(), /Stopped everything/);
  seen.late();
  await wait(60);
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
});

test('A9: after Cancel the next request is accepted and works', async () => {
  let hold = true;
  const seen = { signals: [] };
  const m = await mounted({
    onAgent: () => composeAnswer(),
    fetchHook: (url, init) => {
      if (url !== '/api/producer/agent' || !hold) return null;
      seen.signals.push(init.signal);
      return new Promise(() => {});
    },
  });
  void m.producer().converse(ASK);
  await wait(10);
  m.chatOptions.onUrgent('cancel');
  hold = false;
  m.chatOptions.onSubmit(ASK);
  await wait(250);
  assert.ok(m.idea(), 'the second request ran to its idea');
  assert.equal(seen.signals.length, 1);
});

test('no model is involved: each urgent command makes no request', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  const before = m.calls.length;
  m.chatOptions.onUrgent('stop');
  m.chatOptions.onUrgent('cancel');
  m.chatOptions.onUrgent('stopEverything');
  assert.equal(m.calls.length, before);
  assert.equal(m.agent().length, 0);
});

test('Stop everything drops a composition that is ready but not yet heard, uncharged; Stop playback and Cancel do not', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  assert.ok(m.idea());
  m.chatOptions.onUrgent('stop');
  m.chatOptions.onUrgent('cancel');
  assert.ok(m.idea(), 'neither of those touches an idea that is waiting');
  m.chatOptions.onUrgent('stopEverything');
  assert.equal(m.idea(), null);
  assert.equal(m.s.decodedBytes, 0);
  assert.deepEqual(Object.keys(m.s.buffers), []);
  assert.match(m.lines().map((l) => l.textContent).join('\n'), /composition I had ready was dropped/);
});

test('Stop everything leaves an idea that is already being heard on the lanes', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  m.btn('Hear it').click();
  assert.equal(m.ideaClips().length, 3);
  m.chatOptions.onUrgent('stopEverything');
  assert.equal(m.ideaClips().length, 3, 'what is written stays written; Hear mine and Undo still work');
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
});

test('onSubmit sends the musician\'s message as a request', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  m.chatOptions.onSubmit(ASK);
  await wait(250);
  assert.equal(m.agent().length, 1);
  assert.equal(m.agent()[0].body.message, ASK);
  assert.ok(m.idea());
});

test('a chat that does not own its form still works: the Producer\'s own submit listener serves it', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  const input = m.prod.querySelector('.daw__talk-input');
  input.value = ASK;
  m.prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(250);
  assert.equal(m.agent().length, 1);
  assert.equal(input.value, '');
});
