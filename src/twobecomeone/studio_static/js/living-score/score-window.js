// js/living-score/score-window.js — the Living Score's one shell.
//
// ONE JS realm. The content (`build()`, see score-columns.js) is made once, in
// this window, with the ordinary dom.js helpers. The same node is MOVED between
// two hosts: a blank same-origin popup (a real OS window the musician can drag
// to another monitor) and a non-modal docked panel inside the Studio. Appending
// a node to another same-origin document adopts it and its listeners survive,
// so there is no second page, no second module instance, no BroadcastChannel
// and no copy of any state. One project, one transport, one undo history.
//
// The popup never creates an AudioContext and never plays: Space and undo/redo
// typed in it are forwarded through `onKey` to the very functions the Studio's
// own key handler calls. A toast or announcement a score action causes goes out
// through the main window, as it does today.

import { createElement as h } from '../dom.js';

// One name per page load, so a second Studio tab never adopts its node into this tab's popup.
export const SCORE_WINDOW_NAME = `twobecomeone-living-score-${Math.random().toString(36).slice(2, 8)}`;
export const SCORE_WINDOW_FEATURES = 'popup,width=1100,height=800';
export const SCORE_TITLE = 'Living Score — 2Become1';
export const SCORE_STYLE_HREF = new URL('../../styles/living-score.css', import.meta.url).href;

const SAY = Object.freeze({
  closed: 'Opens in its own window. If your browser blocks that, it docks here.',
  popped: 'The Living Score is open in its own window.',
  docked: 'The Living Score is docked here.',
  blocked: 'Your browser blocked the window, so the score is docked here.',
});

// A key the popup forwards: Space (play/stop) and undo/redo. Never from a text field.
const typingIn = (t) => Boolean(t) && (t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable
  || (t.tagName === 'INPUT' && !['range', 'checkbox', 'button'].includes(t.type)));
export function forwardedKey(ev) {
  if (typingIn(ev.target) || ev.altKey) return false;
  const mod = ev.ctrlKey || ev.metaKey;
  if (mod) return /^[zy]$/i.test(ev.key);
  // A focused button, link or select keeps Space for itself.
  return ev.key === ' ' && !ev.target?.closest?.('button, a[href], select, [role="button"]');
}

/**
 * @param {object} o
 * @param {Document} o.doc  the Studio's document (the host window's)
 * @param {() => {root: Node, dispose?: Function}} o.build  makes the score content; called per open
 * @param {(ev: KeyboardEvent) => void} [o.onKey]  receives forwarded popup keys
 * @param {Node} [o.dockParent]  where the docked panel lives (inside the Studio so it hides with it)
 */
export function createScoreWindow({ doc, win = doc.defaultView, dockParent = doc.body, build, onKey = null, pollMs = 500 }) {
  let mode = 'closed'; // closed | popped | docked
  let blocked = false;
  let popup = null;
  let popupOff = [];
  let poll = null;
  let content = null;
  let shell = null;
  let dockEl = null;
  let disposed = false;
  const subs = new Set();

  const info = () => ({ mode, blocked, text: SAY[mode === 'docked' && blocked ? 'blocked' : mode] });
  // Every transition may change the host window (new devicePixelRatio, new animation frames).
  const tell = () => { paintChrome(); try { content?.hostChanged?.(); } catch (err) { console.error(err); } const now = info(); for (const fn of [...subs]) fn(now); };
  const hostWindow = () => (mode === 'popped' && popup && !popup.closed ? popup : win);

  // ---- shell: toolbar + content, built once per open --------------------
  let dockBtn; let popBtn; let closeBtn; let statusEl;
  function ensureShell() {
    if (shell) return;
    content = build({ hostWindow });
    statusEl = h('span', { class: 'score__status', role: 'status' });
    dockBtn = h('button', { type: 'button', class: 'button', text: 'Dock', onclick: () => api.dock() });
    popBtn = h('button', { type: 'button', class: 'button', text: 'Pop out', onclick: () => api.popOut() });
    closeBtn = h('button', { type: 'button', class: 'button', text: 'Close', onclick: () => api.close() });
    shell = h('section', { class: 'score', 'aria-label': 'Living Score', dataset: { mode: 'closed' } }, [
      h('header', { class: 'score__bar' }, [
        h('strong', { class: 'score__title', text: 'Living Score' }),
        statusEl,
        h('span', { class: 'score__actions' }, [dockBtn, popBtn, closeBtn]),
      ]),
      content.root,
    ]);
  }
  function paintChrome() {
    if (!shell) return;
    const now = info();
    shell.dataset.mode = mode;
    statusEl.textContent = now.text;
    dockBtn.hidden = mode !== 'popped';
    popBtn.hidden = mode !== 'docked';
    closeBtn.hidden = false;
  }

  // ---- docked host ------------------------------------------------------
  function dockIt() {
    if (!dockEl) {
      dockEl = h('div', { class: 'score-dock', role: 'region', 'aria-label': 'Living Score (docked)', tabindex: '-1' });
    }
    if (!dockEl.isConnected) dockParent.append(dockEl);
    dockEl.append(shell);
    mode = 'docked';
  }
  const removeDock = () => { dockEl?.remove(); dockEl = null; };

  // ---- popup host -------------------------------------------------------
  function copyStyles(p) {
    const pd = p.document;
    const seen = new Set();
    for (const link of doc.querySelectorAll('link[rel~="stylesheet"]')) {
      if (!link.href || seen.has(link.href)) continue;
      seen.add(link.href);
      pd.head.append(Object.assign(pd.createElement('link'), { rel: 'stylesheet', href: link.href }));
    }
    if (!seen.has(SCORE_STYLE_HREF)) pd.head.append(Object.assign(pd.createElement('link'), { rel: 'stylesheet', href: SCORE_STYLE_HREF }));
    // Same theme hooks as the Studio page.
    pd.documentElement.className = doc.documentElement.className;
    pd.documentElement.lang = doc.documentElement.lang;
    for (const { name, value } of [...doc.documentElement.attributes]) if (name.startsWith('data-')) pd.documentElement.setAttribute(name, value);
    pd.body.className = `${doc.body.className} score-popup`.trim();
  }
  function onPopupKey(ev) {
    // Escape anywhere in the popup puts a lit Call & Response opening back (view state only).
    if (ev.key === 'Escape') { try { content?.clearHighlight?.(); } catch (err) { console.error(err); } return; }
    if (forwardedKey(ev)) onKey?.(ev);
  }
  function attachPopup(p) {
    popup = p;
    p.document.title = SCORE_TITLE;
    copyStyles(p);
    p.document.body.append(shell);
    p.addEventListener('pagehide', gone);
    p.addEventListener('keydown', onPopupKey);
    popupOff = [() => { p.removeEventListener('pagehide', gone); p.removeEventListener('keydown', onPopupKey); }];
    poll = win.setInterval(() => { if (!popup || popup.closed) gone(); }, pollMs);
    mode = 'popped';
  }
  function detachPopup() {
    for (const off of popupOff) off();
    popupOff = [];
    if (poll !== null) { win.clearInterval(poll); poll = null; }
    const p = popup;
    popup = null;
    return p;
  }
  // The musician closed the popup (pagehide, or `closed` seen by the poll).
  function gone() {
    if (mode !== 'popped') return;
    detachPopup();
    teardown();
  }
  function teardown() {
    const old = content;
    content = null;
    try { old?.dispose?.(); } catch (err) { console.error(err); }
    shell?.remove();
    shell = null;
    removeDock();
    mode = 'closed';
    blocked = false;
    tell();
  }

  // ---- public ----------------------------------------------------------
  const api = {
    info,
    mode: () => mode,
    node: () => shell,
    /** The mounted score content (stats, view state) while the score is open. */
    content: () => content,
    popup: () => popup,
    hostWindow,
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    /** Open the score, or focus it where it already is. Never two instances. */
    open() {
      if (disposed) return info();
      if (mode === 'popped' && popup && !popup.closed) { try { popup.focus(); } catch { /* ignore */ } return info(); }
      if (mode === 'docked' && !blocked) { dockEl?.focus(); return info(); }
      return api.popOut();
    },
    /** Move the one node into a real window; docked with a message if the browser blocks it. */
    popOut() {
      if (disposed) return info();
      if (mode === 'popped' && popup && !popup.closed) { popup.focus?.(); return info(); }
      // A popup closed without a pagehide: release its poll and dead-window listeners before a new attach.
      if (popup) detachPopup();
      ensureShell();
      let p = null;
      try { p = win.open('', SCORE_WINDOW_NAME, SCORE_WINDOW_FEATURES); } catch { p = null; }
      if (!p || p.closed || !p.document) {
        blocked = true;
        dockIt();
      } else {
        blocked = false;
        removeDock();
        attachPopup(p);
        try { p.focus(); } catch { /* ignore */ }
      }
      tell();
      return info();
    },
    /** Bring the same node back into the Studio. */
    dock() {
      if (disposed || mode === 'closed') return info();
      if (mode === 'popped') {
        const p = detachPopup();
        dockIt(); // the node leaves the popup first, so closing it takes nothing with it
        try { p?.close(); } catch { /* ignore */ }
      }
      blocked = false;
      tell();
      return info();
    },
    close() {
      if (mode === 'closed') return info();
      const p = mode === 'popped' ? detachPopup() : null;
      teardown();
      try { p?.close(); } catch { /* ignore */ }
      return info();
    },
    dispose() {
      if (disposed) return;
      api.close();
      disposed = true;
      win.removeEventListener('pagehide', onUnload);
      win.removeEventListener('beforeunload', onUnload);
      subs.clear();
    },
  };
  // Leaving the page takes the popup with it. Studio navigation (hide()) never calls this.
  function onUnload() { try { popup?.close(); } catch { /* ignore */ } }
  win.addEventListener('pagehide', onUnload);
  win.addEventListener('beforeunload', onUnload);

  return api;
}
