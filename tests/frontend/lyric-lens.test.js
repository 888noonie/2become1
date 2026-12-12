// tests/frontend/lyric-lens.test.js — the spirit-level lyric lens: hover bubble,
// hold-and-drag three-bar preview, keyboard, touch grip. Silent and read-only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountLyricLens, lensWindow, wordsInBar, barOf } from '../../src/twobecomeone/studio_static/js/components/lyric-lens.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const PPB = 10;
function rig() {
  const { window } = dom;
  const doc = window.document;
  const host = doc.createElement('section');
  const lanes = doc.createElement('div');
  const clipEl = (id) => {
    const el = doc.createElement('div');
    el.className = 'daw__clip';
    el.tabIndex = 0;
    el.dataset.clipId = id;
    lanes.append(el);
    return el;
  };
  host.append(lanes);
  doc.body.append(host);
  const state = { clips: [
    { id: 'v1', timelineStartBeat: 8, durationBeats: 16 },
    { id: 'd1', timelineStartBeat: 8, durationBeats: 16 },
  ] };
  const words = [
    { w: 'hello', startBeat: 12.5, endBeat: 13.5, p: 0.9 },
    { w: 'dark', startBeat: 16.5, endBeat: 17.5, p: 0.3 },
    { w: 'night', startBeat: 20.5, endBeat: 21.5, p: 0.9 },
  ];
  const announced = [];
  let lyricsChanged = null;
  const before = JSON.stringify(state);
  const lens = mountLyricLens({
    doc, host, lanes, beatAtX: (x) => x / PPB, getState: () => state, getBeatsPerBar: () => 4,
    vocalMap: () => [{ clipId: 'v1', stemSetId: 's1', words }],
    wordsFor: () => [], lyricNote: () => 'Words are loading.',
    subscribeLyrics: (fn) => { lyricsChanged = fn; return () => { lyricsChanged = null; }; },
    onAnnounce: (m) => announced.push(m),
  });
  lens.rebuild();
  const vocal = clipEl('v1');
  const drums = clipEl('d1');
  lens.decorate(vocal, 'v1');
  lens.decorate(drums, 'd1');
  const ptr = (type, target, x, extra = {}) => {
    const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, button: 0, ...extra });
    Object.defineProperty(ev, 'pointerId', { value: 1 });
    Object.defineProperty(ev, 'pointerType', { value: extra.pointerType ?? 'mouse' });
    target.dispatchEvent(ev);
    return ev;
  };
  const key = (target, k, extra = {}) => {
    const ev = new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra });
    target.dispatchEvent(ev);
    return ev;
  };
  return { doc, lanes, lens, vocal, drums, ptr, key, announced, state, unchanged: () => JSON.stringify(state) === before, lyricsChanged: () => lyricsChanged };
}

test('window is three bars centred on the hovered bar', () => {
  assert.deepEqual(lensWindow(3, 4), { startBeat: 8, endBeat: 20 });
  assert.equal(barOf(13, 4), 3);
  assert.deepEqual(wordsInBar([{ w: 'a', startBeat: 12 }, { w: 'b', startBeat: 16 }], 3, 4).map((x) => x.w), ['a']);
});

test('only vocal clips get a grip', () => {
  const r = rig();
  assert.ok(r.vocal.querySelector('[data-lens-grip]'));
  assert.equal(r.drums.querySelector('[data-lens-grip]'), null);
  r.lens.dispose();
});

test('hover shows the bar under the pointer; nothing else is touched', () => {
  const r = rig();
  r.ptr('pointermove', r.vocal, 130);
  assert.equal(r.lens.element.hidden, false);
  assert.equal(r.lens.element.dataset.mode, 'hover');
  assert.match(r.lens.element.textContent, /Bar 4/);
  assert.match(r.lens.element.textContent, /hello/);
  r.ptr('pointermove', r.drums, 130);
  assert.equal(r.unchanged(), true);
  r.lens.dispose();
});

test('hold and drag previews three bars, follows the pointer, release closes', () => {
  const r = rig();
  let sawDown = false;
  r.lanes.addEventListener('pointerdown', () => { sawDown = true; });
  const grip = r.vocal.querySelector('[data-lens-grip]');
  const down = r.ptr('pointerdown', grip, 130);
  assert.equal(sawDown, false, 'the panel never sees the press, so no clip drag starts');
  assert.equal(down.defaultPrevented, true);
  assert.equal(r.lens.element.dataset.mode, 'hold');
  assert.equal(r.lens.element.querySelectorAll('.lyric-lens__bar').length, 3);
  assert.equal(r.lens.element.querySelector('.is-current').dataset.bar, '4');
  r.ptr('pointermove', r.doc.body, 170);
  assert.equal(r.lens.element.querySelector('.is-current').dataset.bar, '5');
  assert.ok(r.lens.element.querySelector('.is-unsure'), 'a low-confidence word is marked');
  assert.match(r.lens.element.textContent, /dark\?/);
  r.ptr('pointermove', r.doc.body, 5000); // clamped inside the clip
  assert.equal(r.lens.element.querySelector('.is-current').dataset.bar, '6');
  r.ptr('pointerup', r.doc.body, 170);
  assert.equal(r.lens.element.hidden, true);
  assert.equal(r.lens.current, null);
  assert.equal(r.unchanged(), true);
  r.lens.dispose();
});

test('touch: the grip works and hover does not', () => {
  const r = rig();
  r.ptr('pointermove', r.vocal, 130, { pointerType: 'touch' });
  assert.equal(r.lens.element.hidden, true);
  r.ptr('pointerdown', r.vocal.querySelector('[data-lens-grip]'), 130, { pointerType: 'touch' });
  assert.equal(r.lens.element.hidden, false);
  r.ptr('pointercancel', r.doc.body, 130, { pointerType: 'touch' });
  assert.equal(r.lens.element.hidden, true);
  r.lens.dispose();
});

test('keyboard: Alt+L opens, arrows move the lens not the clip, Escape closes', () => {
  const r = rig();
  let reachedPanel = 0;
  r.doc.addEventListener('keydown', () => { reachedPanel += 1; });
  r.key(r.drums, 'l', { altKey: true });
  assert.equal(r.lens.element.hidden, true);
  assert.match(r.announced.at(-1), /no vocal words/);
  r.key(r.vocal, 'l', { altKey: true });
  assert.equal(r.lens.current.bar, 2);
  r.key(r.vocal, 'ArrowRight');
  r.key(r.vocal, 'ArrowRight');
  assert.equal(r.lens.current.bar, 4);
  assert.match(r.announced.at(-1), /bar 5: dark\?/);
  r.key(r.vocal, 'End');
  assert.equal(r.lens.current.bar, 5);
  r.key(r.vocal, 'ArrowRight');
  assert.equal(r.lens.current.bar, 5);
  r.key(r.vocal, 'Escape');
  assert.equal(r.lens.element.hidden, true);
  assert.equal(reachedPanel, 0, 'no key reached the panel: no nudge, loop or stop');
  r.key(r.vocal, 'ArrowRight');
  assert.equal(reachedPanel, 1, 'closed lens leaves the arrows to the panel');
  assert.equal(r.unchanged(), true);
  r.lens.dispose();
});

test('a late transcript redraws the open lens, and a note shows when no words', () => {
  const r = rig();
  r.ptr('pointermove', r.vocal, 90); // bar 3 has no words
  assert.match(r.lens.element.textContent, /Words are loading\./);
  assert.equal(typeof r.lyricsChanged(), 'function');
  r.lyricsChanged()();
  assert.equal(r.lens.element.hidden, false);
  r.lens.dispose();
  assert.equal(r.lyricsChanged(), null, 'unsubscribed on dispose');
});
