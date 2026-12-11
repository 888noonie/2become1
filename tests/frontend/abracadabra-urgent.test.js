// tests/frontend/abracadabra-urgent.test.js — ABRACADABRA-0 section 7 at the chat boundary.
// A9 (urgent commands act in the same tick while busy), A12 (a busy non-urgent
// message is not sent, kept, and never fires later), N7 and N9.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { setupDom, teardownDom } from './helpers/dom.js';
import { classifyUrgent, mountProducerChat, NOT_SENT_LINE } from '../../src/twobecomeone/studio_static/js/components/producer-chat.js';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/abracadabra-0/contract.json', import.meta.url), 'utf8'));

let dom;
const mounted = [];
test.beforeEach(() => { dom = setupDom(); });
// Dispose every chat even when an assertion threw, so a red test cannot leave the busy timer running.
test.afterEach(() => { while (mounted.length) mounted.pop().dispose(); teardownDom(dom); });

function mount(extra = {}) {
  const calls = { submit: [], urgent: [], fetch: 0 };
  const chat = mountProducerChat({
    fetchJson: () => { calls.fetch += 1; return new Promise(() => {}); }, // never resolves
    onSubmit: (t) => calls.submit.push(t),
    onUrgent: (k) => calls.urgent.push(k),
    ...extra,
  });
  document.body.append(chat.root);
  mounted.push(chat);
  return { chat, calls };
}
const type = (chat, text) => { chat.input.value = text; };
const submit = (chat) => chat.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const enter = (chat) => chat.input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
const lines = (chat) => [...chat.log.querySelectorAll('li')].map((li) => li.textContent);

test('classifyUrgent: every fixture phrase maps to its kind, in any case, trimmed, one trailing . or !', () => {
  for (const [kind, phrases] of Object.entries(fixture.urgentPhrases)) {
    for (const p of phrases) {
      for (const v of [p, p.toUpperCase(), `  ${p}  `, `${p}.`, `${p}!`, `  ${p[0].toUpperCase()}${p.slice(1)}!  `]) {
        assert.equal(classifyUrgent(v), kind, JSON.stringify(v));
      }
    }
  }
});

test('classifyUrgent: near-misses and whole-utterance only', () => {
  for (const t of ['stop the drums', 'cancel that chorus idea', 'please stop', 'stop everything now', 'stopping', 'stop, then play',
    'never mind the bass', 'stop?', 'stop..', 'stop!!', '', '   ', 'stop everything else', 'cancelled', 'stop playing the drums']) {
    assert.equal(classifyUrgent(t), null, JSON.stringify(t));
  }
  assert.equal(classifyUrgent(null), null);
  assert.equal(classifyUrgent(undefined), null);
  assert.equal(classifyUrgent(42), null);
});

test('the not-sent line is the contract line', () => {
  assert.equal(NOT_SENT_LINE, fixture.notSentLine);
});

test('A9: while busy and nothing resolving, each urgent phrase calls onUrgent in the same tick', () => {
  for (const [kind, phrases] of Object.entries(fixture.urgentPhrases)) {
    for (const p of phrases) {
      const { chat, calls } = mount();
      chat.setBusy(true, { model: 'm' });
      assert.equal(chat.input.disabled, false, 'the musician can still type while busy');
      type(chat, p);
      submit(chat); // no await: same tick
      assert.deepEqual(calls.urgent, [kind], p);
      assert.equal(calls.submit.length, 0, 'an urgent word is never a message');
      assert.equal(chat.input.value, '');
      assert.equal(lines(chat).at(-1), p, 'the musician line is shown');
      chat.dispose();
    }
  }
});

test('A9: Enter while busy routes an urgent phrase the same way, and urgent works when not busy', () => {
  const { chat, calls } = mount();
  chat.setBusy(true);
  type(chat, 'Stop everything!');
  enter(chat);
  assert.deepEqual(calls.urgent, ['stopEverything']);
  chat.setBusy(false);
  type(chat, 'cancel');
  enter(chat);
  assert.deepEqual(calls.urgent, ['stopEverything', 'cancel']);
  assert.equal(calls.submit.length, 0);
  chat.dispose();
});

test('N7 guard: while busy the input, Send and Stop are enabled (a disabled box cannot be typed into)', () => {
  const { chat } = mount();
  chat.setBusy(true, { model: 'm' });
  assert.equal(chat.input.disabled, false);
  assert.equal(chat.send.disabled, false);
  assert.equal(chat.urgentStop.disabled, false);
  assert.equal(chat.root.querySelector('.daw__chat-thinking').hidden, false);
  chat.setBusy(false);
  assert.equal(chat.input.disabled, false);
  chat.dispose();
});

test('A12: a non-urgent busy submit calls neither callback, keeps the text, adds the not-sent line; nothing fires after the turn', async () => {
  const { chat, calls } = mount();
  chat.setBusy(true);
  assert.equal(chat.input.disabled, false, 'the musician can still type while busy');
  type(chat, '  put the chorus at bar 9  ');
  submit(chat);
  enter(chat);
  assert.equal(calls.submit.length, 0);
  assert.equal(calls.urgent.length, 0);
  assert.equal(calls.fetch, 0);
  assert.equal(chat.input.value, '  put the chorus at bar 9  ', 'the text is exactly as typed');
  const notSent = lines(chat).filter((t) => t === fixture.notSentLine);
  assert.equal(notSent.length, 2, 'one local line per attempt');
  assert.ok(chat.log.querySelector('li.is-local'));
  assert.equal(chat.log.getAttribute('role'), 'log');
  assert.equal(chat.log.getAttribute('aria-live'), 'polite');
  chat.setBusy(false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.submit.length, 0, 'N9: nothing is queued and sent later');
  assert.equal(calls.urgent.length, 0);
  assert.equal(chat.input.value, '  put the chorus at bar 9  ');
  chat.dispose();
});

test('A12: an empty or blank busy submit does nothing at all', () => {
  const { chat, calls } = mount();
  chat.setBusy(true);
  type(chat, '   ');
  submit(chat);
  assert.equal(lines(chat).length, 0);
  assert.equal(calls.submit.length + calls.urgent.length, 0);
  chat.dispose();
});

test('not busy: a non-urgent message clears the box and calls onSubmit once with the text', () => {
  const { chat, calls } = mount();
  type(chat, 'drop the bass on deck A');
  submit(chat);
  assert.deepEqual(calls.submit, ['drop the bass on deck A']);
  assert.equal(chat.input.value, '');
  assert.equal(calls.urgent.length, 0);
  type(chat, 'second');
  enter(chat);
  assert.deepEqual(calls.submit, ['drop the bass on deck A', 'second']);
  type(chat, '');
  submit(chat);
  assert.equal(calls.submit.length, 2, 'empty sends nothing');
  chat.dispose();
});

test('the chat owns submit: a later listener on the form does not also run', () => {
  const { chat } = mount();
  let theirs = 0;
  chat.form.addEventListener('submit', () => { theirs += 1; });
  type(chat, 'hello');
  submit(chat);
  assert.equal(theirs, 0);
  chat.dispose();
});

test('the always-present Stop: labelled, enabled, outside the thinking line, calls onUrgent("stop") busy or not', () => {
  const { chat, calls } = mount();
  const btn = chat.urgentStop;
  assert.equal(btn.textContent, 'Stop');
  assert.equal(btn.getAttribute('aria-label'), 'Stop playback');
  assert.equal(btn.type, 'button');
  assert.equal(btn.closest('.daw__chat-thinking'), null);
  assert.equal(chat.root.contains(btn), true);
  btn.click();
  chat.setBusy(true);
  btn.click();
  assert.deepEqual(calls.urgent, ['stop', 'stop']);
  chat.dispose();
});

test('the thinking-line Stop still only stops waiting (onStop), not onUrgent', () => {
  let stopped = 0;
  const { chat, calls } = mount({ onStop: () => { stopped += 1; } });
  chat.setBusy(true);
  const waiting = [...chat.root.querySelectorAll('.daw__chat-thinking button')].find((b) => b.textContent === 'Stop');
  waiting.click();
  assert.equal(stopped, 1);
  assert.equal(calls.urgent.length, 0);
  chat.dispose();
});

test('legacy caller (no onSubmit): submit is not intercepted and Enter while busy stays refused', () => {
  const chat = mountProducerChat({ fetchJson: async () => ({}) });
  document.body.append(chat.root);
  mounted.push(chat);
  let theirs = 0;
  chat.form.addEventListener('submit', (ev) => { ev.preventDefault(); theirs += 1; });
  type(chat, 'stop');
  submit(chat);
  assert.equal(theirs, 1);
  assert.equal(chat.input.value, 'stop', 'the chat did not clear it');
  chat.setBusy(true);
  enter(chat);
  assert.equal(theirs, 1);
  chat.dispose();
});
