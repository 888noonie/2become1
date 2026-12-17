// js/living-score/score-columns.js — the Living Score canvas: one column per lane, one row per bar.
//
// Every lane that has clips gets a column on ONE shared bar axis (the whole
// score is one CSS grid, so every column shares every row's height and a
// resize never moves a bar). Inside a bar row time runs left to right: the
// lane's quarter-beat cells are drawn as a silhouette on a <canvas>, with the
// Lyric Lens words over it, drum onset ticks, optional ghost lanes behind, and
// a playhead.
//
// score-matrix.js is the ONE timing/activity reading. Everything drawn here
// comes from buildScore (see score-model.js); this file computes no timing,
// no levels and no peaks. Read-only: nothing here calls session.apply or edits
// ProjectState. The one thing a click can do is move the play cue, through the
// same function the ruler uses. Widths are view state (localStorage only).
//
// Built in the Studio's own window; the node may later be moved into the popup,
// so pointer drags listen on the handle itself (pointer capture), never on a
// document, and every animation frame asks the HOST window (`frame()`), the
// popup's while popped out. Canvases are sized with the host's devicePixelRatio
// and only the rows in or near the viewport exist as canvases.

import { createElement as h } from '../dom.js';
import { roleChip } from '../stem-roles.js';
import { buildColumns, MAX_BARS } from './score-model.js';
import { buildScore as realBuildScore, LABEL } from '../arrangement/score-matrix.js';
import { ROW_H, CANVAS_H, drawBar } from './score-draw.js';

export { MAX_BARS };
export const STORAGE_KEY = 'twobecomeone.living-score.v1';
export const DEFAULT_WIDTH = 220;
export const MIN_WIDTH = 96;
export const MAX_WIDTH = 720;
export const COLLAPSED_WIDTH = 44;
export const KEY_STEP = 16;
/** Rows kept as canvases beyond the viewport on each side. */
export const OVERSCAN_ROWS = 3;
/** After the musician scrolls, the score does not follow the playhead for this long. */
export const FOLLOW_PAUSE_MS = 3000;
const UNSURE = 0.6; // as the Lyric Lens: below this a word is shown as uncertain, in text and style
const HEAD_FALLBACK = 40;

const VIEWS = Object.freeze([['words', 'Words'], ['waves', 'Waves'], ['combined', 'Combined']]);
const BASES = Object.freeze([['arrangement', 'Arrangement'], ['source', 'Source']]);
const FALLBACK = Object.freeze({
  drums: '#e5984b', bass: '#5c7cfa', vocals: '#eb5e7c', other: '#38b2a6', percussion: '#c9a227', split: '#a9b8b5', unknown: '#8fa09d', ink: '#dfe8e6',
});

const clampWidth = (w) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(w)));

function loadView(storage) {
  try {
    const v = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    return { widths: v?.widths && typeof v.widths === 'object' ? v.widths : {}, collapsed: v?.collapsed && typeof v.collapsed === 'object' ? v.collapsed : {} };
  } catch { return { widths: {}, collapsed: {} }; }
}

const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export function mountScoreColumns({
  session, wordsFor, subscribeLyrics, subscribeSession = () => () => {}, labelFor = () => null,
  storage = null, hostWindow = () => globalThis.window,
  peaksFor = () => null,
  playheadBeat = () => (typeof session.playheadBeat === 'function' ? session.playheadBeat() : 0),
  isPlaying = () => (typeof session.isPlaying === 'function' ? session.isPlaying() : false),
  setCue = null,
  buildScore = realBuildScore,
  now = clock,
}) {
  const view = loadView(storage);
  const prefs = { view: 'combined', basis: 'arrangement', ghosts: new Set() };
  const widthOf = (id) => (view.collapsed[id] ? COLLAPSED_WIDTH : clampWidth(Number(view.widths[id]) || DEFAULT_WIDTH));
  const saveView = () => { try { storage?.setItem(STORAGE_KEY, JSON.stringify(view)); } catch { /* view state only; losing it is harmless */ } };

  const grid = h('div', { class: 'score__grid' });
  const empty = h('p', { class: 'score__empty', text: 'Place a stem on a lane to see it here.' });
  const body = h('div', { class: 'score__body', tabindex: '0', 'aria-label': 'Score: one column per lane, one row per bar' }, [grid, empty]);
  const tools = h('div', { class: 'score__tools' });
  // CALL & RESPONSE: one sentence that says what is lit and how to clear it.
  const hlNote = h('p', { class: 'score__highlight-note', role: 'status', hidden: true });
  const root = h('div', { class: 'score__content' }, [tools, body]);

  const removeJourney = session.compass?.journey(root, body);
  let model = { basis: 'arrangement', bpb: 4, cellsPerBar: 16, bars: 0, cols: [], notes: [], label: LABEL, grid: 'project-bars', dataKey: '' };
  let structKey = '';
  let disposed = false;
  let dragging = false;
  let stale = false;
  const stats = { builds: 0, lastBuildMs: 0, buildMsTotal: 0, draws: 0, lastDrawMs: 0, canvases: 0 };
  const handles = new Map(); // id -> [startHandle, endHandle]
  let cellGrid = []; // [col index][bar] -> cell element
  let gutterEls = []; // [bar] -> bar-number button
  let headEl = null;
  const canvases = new Map(); // `${ci}:${bar}` -> { canvas, sig }
  let colorCache = null;

  // ---- frames: always the HOST window's ---------------------------------
  const frame = (fn) => hostWindow().requestAnimationFrame(fn);
  const cancelFrame = (win, id) => { try { win?.cancelAnimationFrame?.(id); } catch { /* the window may be gone */ } };

  const template = () => `var(--score-gutter) ${model.cols.map((c) => `${widthOf(c.id)}px`).join(' ')}`;
  let saveTimer = null;
  const saveSoon = () => { if (saveTimer === null) saveTimer = setTimeout(() => { saveTimer = null; saveView(); }, 120); };

  // ---- drawing ----------------------------------------------------------
  function colors() {
    if (colorCache) return colorCache;
    const win = hostWindow();
    let cs = null;
    try { cs = win.getComputedStyle(grid); } catch { cs = null; }
    const read = (name, fb) => (cs?.getPropertyValue(name) || '').trim() || fb;
    colorCache = { ink: read('--color-text', FALLBACK.ink) };
    for (const k of ['drums', 'bass', 'vocals', 'other', 'percussion', 'split', 'unknown']) colorCache[k] = read(`--color-role-${k}`, FALLBACK[k]);
    return colorCache;
  }
  const colorOf = (col) => colors()[col.roleToken] ?? colors().unknown;
  const showWaves = () => prefs.view !== 'words';
  const showWords = () => prefs.view !== 'waves';
  const ghostCols = () => (prefs.basis === 'arrangement' ? model.cols.filter((c) => prefs.ghosts.has(c.id)) : []);

  const headHeight = () => headEl?.offsetHeight || HEAD_FALLBACK;
  function visibleRows() {
    const top = body.scrollTop - headHeight();
    const span = body.clientHeight || 640;
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN_ROWS);
    const last = Math.min(model.bars - 1, Math.ceil((top + span) / ROW_H) + OVERSCAN_ROWS);
    return [first, last];
  }

  function paintCanvas(ci, bar, entry) {
    const col = model.cols[ci];
    const win = hostWindow();
    const dpr = Math.max(1, Number(win.devicePixelRatio) || 1);
    const cssW = Math.max(1, widthOf(col.id) - 1);
    const ghosts = ghostCols().filter((g) => g.id !== col.id)
      .map((g) => ({ level: g.level, density: g.density, color: colorOf(g) }));
    const sig = `${cssW}|${dpr}|${model.dataKey}|${ghosts.length ? [...prefs.ghosts].sort().join(',') : ''}|${col.muted}`;
    if (entry.sig === sig) return;
    const canvas = entry.canvas;
    const pw = Math.round(cssW * dpr);
    const ph = Math.round(CANVAS_H * dpr);
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    const g = canvas.getContext('2d');
    if (!g) { entry.sig = sig; return; }
    drawBar(g, {
      width: cssW, height: CANVAS_H, dpr, bar, cellsPerBar: model.cellsPerBar, inkColor: colors().ink,
      ghosts,
      own: {
        level: col.level, density: col.density, color: colorOf(col), muted: col.muted,
        hatch: col.noPeaks, spans: col.spans, onsets: col.drums && prefs.basis === 'arrangement' ? col.onsetsByBar.get(bar) : null,
      },
    });
    entry.sig = sig;
    stats.draws += 1;
  }

  /** Make exactly the canvases in (or near) the viewport exist, and be current. */
  function syncCanvases() {
    if (disposed) return;
    const t0 = now();
    const want = new Set();
    if (showWaves() && model.cols.length) {
      const [first, last] = visibleRows();
      for (let ci = 0; ci < model.cols.length; ci += 1) {
        if (view.collapsed[model.cols[ci].id]) continue;
        for (let bar = first; bar <= last; bar += 1) want.add(`${ci}:${bar}`);
      }
    }
    for (const [key, entry] of canvases) {
      if (!want.has(key)) { entry.canvas.remove(); canvases.delete(key); }
    }
    for (const key of want) {
      const [ci, bar] = key.split(':').map(Number);
      let entry = canvases.get(key);
      if (!entry) {
        const cell = cellGrid[ci]?.[bar];
        if (!cell) continue;
        const canvas = h('canvas', { class: 'score__canvas', 'aria-hidden': 'true', dataset: { bar: String(bar + 1), column: model.cols[ci].id } });
        cell.prepend(canvas);
        entry = { canvas, sig: '' };
        canvases.set(key, entry);
      }
      paintCanvas(ci, bar, entry);
    }
    stats.canvases = canvases.size;
    stats.lastDrawMs = now() - t0;
  }
  const dropCanvases = () => { for (const { canvas } of canvases.values()) canvas.remove(); canvases.clear(); stats.canvases = 0; };
  const invalidateDrawn = () => { for (const entry of canvases.values()) entry.sig = ''; };

  // ---- one frame of coalesced work (rebuild, range) ------------------------
  let queued = null; // { win, id, kinds }
  function schedule(kind) {
    if (disposed) return;
    if (queued) { queued.kinds.add(kind); return; }
    const win = hostWindow();
    const mine = { win, id: null, kinds: new Set([kind]) };
    queued = mine;
    mine.id = win.requestAnimationFrame(() => {
      if (queued !== mine) return;
      queued = null;
      if (disposed) return;
      if (mine.kinds.has('refresh')) refresh();
      else syncCanvases();
    });
  }
  const unschedule = () => { if (queued) { cancelFrame(queued.win, queued.id); queued = null; } };

  // ---- width / collapse ---------------------------------------------------
  function paintWidths(id) {
    grid.style.gridTemplateColumns = template();
    for (const el of handles.get(id) ?? []) el.setAttribute('aria-valuenow', String(widthOf(id)));
  }
  function setWidth(id, px, persist = true) {
    if (view.collapsed[id]) return widthOf(id);
    view.widths[id] = clampWidth(px);
    paintWidths(id);
    if (persist) { saveView(); invalidateDrawn(); syncCanvases(); }
    return widthOf(id);
  }
  function setCollapsed(id, on) {
    if (on) view.collapsed[id] = true; else delete view.collapsed[id];
    saveView();
    structKey = ''; // the header's toggle and the cells' markup change
    build();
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
      // While the edge moves the canvases are only scaled by CSS; they are redrawn once, at the end.
      if (drag) { setWidth(col.id, drag.w + sign * (ev.clientX - drag.x), false); saveSoon(); }
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      dragging = false;
      saveView();
      invalidateDrawn();
      syncCanvases();
      if (stale) { stale = false; refresh(); }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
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

  function cellLabel(col, bar) {
    const where = `Bar ${bar + 1}, ${col.bank} ${col.roleLabel}, ${col.name}`;
    const base = bar * model.cellsPerBar;
    if (col.vocal && showWords()) {
      const words = col.byBar.get(bar) ?? [];
      return words.length ? `${where}: ${words.map((x) => x.w).join(' ')}` : `${where}: no words`;
    }
    let peak = -1; let dens = 0; let n = 0; let unread = false;
    for (let q = 0; q < model.cellsPerBar; q += 1) {
      const lv = col.level[base + q];
      if (lv === undefined || lv === 255) {
        if (col.noPeaks && col.spans.some(([a, b]) => base + q >= a && base + q < b)) unread = true;
        continue;
      }
      peak = Math.max(peak, lv); dens += col.density[base + q]; n += 1;
    }
    if (unread && peak < 0) return `${where}: not loaded (no peaks yet, not silence)`;
    const tail = peak < 0 ? 'nothing placed' : `peak ${peak} of 9, density ${Math.round(dens / n)} of 9 (estimate)`;
    return `${where}: ${col.muted ? `${col.muteText}, ` : ''}${tail}`;
  }

  // ---- keyboard focus survives a rebuild of the node that has it ----
  function describeFocus() {
    const el = root.ownerDocument?.activeElement;
    if (!el || !root.contains(el)) return null;
    const d = el.dataset ?? {};
    if (el.matches('.score__seg-btn')) return `.score__seg[aria-label="${el.parentNode.getAttribute('aria-label')}"] .score__seg-btn[data-value="${d.value}"]`;
    if (el.matches('.score__ghost')) return `.score__ghost[data-column="${d.column}"]`;
    if (el.matches('.score__toggle')) return `.score__head[data-column="${el.closest('.score__head')?.dataset.column}"] .score__toggle`;
    if (el.matches('.score__handle')) return `.score__handle[data-column="${d.column}"][data-side="${d.side}"]`;
    if (el.matches('.score__bar-no')) return `.score__bar-no[data-bar="${d.bar}"]`;
    return null;
  }
  const restoreFocus = (sel) => { if (sel) root.querySelector(sel)?.focus?.(); };

  // ---- toolbar -------------------------------------------------------------
  const segButton = (label, pressed, onclick, extra = {}) => h('button', {
    type: 'button', class: `score__seg-btn${pressed ? ' is-on' : ''}`, 'aria-pressed': String(pressed), text: label, onclick, ...extra,
  });
  function buildTools() {
    const keep = describeFocus();
    const sourceMode = prefs.basis === 'source';
    const seg = (label, items, current, set) => h('div', { class: 'score__seg', role: 'group', 'aria-label': label },
      items.map(([key, text]) => segButton(text, current === key, () => set(key), { dataset: { value: key } })));
    const ghostRow = h('div', { class: 'score__ghosts', role: 'group', 'aria-label': 'Ghost lanes' }, [
      h('span', { class: 'score__tools-label', text: 'Ghosts:' }),
      ...model.cols.map((col) => {
        const on = prefs.ghosts.has(col.id);
        return h('button', {
          type: 'button', class: `score__ghost${on ? ' is-on' : ''}`, 'aria-pressed': String(on), disabled: sourceMode ? '' : undefined,
          title: sourceMode ? 'Ghosts compare lanes on the project timeline; switch to Arrangement' : `Show ${col.bank} ${col.roleLabel} faintly behind the other columns`,
          dataset: { column: col.id, role: col.roleToken },
          onclick: () => { if (on) prefs.ghosts.delete(col.id); else prefs.ghosts.add(col.id); invalidateDrawn(); buildTools(); syncCanvases(); },
        }, [h('span', { class: 'score__ghost-dot', 'aria-hidden': 'true', dataset: { roleToken: col.roleToken } }), `${col.bank} ${col.roleLabel}`]);
      }),
      model.cols.length ? null : h('span', { class: 'score__muted', text: 'none yet' }),
    ]);
    const basisText = prefs.basis === 'arrangement'
      ? `Showing the arrangement timeline: what the lanes play, bar by bar, ${model.label}.`
      : `Showing each stem's own file from its start (not the arrangement), ${model.label}. Words and the playhead belong to the arrangement.`;
    const legend = h('details', { class: 'score__legend' }, [
      h('summary', { text: 'Legend' }),
      h('ul', {}, [
        h('li', { text: 'Left to right inside a row is time: 16 quarter-beat cells for a 4/4 bar.' }),
        h('li', { text: 'Height is the peak level (digits 1 to 9, 6 dB steps). A hairline is a clip that is inaudible there.' }),
        h('li', { text: 'Solid or faint is density: how much of the cell is above -36 dBFS (digit 0 faint, 9 solid).' }),
        h('li', { text: 'Nothing drawn means no clip. Diagonal hatching means a clip whose peaks have not loaded: not measured, not silence.' }),
        h('li', { text: 'A dimmed column is muted, or not heard because another lane is soloed.' }),
        h('li', { text: 'Short ticks on a drum lane are onset estimates (an energy rise in the peaks, not detection).' }),
        h('li', { text: 'A ghost is another lane drawn faintly, in its own colour, behind each column.' }),
        h('li', { text: `Every reading is ${model.label}.` }),
      ]),
    ]);
    tools.replaceChildren(
      seg('View', VIEWS, prefs.view, setView),
      seg('Timeline', BASES, prefs.basis, setBasis),
      ghostRow,
      h('p', { class: 'score__basis', role: 'status', text: basisText }),
      hlNote,
      legend,
    );
    restoreFocus(keep);
  }
  function setView(key) {
    if (prefs.view === key) return;
    prefs.view = key;
    structKey = '';
    build();
  }
  function setBasis(key) {
    if (prefs.basis === key) return;
    prefs.basis = key;
    refresh(true);
  }

  // ---- the grid ------------------------------------------------------------
  function build() {
    const { bars, cols, bpb } = model;
    const keep = describeFocus();
    // The handles are about to be replaced, so any drag in progress is over: no pointerup can reach them.
    dragging = false;
    if (stale) { stale = false; schedule('refresh'); }
    dropCanvases();
    empty.hidden = cols.length > 0;
    grid.hidden = cols.length === 0;
    handles.clear();
    cellGrid = cols.map(() => new Array(bars));
    gutterEls = new Array(bars);
    headEl = null;
    grid.dataset.view = prefs.view;
    grid.dataset.basis = prefs.basis;
    const fixed = showWaves();
    const sourceMode = prefs.basis === 'source';
    // A source file without a measured tempo has no bars: a row is a fixed span of seconds.
    const secRows = sourceMode && model.grid === 'seconds';
    const rowSec = model.cellsPerBar * 0.25;
    const rowSpan = (bar) => `${bar * rowSec} to ${(bar + 1) * rowSec} s`;
    const kids = [h('div', { class: 'score__corner', style: { gridRow: '1', gridColumn: '1' }, text: secRows ? `Source ${rowSec} s` : sourceMode ? 'Source bar' : 'Bar' })];
    for (let bar = 0; bar < bars; bar += 1) {
      const btn = h('button', {
        type: 'button', class: 'score__bar-no', style: { gridRow: String(bar + 2), gridColumn: '1' }, text: String(bar + 1),
        'aria-label': secRows ? `Source row ${bar + 1}, ${rowSpan(bar)}` : sourceMode ? `Source bar ${bar + 1}` : `Bar ${bar + 1}: set the play cue here`,
        title: sourceMode ? 'The play cue belongs to the arrangement; switch to Arrangement' : `Set the play cue to bar ${bar + 1}`,
        disabled: sourceMode || !setCue ? '' : undefined, dataset: { bar: String(bar + 1) },
        onclick: () => { if (!sourceMode) setCue?.(bar * bpb); },
      });
      gutterEls[bar] = btn;
      kids.push(btn);
    }
    cols.forEach((col, i) => {
      const column = String(i + 2);
      const collapsed = Boolean(view.collapsed[col.id]);
      const start = handle(col, 'start');
      const stop = handle(col, 'end');
      handles.set(col.id, [start, stop]);
      const toggle = h('button', {
        type: 'button', class: 'score__toggle', 'aria-expanded': String(!collapsed),
        'aria-label': `${collapsed ? 'Expand' : 'Collapse'} ${col.bank} ${col.roleLabel} ${col.name}`, title: collapsed ? 'Expand' : 'Collapse', text: collapsed ? '▸' : '▾',
        onclick: () => setCollapsed(col.id, !collapsed),
      });
      const notes = [
        col.muted ? col.muteText : null,
        col.noPeaks ? 'Not loaded: no peaks yet (hatched), which is not silence' : null,
        col.drums && col.hasOnsets && prefs.basis === 'arrangement' ? 'Ticks are onset estimates' : null,
        ...(col.vocal && showWords() ? col.notes : col.notes.filter((n) => !/transcript|lyric|words/i.test(n))),
        model.capped ? `Showing the first ${MAX_BARS} bars` : null,
      ].filter(Boolean);
      const head = h('div', {
        class: `score__head${col.muted ? ' is-muted' : ''}`, role: 'group', 'aria-label': `${col.bank} ${col.roleLabel}, ${col.name}`,
        style: { gridRow: '1', gridColumn: column }, dataset: { column: col.id, collapsed: String(collapsed), role: col.roleToken, bank: col.bank },
      }, [
        toggle,
        collapsed ? null : h('span', { class: 'score__bank', text: col.bank, title: `Bank ${col.bank}` }),
        collapsed ? null : roleChip(col.role ?? 'unknown', { text: col.roleLabel }),
        collapsed ? null : h('span', { class: 'score__name', text: col.name }),
        ...(collapsed ? [] : notes.map((n) => h('span', { class: 'score__note', text: n }))),
        start, stop,
      ]);
      if (!headEl) headEl = head;
      kids.push(head);
      for (let bar = 0; bar < bars; bar += 1) {
        const hasWords = Boolean(col.byBar.get(bar)?.length);
        const words = showWords() && col.vocal ? (col.byBar.get(bar) ?? []) : [];
        const cell = h('div', {
          class: `score__cell${col.vocal && !hasWords ? ' is-empty' : ''}${collapsed ? ' is-collapsed' : ''}${col.muted ? ' is-muted' : ''}${col.noPeaks ? ' is-unloaded' : ''}`,
          style: { gridRow: String(bar + 2), gridColumn: column },
          dataset: { bar: String(bar + 1), column: col.id, empty: String(!hasWords) },
          role: 'group', 'aria-label': cellLabel(col, bar),
        }, collapsed ? [hasWords ? h('span', { class: 'score__dot', 'aria-hidden': 'true' }) : null]
          : [h('div', { class: 'score__words' }, words.map(wordSpan))]);
        cellGrid[i][bar] = cell;
        kids.push(cell);
      }
    });
    grid.style.setProperty('--score-gutter', '3.25rem');
    grid.style.gridTemplateColumns = template();
    grid.style.gridTemplateRows = bars ? `auto repeat(${bars}, ${fixed ? `${ROW_H}px` : 'minmax(2.25rem, auto)'})` : '';
    grid.dataset.bpb = String(bpb);
    grid.replaceChildren(...kids);
    buildTools();
    playRow = -1;
    playLines = [];
    syncCanvases();
    updatePlayhead();
    applyHighlight();
    restoreFocus(keep);
  }

  // ---- CALL & RESPONSE: light one opening ------------------------------------
  //
  // Presentation only: classes and overlay nodes on cells that already exist.
  // The beats come from the Producer's proposal (the matrix's own reading); this
  // file computes no timing. The highlight is view state: it is never saved,
  // never enters ProjectState, and a rebuild re-applies it.
  let pendingScroll = false; // a scroll to the lit opening that the layout has not let land yet
  let hl = null; // { lanes:Set, fromBeat, toBeat, callLane, answerLane, callFromBeat, callToBeat }
  let hlMarks = []; // overlay nodes
  const hlLabels = new Map(); // cell -> its aria-label before the highlight
  const finite = (v) => typeof v === 'number' && Number.isFinite(v);

  function spanMark(cls, ci, fromBeat, toBeat) {
    const bpb = model.bpb;
    const first = Math.max(0, Math.floor(fromBeat / bpb + 1e-9));
    const last = Math.min(model.bars - 1, Math.ceil(toBeat / bpb - 1e-9) - 1);
    for (let bar = first; bar <= last; bar += 1) {
      const cell = cellGrid[ci]?.[bar];
      if (!cell) continue;
      const left = (Math.max(fromBeat, bar * bpb) - bar * bpb) / bpb;
      const right = (Math.min(toBeat, (bar + 1) * bpb) - bar * bpb) / bpb;
      const mark = h('div', { class: cls, 'aria-hidden': 'true', style: { left: `${(left * 100).toFixed(2)}%`, width: `${((right - left) * 100).toFixed(2)}%` } });
      cell.append(mark);
      hlMarks.push(mark);
      if (cls === 'score__opening' && !hlLabels.has(cell)) {
        hlLabels.set(cell, cell.getAttribute('aria-label'));
        cell.setAttribute('aria-label', `${cell.getAttribute('aria-label')} (the opening for an answer)`);
      }
    }
  }
  function clearHighlightDom() {
    for (const mark of hlMarks) mark.remove();
    hlMarks = [];
    for (const [cell, label] of hlLabels) { if (label === null) cell.removeAttribute('aria-label'); else cell.setAttribute('aria-label', label); }
    hlLabels.clear();
    for (const el of grid.querySelectorAll('.is-hl-lane, .is-hl-dim')) el.classList.remove('is-hl-lane', 'is-hl-dim');
    delete grid.dataset.highlight;
    hlNote.hidden = true;
    hlNote.textContent = '';
  }
  function applyHighlight() {
    clearHighlightDom();
    if (!hl || prefs.basis !== 'arrangement') return;
    grid.dataset.highlight = 'on';
    model.cols.forEach((col, ci) => {
      const on = hl.lanes.has(col.lane);
      const head = grid.querySelector(`.score__head[data-column="${col.id}"]`);
      for (const el of [head, ...(cellGrid[ci] ?? [])]) el?.classList.add(on ? 'is-hl-lane' : 'is-hl-dim');
      if (!on) return;
      if (col.lane === hl.callLane && finite(hl.callFromBeat) && finite(hl.callToBeat) && hl.callToBeat > hl.callFromBeat) spanMark('score__callphrase', ci, hl.callFromBeat, hl.callToBeat);
      spanMark('score__opening', ci, hl.fromBeat, hl.toBeat);
    });
    const bpb = model.bpb;
    const bar = (beat) => Math.floor(beat / bpb + 1e-9) + 1;
    const lastBar = Math.max(bar(hl.fromBeat), Math.ceil(hl.toBeat / bpb - 1e-9));
    hlNote.textContent = `Lit: the opening in bar${lastBar > bar(hl.fromBeat) ? `s ${bar(hl.fromBeat)} to ${lastBar}` : ` ${bar(hl.fromBeat)}`}, on the call and the answer columns. The other columns are dimmed. Escape or a click clears it.`;
    hlNote.hidden = false;
  }
  function scrollToHighlight() {
    if (!hl || prefs.basis !== 'arrangement' || !model.bars) return;
    const rowOf = (beat) => Math.min(model.bars - 1, Math.max(0, Math.floor(beat / model.bpb + 1e-9)));
    const openingRow = rowOf(hl.fromBeat);
    const start = finite(hl.callFromBeat) ? Math.min(hl.callFromBeat, hl.fromBeat) : hl.fromBeat;
    // Show the call phrase too, one row of context above it, but only while the
    // opening (the thing that is lit) still fits: a small window keeps the opening.
    const visible = (body.clientHeight || 640) - headHeight();
    const fromCall = rowTop(rowOf(start)) - headHeight() - ROW_H;
    const openingBottom = rowTop(openingRow) - headHeight() + ROW_H;
    const target = openingBottom - fromCall <= visible ? fromCall : rowTop(openingRow) - headHeight() - ROW_H;
    const want = Math.max(0, target);
    body.scrollTop = want;
    autoTop = body.scrollTop;
    lastUserScroll = now(); // the playhead does not pull the view away from what was just shown
    // A popup's stylesheet loads after the node moves in: until then the body is
    // not a scroll container and the browser clamps scrollTop to 0. Keep the
    // scroll pending until it lands or the body truly cannot go further; the size
    // watcher retries it when the layout changes, and the musician's own scrolling
    // cancels it.
    const scrollable = body.scrollHeight > body.clientHeight + 1;
    const atEnd = body.scrollTop >= body.scrollHeight - body.clientHeight - 1;
    pendingScroll = !(Math.abs(body.scrollTop - want) <= 1 || (scrollable && atEnd));
    schedule('range');
  }
  /** Light one opening. Returns false (and lights nothing) for a span that is not a span. */
  function highlight(spec) {
    if (disposed || !spec || !finite(spec.fromBeat) || !finite(spec.toBeat) || !(spec.toBeat > spec.fromBeat)) return false;
    const lanes = new Set((Array.isArray(spec.lanes) ? spec.lanes : []).filter(Number.isInteger));
    if (!lanes.size) return false;
    hl = {
      lanes, fromBeat: spec.fromBeat, toBeat: spec.toBeat,
      callLane: Number.isInteger(spec.callLane) ? spec.callLane : null, answerLane: Number.isInteger(spec.answerLane) ? spec.answerLane : null,
      callFromBeat: finite(spec.callFromBeat) ? spec.callFromBeat : null, callToBeat: finite(spec.callToBeat) ? spec.callToBeat : null,
    };
    // Beats belong to the arrangement; the Source view has none.
    if (prefs.basis !== 'arrangement') { prefs.basis = 'arrangement'; refresh(true); } else applyHighlight();
    scrollToHighlight();
    return true;
  }
  function clearHighlight() {
    if (!hl) return false;
    hl = null;
    pendingScroll = false;
    applyHighlight();
    return true;
  }
  // Escape, or the next click, anywhere in the score.
  root.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && hl) clearHighlight(); });
  root.addEventListener('click', () => { clearHighlight(); });

  // ---- model ---------------------------------------------------------------
  function refresh(force = false) {
    if (disposed) return;
    if (dragging) { stale = true; return; } // a rebuild would drop the pointer capture
    const t0 = now();
    let next;
    try {
      next = buildColumns(session.state, { basis: prefs.basis, peaksFor, wordsFor, labelFor, build: buildScore });
    } catch (err) {
      console.error(err);
      next = { basis: prefs.basis, bpb: 4, cellsPerBar: 16, bars: 0, cols: [], notes: [], label: LABEL, grid: 'project-bars', dataKey: 'error' };
    }
    stats.builds += 1;
    stats.lastBuildMs = now() - t0;
    stats.buildMsTotal += stats.lastBuildMs;
    for (const id of [...prefs.ghosts]) if (!next.cols.some((c) => c.id === id)) prefs.ghosts.delete(id);
    const key = JSON.stringify([prefs.view, prefs.basis, next.bpb, next.bars, next.capped, next.grid, next.cols.map((c) => [
      c.id, c.name, c.role, c.bank, c.muted, c.noPeaks, c.notes, c.words, view.collapsed[c.id] ?? false])]);
    const dataChanged = next.dataKey !== model.dataKey;
    model = next;
    if (force || key !== structKey) {
      structKey = key;
      build(); // keeps keyboard focus on the equivalent node
    } else {
      if (dataChanged) invalidateDrawn();
      syncCanvases(); // a merged scroll/resize still needs its rows drawn
    }
  }

  // ---- the playhead ----------------------------------------------------------
  let playRow = -1;
  let playLines = [];
  let rafId = null;
  let rafWin = null;
  let lastUserScroll = -Infinity;
  let autoTop = null;

  function rowTop(row) {
    if (showWaves()) return headHeight() + row * ROW_H;
    return gutterEls[row]?.offsetTop ?? headHeight() + row * ROW_H;
  }
  function updatePlayhead() {
    if (disposed) return;
    let row = -1;
    let frac = 0;
    if (prefs.basis === 'arrangement' && model.bars > 0) {
      let beat = 0;
      try { beat = Number(playheadBeat()) || 0; } catch { beat = 0; }
      const r = Math.floor(beat / model.bpb + 1e-9);
      if (r >= 0 && r < model.bars) { row = r; frac = (beat - r * model.bpb) / model.bpb; }
    }
    if (row !== playRow) {
      if (playRow >= 0) {
        gutterEls[playRow]?.classList.remove('is-playing-row');
        for (const col of cellGrid) col[playRow]?.classList.remove('is-playing-row');
      }
      for (const line of playLines) line.remove();
      playLines = [];
      if (row >= 0) {
        gutterEls[row]?.classList.add('is-playing-row');
        for (const col of cellGrid) {
          const cell = col[row];
          if (!cell) continue;
          cell.classList.add('is-playing-row');
          const line = h('div', { class: 'score__playline', 'aria-hidden': 'true' });
          cell.append(line);
          playLines.push(line);
        }
      }
      playRow = row;
    }
    const left = `${(frac * 100).toFixed(2)}%`;
    for (const line of playLines) line.style.left = left;
    grid.dataset.playRow = row >= 0 ? String(row + 1) : '';
  }
  function follow() {
    if (!isPlaying() || playRow < 0 || now() - lastUserScroll < FOLLOW_PAUSE_MS) return;
    const top = rowTop(playRow);
    const span = body.clientHeight || 640;
    if (top >= body.scrollTop + headHeight() && top + ROW_H <= body.scrollTop + span) return;
    body.scrollTop = Math.max(0, top - headHeight() - ROW_H);
    autoTop = body.scrollTop;
    schedule('range');
  }
  function tick() {
    rafId = null;
    if (disposed) return;
    updatePlayhead();
    if (isPlaying()) {
      follow();
      rafWin = hostWindow();
      rafId = rafWin.requestAnimationFrame(tick);
    }
  }
  function ensureLoop() {
    if (rafId !== null || disposed || !isPlaying()) return;
    rafWin = hostWindow();
    rafId = rafWin.requestAnimationFrame(tick);
  }
  function stopLoop() {
    if (rafId !== null) { cancelFrame(rafWin, rafId); rafId = null; }
  }

  // The musician's own scrolling (wheel, touch, scrollbar, keys) pauses following for a while.
  const userScrolled = () => { lastUserScroll = now(); pendingScroll = false; };
  body.addEventListener('wheel', userScrolled, { passive: true });
  body.addEventListener('touchmove', userScrolled, { passive: true });
  body.addEventListener('keydown', userScrolled);
  body.addEventListener('pointerdown', () => { pendingScroll = false; }); // a scrollbar drag
  body.addEventListener('scroll', () => {
    if (autoTop === null || Math.abs(body.scrollTop - autoTop) > 1) userScrolled();
    autoTop = null;
    schedule('range');
  });
  let resizeObs = null;
  function watchSize() {
    resizeObs?.disconnect?.();
    resizeObs = null;
    const RO = hostWindow()?.ResizeObserver;
    if (typeof RO === 'function') { resizeObs = new RO(() => {
      if (disposed) return;
      if (pendingScroll && hl) scrollToHighlight();
      schedule('range');
    }); resizeObs.observe(body); }
  }

  const onSession = (kind) => {
    if (disposed) return;
    if (kind === 'transport') {
      // Peaks decode lazily (Play, a retried fetch): re-read once a missing reference answers.
      if (model.cols.some((c) => c.missingRefs.some((ref) => peaksFor(ref)))) schedule('refresh');
      updatePlayhead(); if (isPlaying()) ensureLoop(); else stopLoop(); return; }
    schedule('refresh');
  };
  const offs = [subscribeSession(onSession), subscribeLyrics(() => schedule('refresh'))];
  refresh(true);
  watchSize();

  return {
    root,
    body,
    render: () => refresh(),
    widthOf,
    isCollapsed: (id) => Boolean(view.collapsed[id]),
    setWidth,
    setCollapsed,
    setView,
    setBasis,
    prefs: () => ({ view: prefs.view, basis: prefs.basis, ghosts: [...prefs.ghosts] }),
    highlight,
    clearHighlight,
    /** What is lit now (a copy), or null. */
    highlighted: () => (hl ? { ...hl, lanes: [...hl.lanes] } : null),
    model: () => model,
    stats: () => ({ ...stats }),
    /** Rows (zero-based) that currently have a canvas. */
    canvasRows: () => [...canvases.keys()].map((k) => Number(k.split(':')[1])),
    /** The host window's requestAnimationFrame (the popup's while popped out). */
    frame,
    /** The shell moved this node to another window: new dpr, new frames, new colours. */
    hostChanged() {
      if (disposed) return;
      unschedule();
      stopLoop();
      dragging = false;
      if (stale) { stale = false; refresh(); }
      colorCache = null;
      invalidateDrawn();
      watchSize();
      // Moving the node to another window resets its scroll: a lit opening is
      // scrolled to again, in the window it now lives in.
      // Wait one frame of that window, so its layout exists before the scroll.
      if (hl) {
        scrollToHighlight();
        const view = body.ownerDocument?.defaultView;
        view?.requestAnimationFrame?.(() => { if (!disposed && hl) scrollToHighlight(); });
      }
      syncCanvases();
      updatePlayhead();
      ensureLoop();
    },
    dispose() {
      removeJourney?.();
      disposed = true;
      unschedule();
      stopLoop();
      resizeObs?.disconnect?.();
      if (saveTimer !== null || dragging) { clearTimeout(saveTimer); saveTimer = null; saveView(); }
      dragging = false; stale = false;
      for (const off of offs) off?.();
      dropCanvases();
    },
  };
}
