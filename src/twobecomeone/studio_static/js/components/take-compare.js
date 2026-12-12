// OPERATION FIRST ENCORE: Compare by ear.
//
// First Hearing renders each candidate take through the export engine and
// measures it, then writes the one with fewer measured problems. The musician
// could only hear the written take, and comparing meant Hear mine, which goes
// back to before the take rather than to the other candidate.
//
// This strip keeps the two rendered excerpts and plays them in lockstep round
// the handoff. A and B run from the same moment, so a switch changes the take
// without moving the music, the way an A/B switch on a mastering desk does.
// Blind mode hides which is which until the musician picks.
//
// What it never does:
//   * write the project. The lanes keep the take the Producer wrote; a
//     preference is recorded as listening, apart from the measurement;
//   * play over the session transport. Starting it stops the transport (a
//     musician gesture), and the card stops it when the transport plays;
//   * touch a source. It plays copies of excerpt PCM the audition already made.

import { createElement as h, replaceChildren } from '../dom.js';

/** Switch time between takes, in seconds: short enough to feel instant, long enough not to click. */
export const SWITCH_SEC = 0.012;

/**
 * The span to loop: two bars either side of the handoff, inside what was
 * rendered and inside the measured window. Pure; seconds and sample frames.
 */
export function compareSpan({ handoffBeat, windowStartBeat, windowEndBeat, bpm, beatsPerBar, sampleRate, frames }) {
  const spb = 60 / bpm;
  const bar = beatsPerBar;
  const lo = Math.max(0, windowStartBeat ?? 0, handoffBeat - 2 * bar);
  const hiBeat = Math.min(windowEndBeat ?? Infinity, handoffBeat + 2 * bar);
  const startFrame = Math.max(0, Math.floor(lo * spb * sampleRate));
  const endFrame = Math.min(frames, Math.floor(hiBeat * spb * sampleRate));
  if (endFrame - startFrame < Math.round(0.5 * sampleRate)) return null;
  return {
    startFrame,
    endFrame,
    startSec: startFrame / sampleRate,
    seconds: (endFrame - startFrame) / sampleRate,
    handoffSec: handoffBeat * spb - startFrame / sampleRate,
    startBeat: lo,
    endBeat: hiBeat,
  };
}

/** Blind labels in a random order. `rand` is injectable so tests are fixed. */
export function blindOrder(n, rand = Math.random) {
  const order = [...Array(n).keys()];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/**
 * Mount the strip. It is hidden until `offer()` gives it two takes.
 *
 * @param {object} o
 * @param {() => AudioContext} o.createContext only called from a Play press.
 * @param {() => void} [o.beforePlay] stop anything else playing (the session transport).
 * @param {(text: string) => void} [o.onAnnounce]
 * @param {(verdict: object) => void} [o.onPrefer] records the listening verdict.
 * @param {() => number} [o.rand]
 */
// `canStart` is asked before and after the audio device resumes: false (for
// example while another arrangement is opening) means nothing starts.
export function mountTakeCompare({ createContext, beforePlay = () => {}, canStart = () => true, onAnnounce = () => {}, onPrefer = () => {}, rand = Math.random } = {}) {
  let pair = null;          // { requestId, takes:[{label,l,r,summary}], onLanes, span, sampleRate, measuredChoice, reason }
  let order = [0, 1];       // display slot -> take index
  let blind = false;
  let slot = 0;             // which display slot is heard
  let audio = null;         // { ctx, gains, sources, startedAt }
  let starting = null;      // the context whose resume() is still pending
  let startTicket = 0;      // bumped by every stop: a retired start plays nothing
  let verdict = null;
  let raf = null;

  const title = h('h4', { class: 'daw__compare-title', text: 'Compare by ear' });
  const sub = h('p', { class: 'daw__compare-sub' });
  const play = h('button', { type: 'button', class: 'button button--primary daw__compare-play', text: 'Play the handoff', 'aria-pressed': 'false' });
  const slots = [0, 1].map((i) => h('button', {
    type: 'button', class: 'button daw__compare-take', role: 'radio', 'aria-checked': i === 0 ? 'true' : 'false', dataset: { slot: String(i) },
  }));
  const takes = h('div', { class: 'daw__compare-takes', role: 'radiogroup', 'aria-label': 'Which take you hear' }, slots);
  const blindBox = h('input', { type: 'checkbox', class: 'daw__compare-blind' });
  const blindLabel = h('label', { class: 'daw__compare-blind-label' }, [blindBox, ' Blind: hide which is which']);
  const prefer = h('button', { type: 'button', class: 'button daw__compare-prefer', text: 'I prefer this one' });
  const progress = h('div', { class: 'daw__compare-bar', 'aria-hidden': 'true' }, [
    h('span', { class: 'daw__compare-fill' }),
    h('span', { class: 'daw__compare-mark', title: 'The handoff' }),
  ]);
  const notes = h('ul', { class: 'daw__compare-notes' });
  const result = h('p', { class: 'daw__compare-result', role: 'status', 'aria-live': 'polite' });
  const el = h('section', { class: 'daw__compare', 'aria-label': 'Compare the takes by ear', hidden: true }, [
    title, sub,
    h('div', { class: 'daw__ins-actions daw__compare-row' }, [play, takes]),
    progress,
    h('div', { class: 'daw__ins-actions daw__compare-row' }, [blindLabel, prefer]),
    notes,
    result,
  ]);

  const nameOf = (i) => (blind && !verdict ? (i === 0 ? 'X' : 'Y') : (i === 0 ? 'A' : 'B'));
  const takeAt = (i) => pair.takes[order[i]];

  function render() {
    if (!pair) { el.hidden = true; return; }
    el.hidden = false;
    const s = pair.span;
    sub.textContent = `Both takes I measured, from the same export render. They play from the same moment, ${s.seconds.toFixed(1)} s round the handoff, so switching changes the take, not the place. Nothing here changes your lanes.`;
    slots.forEach((button, i) => {
      const t = takeAt(i);
      const hidden = blind && !verdict;
      button.textContent = hidden ? `${nameOf(i)}` : `${nameOf(i)}: ${t.label}${t.label === pair.onLanes ? ' (the one I wrote)' : ''}`;
      button.classList.toggle('is-on', i === slot);
      button.setAttribute('aria-checked', i === slot ? 'true' : 'false');
      button.title = `Hear ${hidden ? nameOf(i) : t.label} (key ${i + 1})`;
    });
    play.textContent = audio || starting ? 'Stop' : 'Play the handoff';
    play.setAttribute('aria-pressed', audio || starting ? 'true' : 'false');
    blindBox.checked = blind;
    blindBox.disabled = Boolean(verdict);
    prefer.disabled = Boolean(verdict);
    prefer.textContent = `I prefer ${nameOf(slot)}`;
    const mark = progress.lastElementChild;
    mark.style.left = `${Math.max(0, Math.min(100, (s.handoffSec / s.seconds) * 100))}%`;
    // The numbers are shown, but in blind mode only after the choice, so they
    // cannot lead the ear.
    replaceChildren(notes, blind && !verdict
      ? [h('li', { text: 'The measurements are hidden until you choose.' })]
      : slots.map((_, i) => h('li', { text: `${nameOf(i)}, measured: ${takeAt(i).summary}.` })));
  }

  function tick() {
    if (!audio) return;
    const fill = progress.firstElementChild;
    const t = (audio.ctx.currentTime - audio.startedAt) % pair.span.seconds;
    fill.style.width = `${(t / pair.span.seconds) * 100}%`;
    const win = el.ownerDocument?.defaultView;
    raf = win?.requestAnimationFrame ? win.requestAnimationFrame(tick) : null;
  }

  function bufferFor(ctx, take) {
    const { startFrame, endFrame } = pair.span;
    const n = endFrame - startFrame;
    const buf = ctx.createBuffer(2, n, pair.sampleRate);
    buf.copyToChannel(take.l.slice(startFrame, endFrame), 0);
    buf.copyToChannel(take.r.slice(startFrame, endFrame), 1);
    return buf;
  }

  // Closing twice (Stop, then the retired start) must not reject unhandled.
  function closeQuietly(ctx) {
    try { ctx.close?.()?.catch?.(() => {}); } catch { /* already closed */ }
  }

  async function start() {
    if (!pair || audio || starting || !canStart()) return;
    beforePlay();
    const ctx = createContext();
    // A Stop, clear or new offer while resume() is pending retires this start
    // (review 2026-12-11): the late resume must not start the takes anyway.
    const ticket = ++startTicket;
    starting = ctx;
    render();
    try {
      if (ctx.state !== 'running') await ctx.resume?.();
    } catch (err) {
      if (ticket === startTicket) starting = null;
      closeQuietly(ctx);
      throw err;
    }
    if (ticket !== startTicket || !pair || !canStart()) {
      if (ticket === startTicket) { starting = null; render(); }
      closeQuietly(ctx);
      return;
    }
    starting = null;
    const at = ctx.currentTime + 0.05;
    const gains = [];
    const sources = [];
    // Both takes run all the time; only their gains move. That keeps them in
    // sample lockstep, so a switch never jumps in the bar.
    // Indexed by take, not by display slot, so Blind can re-label them live.
    for (let t = 0; t < 2; t += 1) {
      const src = ctx.createBufferSource();
      src.buffer = bufferFor(ctx, pair.takes[t]);
      src.loop = true;
      const g = ctx.createGain();
      g.gain.value = t === order[slot] ? 1 : 0;
      src.connect(g).connect(ctx.destination);
      src.start(at);
      gains.push(g);
      sources.push(src);
    }
    audio = { ctx, gains, sources, startedAt: at };
    render();
    tick();
    onAnnounce(`Playing ${nameOf(slot)} round the handoff. Press 1 or 2 to switch.`);
  }

  function stop() {
    startTicket += 1;
    if (starting) { closeQuietly(starting); starting = null; render(); }
    if (!audio) return;
    const { ctx, sources } = audio;
    audio = null;
    for (const src of sources) { try { src.stop(); } catch { /* already stopped */ } }
    const win = el.ownerDocument?.defaultView;
    if (raf != null) win?.cancelAnimationFrame?.(raf);
    raf = null;
    progress.firstElementChild.style.width = '0%';
    void ctx.close?.();
    render();
  }

  function route() {
    if (!audio) return;
    const now = audio.ctx.currentTime;
    audio.gains.forEach((g, t) => {
      g.gain.cancelScheduledValues?.(now);
      g.gain.setTargetAtTime(t === order[slot] ? 1 : 0, now, SWITCH_SEC / 3);
    });
  }

  function choose(i) {
    if (!pair || i === slot) return;
    slot = i;
    route();
    render();
    onAnnounce(`Now hearing ${nameOf(slot)}.`);
  }

  function preferNow() {
    if (!pair || verdict) return;
    const take = takeAt(slot);
    verdict = {
      requestId: pair.requestId,
      preferred: take.label,
      blind,
      measuredChoice: pair.measuredChoice,
      onLanes: pair.onLanes,
      agrees: take.label === pair.measuredChoice,
      at: Date.now(),
      kind: 'listening',
    };
    onPrefer(verdict);
    const blindWord = blind ? ` You chose ${slot === 0 ? 'X' : 'Y'} blind, and it was ${take.label}.` : '';
    const lanes = take.label === pair.onLanes
      ? 'That is the take I wrote.'
      : `I wrote the take ${pair.onLanes}, and choosing here has not changed your lanes.`;
    const agree = verdict.agrees
      ? `Your ears and the measurement agree, which is not the same thing as the measurement being right.`
      : `The measurement chose the take ${pair.measuredChoice} (${pair.reason}). Your ears outrank it.`;
    result.textContent = `You prefer the take ${take.label}.${blindWord} ${agree} ${lanes} This is your listening, kept apart from the numbers.`;
    render();
    onAnnounce(result.textContent);
  }

  play.addEventListener('click', () => { if (audio || starting) stop(); else void start(); });
  slots.forEach((button, i) => button.addEventListener('click', () => choose(i)));
  blindBox.addEventListener('change', () => {
    if (verdict) return;
    // The take being heard keeps sounding; only the names move.
    const heardTake = order[slot];
    blind = blindBox.checked;
    order = blind ? blindOrder(2, rand) : [0, 1];
    slot = order.indexOf(heardTake);
    route();
    render();
  });
  prefer.addEventListener('click', preferNow);
  el.addEventListener('keydown', (ev) => {
    if (ev.target === blindBox) return;
    if (ev.key === '1' || ev.key === 'a' || ev.key === 'A' || ev.key === 'x' || ev.key === 'X') { choose(0); ev.preventDefault(); }
    if (ev.key === '2' || ev.key === 'b' || ev.key === 'B' || ev.key === 'y' || ev.key === 'Y') { choose(1); ev.preventDefault(); }
  });

  return {
    el,
    /**
     * Offer two rendered takes. `takes` hold `{label, l, r, summary}` with PCM
     * from frame 0 of the excerpt. Returns false when there is nothing to compare.
     */
    offer(next) {
      stop();
      verdict = null;
      result.textContent = '';
      if (!next || next.takes?.length !== 2 || !next.span) { pair = null; render(); return false; }
      pair = next;
      blind = false;
      order = [0, 1];
      slot = Math.max(0, pair.takes.findIndex((t) => t.label === pair.onLanes));
      render();
      return true;
    },
    clear() { stop(); pair = null; verdict = null; result.textContent = ''; render(); },
    stop,
    previewPair: () => pair,
    get playing() { return Boolean(audio); },
    get offered() { return pair ? { requestId: pair.requestId, projectGeneration: pair.projectGeneration, labels: pair.takes.map((t) => t.label), onLanes: pair.onLanes, span: pair.span } : null; },
    get verdict() { return verdict; },
    get heard() { return pair ? takeAt(slot).label : null; },
  };
}
