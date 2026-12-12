// Lyric lens: a spirit-level bubble on vocal clips. Hover shows the words of
// the bar under the pointer; holding the bubble (or the clip's lens grip, or
// Alt+L from the keyboard) previews three bars centred on that bar. It is
// silent and read-only: no audio, no AudioContext, no clip edit, no ProjectState.

import { createElement as h, replaceChildren } from '../dom.js';

const UNSURE = 0.6; // below this the word is shown as uncertain, in text as well as style
const HIDE_MS = 180;

export const barOf = (beat, bpb) => Math.floor(beat / bpb);
/** Three bars centred on `bar`, in beats. */
export const lensWindow = (bar, bpb) => ({ startBeat: (bar - 1) * bpb, endBeat: (bar + 2) * bpb });

/** Words whose start falls inside bar `bar`, in order. */
export function wordsInBar(words, bar, bpb) {
  const a = bar * bpb;
  const b = a + bpb;
  return (words ?? []).filter((x) => x.startBeat >= a && x.startBeat < b);
}

export function wordsText(words) {
  return words.map((x) => (x.p < UNSURE ? `${x.w}?` : x.w)).join(' ');
}

export function mountLyricLens(opts) {
  const {
    doc, host, lanes, beatAtX, getState, getBeatsPerBar, vocalMap, wordsFor, lyricNote, subscribeLyrics,
    isBusy = () => false, onAnnounce = () => {},
  } = opts;
  const win = doc.defaultView;
  const listeners = [];
  const on = (t, type, fn, o) => { t.addEventListener(type, fn, o); listeners.push(() => t.removeEventListener(type, fn, o)); };

  let entries = new Map();
  let cur = null; // { clipId, bar, mode: 'hover'|'hold', x, frac, via: 'pointer'|'key' }
  let hold = null; // { pointerId }
  let hideTimer = null;
  let disposed = false;

  const bubble = h('div', {
    class: 'lyric-lens', role: 'group', 'aria-label': 'Lyric lens', hidden: 'true',
  });
  host.append(bubble);

  function rebuild() {
    try {
      entries = new Map((vocalMap(getState(), wordsFor) ?? []).map((e) => [e.clipId, e]));
    } catch (err) {
      console.error(err);
      entries = new Map();
    }
    if (cur && !entries.has(cur.clipId)) close();
  }

  function decorate(el, clipId) {
    if (!el) return;
    const has = entries.has(clipId);
    const grip = el.querySelector(':scope > [data-lens-grip]');
    if (!has) {
      grip?.remove();
      el.removeAttribute('data-lens');
      return;
    }
    el.dataset.lens = 'true';
    el.setAttribute('aria-keyshortcuts', 'F Alt+L');
    if (!grip) {
      el.append(h('span', {
        class: 'daw__lens-grip', dataset: { lensGrip: 'true' }, 'aria-hidden': 'true',
        title: 'Lyric lens: hold and drag to preview three bars of words. Silent; nothing is edited.',
      }));
    }
  }

  const clipSpan = (clipId) => {
    const c = getState().clips.find((x) => x.id === clipId);
    return c ? { first: barOf(c.timelineStartBeat, getBeatsPerBar()), last: barOf(Math.max(c.timelineStartBeat, c.timelineStartBeat + c.durationBeats - 1e-6), getBeatsPerBar()) } : null;
  };
  const clampBar = (clipId, bar) => {
    const s = clipSpan(clipId);
    return s ? Math.min(s.last, Math.max(s.first, bar)) : bar;
  };

  function describe(entry, bar) {
    const bpb = getBeatsPerBar();
    const here = wordsInBar(entry.words, bar, bpb);
    return here.length ? wordsText(here) : '';
  }

  function paint() {
    if (!cur) { bubble.hidden = true; return; }
    const entry = entries.get(cur.clipId);
    if (!entry) { close(); return; }
    const bpb = getBeatsPerBar();
    const bars = cur.mode === 'hold' ? [cur.bar - 1, cur.bar, cur.bar + 1] : [cur.bar];
    const cols = bars.map((b) => {
      const ws = wordsInBar(entry.words, b, bpb);
      return h('div', {
        class: `lyric-lens__bar${b === cur.bar ? ' is-current' : ''}`,
        dataset: { bar: String(b + 1) },
      }, [
        h('span', { class: 'lyric-lens__bar-no', text: b < 0 ? '–' : `Bar ${b + 1}` }),
        h('span', { class: 'lyric-lens__words' }, ws.length
          ? ws.map((x) => h('span', {
            class: `lyric-lens__word${x.p < UNSURE ? ' is-unsure' : ''}`,
            dataset: { start: x.startBeat, end: x.endBeat },
            text: x.p < UNSURE ? `${x.w}?` : x.w,
            title: x.p < UNSURE ? 'Unsure: the transcript is not confident about this word' : undefined,
          }))
          : [h('span', { class: 'lyric-lens__none', text: '·' })]),
      ]);
    });
    const any = bars.some((b) => wordsInBar(entry.words, b, bpb).length);
    const note = any ? '' : String(lyricNote(entry.stemSetId) || 'No words heard here.');
    const level = Math.abs(cur.frac - 0.5) < 0.08;
    const dot = cur.mode === 'hold' ? (1 + cur.frac) / 3 : cur.frac;
    bubble.dataset.mode = cur.mode;
    bubble.classList.toggle('is-level', level);
    replaceChildren(bubble, [
      h('div', { class: 'lyric-lens__vial', 'aria-hidden': 'true' }, [
        h('span', { class: 'lyric-lens__mark' }),
        h('span', { class: 'lyric-lens__dot', style: { left: `${(dot * 100).toFixed(1)}%` } }),
      ]),
      h('div', { class: 'lyric-lens__bars' }, cols),
      note ? h('p', { class: 'lyric-lens__note', text: note }) : null,
      cur.mode === 'hold' ? h('p', { class: 'lyric-lens__hint', text: 'Silent preview. Release to close. Nothing is edited.' }) : null,
    ]);
    bubble.hidden = false;
    position();
  }

  function position() {
    if (!cur) return;
    const el = lanes.querySelector(`[data-clip-id="${(win.CSS?.escape ?? ((s) => s))(cur.clipId)}"]`);
    const r = el?.getBoundingClientRect?.() ?? { top: 0, bottom: 0, left: 0 };
    const w = bubble.offsetWidth || 240;
    const view = win.innerWidth || 1280;
    const x = cur.x ?? r.left;
    bubble.style.left = `${Math.max(8, Math.min(view - w - 8, x - w / 2))}px`;
    const above = r.top - (bubble.offsetHeight || 96) - 6;
    bubble.style.top = `${above >= 8 ? above : r.bottom + 6}px`;
  }

  function open(clipId, { clientX = null, beat = null, mode = 'hover', via = 'pointer' } = {}) {
    if (disposed || !entries.has(clipId)) return false;
    clearTimeout(hideTimer);
    const bpb = getBeatsPerBar();
    const b = beat ?? (clientX === null ? getState().clips.find((c) => c.id === clipId)?.timelineStartBeat ?? 0 : beatAtX(clientX));
    const bar = clampBar(clipId, barOf(b, bpb));
    const frac = Math.min(1, Math.max(0, b / bpb - bar));
    cur = { clipId, bar, mode, x: clientX, frac: via === 'key' ? 0.5 : frac, via };
    paint();
    return true;
  }

  function close() {
    clearTimeout(hideTimer);
    stopHold();
    cur = null;
    bubble.hidden = true;
  }
  const scheduleHide = () => {
    clearTimeout(hideTimer);
    hideTimer = win.setTimeout(() => { if (!hold && cur?.via !== 'key') close(); }, HIDE_MS);
  };

  // ---- hold and drag -----------------------------------------------------
  const onMove = (ev) => {
    if (!hold || ev.pointerId !== hold.pointerId || !cur) return;
    const bpb = getBeatsPerBar();
    const b = beatAtX(ev.clientX);
    const bar = clampBar(cur.clipId, barOf(b, bpb));
    cur = { ...cur, bar, x: ev.clientX, frac: Math.min(1, Math.max(0, b / bpb - barOf(b, bpb))) };
    paint();
  };
  const onUp = (ev) => { if (hold && ev.pointerId === hold.pointerId) close(); };
  function stopHold() {
    if (!hold) return;
    hold = null;
    doc.removeEventListener('pointermove', onMove);
    doc.removeEventListener('pointerup', onUp);
    doc.removeEventListener('pointercancel', onUp);
  }
  function beginHold(clipId, ev) {
    if (!open(clipId, { clientX: ev.clientX, mode: 'hold' })) return;
    hold = { pointerId: ev.pointerId };
    doc.addEventListener('pointermove', onMove);
    doc.addEventListener('pointerup', onUp);
    doc.addEventListener('pointercancel', onUp);
    try { ev.target.setPointerCapture?.(ev.pointerId); } catch { /* document listeners follow */ }
  }

  // The grip is the touch (and mouse) hold target. Capture phase keeps the
  // panel's own drag, select and double-click from ever seeing the press.
  on(lanes, 'pointerdown', (ev) => {
    const grip = ev.target.closest?.('[data-lens-grip]');
    if (!grip || ev.button > 0) return;
    ev.stopPropagation();
    ev.preventDefault();
    beginHold(grip.closest('.daw__clip').dataset.clipId, ev);
  }, true);
  on(lanes, 'dblclick', (ev) => { if (ev.target.closest?.('[data-lens-grip]')) { ev.stopPropagation(); ev.preventDefault(); } }, true);
  on(lanes, 'click', (ev) => { if (ev.target.closest?.('[data-lens-grip]')) { ev.stopPropagation(); } }, true);
  // Any other press on the lanes is a clip edit in the making: step aside.
  on(lanes, 'pointerdown', (ev) => { if (!ev.target.closest?.('[data-lens-grip]') && !hold) close(); });

  on(bubble, 'pointerdown', (ev) => {
    if (ev.button > 0 || !cur) return;
    ev.preventDefault();
    ev.stopPropagation();
    beginHold(cur.clipId, ev);
  });
  on(bubble, 'pointerenter', () => clearTimeout(hideTimer));
  on(bubble, 'pointerleave', () => { if (!hold) scheduleHide(); });

  // ---- hover ---------------------------------------------------------------
  on(lanes, 'pointermove', (ev) => {
    if (hold || ev.pointerType === 'touch' || isBusy() || ev.buttons) return;
    const el = ev.target.closest?.('.daw__clip[data-lens]');
    if (!el) { if (cur) scheduleHide(); return; }
    if (cur?.via === 'key') return;
    open(el.dataset.clipId, { clientX: ev.clientX, mode: 'hover' });
  });
  on(lanes, 'pointerleave', () => { if (cur && !hold) scheduleHide(); });

  // ---- keyboard ------------------------------------------------------------
  on(lanes, 'keydown', (ev) => {
    const el = ev.target.closest?.('.daw__clip');
    if (!el) return;
    const id = el.dataset.clipId;
    const swallow = () => { ev.preventDefault(); ev.stopPropagation(); };
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && (ev.key === 'l' || ev.key === 'L')) {
      swallow();
      if (cur?.via === 'key' && cur.clipId === id) { close(); onAnnounce('Lyric lens closed.'); return; }
      if (!open(id, { mode: 'hold', via: 'key' })) { onAnnounce('This clip has no vocal words to preview.'); return; }
      announceBar();
      return;
    }
    if (cur?.via !== 'key' || cur.clipId !== id) return;
    const span = clipSpan(id);
    const to = { ArrowLeft: cur.bar - 1, ArrowRight: cur.bar + 1, Home: span?.first, End: span?.last }[ev.key];
    if (ev.key === 'Escape') { swallow(); close(); onAnnounce('Lyric lens closed.'); return; }
    if (to === undefined) return;
    swallow(); // the lens owns the arrows while open: the clip must not move
    cur = { ...cur, bar: clampBar(id, to) };
    paint();
    announceBar();
  }, true);
  on(lanes, 'focusout', (ev) => { if (cur?.via === 'key' && !lanes.contains(ev.relatedTarget)) close(); });

  function announceBar() {
    const entry = entries.get(cur.clipId);
    const text = describe(entry, cur.bar);
    onAnnounce(`Lyric lens, bar ${cur.bar + 1}: ${text || String(lyricNote(entry.stemSetId) || 'no words heard here')}`);
  }

  const off = subscribeLyrics?.(() => {
    if (disposed) return;
    rebuild();
    lanes.querySelectorAll('.daw__clip').forEach((el) => decorate(el, el.dataset.clipId));
    if (cur) paint();
  });

  return {
    rebuild, decorate, open, close, paint,
    highlight(beat) {
      if (!cur) return;
      for (const node of bubble.querySelectorAll(".lyric-lens__word")) {
        node.classList.toggle("is-sounding", beat >= +node.dataset.start && beat < +node.dataset.end);
      }
    },
    get current() { return cur ? { ...cur } : null; },
    element: bubble,
    dispose() {
      disposed = true;
      close();
      off?.();
      for (const fn of listeners) fn();
      bubble.remove();
    },
  };
}
