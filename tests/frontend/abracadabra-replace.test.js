// ABRACADABRA-0, contract section 4 and A11 / N11: replacing a bank that holds
// more than one recording asks first, lists what it would displace, defaults to
// Keep, expires if the bank changes, and never removes a clip the musician placed or kept.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { composeAnswer, mounted, wait } from './helpers/abracadabra.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const ASK = 'Put the second-chorus vocals of X over the drums from Y and the bass from Z.';
const BRING_A = { type: 'bring_in', group: 'A', track_id: 'trk-new', title: 'Recording W', bpm: 120, start_sec: 0, seconds: 30, replace: true, why: 'a better fit' };

/** A bank A that holds Recording X's vocals and Recording Z's bass (a composition put them there). */
async function mixedBank({ keep = false, handEdit = null } = {}) {
  const answers = [composeAnswer(), { status: 200, body: { reply: 'Replacing it.', steps: [], actions: [BRING_A] } }];
  const imports = [];
  const m = await mounted({
    onAgent: () => answers.shift(),
    bringIn: async (group, args) => { imports.push({ group, args }); return { ok: true }; },
  });
  await m.tell(ASK);
  m.btn('Hear it').click();
  if (keep) m.btn('Keep it').click();
  if (handEdit) handEdit(m);
  return { m, imports };
}
const card = (m) => m.prod.querySelector('.daw__confirm');
const button = (m, text) => [...m.prod.querySelectorAll('.daw__confirm button')].find((b) => b.textContent.startsWith(text));

test('groups() reports the composed bank as mixed with both recordings', async () => {
  const { m } = await mixedBank();
  const a = m.s.groups().A;
  assert.equal(a.mixed, true);
  assert.deepEqual(a.sources.map((x) => x.title).sort(), ['Recording X', 'Recording Z']);
});

test('A11: the card lists every clip it would displace with its recording, and "Keep current bank" is the default', async () => {
  const { m, imports } = await mixedBank();
  await m.tell('replace A with something else');
  assert.ok(card(m), 'a card');
  const items = [...m.prod.querySelectorAll('.daw__confirm-list li')];
  assert.equal(items.length, 2, 'every displaced clip');
  assert.deepEqual(items.map((li) => li.dataset.recording).sort(), ['Recording X', 'Recording Z']);
  assert.match(items.map((li) => li.textContent).join('|'), /Recording X \(vocals\)/);
  assert.match(items.map((li) => li.textContent).join('|'), /Recording Z \(bass\)/);
  const buttons = [...m.prod.querySelectorAll('.daw__confirm button')];
  assert.equal(buttons[0].textContent, 'Keep current bank', 'Keep is first');
  assert.match(buttons[1].textContent, /^Replace A/, 'Replace is second');
  assert.equal(document.activeElement, buttons[0], 'Keep is focused');
  assert.equal(imports.length, 0, 'nothing was replaced');
  assert.equal(m.ideaClips().length, 3);
});

test('A11: Escape is Keep', async () => {
  const { m, imports } = await mixedBank();
  await m.tell('replace A with something else');
  card(m).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.match(m.lastLine(), /Nothing was replaced/);
  assert.equal(imports.length, 0);
  assert.equal(button(m, 'Replace').disabled, true);
  assert.equal(m.ideaClips().length, 3);
});

test('A11: Replace goes through the confirmed plan', async () => {
  const { m, imports } = await mixedBank();
  await m.tell('replace A with something else');
  button(m, 'Replace A').click();
  await wait(30);
  assert.equal(imports.length, 1);
  assert.equal(imports[0].group, 'A');
});

test('A11: a bank edit while the card is open expires it (CONFIRM_EXPIRED) and replaces nothing', async () => {
  const { m, imports } = await mixedBank();
  await m.tell('replace A with something else');
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 1, volumeDb: -5 } }); // bank A changed
  button(m, 'Replace A').click();
  await wait(20);
  assert.match(card(m).querySelector('.daw__confirm-note').textContent, /CONFIRM_EXPIRED/);
  assert.equal(imports.length, 0);
  assert.equal(m.ideaClips().length, 3);
  assert.equal(button(m, 'Replace A').disabled, true);
});

test('A11: the card expires on its own when the bank changes', async () => {
  const { m, imports } = await mixedBank();
  await m.tell('replace A with something else');
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 1, volumeDb: -5 } });
  await wait(560); // the card's own poll
  assert.match(card(m).querySelector('.daw__confirm-note').textContent, /CONFIRM_EXPIRED/);
  assert.equal(imports.length, 0);
});

test('A11 / N11: a Replace that would remove a kept clip is REPLACE_HAND_OWNED, with no card', async () => {
  const { m, imports } = await mixedBank({ keep: true });
  await m.tell('replace A with something else');
  assert.match(m.lastLine(), /REPLACE_HAND_OWNED/);
  assert.match(m.lastLine(), /Edit the bank directly/);
  assert.match(m.lastLine(), /Recording X/);
  assert.equal(card(m), null, 'no card is offered');
  assert.equal(m.prod.querySelector('.daw__confirm-list'), null);
  assert.equal(imports.length, 0);
  assert.equal(m.ideaClips().length, 3);
});

test('A11 / N11: a clip the musician placed by hand on the bank is hand-owned too', async () => {
  const { m, imports } = await mixedBank({
    handEdit: (mm) => mm.s.apply({
      name: 'loadStemToTrack',
      args: { trackIndex: 3, startBeat: 0, naturalSpeed: true, audioFile: {
        name: 'Hand', durationSec: 10, bufferReference: '/api/stems/set-hand/audio?name=other', nativeBpm: null,
        source: { trackId: 't-hand', title: 'Hand', role: 'other', stemSetId: 'set-hand', origin: 'library-stem' },
      } },
    }),
  });
  await m.tell('replace A with something else');
  assert.match(m.lastLine(), /REPLACE_HAND_OWNED/);
  assert.equal(card(m), null);
  assert.equal(imports.length, 0);
});

test('a bank holding one recording keeps its existing Replace card (Replace first, no list)', async () => {
  const answers = [{ status: 200, body: { reply: 'Replacing it.', steps: [], actions: [BRING_A] } }];
  const imports = [];
  const m = await mounted({
    banks: [['A', 'trk-a', 'Song A', 120]], onAgent: () => answers.shift(),
    bringIn: async (group, args) => { imports.push({ group, args }); return { ok: true }; },
  });
  await m.tell('replace A with something else');
  const buttons = [...m.prod.querySelectorAll('.daw__confirm button')];
  assert.match(buttons[0].textContent, /^Replace A/);
  assert.match(buttons[1].textContent, /^Keep A/);
  assert.equal(m.prod.querySelector('.daw__confirm-list'), null);
  assert.equal(imports.length, 0);
});
