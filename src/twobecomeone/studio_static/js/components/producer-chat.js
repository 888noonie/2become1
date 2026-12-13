// js/components/producer-chat.js — the chat panel INSIDE the one AI Producer.
//
// OPERATION THE SELECTOR, PHASE 1.5. This is the view of the conversation: a
// transcript, a model drop-down, a thinking selector, the input and the
// Thinking / Stop state. It owns no arrangement, no transport and no edit
// history. `arrangement-producer.js` owns the turn; it writes lines here and
// reads the model choice and the history from here.
//
// History. Kept per project in this panel's memory: it survives moving between
// sections (the Studio stays mounted), is cleared by New and Open (the Producer
// calls `clear()`), and is lost on a page refresh. Nothing is written to disk,
// to ProjectState or to a saved arrangement. Up to 100 turns are shown, the last
// 8 are sent to the model, and a Producer turn is sent as exactly the sentences
// the musician saw (the Studio's outcome and its "Why" lines), never the model's
// raw reply.

import { createElement as h, replaceChildren } from '../dom.js';

export const DISPLAY_TURNS = 100;
export const SENT_TURNS = 8;
export const TEXT_LIMIT = 600;

export const NOT_SENT_LINE = "Not sent: I'm still working on your last request. Say stop, cancel or stop everything, or send this when I've finished.";

const URGENT = new Map([
  ['stop', 'stop'], ['stop playing', 'stop'],
  ['cancel', 'cancel'], ['never mind', 'cancel'],
  ['stop everything', 'stopEverything'],
]);

/**
 * The three urgent commands (contract section 7): the WHOLE utterance, trimmed,
 * case-insensitive, one trailing "." or "!" ignored. "stop the drums" is not one.
 * @returns {'stop'|'cancel'|'stopEverything'|null}
 */
export function classifyUrgent(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim().replace(/[.!]$/, '').trim().replace(/\s+/g, ' ').toLowerCase();
  return URGENT.get(t) ?? null;
}

/** The three lyrics settings, in the order shown. Values are what the server takes. */
export const PRIVACY_CHOICES = [
  { value: 'off', label: 'Timing only' },
  { value: 'local', label: 'Local models only' },
  { value: 'local-cloud', label: 'Local and cloud' },
];

const PRIVACY_EXPLAIN = {
  off: 'Only timing and levels go to the model. No lyrics. Audio never leaves this computer.',
  local: 'Lyrics and timing may go to a model running on this computer. Cloud models get timing only. Audio never leaves this computer.',
  'local-cloud': 'Lyrics and timing may go to the model you choose, including cloud models. Audio never leaves this computer.',
};

/** The one plain line under the control for a setting. */
export function privacyExplain(value) { return PRIVACY_EXPLAIN[value] ?? PRIVACY_EXPLAIN.off; }

const MODEL_KEY = 'twobecomeone.producer.model';
const THINK_KEY = 'twobecomeone.producer.think';

/** The one-line labels for a model's thinking list. Values are what the server takes. */
export function thinkChoices(model) {
  const list = Array.isArray(model?.thinking) ? model.thinking : [];
  if (!list.length) return [];
  if (list.length === 1 && list[0] === 'on') return [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }];
  const levels = list.filter((v) => ['low', 'medium', 'high'].includes(v));
  if (!levels.length) return [];
  return [{ value: 'off', label: 'Off' }, ...levels.map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1) }))];
}

/**
 * The drop-down rows for a model list. An unusable model is disabled and says why
 * in both the visible text and the title. The default is "tested"; every other
 * model is "not yet tried in the Studio" until a turn on it has worked this session.
 */
export function modelOptions(models, { defaultName = null, tried = new Set() } = {}) {
  return (Array.isArray(models) ? models : []).filter((m) => m && typeof m.name === 'string').map((m) => {
    if (m.usable === false) {
      const why = String(m.reason || 'it cannot call the Studio’s tools');
      return { value: m.name, label: `${m.name} — unavailable: ${why}`, disabled: true, title: why, state: 'unavailable' };
    }
    const tested = m.name === defaultName || m.tested === true || tried.has(m.name);
    return {
      value: m.name,
      label: `${m.name} — ${tested ? 'tested' : 'not yet tried in the Studio'}`,
      disabled: false,
      title: tested ? 'This model has answered in the Studio.' : 'It can call tools, but it has not been tried on the Studio’s tools yet.',
      state: tested ? 'tested' : 'untried',
    };
  });
}

const clip = (text, n) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * The turns of one project. A turn is the musician's message, or the run of
 * Producer lines that answered it. Producer text is the lines the musician saw.
 */
export function createChatHistory() {
  /** @type {{role: 'musician'|'producer', lines: {text: string, el: any}[], meta: any}[]} */
  const turns = [];
  const textOf = (turn) => clip(turn.lines.map((l) => l.text).join(' '), TEXT_LIMIT);
  return {
    turns,
    get size() { return turns.length; },
    /** Add a line; returns the turn it belongs to and whether it opened it. */
    add(role, text, el = null) {
      const wanted = role === 'you' || role === 'musician' ? 'musician' : 'producer';
      const last = turns.at(-1);
      if (wanted === 'producer' && last?.role === 'producer') {
        last.lines.push({ text: String(text ?? ''), el });
        return { turn: last, index: turns.length - 1, dropped: [] };
      }
      const turn = { role: wanted, lines: [{ text: String(text ?? ''), el }], meta: null };
      turns.push(turn);
      const dropped = [];
      while (turns.length > DISPLAY_TURNS) dropped.push(turns.shift());
      return { turn, index: turns.length - 1, dropped };
    },
    /** The turns before the current message, as the request carries them. */
    forModel({ omitCurrent = true, limit = SENT_TURNS } = {}) {
      const prior = omitCurrent && turns.at(-1)?.role === 'musician' ? turns.slice(0, -1) : turns.slice();
      return prior.slice(-limit).map((t) => ({ role: t.role, text: textOf(t) })).filter((t) => t.text);
    },
    clear() { turns.length = 0; },
  };
}

function remember(key, value) {
  try { if (value) globalThis.localStorage?.setItem(key, value); else globalThis.localStorage?.removeItem(key); } catch { /* a convenience only */ }
}
function recall(key) {
  try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
}

/**
 * @param {object} o
 * @param {(url: string, init?: object) => Promise<any>} o.fetchJson  a JSON route (the model list; GET/PUT of the lyrics setting)
 * @param {() => void} [o.onStop]  the Stop button
 * @param {(text: string) => void} [o.onAnnounce]
 * @param {(text: string) => void} [o.onSubmit]  a non-urgent message sent while NOT busy. When given, the chat owns the form's submit.
 * @param {(kind: 'stop'|'cancel'|'stopEverything') => void} [o.onUrgent]  an urgent command, busy or not, called synchronously
 */
export function mountProducerChat({ fetchJson, onStop = () => {}, onAnnounce = () => {}, onSubmit = null, onUrgent = () => {} }) {
  const history = createChatHistory();
  const state = {
    models: null, // the server's list, or null while unknown
    defaultName: null, failure: '', requested: false, loaded: false,
    model: recall(MODEL_KEY) || '', think: recall(THINK_KEY) || 'off',
    // null until the server has answered: the control shows no choice rather than a guess.
    privacy: null, privacyRequested: false, privacySaving: false,
    tried: new Set(), busy: false, startedAt: 0, thinkingModel: '', timer: null,
  };

  const modelSelect = h('select', { class: 'daw__chat-select', id: `daw-chat-model-${Math.random().toString(36).slice(2, 8)}`, 'aria-label': 'Producer model' });
  const thinkSelect = h('select', { class: 'daw__chat-select', id: `daw-chat-think-${Math.random().toString(36).slice(2, 8)}`, 'aria-label': 'Thinking' });
  const modelLabel = h('label', { class: 'daw__chat-field', for: modelSelect.id }, [h('span', { class: 'daw__chat-label', text: 'Model' }), modelSelect]);
  const thinkLabel = h('label', { class: 'daw__chat-field', for: thinkSelect.id }, [h('span', { class: 'daw__chat-label', text: 'Thinking' }), thinkSelect]);
  thinkLabel.hidden = true;
  const modelNote = h('p', { class: 'daw__hint daw__chat-note', role: 'status' });
  const options = h('div', { class: 'daw__chat-options' }, [modelLabel, thinkLabel]);

  // Lyrics to the model. The owner's setting lives on the server (GET/PUT
  // /api/producer/privacy) and is never part of a Producer request body: the
  // server decides, per request, against the model actually used.
  const privacyId = `daw-chat-privacy-${Math.random().toString(36).slice(2, 8)}`;
  const privacyButtons = PRIVACY_CHOICES.map((c) => h('button', {
    type: 'button', class: 'daw__chat-seg', text: c.label, 'aria-pressed': 'false', dataset: { value: c.value },
  }));
  const privacyGroup = h('div', { class: 'daw__chat-segs', role: 'group', 'aria-labelledby': `${privacyId}-label`, 'aria-describedby': `${privacyId}-note` }, privacyButtons);
  const privacyExplainEl = h('p', { class: 'daw__hint daw__chat-privacy-explain', id: `${privacyId}-note`, text: 'Reading your lyrics setting… Until then, timing only.' });
  const privacyStatus = h('p', { class: 'daw__hint daw__chat-note daw__chat-privacy-status', role: 'status' });
  const privacyBox = h('div', { class: 'daw__chat-privacy' }, [
    h('span', { class: 'daw__chat-label', id: `${privacyId}-label`, text: 'Lyrics to the model' }),
    privacyGroup, privacyExplainEl, privacyStatus,
  ]);

  const log = h('ol', { class: 'daw__talk-log', role: 'log', 'aria-live': 'polite', 'aria-relevant': 'additions text', 'aria-label': 'Conversation with the Producer' });
  const thinkingText = h('span', { class: 'daw__chat-thinking-text' });
  const stop = h('button', { type: 'button', class: 'button', text: 'Stop', title: 'Stop waiting. The Producer then does nothing for this message.' });
  const thinking = h('p', { class: 'daw__chat-thinking', role: 'status' }, [thinkingText, ' ', stop]);
  thinking.hidden = true;

  const input = h('textarea', {
    class: 'daw__talk-input', rows: '2', maxlength: '400', autocomplete: 'off', spellcheck: 'true',
    'aria-label': 'Tell the Producer', placeholder: 'e.g. find the second chorus in the other song and put its vocals at bar 17. Enter sends, Shift+Enter adds a line.',
  });
  const send = h('button', { type: 'submit', class: 'button button--primary', text: 'Send' });
  // Always present and never disabled: Stop playback (contract section 7). The
  // thinking line's Stop above only stops waiting.
  const urgentStop = h('button', { type: 'button', class: 'button daw__chat-urgent-stop', text: 'Stop', 'aria-label': 'Stop playback', title: 'Stop playback. The Producer keeps working on its idea.' });
  const form = h('form', { class: 'daw__talk', 'aria-label': 'Talk to the Producer', 'aria-busy': 'false' }, [input, send, urgentStop]);

  const root = h('div', { class: 'daw__chat' }, [log, options, modelNote, privacyBox, thinking, form]);

  // Enter sends, Shift+Enter is a new line. The Arrangement's own shortcuts
  // ignore a focused text field (arrangement-panel `typing`), so Space and
  // Enter here never reach Play.
  input.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing) return;
    ev.preventDefault();
    if (!input.value.trim()) return;
    // A caller that still owns its own submit keeps the old rule: no Enter while busy.
    if (state.busy && typeof onSubmit !== 'function') return;
    form.dispatchEvent(new input.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
  });
  stop.addEventListener('click', () => onStop());
  urgentStop.addEventListener('click', () => onUrgent('stop'));

  // The chat routes the message BEFORE the busy check (contract section 7, A9/A12).
  // Not owned (no onSubmit) means the caller's own submit listener runs untouched.
  if (typeof onSubmit === 'function') {
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      const text = input.value;
      if (!text.trim()) return;
      const kind = classifyUrgent(text);
      if (kind) {
        input.value = '';
        api.line('you', text.trim());
        onUrgent(kind);
        return;
      }
      if (state.busy) {
        // Not sent and not queued (N9): the text stays exactly as typed.
        api.line('producer', NOT_SENT_LINE, 'is-local');
        return;
      }
      input.value = '';
      onSubmit(text);
    });
  }

  const chosenModel = () => (state.models ?? []).find((m) => m.name === state.model) ?? null;

  function drawThink() {
    const choices = thinkChoices(chosenModel());
    thinkLabel.hidden = choices.length === 0;
    if (!choices.some((c) => c.value === state.think)) state.think = 'off';
    replaceChildren(thinkSelect, choices.map((c) => h('option', { value: c.value, text: c.label })));
    thinkSelect.value = state.think;
  }

  function drawModels() {
    if (!state.models) {
      replaceChildren(modelSelect, [h('option', { value: '', text: state.requested && !state.loaded ? 'Default model (list unavailable)' : 'Default model' })]);
      modelSelect.value = '';
      drawThink();
      return;
    }
    const rows = modelOptions(state.models, { defaultName: state.defaultName, tried: state.tried });
    replaceChildren(modelSelect, rows.map((r) => h('option', { value: r.value, text: r.label, title: r.title, disabled: r.disabled ? '' : undefined, dataset: { state: r.state } })));
    for (const opt of modelSelect.options) opt.disabled = rows.find((r) => r.value === opt.value)?.disabled === true;
    const usable = rows.filter((r) => !r.disabled);
    if (!usable.some((r) => r.value === state.model)) state.model = usable.find((r) => r.value === state.defaultName)?.value ?? usable[0]?.value ?? '';
    modelSelect.value = state.model;
    drawThink();
  }

  modelSelect.addEventListener('change', () => {
    state.model = modelSelect.value;
    remember(MODEL_KEY, state.model);
    if (!thinkChoices(chosenModel()).some((c) => c.value === state.think)) state.think = 'off';
    remember(THINK_KEY, state.think === 'off' ? '' : state.think);
    drawThink();
  });
  thinkSelect.addEventListener('change', () => {
    state.think = thinkSelect.value;
    remember(THINK_KEY, state.think === 'off' ? '' : state.think);
  });

  drawModels();

  function drawPrivacy() {
    for (const b of privacyButtons) b.setAttribute('aria-pressed', b.dataset.value === state.privacy ? 'true' : 'false');
    privacyExplainEl.textContent = state.privacy === null ? 'Reading your lyrics setting… Until then, timing only.' : privacyExplain(state.privacy);
    privacyBox.dataset.loaded = state.privacy === null ? 'false' : 'true';
  }
  const knownPrivacy = (v) => PRIVACY_CHOICES.some((c) => c.value === v);
  async function choosePrivacy(value) {
    if (state.privacySaving || value === state.privacy || !knownPrivacy(value)) return;
    const before = state.privacy;
    state.privacy = value;
    state.privacySaving = true;
    privacyStatus.textContent = '';
    drawPrivacy();
    try {
      const body = await fetchJson('/api/producer/privacy', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lyrics: value }) });
      if (body && knownPrivacy(body.lyrics)) state.privacy = body.lyrics;
      privacyStatus.textContent = `Saved: ${PRIVACY_CHOICES.find((c) => c.value === state.privacy).label}.`;
    } catch (err) {
      state.privacy = before;
      privacyStatus.textContent = `Could not save that choice (${clip(err?.message || 'no answer', 160)}). It is still ${before === null ? 'Timing only until your setting is read' : PRIVACY_CHOICES.find((c) => c.value === before).label}.`;
    } finally {
      state.privacySaving = false;
      drawPrivacy();
      for (const b of privacyButtons) b.disabled = state.busy;
    }
  }
  for (const b of privacyButtons) b.addEventListener('click', () => { void choosePrivacy(b.dataset.value); });

  function tick() {
    const seconds = Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000));
    thinkingText.textContent = `Thinking… ${state.thinkingModel ? `${state.thinkingModel} · ` : ''}${seconds} s`;
  }

  const api = {
    root, log, input, send, form, history, urgentStop,
    /** The model the next turn asks for, and its thinking level. An empty model means the server default. */
    selection() { return { model: state.model, think: thinkChoices(chosenModel()).some((c) => c.value === state.think) ? state.think : 'off' }; },
    /** The model list, fetched once the panel is first shown. A failure keeps the default usable. */
    async ensureModels() {
      void api.ensurePrivacy();
      if (state.requested) return;
      state.requested = true;
      try {
        const body = await fetchJson('/api/producer/models');
        if (!body || !Array.isArray(body.models)) throw new Error('the answer was not a model list');
        state.models = body.models;
        state.defaultName = typeof body.default === 'string' ? body.default : null;
        state.loaded = true;
        modelNote.textContent = '';
      } catch (err) {
        state.models = null;
        state.loaded = false;
        modelNote.textContent = `The model list is not available (${clip(err?.message || 'no answer', 160)}). The default model is still used.`;
      }
      drawModels();
    },
    /** The loaded lyrics setting: 'off', 'local' or 'local-cloud'. 'off' until the server has said otherwise. */
    privacy: () => state.privacy ?? 'off',
    /** Read the saved setting once, when the panel is first shown. A failure keeps the safe default. */
    async ensurePrivacy() {
      if (state.privacyRequested) return;
      state.privacyRequested = true;
      try {
        const body = await fetchJson('/api/producer/privacy');
        if (body && knownPrivacy(body.lyrics) && !state.privacySaving) state.privacy = body.lyrics;
        else if (!body || !knownPrivacy(body.lyrics)) state.privacy = 'off';
      } catch (err) {
        state.privacy = 'off';
        privacyStatus.textContent = `The lyrics setting could not be read (${clip(err?.message || 'no answer', 160)}). Timing only is used.`;
      }
      drawPrivacy();
    },
    /** A turn on `name` worked: it is "tested" from now on in this session. */
    markTried(name) {
      if (!name || state.tried.has(name)) return;
      state.tried.add(name);
      if (state.models) drawModels();
    },
    models: () => state.models,
    /** While a turn runs: the Thinking line (model and elapsed seconds). The input, Send and Stop stay on. */
    setBusy(busy, { model = '' } = {}) {
      if (busy === state.busy && model === state.thinkingModel) return;
      const was = state.busy;
      state.busy = busy;
      // The input, Send and Stop stay enabled while busy so an urgent word can be typed;
      // aria-busy on the form is the one signal that a turn is running.
      form.setAttribute('aria-busy', busy ? 'true' : 'false');
      modelSelect.disabled = busy;
      thinkSelect.disabled = busy;
      for (const b of privacyButtons) b.disabled = busy || state.privacySaving;
      thinking.hidden = !busy;
      if (busy) {
        if (!was) state.startedAt = Date.now();
        state.thinkingModel = model;
        tick();
        if (!state.timer) state.timer = globalThis.setInterval(tick, 1000);
      } else {
        if (state.timer) { globalThis.clearInterval(state.timer); state.timer = null; }
        state.thinkingModel = '';
        thinkingText.textContent = '';
      }
    },
    /** One line of the transcript. `you` is the musician's message. Returns its <li>. */
    line(role, text, extra = '') {
      const mine = role === 'you';
      const li = h('li', { class: `daw__talk-${mine ? 'you' : 'producer'}${extra ? ` ${extra}` : ''}`, text });
      const { index, dropped } = history.add(role, text, li);
      li.dataset.turn = String(index);
      log.dataset.lines = String(Number(log.dataset.lines || 0) + 1);
      log.append(li);
      for (const turn of dropped) for (const l of turn.lines) l.el?.remove();
      return li;
    },
    /** The small "<model> · <think> · <n> s" line under the Producer's turn. */
    finishTurn(meta) {
      const turn = history.turns.at(-1);
      if (!meta || !turn || turn.role !== 'producer') return;
      const li = turn.lines.at(-1)?.el;
      if (!li || turn.meta) return;
      const seconds = Number(meta.seconds);
      const text = [meta.model, meta.think ?? 'off', Number.isFinite(seconds) ? `${Math.round(seconds * 10) / 10} s` : null].filter(Boolean).join(' · ');
      if (!text) return;
      turn.meta = text;
      li.append(h('small', { class: 'daw__chat-meta', text }));
    },
    /** "Read the Living Score: N bars, timing only." under the Producer's turn, only when the server used one. */
    noteScore(text) {
      const turn = history.turns.at(-1);
      if (!text || !turn || turn.role !== 'producer' || turn.score) return;
      const li = turn.lines.at(-1)?.el;
      if (!li) return;
      turn.score = text;
      li.append(h('small', { class: 'daw__chat-score', text }));
    },
    /** New or Open: a different project, a new conversation. */
    clear() {
      history.clear();
      log.replaceChildren();
      log.dataset.lines = '0';
    },
    announce: onAnnounce,
    dispose() { if (state.timer) globalThis.clearInterval(state.timer); state.timer = null; },
  };
  return api;
}
