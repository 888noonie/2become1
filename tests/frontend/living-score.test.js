// The Living Score shell and its word columns: one node moved between a popup and a docked panel,
// one shared bar axis, both-edge resizing, forwarded keys. Read-only: nothing here edits the project.

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { setupDom, teardownDom } from './helpers/dom.js';
import { createScoreWindow, forwardedKey, SCORE_TITLE, SCORE_WINDOW_NAME } from '../../src/twobecomeone/studio_static/js/living-score/score-window.js';
import { mountScoreColumns, STORAGE_KEY, KEY_STEP, DEFAULT_WIDTH, MIN_WIDTH, COLLAPSED_WIDTH } from '../../src/twobecomeone/studio_static/js/living-score/score-columns.js';
import { createProject, makeAsset, makeClip } from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';
import { lyricControls } from '../../src/twobecomeone/studio_static/js/components/lyric-source.js';
import { vocalMap } from '../../src/twobecomeone/studio_static/js/arrangement/vocal-map.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

// ---- a fake popup: a second real document, with the window methods the shell uses ----------
function fakePopup() {
  const d = new JSDOM('<!doctype html><html><head></head><body></body></html>', { url: 'http://localhost/' });
  const w = d.window;
  const popup = {
    document: w.document, closed: false, focusCount: 0, closeCount: 0,
    focus() { this.focusCount += 1; },
    close() { this.closeCount += 1; this.closed = true; w.dispatchEvent(new w.Event('pagehide')); },
    addEventListener: (...a) => w.addEventListener(...a),
    removeEventListener: (...a) => w.removeEventListener(...a),
    key(init, target = w.document.body) {
      const ev = new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(ev);
      return ev;
    },
    win: w,
  };
  return popup;
}
function rig({ blocked = false, onKey = null, pollMs = 20 } = {}) {
  const opens = [];
  const popup = fakePopup();
  window.open = (...args) => { opens.push(args); return blocked ? null : popup; };
  let built = 0; let disposed = 0; let clicks = 0;
  const host = document.createElement('section');
  document.body.append(host);
  const sheet = document.createElement('link');
  sheet.rel = 'stylesheet'; sheet.href = '/assets/studio.css';
  document.head.append(sheet);
  const score = createScoreWindow({
    doc: document, win: window, dockParent: host, onKey, pollMs,
    build: () => {
      built += 1;
      const root = document.createElement('div');
      const btn = document.createElement('button');
      btn.textContent = 'inside';
      btn.addEventListener('click', () => { clicks += 1; });
      root.append(btn);
      return { root, dispose: () => { disposed += 1; } };
    },
  });
  return { score, popup, opens, host, stats: () => ({ built, disposed, clicks }) };
}
const press = (node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

test('a blocked popup docks the score with the blocked message', () => {
  const r = rig({ blocked: true });
  const info = r.score.open();
  assert.equal(info.mode, 'docked');
  assert.equal(info.blocked, true);
  assert.equal(info.text, 'Your browser blocked the window, so the score is docked here.');
  assert.ok(r.host.querySelector('.score-dock .score'), 'a non-modal panel in the page');
  assert.equal(r.host.querySelector('dialog'), null, 'never a dialog');
  assert.equal(r.host.querySelector('.score').dataset.mode, 'docked');
  assert.equal(r.host.querySelector('.score__status').textContent, info.text);
});

test('popping out moves the one node into a same-origin popup with the title and the stylesheets', () => {
  const r = rig();
  const info = r.score.open();
  assert.equal(info.mode, 'popped');
  assert.deepEqual(r.opens[0].slice(0, 2), ['', SCORE_WINDOW_NAME]);
  assert.match(SCORE_WINDOW_NAME, /^twobecomeone-living-score-[a-z0-9]{4,}$/);
  assert.match(r.opens[0][2], /popup,width=1100,height=800/);
  const shell = r.score.node();
  assert.equal(shell.parentNode, r.popup.document.body, 'the node itself, not a copy');
  assert.equal(shell.ownerDocument, r.popup.document);
  assert.equal(r.host.querySelector('.score'), null, 'no longer in the page');
  assert.equal(r.popup.document.title, SCORE_TITLE);
  const hrefs = [...r.popup.document.head.querySelectorAll('link[rel=stylesheet]')].map((l) => l.href);
  assert.ok(hrefs.includes('http://localhost/assets/studio.css'), 'absolute href copied');
  assert.ok(hrefs.some((h) => h.endsWith('/styles/living-score.css')), 'the score stylesheet');
  press(shell.querySelector('button:not([hidden])') && [...shell.querySelectorAll('button')].find((b) => b.textContent === 'inside'));
  assert.equal(r.stats().clicks, 1, 'listeners survive the move');
  assert.equal(r.stats().built, 1);
});

test('Dock and Pop out round-trip the same node and keep its listeners', () => {
  const r = rig();
  r.score.open();
  const shell = r.score.node();
  r.score.dock();
  assert.equal(r.score.mode(), 'docked');
  assert.equal(r.score.node(), shell);
  assert.equal(shell.ownerDocument, document);
  assert.ok(r.host.querySelector('.score-dock').contains(shell));
  assert.equal(r.popup.closeCount, 1, 'the empty popup is closed');
  assert.equal(r.score.info().blocked, false);
  assert.equal(r.score.info().text, 'The Living Score is docked here.');
  const inside = () => [...shell.querySelectorAll('button')].find((b) => b.textContent === 'inside');
  press(inside());
  r.popup.closed = false;
  r.score.popOut();
  assert.equal(r.score.mode(), 'popped');
  assert.equal(r.score.node(), shell);
  assert.equal(shell.ownerDocument, r.popup.document);
  press(inside());
  assert.equal(r.stats().clicks, 2);
  assert.equal(r.stats().built, 1, 'content is built once, never rebuilt by moving');
  // chrome follows the mode
  const label = (t) => [...shell.querySelectorAll('.score__actions button')].find((b) => b.textContent === t);
  assert.equal(label('Dock').hidden, false);
  assert.equal(label('Pop out').hidden, true);
  press(label('Dock'));
  assert.equal(r.score.mode(), 'docked');
  assert.equal(label('Dock').hidden, true);
  assert.equal(label('Pop out').hidden, false);
});

test('opening again focuses the existing popup and never makes two', () => {
  const r = rig();
  r.score.open();
  r.score.open();
  r.score.open();
  assert.equal(r.opens.length, 1);
  assert.ok(r.popup.focusCount >= 3);
  assert.equal(r.stats().built, 1);
  assert.equal(r.popup.document.querySelectorAll('.score').length, 1);
});

test('opening while docked by choice does not pop out; after a blocked try it tries again', () => {
  const r = rig();
  r.score.open();
  r.score.dock();
  r.score.open();
  assert.equal(r.score.mode(), 'docked', 'the musician docked it: Open focuses it');
  assert.equal(r.opens.length, 1);
  const b = rig({ blocked: true });
  b.score.open();
  b.score.open();
  assert.equal(b.opens.length, 2, 'a blocked score retries the window');
  assert.equal(b.host.querySelectorAll('.score').length, 1);
});

test('the musician closing the popup closes the score cleanly (pagehide)', () => {
  const r = rig();
  const seen = [];
  r.score.subscribe((i) => seen.push(i.mode));
  r.score.open();
  r.popup.win.dispatchEvent(new r.popup.win.Event('pagehide'));
  assert.equal(r.score.mode(), 'closed');
  assert.equal(r.score.node(), null);
  assert.equal(r.stats().disposed, 1, 'content released');
  assert.equal(r.host.querySelector('.score-dock'), null);
  assert.equal(seen.at(-1), 'closed');
  assert.equal(r.score.info().text, 'Opens in its own window. If your browser blocks that, it docks here.');
  // and it can be opened afresh
  r.popup.closed = false;
  r.score.open();
  assert.equal(r.score.mode(), 'popped');
  assert.equal(r.stats().built, 2);
});

test('a popup seen as closed by the poll also closes the score', async () => {
  const r = rig({ pollMs: 5 });
  r.score.open();
  r.popup.closed = true; // no pagehide arrived
  await new Promise((res) => setTimeout(res, 40));
  assert.equal(r.score.mode(), 'closed');
  assert.equal(r.stats().disposed, 1);
});

test('dispose closes the popup; leaving the page closes it too; hide() does nothing to it', () => {
  const r = rig();
  r.score.open();
  window.dispatchEvent(new window.Event('pagehide'));
  assert.equal(r.popup.closeCount, 1, 'page unload closes the popup');
  const r2 = rig();
  r2.score.open();
  r2.score.dispose();
  assert.equal(r2.popup.closeCount, 1);
  assert.equal(r2.score.mode(), 'closed');
  assert.equal(r2.stats().disposed, 1);
  r2.score.open();
  assert.equal(r2.score.mode(), 'closed', 'a disposed score does not reopen');
  // Studio navigation hides the Studio pane; the popup is another window and stays.
  const r3 = rig();
  r3.score.open();
  r3.host.hidden = true;
  assert.equal(r3.score.mode(), 'popped');
  assert.equal(r3.popup.closeCount, 0);
});

test('forwarded keys: Space and undo/redo only, never from text fields or focused buttons', () => {
  const got = [];
  const r = rig({ onKey: (ev) => got.push(`${ev.ctrlKey ? 'C' : ''}${ev.shiftKey ? 'S' : ''}${ev.key}`) });
  r.score.open();
  const { popup } = r;
  const body = popup.document.body;
  popup.key({ key: ' ' });
  popup.key({ key: 'z', ctrlKey: true });
  popup.key({ key: 'Z', ctrlKey: true, shiftKey: true });
  popup.key({ key: 'y', ctrlKey: true });
  popup.key({ key: 'z', metaKey: true });
  assert.deepEqual(got, [' ', 'Cz', 'CSZ', 'Cy', 'z']);
  got.length = 0;
  popup.key({ key: 'a' });
  popup.key({ key: 's' });
  popup.key({ key: 'Delete' });
  popup.key({ key: 'c', ctrlKey: true });
  popup.key({ key: 'z', ctrlKey: true, altKey: true });
  assert.deepEqual(got, [], 'no other shortcut crosses over');
  const area = popup.document.createElement('textarea');
  const input = popup.document.createElement('input');
  const select = popup.document.createElement('select');
  const button = popup.document.createElement('button');
  body.append(area, input, select, button);
  for (const t of [area, input, select]) {
    popup.key({ key: ' ' }, t);
    popup.key({ key: 'z', ctrlKey: true }, t);
  }
  popup.key({ key: ' ' }, button);
  assert.deepEqual(got, [], 'text fields and focused controls keep their keys');
  popup.key({ key: 'z', ctrlKey: true }, button);
  assert.deepEqual(got, ['Cz'], 'a button does not own undo');
  assert.equal(forwardedKey({ key: ' ', target: null }), true);
});

test('after Dock the popup keys are no longer forwarded (the main handler owns them)', () => {
  const got = [];
  const r = rig({ onKey: (ev) => got.push(ev.key) });
  r.score.open();
  r.score.dock();
  r.popup.key({ key: ' ' });
  assert.deepEqual(got, []);
});

// ---- columns ---------------------------------------------------------------------------------
const W = (w, start, end, p = 0.9) => ({ w, start, end, p });
function asset(id, setId, title = 'Song') {
  return { ...makeAsset({ id, name: id, durationSec: 60, bufferReference: `/api/stems/${setId}/audio?name=vocals`, nativeBpm: null }),
    source: { stemSetId: setId, role: 'vocals', trackId: 't', title } };
}
function clip(id, assetId, trackIndex, o = {}) {
  return makeClip({ id, trackIndex, assetId, timelineStartBeat: 8, durationBeats: 16, sourceOffsetSec: 10, stretchMode: 'manual', customStretchRatio: 1, ...o });
}
// 120 BPM, 4/4: a source second t lands on beat 8 + (t - 10) * 2; the clip fills bars 3-6.

// A manual animation-frame host (the "host window"): nothing runs until flush().
function fakeHost(o = {}) {
  const queue = [];
  let next = 1;
  const host = {
    devicePixelRatio: o.dpr ?? 2,
    requested: 0,
    getComputedStyle: (el) => window.getComputedStyle(el),
    requestAnimationFrame(fn) { host.requested += 1; const id = next++; queue.push([id, fn]); return id; },
    cancelAnimationFrame(id) { const i = queue.findIndex(([x]) => x === id); if (i >= 0) queue.splice(i, 1); },
    pending: () => queue.length,
    flush(n = 1) { for (let k = 0; k < n; k += 1) { const batch = queue.splice(0); for (const [, fn] of batch) fn(16 * k); } },
  };
  return host;
}
// A recording 2D context: what was filled, with which colour and opacity.
function installCanvas() {
  const proto = window.HTMLCanvasElement.prototype;
  const old = proto.getContext;
  const contexts = new WeakMap();
  proto.getContext = function getContext() {
    if (!contexts.has(this)) {
      const calls = [];
      const g = {
        calls, fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1,
        setTransform() {}, clearRect() { calls.length = 0; }, save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, moveTo() {}, lineTo() {},
        stroke() { calls.push({ op: 'stroke', alpha: g.globalAlpha }); },
        fillRect(x, y, w, hh) { calls.push({ op: 'fill', x, y, w, h: hh, color: g.fillStyle, alpha: g.globalAlpha }); },
      };
      contexts.set(this, g);
    }
    return contexts.get(this);
  };
  return { calls: (canvas) => contexts.get(canvas)?.calls ?? [], restore: () => { proto.getContext = old; } };
}
function columnsRig({ sets = { S1: [W('hello', 10.5, 11), W('maybe', 14, 14.5, 0.3)] }, storage = null, peaks = () => null, extra = {} } = {}) {
  const state = createProject({ masterBpm: 120 });
  const ids = Object.keys(sets);
  ids.forEach((id, i) => { state.assets[`a${i}`] = asset(`a${i}`, id, `Voice ${i + 1}`); state.clips.push(clip(`c${i}`, `a${i}`, i)); });
  const session = { state, apply() { throw new Error('the score must never edit'); } };
  const sessionListeners = new Set();
  const lyricListeners = new Set();
  const host = fakeHost();
  const canvas = installCanvas();
  const cols = mountScoreColumns({
    session, wordsFor: (id) => sets[id] ?? [], peaksFor: peaks,
    subscribeLyrics: (fn) => { lyricListeners.add(fn); return () => lyricListeners.delete(fn); },
    subscribeSession: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
    storage, hostWindow: () => host, ...extra,
  });
  document.body.append(cols.root);
  return { state, session, cols, sets, ids, sessionListeners, lyricListeners, host, canvas };
}
const cellsOf = (root, id) => [...root.querySelectorAll(`.score__cell[data-column="${id}"]`)];
const sep = (root, id, side) => root.querySelector(`.score__handle[data-column="${id}"][data-side="${side}"]`);
const arrow = (el, key) => el.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

test('columns: one shared bar axis, bar numbers in the gutter, empty bars kept, words from vocalMap', () => {
  const r = columnsRig({ sets: { S1: [W('hello', 10.5, 11), W('maybe', 14, 14.5, 0.3)], S2: [W('other', 11, 11.5)] } });
  const gutter = [...r.cols.root.querySelectorAll('.score__bar-no')];
  assert.deepEqual(gutter.map((g) => g.textContent), ['1', '2', '3', '4', '5', '6']);
  const s1 = cellsOf(r.cols.root, 'L0');
  const s2 = cellsOf(r.cols.root, 'L1');
  assert.equal(s1.length, 6);
  assert.equal(s2.length, 6, 'every column has a cell for every bar');
  assert.deepEqual(s1.map((c) => c.dataset.empty), ['true', 'true', 'false', 'true', 'false', 'true']);
  assert.equal(s1[2].textContent, 'hello');
  assert.equal(s1[4].textContent, 'maybe?', 'unsure words are marked in text');
  assert.ok(s1[4].querySelector('.score__word.is-unsure'), 'and in style, like the Lens');
  assert.equal(s2[2].textContent, 'other');
  // same row on the one grid for the same bar, in every column
  for (let bar = 0; bar < 6; bar += 1) {
    assert.equal(s1[bar].style.gridRow, s2[bar].style.gridRow);
    assert.equal(s1[bar].style.gridRow, gutter[bar].style.gridRow);
    assert.notEqual(s1[bar].style.gridColumn, s2[bar].style.gridColumn);
  }
  assert.equal(s1[0].textContent, '', 'silence is a row with no words, still present');
  assert.match(r.cols.root.querySelector('.score__head[data-column="L0"]').textContent, /Vocals/);
  assert.match(r.cols.root.querySelector('.score__head[data-column="L0"]').textContent, /Voice 1/);
  assert.ok(r.cols.root.querySelector('.score__head .role-chip[data-role-token="vocals"] svg'), 'glyph beside the written role');
});

test('columns re-render on session change and on new lyrics; an unchanged model leaves the DOM alone', () => {
  const r = columnsRig();
  const before = r.cols.root.querySelector('.score__grid').firstChild;
  r.sessionListeners.forEach((fn) => fn('transport-noop'));
  assert.equal(r.cols.root.querySelector('.score__grid').firstChild, before, 'same model, no rebuild');
  r.sets.S1.push(W('new', 12, 12.5));
  r.lyricListeners.forEach((fn) => fn('S1'));
  r.host.flush();
  assert.ok(cellsOf(r.cols.root, 'L0')[3].textContent.includes('new'));
  r.state.assets.a9 = asset('a9', 'S9', 'Late');
  r.state.clips.push(clip('c9', 'a9', 3));
  r.sessionListeners.forEach((fn) => fn('project'));
  r.host.flush();
  assert.equal(cellsOf(r.cols.root, 'L3').length, 6, 'a new vocal source gets a column');
});

test('columns: no vocals placed shows a plain message, not an empty grid', () => {
  const r = columnsRig({ sets: {} });
  assert.equal(r.cols.root.querySelector('.score__empty').hidden, false);
  assert.equal(r.cols.root.querySelector('.score__grid').hidden, true);
});

test('both edges resize by keyboard in 16 px steps and aria-valuenow follows', () => {
  const r = columnsRig();
  const start = sep(r.cols.root, 'L0', 'start');
  const end = sep(r.cols.root, 'L0', 'end');
  for (const el of [start, end]) {
    assert.equal(el.getAttribute('role'), 'separator');
    assert.equal(el.getAttribute('aria-orientation'), 'vertical');
    assert.equal(el.getAttribute('aria-valuenow'), String(DEFAULT_WIDTH));
    assert.equal(el.tabIndex, 0);
  }
  arrow(end, 'ArrowRight');
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH + KEY_STEP);
  assert.equal(end.getAttribute('aria-valuenow'), String(DEFAULT_WIDTH + KEY_STEP));
  assert.equal(start.getAttribute('aria-valuenow'), String(DEFAULT_WIDTH + KEY_STEP), 'one width, both handles');
  arrow(end, 'ArrowLeft');
  arrow(end, 'ArrowLeft');
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH - KEY_STEP);
  // the left edge grows when it moves left
  arrow(start, 'ArrowLeft');
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH);
  arrow(start, 'ArrowRight');
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH - KEY_STEP);
  assert.match(r.cols.root.querySelector('.score__grid').style.gridTemplateColumns, new RegExp(`${DEFAULT_WIDTH - KEY_STEP}px`));
  for (let i = 0; i < 40; i += 1) arrow(end, 'ArrowLeft');
  assert.equal(r.cols.widthOf('L0'), MIN_WIDTH, 'clamped');
});

test('both edges resize by pointer drag; the bar rows are untouched', () => {
  const r = columnsRig({ sets: { S1: [W('a', 10.5, 11)], S2: [W('b', 11, 11.5)] } });
  const rowsBefore = cellsOf(r.cols.root, 'L1').map((c) => c.style.gridRow);
  const ptr = (el, type, x) => el.dispatchEvent(new window.MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true }));
  const end = sep(r.cols.root, 'L0', 'end');
  ptr(end, 'pointerdown', 500); ptr(end, 'pointermove', 560); ptr(end, 'pointerup', 560);
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH + 60);
  const start = sep(r.cols.root, 'L0', 'start');
  ptr(start, 'pointerdown', 100); ptr(start, 'pointermove', 70); ptr(start, 'pointerup', 70);
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH + 90, 'dragging the left edge left widens');
  assert.equal(r.cols.widthOf('L1'), DEFAULT_WIDTH, 'other columns stay');
  assert.deepEqual(cellsOf(r.cols.root, 'L1').map((c) => c.style.gridRow), rowsBefore);
});

test('collapse and expand: a narrow strip, words kept in the model, state is view-only', () => {
  const r = columnsRig();
  const toggle = () => r.cols.root.querySelector('.score__head[data-column="L0"] .score__toggle');
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  press(toggle());
  assert.equal(r.cols.isCollapsed('L0'), true);
  assert.equal(r.cols.widthOf('L0'), COLLAPSED_WIDTH);
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.equal(cellsOf(r.cols.root, 'L0').length, 6, 'the bar grid is unchanged');
  assert.equal(cellsOf(r.cols.root, 'L0')[2].textContent, '');
  assert.ok(cellsOf(r.cols.root, 'L0')[2].querySelector('.score__dot'), 'a mark shows where words are');
  press(toggle());
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH);
  assert.equal(cellsOf(r.cols.root, 'L0')[2].textContent, 'hello');
});

test('widths persist in localStorage under the living-score key and never enter ProjectState', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const r = columnsRig({ storage });
  const stateBefore = JSON.stringify(r.state);
  arrow(sep(r.cols.root, 'L0', 'end'), 'ArrowRight');
  assert.equal(JSON.stringify(r.state), stateBefore, 'ProjectState is untouched');
  assert.ok(!stateBefore.includes('living') && !stateBefore.includes('width'));
  assert.equal(STORAGE_KEY.includes('living-score'), true);
  assert.equal(JSON.parse(store.get(STORAGE_KEY)).widths.L0, DEFAULT_WIDTH + KEY_STEP);
  r.cols.root.remove(); r.cols.dispose();
  const again = columnsRig({ storage });
  assert.equal(again.cols.widthOf('L0'), DEFAULT_WIDTH + KEY_STEP, 'restored on the next open');
});

test('dispose stops the re-render subscriptions; frame() asks the host window', () => {
  const r = columnsRig();
  r.cols.dispose();
  assert.equal(r.sessionListeners.size, 0);
  assert.equal(r.lyricListeners.size, 0);
  let asked = 0;
  const fake = mountScoreColumns({
    session: { state: r.state }, wordsFor: () => [], subscribeLyrics: () => () => {},
    hostWindow: () => ({ requestAnimationFrame: (fn) => { asked += 1; return 7; }, cancelAnimationFrame() {} }),
  });
  assert.equal(fake.frame(() => {}), 7);
  assert.equal(asked, 1);
});

// ---- the Arrangement panel wiring --------------------------------------------------------------
const SR = 48000;
const decodeAudio = async () => ({ sampleRate: SR, numberOfChannels: 2, length: 10 * SR, getChannelData: () => new Float32Array(10 * SR) });
async function panelRig() {
  const s = new DawSession({
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }),
    decodeAudio, createContext: () => { throw new Error('no audio in this test'); },
    RealtimeEngine: class {}, renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  const container = document.getElementById('main');
  const api = mountArrangementPanel({
    container, session: s, listTracks: async () => ({ items: [] }), listStems: async () => ({ variants: [] }), producer: mountArrangementProducer,
  });
  await s.importGroup('A', { trackId: 't1', title: 'Song', bpm: 96, section: { startSec: 0, seconds: 30 },
    stems: ['vocals', 'drums', 'bass', 'other'].map((role) => ({ role, url: `/api/stems/a/audio?name=${role}&start=0&duration=30` })) });
  api.render();
  return { api, s, container };
}

test('the Lyric Lens section launches the score; popup Ctrl+Z undoes a main-window edit; Space plays the same Play', async () => {
  const popup = fakePopup();
  window.open = () => popup;
  const { api, s, container } = await panelRig();
  assert.ok(s.livingScore, 'the controller hangs off the session for the Producer mount');
  const launch = [...container.querySelectorAll('.daw__lyric-controls button')].find((b) => b.textContent === 'Open Living Score');
  assert.ok(launch, 'the button is in the Lyric Lens details');
  assert.equal(launch.disabled, false);
  press(launch);
  assert.equal(s.livingScore.mode(), 'popped');
  const status = launch.parentNode.querySelector('[role=status]');
  assert.equal(status.textContent, 'The Living Score is open in its own window.');
  const mute = container.querySelector('button[aria-label="Mute A Drums"]');
  const depth = s.edit.historyDepth.past;
  press(mute);
  assert.equal(s.edit.historyDepth.past, depth + 1);
  assert.equal(s.state.tracks[1].mute, true);
  popup.key({ key: 'z', ctrlKey: true });
  assert.equal(s.state.tracks[1].mute, false, 'Ctrl+Z in the popup undid the main-window edit');
  popup.key({ key: 'z', ctrlKey: true, shiftKey: true });
  assert.equal(s.state.tracks[1].mute, true, 'Ctrl+Shift+Z redoes');
  popup.key({ key: 'z', ctrlKey: true });
  popup.key({ key: 'y', ctrlKey: true });
  assert.equal(s.state.tracks[1].mute, true, 'Ctrl+Y redoes');
  let played = 0; let stopped = 0; let playing = false;
  s.play = async () => { played += 1; playing = true; };
  s.stop = () => { stopped += 1; playing = false; };
  s.isPlaying = () => playing;
  popup.key({ key: ' ' });
  assert.equal(played, 1);
  popup.key({ key: ' ' });
  assert.equal(stopped, 1);
  popup.key({ key: ' ' }, (() => { const t = popup.document.createElement('textarea'); popup.document.body.append(t); return t; })());
  assert.equal(played, 1, 'a text field keeps Space');
  api.dispose();
  assert.equal(popup.closeCount, 1, 'disposing the panel closes the popup');
  assert.equal(s.livingScore, null);
});

test('the panel docks the score with the blocked message when the browser refuses the window', async () => {
  window.open = () => null;
  const { api, s, container } = await panelRig();
  press([...container.querySelectorAll('.daw__lyric-controls button')].find((b) => b.textContent === 'Open Living Score'));
  assert.equal(s.livingScore.mode(), 'docked');
  assert.ok(container.querySelector('.score-dock .score__grid'), 'docked inside the Studio panel, so it hides with it');
  assert.equal(container.querySelector('.daw__score-launch [role=status]').textContent, 'Your browser blocked the window, so the score is docked here.');
  api.dispose();
});

// ---- QA round 2 -------------------------------------------------------------------------------
test('the panel wires the canvas: all lanes drawn, a bar number sets the same cue the ruler sets, no edit', async () => {
  window.open = () => null;
  const { api, s, container } = await panelRig();
  press([...container.querySelectorAll('.daw__lyric-controls button')].find((b) => b.textContent === 'Open Living Score'));
  const heads = container.querySelectorAll('.score-dock .score__head');
  assert.equal(heads.length, 4, 'vocals, drums, bass and other of the one imported bank');
  assert.deepEqual([...heads].map((x) => x.dataset.bank), ['A', 'A', 'A', 'A']);
  const before = JSON.stringify(s.state);
  const revision = s.edit.revision;
  press(container.querySelector('.score-dock .score__bar-no[data-bar="3"]'));
  assert.equal(s.cueBeat, 8, 'bar 3 starts on beat 8: the ruler seeks the same way');
  assert.equal(s.edit.revision, revision, 'a cue is not an edit');
  assert.deepEqual(JSON.parse(JSON.stringify(s.state.clips)), JSON.parse(before).clips, 'the lanes are as they were');
  assert.ok(s.livingScore.content().stats().builds >= 1);
  api.dispose();
});

test('C1: reopening after a popup closed without pagehide leaves no interval or dead-window listener behind', () => {
  const popups = [fakePopup(), fakePopup(), fakePopup()];
  let n = 0;
  window.open = () => popups[n++];
  const created = []; const cleared = [];
  const realSet = window.setInterval; const realClear = window.clearInterval;
  window.setInterval = (fn, ms) => { const id = realSet(fn, ms); created.push(id); return id; };
  window.clearInterval = (id) => { cleared.push(id); return realClear(id); };
  try {
    const host = document.createElement('section');
    document.body.append(host);
    const score = createScoreWindow({ doc: document, win: window, dockParent: host, pollMs: 100000,
      build: () => ({ root: document.createElement('div'), dispose() {} }) });
    score.open();
    popups[0].closed = true; // no pagehide
    score.open();
    popups[1].closed = true;
    score.open();
    assert.equal(score.mode(), 'popped');
    assert.equal(created.length - cleared.length, 1, 'only the live popup has a poll');
    score.close();
    assert.equal(created.length - cleared.length, 0, 'created - cleared is 0 after close');
  } finally {
    for (const id of created) realClear(id);
    window.setInterval = realSet; window.clearInterval = realClear;
    window.open = () => null;
  }
});

test('C1b: a dead popup no longer forwards keys after reopening', () => {
  const popups = [fakePopup(), fakePopup()];
  let n = 0;
  window.open = () => popups[n++];
  const host = document.createElement('section');
  document.body.append(host);
  const got = [];
  const score = createScoreWindow({ doc: document, win: window, dockParent: host, pollMs: 100000, onKey: (ev) => got.push(ev.key),
    build: () => ({ root: document.createElement('div'), dispose() {} }) });
  score.open();
  popups[0].closed = true;
  score.open();
  popups[0].key({ key: ' ' });
  assert.deepEqual(got, [], 'listeners of the dead window were removed');
  popups[1].key({ key: ' ' });
  assert.deepEqual(got, [' ']);
  score.dispose();
});

test('C2: a width dragged but never released is persisted (debounced on move, and on dispose)', async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const r = columnsRig({ storage });
  const ptr = (el, type, x) => el.dispatchEvent(new window.MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true }));
  const end = sep(r.cols.root, 'L0', 'end');
  ptr(end, 'pointerdown', 100); ptr(end, 'pointermove', 180); // no pointerup
  assert.equal(r.cols.widthOf('L0'), DEFAULT_WIDTH + 80);
  await new Promise((res) => setTimeout(res, 250));
  assert.equal(JSON.parse(store.get(STORAGE_KEY)).widths.L0, DEFAULT_WIDTH + 80, 'saved without pointerup');
  ptr(end, 'pointermove', 200);
  r.cols.dispose(); // the window closes mid-drag
  assert.equal(JSON.parse(store.get(STORAGE_KEY)).widths.L0, DEFAULT_WIDTH + 100, 'dispose flushes the dragged width');
});

test('C3: the popup name is per page load, so two Studio tabs never share a window', async () => {
  assert.match(SCORE_WINDOW_NAME, /^twobecomeone-living-score-[a-z0-9]+$/);
  const other = await import('../../src/twobecomeone/studio_static/js/living-score/score-window.js?second-tab');
  assert.notEqual(other.SCORE_WINDOW_NAME, SCORE_WINDOW_NAME);
  const r = rig();
  r.score.open();
  assert.equal(r.opens[0][1], SCORE_WINDOW_NAME);
});

test('W1: an empty bar says "no words", never "silent"', () => {
  const r = columnsRig();
  const labels = cellsOf(r.cols.root, 'L0').map((c) => c.getAttribute('aria-label'));
  assert.match(labels[0], /: no words$/);
  assert.ok(!labels.some((l) => /silent/i.test(l)));
});

test('W2: a score capped at 512 bars says so in the head', () => {
  const r = columnsRig();
  assert.ok(!/Showing the first/.test(r.cols.root.textContent), 'no note when nothing is cut');
  r.state.clips[0].durationBeats = 4 * 900; // 900 bars
  r.sessionListeners.forEach((fn) => fn('project'));
  r.host.flush();
  assert.equal(r.cols.root.querySelectorAll('.score__bar-no').length, 512);
  assert.match(r.cols.root.querySelector('.score__head').textContent, /Showing the first 512 bars/);
});

test('W3: the popup document gets the Studio page language', () => {
  document.documentElement.lang = 'en';
  const r = rig();
  r.score.open();
  assert.equal(r.popup.document.documentElement.lang, 'en');
});

test('W4: a launch button with no controller is disabled and says why', () => {
  const state = { clips: [], assets: {} };
  const ctl = lyricControls({ state }, async () => ({ words: [] }), () => '');
  const btn = [...ctl.root.querySelectorAll('button')].find((b) => b.textContent === 'Open Living Score');
  assert.equal(btn.disabled, true);
  assert.match(btn.parentNode.querySelector('[role=status]').textContent, /not available here/);
});
