// Lyric Lens source controls: a Save stays usable while a transcription runs, and saved words win.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { lyricControls, wordsFor, lyricNote, subscribeLyrics } from '../../src/twobecomeone/studio_static/js/components/lyric-source.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

let serial = 0;
const W = (w, start = 1, end = 2) => ({ w, start, end, p: 1 });

// ids are unique per test: the word records are module-wide, as in the Studio.
function rig(setIds = ['x']) {
  const tag = `t${++serial}-`;
  const ids = setIds.map(i => tag + i);
  const state = { clips: [], assets: {} };
  ids.forEach((id, i) => {
    state.assets['a' + i] = { source: { role: 'vocals', stemSetId: id, title: 'V' + i } };
    state.clips.push({ id: 'c' + i, assetId: 'a' + i, trackIndex: i, timelineStartBeat: 0 });
  });
  const calls = [];
  const json = (url, options = {}) => new Promise((resolve, reject) => {
    const call = { url, method: options.method || 'GET', id: decodeURIComponent(url.split('/')[3]),
      body: options.body ? JSON.parse(options.body) : null, resolve, reject };
    calls.push(call);
  });
  const ctl = lyricControls({ state }, json, () => '');
  const root = ctl.root;
  document.body.append(root);
  const btn = text => [...root.querySelectorAll('button')].find(b => b.textContent === text);
  const editor = root.querySelector('textarea');
  const select = root.querySelector('select');
  const note = root.querySelector('p[role=status]');
  ctl.sync();
  const find = (id, method) => calls.filter(c => c.id === id && c.method === method && !c.done);
  const settle = async (call, value, fail) => {
    call.done = true;
    if (fail) call.reject(Error(fail)); else call.resolve(value);
    await new Promise(r => setTimeout(r, 0));
  };
  const type = text => { editor.value = text; editor.oninput(); };
  const choose = async clipId => { select.value = clipId; select.onchange(); await Promise.resolve(); };
  return { ids, calls, ctl, btn, editor, select, note, find, settle, type, choose };
}

// Finish the opening GET for each vocal with empty words.
async function openRig(setIds) {
  const r = rig(setIds);
  for (const id of r.ids) await r.settle(r.find(id, 'GET')[0], { words: [], note: '' });
  return r;
}

test('1. Save and the editor stay usable while a transcription runs; only Transcribe is disabled', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.btn('Transcribe locally').click();
  assert.equal(r.find(x, 'POST').length, 1);
  assert.equal(r.btn('Transcribe locally').disabled, true);
  assert.equal(r.btn('Save timed words').disabled, false);
  assert.equal(r.editor.disabled, false);
  assert.match(r.note.textContent, /Transcribing locally/);
  r.btn('Transcribe locally').disabled = false; // jsdom drops clicks on a disabled button: bypass it
  r.btn('Transcribe locally').click();
  assert.equal(r.calls.filter(c => c.method === 'POST').length, 1);
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  assert.equal(r.find(x, 'PUT').length, 1, 'the Save request is sent during the transcription');
  assert.match(r.note.textContent, /Transcribing locally/);
});

test('2. Saved words win over a transcription that started before the Save', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.btn('Transcribe locally').click();
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  await r.settle(r.find(x, 'PUT')[0], { words: [W('Mine')], note: 'Owner' });
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Mine']);
  await r.settle(r.find(x, 'POST')[0], { words: [W('Machine')], note: 'Computed' });
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Mine'], 'a late transcription does not replace saved words');
  assert.equal(lyricNote(x), 'Owner');
  assert.equal(r.editor.value, '1 2 Mine');
  assert.equal(r.btn('Transcribe locally').disabled, false);
});

test('2b. A transcription that finishes while the Save is still in flight does not win either', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.btn('Transcribe locally').click();
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  await r.settle(r.find(x, 'POST')[0], { words: [W('Machine')], note: 'Computed' });
  assert.deepEqual(wordsFor(x), [], 'ignored while the Save is in flight');
  await r.settle(r.find(x, 'PUT')[0], { words: [W('Mine')], note: 'Owner' });
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Mine']);
});

test('2c. A slow read that began before the Save does not replace saved words', async () => {
  const r = rig();
  const [x] = r.ids; // opening GET still pending
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  await r.settle(r.find(x, 'PUT')[0], { words: [W('Mine')], note: 'Owner' });
  await r.settle(r.find(x, 'GET')[0], { words: [], note: 'old' });
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Mine']);
});

test('3. A response never overwrites the unsaved draft; Save clears only the text it saved', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.btn('Transcribe locally').click();
  r.type('1 2 Draft');
  await r.settle(r.find(x, 'POST')[0], { words: [W('Machine')], note: 'Computed' });
  assert.equal(r.editor.value, '1 2 Draft', 'transcription result leaves the draft alone');
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Machine']);
  r.btn('Save timed words').click();
  r.type('1 2 Draft\n3 4 More'); // typed while the Save is in flight
  await r.settle(r.find(x, 'PUT')[0], { words: [W('Draft')], note: 'Owner' });
  assert.equal(r.editor.value, '1 2 Draft\n3 4 More', 'the extra typing survives the Save');
  r.btn('Transcribe locally').click();
  assert.match(r.note.textContent, /Save your timed words/, 'an unsaved draft still blocks Transcribe');
  assert.equal(r.find(x, 'POST').length, 0);
});

test('3b. A Save of the whole draft clears it and shows the saved words', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  await r.settle(r.find(x, 'PUT')[0], { words: [W('Mine')], note: 'Owner' });
  assert.equal(r.editor.value, '1 2 Mine');
  r.btn('Transcribe locally').click();
  assert.equal(r.find(x, 'POST').length, 1, 'no draft left, so Transcribe runs');
});

test('4. Switching vocals during a transcription: controls, drafts and notes follow the selection', async () => {
  const r = await openRig(['x', 'y']);
  const [x, y] = r.ids;
  r.btn('Transcribe locally').click(); // x selected
  r.type('1 2 DraftX');
  await r.choose('c1');
  assert.equal(r.btn('Transcribe locally').disabled, false, 'the other vocal can transcribe');
  assert.equal(r.btn('Save timed words').disabled, false);
  assert.doesNotMatch(r.note.textContent, /Transcribing/);
  assert.equal(r.editor.value, '');
  r.type('1 2 DraftY');
  await r.choose('c0');
  assert.equal(r.editor.value, '1 2 DraftX', 'x keeps its draft while y is edited');
  assert.equal(r.editor.disabled, false, 'x is still editable mid-transcription');
  await r.choose('c1');
  await r.settle(r.find(x, 'POST')[0], { words: [W('MachineX')], note: 'Computed' });
  assert.equal(r.editor.value, '1 2 DraftY', 'a response for x never writes into the editor while y is selected');
  assert.doesNotMatch(r.note.textContent, /Computed/);
  assert.equal(r.btn('Transcribe locally').disabled, false);
  await r.choose('c0');
  assert.equal(r.editor.value, '1 2 DraftX');
  assert.equal(r.note.textContent, 'Computed');
  assert.equal(r.btn('Transcribe locally').disabled, false);
});

test('4b. Returning to a vocal that is still transcribing shows its state', async () => {
  const r = await openRig(['x', 'y']);
  r.btn('Transcribe locally').click();
  await r.choose('c1');
  await r.choose('c0');
  assert.equal(r.btn('Transcribe locally').disabled, true);
  assert.match(r.note.textContent, /Transcribing locally/);
  assert.equal(r.btn('Save timed words').disabled, false);
});

test('5. Listeners fire once per completed request', async () => {
  const r = await openRig();
  const [x] = r.ids;
  const seen = [];
  const off = subscribeLyrics(id => seen.push(id));
  r.btn('Transcribe locally').click();
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  assert.deepEqual(seen, []);
  await r.settle(r.find(x, 'PUT')[0], { words: [W('Mine')], note: 'Owner' });
  assert.deepEqual(seen, [x]);
  await r.settle(r.find(x, 'POST')[0], { words: [W('Machine')], note: 'Computed' });
  assert.deepEqual(seen, [x, x]);
  off();
});

test('a failed transcription reports its reason and frees Transcribe', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.btn('Transcribe locally').click();
  await r.settle(r.find(x, 'POST')[0], null, 'No model');
  assert.equal(r.note.textContent, 'No model');
  assert.equal(r.btn('Transcribe locally').disabled, false);
});

test('6. Two Saves: the first response landing last never replaces the second', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.type('1 2 First');
  r.btn('Save timed words').click();
  r.type('3 4 Second');
  r.btn('Save timed words').click();
  const [first, second] = r.find(x, 'PUT');
  await r.settle(second, { words: [W('Second', 3, 4)], note: 'Owner' });
  await r.settle(first, { words: [W('First')], note: 'Owner' });
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Second']);
  assert.equal(r.editor.value, '3 4 Second');
});

test('7. A failed Save does not leave the vocal wordless when it dropped a read in flight', async () => {
  const r = rig(); // opening GET still pending
  const [x] = r.ids;
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  await r.settle(r.find(x, 'PUT')[0], null, 'Lyrics could not be saved');
  await r.settle(r.find(x, 'GET')[0], { words: [W('Machine')], note: 'Computed' });
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Machine']);
});

test('7b. A read that lands while the Save runs is kept when that Save then fails', async () => {
  const r = rig();
  const [x] = r.ids;
  r.type('1 2 Mine');
  r.btn('Save timed words').click();
  await r.settle(r.find(x, 'GET')[0], { words: [W('Machine')], note: 'Computed' });
  assert.deepEqual(wordsFor(x), [], 'held while the Save is running');
  await r.settle(r.find(x, 'PUT')[0], null, 'Lyrics could not be saved');
  assert.deepEqual(wordsFor(x).map(w => w.w), ['Machine']);
  assert.match(lyricNote(x), /could not be saved/);
  assert.equal(r.editor.value, '1 2 Mine', 'the draft is untouched');
});

test('8. A response does not reassign the editor text, so the caret stays put', async () => {
  const r = await openRig();
  const [x] = r.ids;
  r.btn('Transcribe locally').click();
  r.type('1 2 a\n3 4 b\n5 6 c');
  r.editor.selectionStart = r.editor.selectionEnd = 2;
  await r.settle(r.find(x, 'POST')[0], { words: [W('Machine')], note: 'Computed' });
  assert.equal(r.editor.selectionStart, 2);
});

test('a cold score joins all vocal reads and Stop releases only its own wait', async () => {
  const r = rig(['one', 'two']);
  const stop = new AbortController();
  const cancelled = r.ctl.readyForScore(stop.signal);
  let ready = false;
  const reading = r.ctl.readyForScore(new AbortController().signal).then(() => { ready = true; });
  stop.abort();
  await cancelled;
  assert.equal(ready, false);
  assert.equal(r.calls.length, 2);
  await r.settle(r.calls[0], {words:[W('first')]});
  assert.equal(ready, false);
  await r.settle(r.calls[1], null, 'missing');
  await reading;
  assert.equal(wordsFor(r.ids[0]).length, 1);
  assert.equal(r.ctl.readyForScore(new AbortController().signal), undefined);
  assert.equal(r.calls.length, 2);
});
