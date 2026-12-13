// js/living-score/score-columns.js — synchronized word columns for the Living Score.
//
// One column per vocal source (each distinct stem set with role vocals that is
// placed in the arrangement), one row per bar on ONE shared bar axis. The whole
// score is one CSS grid, so every column shares every row's height by
// construction and resizing a column never moves a bar. Words are placed with
// vocalMap (no timing code here). Read-only: it never calls session.apply and
// never touches ProjectState. Widths are view state (localStorage only).
//
// Built in the Studio's own window; the node may later be moved into the popup,
// so pointer drags listen on the handle itself (pointer capture), never on a
// document. Animated work asks `frame()` for the HOST window's rAF; this ticket
// draws no playhead, the hook is for the next one.

import { createElement as h } from '../dom.js';
import { roleChip } from '../stem-roles.js';

export const STORAGE_KEY = 'twobecomeone.living-score.v1';
export const DEFAULT_WIDTH = 220;
export const MIN_WIDTH = 96;
export const MAX_WIDTH = 720;
export const COLLAPSED_WIDTH = 44;
export const KEY_STEP = 16;
export const MAX_BARS = 512;
const UNSURE = 0.6; // as the Lyric Lens: below this a word is shown as uncertain, in text and style

const clampWidth = (w) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(w)));
const barOf = (beat, bpb) => Math.floor(beat / bpb);

/** Pure: the columns and bar count for a project state. Reads only. */
export function scoreModel(state, vocalMap, wordsFor, labelFor = () => null) {
  const bpb = state.transport?.timeSignature?.[0] || 4;
  const end = (state.clips ?? []).reduce((m, c) => Math.max(m, c.timelineStartBeat + c.durationBeats), 0);
  const wanted = Math.max(1, Math.ceil(end / bpb - 1e-9));
  const bars = Math.min(MAX_BARS, wanted);
  const cols = new Map();
  for (const entry of vocalMap(state, wordsFor) ?? []) {
    if (!entry.stemSetId) continue;
    const clip = (state.clips ?? []).find((c) => c.id === entry.clipId);
    const asset = clip ? state.assets?.[clip.assetId] : null;
    let col = cols.get(entry.stemSetId);
    if (!col) {
      col = { id: entry.stemSetId, name: labelFor(entry.stemSetId, asset) || asset?.source?.title || 'Vocals', words: [], notes: [] };
      cols.set(entry.stemSetId, col);
    }
    if (entry.note) col.notes.push(entry.note);
    for (const w of entry.words) {
      if (!col.words.some((x) => x.w === w.w && x.startBeat === w.startBeat)) col.words.push(w);
    }
  }
  const list = [...cols.values()];
  for (const col of list) {
    col.words.sort((a, b) => a.startBeat - b.startBeat);
    col.byBar = new Map();
    for (const w of col.words) {
      const bar = barOf(w.startBeat, bpb);
      if (bar >= bars) continue;
      if (!col.byBar.has(bar)) col.byBar.set(bar, []);
      col.byBar.get(bar).push(w);
    }
    if (col.words.length) col.notes = [];
  }
  // Two sources with the same name stay tellable apart.
  for (const col of list) {
    if (list.filter((c) => c.name === col.name).length > 1) col.name = `${col.name} · ${col.id.slice(0, 8)}`;
  }
  return { bpb, bars, capped: wanted > MAX_BARS, cols: list };
}

function loadView(storage) {
  try {
    const v = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    return { widths: v?.widths && typeof v.widths === 'object' ? v.widths : {}, collapsed: v?.collapsed && typeof v.collapsed === 'object' ? v.collapsed : {} };
  } catch { return { widths: {}, collapsed: {} }; }
}

export function mountScoreColumns({
  session, vocalMap, wordsFor, subscribeLyrics, subscribeSession = () => () => {}, labelFor = () => null,
  storage = null, hostWindow = () => globalThis.window,
}) {
  const view = loadView(storage);
  const widthOf = (id) => (view.collapsed[id] ? COLLAPSED_WIDTH : clampWidth(Number(view.widths[id]) || DEFAULT_WIDTH));
  const saveView = () => { try { storage?.setItem(STORAGE_KEY, JSON.stringify(view)); } catch { /* view state only; losing it is harmless */ } };

  const grid = h('div', { class: 'score__grid' });
  const empty = h('p', { class: 'score__empty', text: 'Place a vocal stem on a lane to see its words here.' });
  const root = h('div', { class: 'score__body' }, [grid, empty]);
  let model = { bpb: 4, bars: 1, cols: [] };
  let signature = '';
  let disposed = false;
  let dragging = false;
  let stale = false;
  const handles = new Map(); // id -> [startHandle, endHandle]
  const cells = new Map(); // id -> cell elements (collapse styling)

  const template = () => `var(--score-gutter) ${model.cols.map((c) => `${widthOf(c.id)}px`).join(' ')}`;
  let saveTimer = null;
  const saveSoon = () => { if (saveTimer === null) saveTimer = setTimeout(() => { saveTimer = null; saveView(); }, 120); };
  function paintWidths(id) {
    grid.style.gridTemplateColumns = template();
    for (const el of handles.get(id) ?? []) {
      el.setAttribute('aria-valuenow', String(widthOf(id)));
    }
  }
  function setWidth(id, px, persist = true) {
    if (view.collapsed[id]) return widthOf(id);
    view.widths[id] = clampWidth(px);
    paintWidths(id);
    if (persist) saveView();
    return widthOf(id);
  }
  function setCollapsed(id, on) {
    if (on) view.collapsed[id] = true; else delete view.collapsed[id];
    saveView();
    signature = ''; // the header's toggle and the cells' markup change
    render();
  }

  function handle(col, side) {
    const el = h('div', {
      class: `score__handle score__handle--${side}`, role: 'separator', 'aria-orientation': 'vertical', tabindex: '0',
      'aria-label': `Resize ${col.name} from its ${side === 'start' ? 'left' : 'right'} edge`,
      'aria-valuemin': String(MIN_WIDTH), 'aria-valuemax': String(MAX_WIDTH), 'aria-valuenow': String(widthOf(col.id)),
      dataset: { column: col.id, side },
    });
    // Dragging an edge outward widens the column; the left edge grows when it moves left.
    const sign = side === 'start' ? -1 : 1;
    let drag = null;
    el.addEventListener('pointerdown', (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      drag = { x: ev.clientX, w: widthOf(col.id), id: ev.pointerId };
      dragging = true;
      try { el.setPointerCapture?.(ev.pointerId); } catch { /* capture is a nicety */ }
      ev.preventDefault();
    });
    el.addEventListener('pointermove', (ev) => {
      if (drag) { setWidth(col.id, drag.w + sign * (ev.clientX - drag.x), false); saveSoon(); }
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      dragging = false;
      saveView();
      if (stale) { stale = false; render(); }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault();
      ev.stopPropagation();
      const outward = (ev.key === 'ArrowRight' ? 1 : -1) * sign;
      setWidth(col.id, widthOf(col.id) + outward * KEY_STEP);
    });
    return el;
  }

  function wordSpan(w) {
    const unsure = !(w.p >= UNSURE); // a missing confidence counts as unsure, as in the Lens
    return h('span', { class: `score__word${unsure ? ' is-unsure' : ''}`, text: unsure ? `${w.w}?` : w.w });
  }

  function build() {
    const { bars, cols, bpb } = model;
    empty.hidden = cols.length > 0;
    grid.hidden = cols.length === 0;
    handles.clear();
    cells.clear();
    const kids = [h('div', { class: 'score__corner', style: { gridRow: '1', gridColumn: '1' }, text: 'Bar' })];
    for (let bar = 0; bar < bars; bar += 1) {
      kids.push(h('div', { class: 'score__bar-no', style: { gridRow: String(bar + 2), gridColumn: '1' }, text: String(bar + 1) }));
    }
    cols.forEach((col, i) => {
      const column = String(i + 2);
      const collapsed = Boolean(view.collapsed[col.id]);
      const start = handle(col, 'start');
      const stop = handle(col, 'end');
      handles.set(col.id, [start, stop]);
      const toggle = h('button', {
        type: 'button', class: 'score__toggle', 'aria-expanded': String(!collapsed),
        'aria-label': `${collapsed ? 'Expand' : 'Collapse'} ${col.name}`, title: collapsed ? 'Expand' : 'Collapse', text: collapsed ? '▸' : '▾',
        onclick: () => setCollapsed(col.id, !collapsed),
      });
      const head = h('div', { class: 'score__head', role: 'group', 'aria-label': `${col.name}, vocals`, style: { gridRow: '1', gridColumn: column }, dataset: { column: col.id, collapsed: String(collapsed) } }, [
        toggle,
        collapsed ? null : roleChip('vocals', { text: 'Vocals' }),
        collapsed ? null : h('span', { class: 'score__name', text: col.name }),
        collapsed || !col.notes.length ? null : h('span', { class: 'score__note', text: col.notes[0] }),
        collapsed || !model.capped ? null : h('span', { class: 'score__note', text: `Showing the first ${MAX_BARS} bars` }),
        start, stop,
      ]);
      kids.push(head);
      for (let bar = 0; bar < bars; bar += 1) {
        const words = col.byBar.get(bar) ?? [];
        const label = words.length ? `Bar ${bar + 1}, ${col.name}: ${words.map((x) => x.w).join(' ')}` : `Bar ${bar + 1}, ${col.name}: no words`;
        kids.push(h('div', {
          class: `score__cell${words.length ? '' : ' is-empty'}${collapsed ? ' is-collapsed' : ''}`,
          style: { gridRow: String(bar + 2), gridColumn: column },
          dataset: { bar: String(bar + 1), column: col.id, empty: String(!words.length) },
          role: 'group', 'aria-label': label,
        }, collapsed ? [words.length ? h('span', { class: 'score__dot', 'aria-hidden': 'true' }) : null] : words.map(wordSpan)));
      }
    });
    grid.style.setProperty('--score-gutter', '3.25rem');
    grid.style.gridTemplateColumns = template();
    grid.dataset.bpb = String(bpb);
    grid.replaceChildren(...kids);
  }

  function render() {
    if (disposed) return;
    if (dragging) { stale = true; return; } // a rebuild would drop the pointer capture
    let next;
    try {
      next = scoreModel(session.state, vocalMap, wordsFor, labelFor);
    } catch (err) {
      console.error(err);
      next = { bpb: 4, bars: 1, cols: [] };
    }
    const key = JSON.stringify([next.bpb, next.bars, next.capped, next.cols.map((c) => [c.id, c.name, c.notes, c.words, view.collapsed[c.id] ?? false])]);
    if (key === signature) return;
    // Keep keyboard focus on the same handle or toggle across the rebuild.
    const active = grid.ownerDocument?.activeElement;
    const focus = active && grid.contains(active) ? { column: active.dataset?.column, side: active.dataset?.side, toggle: active.matches?.('.score__toggle') } : null;
    signature = key;
    model = next;
    build();
    if (focus) {
      const target = focus.side ? handles.get(focus.column)?.[focus.side === 'start' ? 0 : 1]
        : grid.querySelector(`.score__head[data-column="${focus.column}"] .score__toggle`);
      target?.focus?.();
    }
  }

  const offs = [subscribeSession(() => render()), subscribeLyrics(() => render())];
  render();

  return {
    root,
    render,
    widthOf,
    isCollapsed: (id) => Boolean(view.collapsed[id]),
    setWidth,
    setCollapsed,
    /** The host window's requestAnimationFrame (the popup's while popped out). Unused until a playhead exists. */
    frame: (fn) => hostWindow().requestAnimationFrame(fn),
    dispose() {
      disposed = true;
      if (saveTimer !== null || dragging) { clearTimeout(saveTimer); saveTimer = null; saveView(); }
      for (const off of offs) off?.();
    },
  };
}
