// The Living Score canvas (ticket 2D): a silhouette per lane on one shared bar axis, drawn FROM
// buildScore. Read-only: nothing here edits the project; a bar number only moves the play cue.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountScoreColumns, FOLLOW_PAUSE_MS, OVERSCAN_ROWS } from '../../src/twobecomeone/studio_static/js/living-score/score-columns.js';
import { levelHeight, densityAlpha, MUTED_ALPHA, GHOST_ALPHA, ROW_H, CANVAS_H } from '../../src/twobecomeone/studio_static/js/living-score/score-draw.js';
import { buildScore as realBuildScore, NO_CELL } from '../../src/twobecomeone/studio_static/js/arrangement/score-matrix.js';
import { createProject, makeAsset, makeClip } from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const ROLES = ['vocals', 'drums', 'bass', 'other'];
const DRUMS = '#e5984b'; // the --color-role-drums fallback the canvas uses when no stylesheet is loaded

function fakeHost({ dpr = 2 } = {}) {
  const queue = [];
  let next = 1;
  const host = {
    devicePixelRatio: dpr,
    requested: 0,
    getComputedStyle: (el) => window.getComputedStyle(el),
    requestAnimationFrame(fn) { host.requested += 1; const id = next++; queue.push([id, fn]); return id; },
    cancelAnimationFrame(id) { const i = queue.findIndex(([x]) => x === id); if (i >= 0) queue.splice(i, 1); },
    pending: () => queue.length,
    flush(n = 1) { for (let k = 0; k < n; k += 1) { const batch = queue.splice(0); for (const [, fn] of batch) fn(16 * k); } },
  };
  return host;
}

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
        fillRect(x, y, w, h) { calls.push({ op: 'fill', x, y, w, h, color: g.fillStyle, alpha: g.globalAlpha }); },
      };
      contexts.set(this, g);
    }
    return contexts.get(this);
  };
  return { calls: (canvas) => contexts.get(canvas)?.calls ?? [], restore: () => { proto.getContext = old; } };
}

// 8 lanes, both banks. Source second t lands on beat 8 + (t - 10) * 2 (120 BPM, 4/4): bars 3-6.
function peaksOf(amp, seconds = 60) {
  const n = seconds * 10;
  return { bucketFrames: 4800, sampleRate: 48000, min: new Float32Array(n).fill(-amp), max: new Float32Array(n).fill(amp) };
}
const AMP = { vocals: 0.25, drums: 0.9, bass: 0.5, other: 0.1 };
function project({ bars = 4, lanes = 8, durationSec = 60 } = {}) {
  const state = createProject({ masterBpm: 120 });
  for (let i = 0; i < lanes; i += 1) {
    const role = ROLES[i % 4];
    const ref = `/api/stems/S${i}/audio?name=${role}`;
    state.assets[`a${i}`] = {
      ...makeAsset({ id: `a${i}`, name: role, durationSec, bufferReference: ref, nativeBpm: null }),
      source: { stemSetId: `S${i}`, role, trackId: `t${i < 4 ? 1 : 2}`, title: i < 4 ? 'Song One' : 'Song Two' },
    };
    state.clips.push(makeClip({ id: `c${i}`, trackIndex: i, assetId: `a${i}`, timelineStartBeat: 8, durationBeats: bars * 4, sourceOffsetSec: 10, stretchMode: 'manual', customStretchRatio: 1 }));
  }
  return state;
}
const refAmp = (ref) => {
  const m = /S(\d+)\/audio\?name=(\w+)/.exec(ref);
  if (!m) return null;
  return Number(m[1]) === 7 ? null : peaksOf(AMP[m[2]]); // lane 7 (B other) never loaded
};

function rig({ state = project(), words = {}, extra = {}, storage = null } = {}) {
  const host = fakeHost();
  const canvas = installCanvas();
  const calls = [];
  const buildScore = (st, opts) => { const m = realBuildScore(st, opts); calls.push({ opts, matrix: m }); return m; };
  const sessionListeners = new Set();
  const lyricListeners = new Set();
  let applied = 0;
  let beat = 0;
  let playing = false;
  let nowMs = 1000;
  const cues = [];
  const session = { state, apply() { applied += 1; throw new Error('the score must never edit'); } };
  const cols = mountScoreColumns({
    session, wordsFor: (id) => words[id] ?? [], peaksFor: refAmp, buildScore, storage, hostWindow: () => host,
    subscribeLyrics: (fn) => { lyricListeners.add(fn); return () => lyricListeners.delete(fn); },
    subscribeSession: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
    playheadBeat: () => beat, isPlaying: () => playing, setCue: (b) => cues.push(b), now: () => nowMs, ...extra,
  });
  document.body.append(cols.root);
  return {
    state, cols, host, canvas, calls, cues, sessionListeners, lyricListeners,
    applied: () => applied,
    setBeat: (b) => { beat = b; },
    setPlaying: (p) => { playing = p; },
    tick: (ms) => { nowMs += ms; },
    transport: () => sessionListeners.forEach((fn) => fn('transport')),
    root: cols.root,
    head: (id) => cols.root.querySelector(`.score__head[data-column="${id}"]`),
    canvasOf: (id, bar) => cols.root.querySelector(`canvas[data-column="${id}"][data-bar="${bar}"]`),
    fills: (id, bar) => canvas.calls(cols.root.querySelector(`canvas[data-column="${id}"][data-bar="${bar}"]`)).filter((c) => c.op === 'fill'),
    done: () => { cols.dispose(); canvas.restore(); },
  };
}
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
const buttonByText = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text);

test('a column for every lane that has clips, in lane order, with bank, glyph, written role and role colour', () => {
  const r = rig();
  const heads = [...r.root.querySelectorAll('.score__head')];
  assert.equal(heads.length, 8, 'all 8 lanes, both banks, not only vocals');
  assert.deepEqual(heads.map((h) => h.dataset.column), ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7']);
  assert.deepEqual(heads.map((h) => h.dataset.bank), ['A', 'A', 'A', 'A', 'B', 'B', 'B', 'B']);
  assert.deepEqual(heads.map((h) => h.dataset.role), ['vocals', 'drums', 'bass', 'other', 'vocals', 'drums', 'bass', 'other']);
  for (const h of heads) {
    assert.ok(h.querySelector('.role-chip svg'), 'a glyph');
    assert.equal(h.querySelector('.role-chip').textContent.length > 0, true, 'and the written role');
    assert.match(h.querySelector('.score__bank').textContent, /^[AB]$/);
  }
  assert.equal(r.head('L1').querySelector('.role-chip').dataset.roleToken, 'drums');
  // an empty lane gets no column
  const only = rig({ state: project({ lanes: 3 }) });
  assert.equal(only.root.querySelectorAll('.score__head').length, 3);
  only.done(); r.done();
});

test('the silhouette cells are the ones buildScore returned: height from the level digit, opacity from the density digit', () => {
  const r = rig();
  const first = r.calls[0];
  assert.equal(first.opts.mode, 'arrangement');
  assert.equal(first.opts.resolution, 'quarter', 'quarter-beat cells');
  assert.equal(first.opts.onsets, true);
  assert.equal(typeof first.opts.peaksFor, 'function', 'the Studio peak lookup is passed through');
  const lane = first.matrix.lanes.find((l) => l.index === 1); // A drums
  const bar = 3; // bar 3 holds the clip: cells 32..47
  const fills = r.fills('L1', bar);
  const expected = [];
  for (let q = 0; q < 16; q += 1) {
    const c = (bar - 1) * 16 + q;
    if (lane.cells.level[c] === NO_CELL) continue;
    expected.push({ h: levelHeight(lane.cells.level[c], CANVAS_H), a: densityAlpha(lane.cells.density[c]) });
  }
  assert.ok(expected.length > 0, 'the fixture has peaks here');
  assert.equal(fills.length, expected.length);
  fills.forEach((f, i) => {
    assert.ok(Math.abs(f.h - expected[i].h) < 1e-9, `cell ${i} height`);
    assert.ok(Math.abs(f.alpha - expected[i].a) < 1e-9, `cell ${i} opacity`);
  });
  assert.equal(r.fills('L1', 1).length, 0, "'.' cells (no clip) draw nothing");
  r.done();
});

test('canvas pixels use the HOST window devicePixelRatio, and a host change redraws', () => {
  const r = rig();
  const cv = r.canvasOf('L1', 3);
  assert.equal(cv.width, Math.round((r.cols.widthOf('L1') - 1) * 2));
  assert.equal(cv.height, CANVAS_H * 2);
  const other = fakeHost({ dpr: 3 });
  // The score moves to a window with another ratio (Pop out / Dock): hostChanged redraws at that ratio.
  let host = r.host;
  const moved = rig({ extra: { hostWindow: () => host } });
  assert.equal(moved.canvasOf('L1', 3).height, CANVAS_H * 2);
  host = other;
  moved.cols.hostChanged();
  assert.equal(moved.canvasOf('L1', 3).height, CANVAS_H * 3);
  assert.equal(moved.canvasOf('L1', 3).width, Math.round((moved.cols.widthOf('L1') - 1) * 3));
  moved.done(); r.done();
});

test('a lane whose peaks never loaded is hatched with a text note, not drawn as silence', () => {
  const r = rig();
  assert.equal(r.fills('L7', 3).length, 0, 'nothing is drawn as a level');
  const calls = r.canvas.calls(r.canvasOf('L7', 3));
  assert.ok(calls.some((c) => c.op === 'stroke'), 'a hatch is drawn');
  assert.match(r.head('L7').textContent, /Not loaded/);
  assert.match(r.root.querySelector('.score__cell[data-column="L7"][data-bar="3"]').getAttribute('aria-label'), /not loaded/);
  // bars with no clip are neither hatched nor drawn
  assert.equal(r.canvas.calls(r.canvasOf('L7', 1)).length, 0);
  r.done();
});

test('a muted lane is drawn dimmed and labelled muted; the real project is never touched', () => {
  const state = project();
  state.tracks[1].mute = true;
  const r = rig({ state });
  assert.match(r.head('L1').textContent, /muted/);
  assert.ok(r.head('L1').classList.contains('is-muted'));
  const fills = r.fills('L1', 3);
  assert.ok(fills.length > 0, 'what is written there is still drawn');
  for (const f of fills) assert.ok(f.alpha <= MUTED_ALPHA + 1e-9, 'dimmed');
  assert.ok(r.fills('L2', 3).every((f) => f.alpha > MUTED_ALPHA), 'a heard lane is not dimmed');
  assert.equal(state.tracks[1].mute, true, 'ProjectState untouched');
  assert.equal(r.calls.length, 2, 'a second buildScore reads the unmuted view of the same project');
  assert.equal(r.calls[1].opts.lanes.join(), '1');
  r.done();
});

test('a lane silenced by another lane solo says so', () => {
  const state = project();
  state.tracks[2].solo = true;
  const r = rig({ state });
  assert.match(r.head('L1').textContent, /not heard \(another lane is soloed\)/);
  assert.doesNotMatch(r.head('L2').textContent, /not heard/);
  r.done();
});

test('view modes: Combined by default; Words hides silhouettes; Waves hides words', () => {
  const words = { S0: [{ w: 'hello', start: 10.5, end: 11, p: 0.9 }] };
  const r = rig({ words });
  const pressed = (label) => buttonByText(r.root, label).getAttribute('aria-pressed');
  assert.equal(pressed('Combined'), 'true');
  assert.ok(r.root.querySelectorAll('canvas').length > 0);
  assert.ok(r.root.querySelectorAll('.score__word').length > 0, 'words over the silhouette');
  click(buttonByText(r.root, 'Words'));
  assert.equal(pressed('Words'), 'true');
  assert.equal(r.root.querySelectorAll('canvas').length, 0, 'Words shows no silhouettes');
  assert.ok(r.root.querySelectorAll('.score__word').length > 0);
  click(buttonByText(r.root, 'Waves'));
  assert.equal(pressed('Waves'), 'true');
  assert.ok(r.root.querySelectorAll('canvas').length > 0);
  assert.equal(r.root.querySelectorAll('.score__word').length, 0, 'Waves shows no words');
  click(buttonByText(r.root, 'Combined'));
  assert.ok(r.root.querySelectorAll('canvas').length > 0 && r.root.querySelectorAll('.score__word').length > 0);
  assert.equal(r.calls.length, 1, 'switching the view does not re-read the score');
  r.done();
});

test('ghost toggles: one per lane, none selected, aria-pressed; a ghost draws behind every other column', () => {
  const r = rig();
  const ghosts = [...r.root.querySelectorAll('.score__ghost')];
  assert.equal(ghosts.length, 8);
  assert.ok(ghosts.every((g) => g.getAttribute('aria-pressed') === 'false'), 'default none');
  assert.ok(ghosts.every((g) => g.tagName === 'BUTTON'), 'keyboard reachable');
  assert.ok(!r.fills('L0', 3).some((f) => f.color === DRUMS), 'no ghost yet');
  const drums = r.root.querySelector('.score__ghost[data-column="L1"]');
  click(drums);
  assert.equal(r.root.querySelector('.score__ghost[data-column="L1"]').getAttribute('aria-pressed'), 'true');
  const vocal = r.fills('L0', 3);
  const ghostFills = vocal.filter((f) => f.color === DRUMS);
  assert.ok(ghostFills.length > 0, 'the drums sit on the vocal column');
  for (const f of ghostFills) assert.ok(f.alpha <= GHOST_ALPHA + 1e-9, 'subtle');
  const lastGhost = vocal.map((f) => f.color).lastIndexOf(DRUMS);
  const firstOwn = vocal.findIndex((f) => f.color !== DRUMS);
  assert.ok(lastGhost < firstOwn, 'ghosts are drawn BEFORE (behind) the column\'s own silhouette');
  assert.ok(!r.fills('L1', 3).some((f) => f.color !== DRUMS), 'a lane is not its own ghost');
  assert.deepEqual(r.cols.prefs().ghosts, ['L1']);
  click(r.root.querySelector('.score__ghost[data-column="L1"]'));
  assert.ok(!r.fills('L0', 3).some((f) => f.color === DRUMS), 'toggled off again');
  assert.equal(r.calls.length, 1, 'ghosts are drawn from the same reading');
  r.done();
});

test('Source and Arrangement: the switch asks buildScore for the right mode and labels what is shown', () => {
  const r = rig();
  assert.equal(buttonByText(r.root, 'Arrangement').getAttribute('aria-pressed'), 'true');
  assert.match(r.root.querySelector('.score__basis').textContent, /arrangement timeline/);
  assert.match(r.root.querySelector('.score__basis').textContent, /estimated from peaks and project state/);
  const before = r.calls.length;
  click(buttonByText(r.root, 'Source'));
  const added = r.calls.slice(before);
  assert.equal(added.length, 8, 'one per-lane source read');
  assert.ok(added.every((c) => c.opts.mode === 'source' && c.opts.resolution === 'quarter'));
  assert.equal(added[1].opts.source.bufferReference, '/api/stems/S1/audio?name=drums', 'the Studio peak key');
  assert.equal(added[1].opts.source.durationSec, 60);
  assert.match(r.root.querySelector('.score__basis').textContent, /own file from its start/);
  assert.match(r.root.querySelector('.score__basis').textContent, /estimated from peaks and project state/);
  assert.equal(r.root.querySelector('.score__corner').textContent, 'Source 4 s', 'no measured tempo: seconds rows');
  assert.equal(r.root.querySelector('.score__grid').dataset.basis, 'source');
  assert.ok([...r.root.querySelectorAll('.score__ghost')].every((g) => g.disabled), 'ghosts compare lanes on the project timeline');
  assert.ok([...r.root.querySelectorAll('.score__bar-no')].every((b) => b.disabled), 'no cue from a source row');
  // the source silhouette is drawn from the file's own start: bar 1 has cells, unlike the arrangement
  assert.ok(r.fills('L1', 1).length > 0);
  click(buttonByText(r.root, 'Arrangement'));
  assert.equal(r.calls.at(-1).opts.mode, 'arrangement');
  r.done();
});

test('playhead: the current bar row is highlighted and a thin line sits at the position within it', () => {
  const r = rig();
  r.setBeat(9); // bar 3, one beat in
  r.transport();
  const gutter = r.root.querySelector('.score__bar-no[data-bar="3"]');
  assert.ok(gutter.classList.contains('is-playing-row'));
  assert.equal(r.root.querySelectorAll('.is-playing-row.score__bar-no').length, 1);
  assert.equal(r.root.querySelectorAll('.score__cell.is-playing-row[data-bar="3"]').length, 8, 'every column highlights that row');
  const lines = [...r.root.querySelectorAll('.score__playline')];
  assert.equal(lines.length, 8);
  assert.ok(lines.every((l) => parseFloat(l.style.left) === 25));
  r.setBeat(13.5); // bar 4, 1.5 beats in
  r.transport();
  assert.ok(!gutter.classList.contains('is-playing-row'));
  assert.ok(r.root.querySelector('.score__bar-no[data-bar="4"]').classList.contains('is-playing-row'));
  assert.ok([...r.root.querySelectorAll('.score__playline')].every((l) => parseFloat(l.style.left) === 37.5));
  r.done();
});

test('the animation loop runs on the host window only while playing, and stops when stopped or closed', () => {
  const r = rig();
  const before = r.host.requested;
  r.transport(); // stopped: one paint, no loop
  assert.equal(r.host.pending(), 0);
  assert.equal(r.host.requested, before);
  r.setPlaying(true);
  r.transport();
  assert.equal(r.host.pending(), 1, 'one loop');
  r.transport(); // a second transport event does not start a second loop
  assert.equal(r.host.pending(), 1);
  r.host.flush(3);
  assert.equal(r.host.pending(), 1, 'it keeps going while playing');
  r.setPlaying(false);
  r.host.flush();
  assert.equal(r.host.pending(), 0, 'stopped: the loop ends by itself');
  r.setPlaying(true);
  r.transport();
  assert.equal(r.host.pending(), 1);
  r.cols.dispose();
  assert.equal(r.host.pending(), 0, 'closed: the loop is cancelled');
  r.canvas.restore();
});

test('auto-scroll follows the playhead only while playing and not for 3 s after the musician scrolls', () => {
  const state = project({ bars: 90, durationSec: 200 });
  const r = rig({ state });
  const body = r.cols.body;
  Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true });
  r.setPlaying(true);
  r.setBeat(4 * 40); // bar 41
  r.transport();
  r.host.flush();
  const followed = body.scrollTop;
  assert.ok(followed > 0, 'scrolled to the playing bar');
  assert.ok(followed <= 40 * ROW_H + 40, 'near the playing row');
  // the musician scrolls: following pauses
  body.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true }));
  body.scrollTop = 0;
  r.setBeat(4 * 70);
  r.host.flush();
  assert.equal(body.scrollTop, 0, 'not within 3 s of the musician scrolling');
  r.tick(FOLLOW_PAUSE_MS + 10);
  r.host.flush();
  assert.ok(body.scrollTop > 60 * ROW_H, 'following resumes after 3 s');
  // stopped: no following
  body.scrollTop = 0;
  r.setPlaying(false);
  r.tick(FOLLOW_PAUSE_MS + 10);
  r.transport();
  r.host.flush();
  assert.equal(body.scrollTop, 0);
  r.done();
});

test('clicking a bar number sets the play cue only: no edit, ProjectState unchanged', () => {
  const r = rig();
  const before = JSON.stringify(r.state);
  click(r.root.querySelector('.score__bar-no[data-bar="5"]'));
  assert.deepEqual(r.cues, [16], 'bar 5 starts on beat 16');
  assert.equal(r.applied(), 0, 'session.apply is never called');
  assert.equal(JSON.stringify(r.state), before);
  r.done();
});

test('rebuilds are debounced to one per frame, and never on scroll or while a column edge is dragged', () => {
  const r = rig();
  const base = r.calls.length;
  for (let i = 0; i < 25; i += 1) { r.sessionListeners.forEach((fn) => fn('project')); r.lyricListeners.forEach((fn) => fn('S0')); }
  assert.equal(r.calls.length, base, 'nothing built yet');
  assert.equal(r.host.pending(), 1, 'one frame is queued for all of them');
  r.host.flush();
  assert.equal(r.calls.length, base + 1, 'many changes in one frame is one build');
  // scrolling and pointer moves never rebuild
  for (let i = 0; i < 5; i += 1) r.cols.body.dispatchEvent(new window.Event('scroll'));
  r.host.flush();
  assert.equal(r.calls.length, base + 1);
  // a resize drag: a change during the drag waits for its end
  const edge = r.root.querySelector('.score__handle--end[data-column="L1"]');
  const ptr = (type, x) => edge.dispatchEvent(new window.MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true }));
  ptr('pointerdown', 100);
  r.sessionListeners.forEach((fn) => fn('project'));
  r.host.flush();
  ptr('pointermove', 140);
  r.host.flush();
  assert.equal(r.calls.length, base + 1, 'no rebuild during the drag');
  ptr('pointerup', 140);
  assert.equal(r.calls.length, base + 2, 'one rebuild when the drag ends');
  r.done();
});

test('a transport event never rebuilds the score', () => {
  const r = rig();
  const base = r.calls.length;
  r.transport(); r.transport();
  r.host.flush();
  assert.equal(r.calls.length, base);
  r.done();
});

test('only rows in or near the viewport have a canvas (a 90-bar, 8-lane score)', () => {
  const state = project({ bars: 90, durationSec: 200 });
  const r = rig({ state });
  const body = r.cols.body;
  Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true });
  r.cols.hostChanged();
  const rows = r.cols.canvasRows();
  assert.ok(rows.length > 0 && rows.length < 8 * 20, `drawn: ${rows.length}`);
  assert.ok(Math.max(...rows) < Math.ceil(400 / ROW_H) + OVERSCAN_ROWS + 2, 'only the top rows');
  body.scrollTop = 60 * ROW_H;
  body.dispatchEvent(new window.Event('scroll'));
  r.host.flush();
  const later = r.cols.canvasRows();
  assert.ok(Math.min(...later) >= 55 && Math.max(...later) <= 70, `scrolled rows: ${Math.min(...later)}..${Math.max(...later)}`);
  assert.equal(r.root.querySelectorAll('canvas').length, later.length);
  r.done();
});

test('per-column resize and collapse still work and redraw at the new width', () => {
  const r = rig();
  const end = r.root.querySelector('.score__handle--end[data-column="L1"]');
  const before = r.canvasOf('L1', 3).width;
  end.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.equal(r.canvasOf('L1', 3).width, before + 32, 'the canvas follows the new width (16 css px at 2x)');
  click(r.head('L1').querySelector('.score__toggle'));
  assert.equal(r.root.querySelectorAll('canvas[data-column="L1"]').length, 0, 'a collapsed column has no canvases');
  click(r.head('L1').querySelector('.score__toggle'));
  assert.ok(r.canvasOf('L1', 3));
  r.done();
});

// ---- audit follow-ups (Junior 3) --------------------------------------------------------------

test('F1: the hatch of a peakless lane follows a clip move and trim', () => {
  const state = project();
  const r = rig({ state });
  assert.ok(r.canvas.calls(r.canvasOf('L7', 3)).some((c) => c.op === 'stroke'), 'hatched in bar 3 first');
  const clip7 = state.clips.find((c) => c.id === 'c7');
  clip7.timelineStartBeat = 0; clip7.durationBeats = 4; // now only bar 1
  r.sessionListeners.forEach((fn) => fn('project'));
  r.host.flush();
  assert.ok(r.canvas.calls(r.canvasOf('L7', 1)).some((c) => c.op === 'stroke'), 'hatched where the clip is now');
  assert.ok(!r.canvas.calls(r.canvasOf('L7', 3)).some((c) => c.op === 'stroke'), 'and no longer where it was');
  r.done();
});

test('F2: decoded peaks that arrive after mount are picked up on the next transport event', () => {
  let loaded = false;
  const r = rig({ extra: { peaksFor: (ref) => (loaded && /S7\//.test(ref) ? peaksOf(0.5) : refAmp(ref)) } });
  assert.equal(r.fills('L7', 3).length, 0, 'not loaded yet');
  const builds = r.calls.length;
  r.transport(); r.host.flush();
  assert.equal(r.calls.length, builds, 'nothing changed, so no re-read');
  loaded = true;
  r.transport(); r.host.flush();
  assert.equal(r.calls.length, builds + 1, 'one re-read');
  assert.ok(r.fills('L7', 3).length > 0, 'the lane is drawn');
  assert.doesNotMatch(r.head('L7').textContent, /Not loaded/);
  r.transport(); r.host.flush();
  assert.equal(r.calls.length, builds + 1, 'and it stops asking once loaded');
  r.done();
});

test('F3: keyboard focus survives the toolbar\'s own actions', () => {
  const r = rig();
  const focused = () => document.activeElement;
  const press = (sel) => { r.root.querySelector(sel).focus(); click(r.root.querySelector(sel)); };
  press('.score__seg-btn[data-value="words"]');
  assert.ok(focused().matches('.score__seg-btn[data-value="words"]'), 'view button');
  press('.score__seg-btn[data-value="combined"]');
  assert.ok(focused().matches('.score__seg-btn[data-value="combined"]'));
  press('.score__ghost[data-column="L1"]');
  assert.ok(focused().matches('.score__ghost[data-column="L1"]'), 'ghost toggle');
  press('.score__head[data-column="L2"] .score__toggle');
  assert.ok(focused().matches('.score__head[data-column="L2"] .score__toggle'), 'collapse toggle');
  press('.score__head[data-column="L2"] .score__toggle');
  assert.ok(focused().matches('.score__head[data-column="L2"] .score__toggle'), 'expand toggle');
  press('.score__seg-btn[data-value="source"]');
  assert.ok(focused().matches('.score__seg-btn[data-value="source"]'), 'timeline button');
  r.done();
});

test('F4: a frame that merges a scroll with a no-op refresh still draws the rows that scrolled in', () => {
  const r = rig({ state: project({ bars: 90, durationSec: 200 }) });
  const body = r.cols.body;
  Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true });
  r.cols.hostChanged();
  body.scrollTop = 60 * ROW_H;
  body.dispatchEvent(new window.Event('scroll'));
  r.sessionListeners.forEach((fn) => fn('saved')); // same model: a no-op refresh in the same frame
  r.host.flush();
  assert.ok(Math.min(...r.cols.canvasRows()) >= 55, `rows ${Math.min(...r.cols.canvasRows())}..`);
  r.done();
});

test('F5: an abandoned column-edge drag can never freeze rebuilds', () => {
  const r = rig();
  const ptr = (el, type, x) => el.dispatchEvent(new window.MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true }));
  const change = () => { r.sessionListeners.forEach((fn) => fn('project')); r.host.flush(); };
  const edge = () => r.root.querySelector('.score__handle--end[data-column="L1"]');
  let n = r.calls.length;
  ptr(edge(), 'pointerdown', 100);
  edge().dispatchEvent(new window.Event('lostpointercapture'));
  change();
  assert.equal(r.calls.length, n + 1, 'lostpointercapture ends the drag');
  n = r.calls.length;
  ptr(edge(), 'pointerdown', 100);
  r.cols.hostChanged();
  change();
  assert.equal(r.calls.length, n + 1, 'moving to another window ends the drag');
  n = r.calls.length;
  ptr(edge(), 'pointerdown', 100);
  click(r.head('L2').querySelector('.score__toggle')); // the handle is rebuilt mid-drag
  change();
  assert.ok(r.calls.length > n, 'a rebuild during a drag never leaves it stuck');
  r.done();
});

test('F6: a source view with no measured tempo names its 4 s rows, not "Source bar"', () => {
  const r = rig();
  click(buttonByText(r.root, 'Source'));
  assert.match(r.root.querySelector('.score__corner').textContent, /4 s/);
  assert.doesNotMatch(r.root.querySelector('.score__corner').textContent, /bar/i);
  assert.match(r.root.querySelector('.score__bar-no[data-bar="2"]').getAttribute('aria-label'), /4.*8 s|row 2/i);
  assert.doesNotMatch(r.root.querySelector('.score__bar-no[data-bar="2"]').getAttribute('aria-label'), /Source bar/);
  r.done();
  const state = project();
  for (const a of Object.values(state.assets)) a.nativeBpm = 120;
  const t = rig({ state });
  click(buttonByText(t.root, 'Source'));
  assert.equal(t.root.querySelector('.score__corner').textContent, 'Source bar', 'a measured tempo has real bars');
  t.done();
});

test('F7: the canvas is exactly the cell\'s padding box, so level 9 draws its true height', () => {
  const r = rig({ extra: { peaksFor: (ref) => (/S1\//.test(ref) ? peaksOf(1) : refAmp(ref)) } });
  const cv = r.canvasOf('L1', 3);
  assert.equal(CANVAS_H, ROW_H - 1, 'the row has a 1 px border');
  assert.equal(cv.height, CANVAS_H * 2);
  const fills = r.fills('L1', 3);
  assert.ok(fills.every((f) => f.y >= 0 && f.y + f.h <= CANVAS_H + 1e-9));
  assert.ok(fills.some((f) => Math.abs(f.h - levelHeight(9, CANVAS_H)) < 1e-9), 'a level-9 cell');
  assert.ok(fills.every((f) => Math.abs((f.y + f.h / 2) - CANVAS_H / 2) < 1e-9), 'centred in the padding box');
  r.done();
});

test('F8: the height and opacity laws are pinned to their real values; timings are measured', () => {
  assert.equal(levelHeight(9, 72), 64);
  assert.equal(levelHeight(0, 72), 1.5);
  assert.ok(Math.abs(levelHeight(1, 72) - 64 / 9) < 1e-9);
  assert.equal(densityAlpha(0), 0.2);
  assert.equal(densityAlpha(9), 1);
  let t = 0;
  const r = rig({ extra: { now: () => { t += 5; return t; } } });
  const st = r.cols.stats();
  assert.ok(st.lastBuildMs > 0 && st.lastBuildMs % 5 === 0, `build timed by the injected clock: ${st.lastBuildMs}`);
  assert.ok(st.lastDrawMs > 0 && st.lastDrawMs % 5 === 0, `draw timed: ${st.lastDrawMs}`);
  r.done();
});
