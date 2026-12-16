// One Studio, one source transcript per exact vocal set. Never enters chat or ProjectState.
import { createElement as h } from '../dom.js';
import { vocalPlan } from '../arrangement/vocal-map.js';

const records = new Map();
const listeners = new Set();
// Transcribe and read requests in flight per vocal (id -> 'POST' | 'GET'). A Save is never in here:
// it stays available while a transcription runs. Shared by every Lyric Lens in this page.
const busy = new Map();
// Save generation per vocal: bumped when a Save starts, so a slower POST/GET never replaces saved words.
const saveGen = new Map();
const savesInFlight = new Map();
const savesApplied = new Map();
const savesRunning = new Map(); // id -> Set of save generations in flight
// A read or transcription that finished while a Save was in flight waits here until that Save settles.
const heldResults = new Map();
// A read is older than saved words when a Save that began before it ended, or was running when it began, has landed.
const staleRead = (id, from) => (savesApplied.get(id) ?? 0) >= from;
const BUSY_NOTE = { POST: 'Transcribing locally…', GET: 'Loading words…' };
export const wordsFor = id => records.get(id)?.words ?? [];
export const lyricNote = id => BUSY_NOTE[busy.get(id)] || records.get(id)?.note || 'Open Lyric Lens in Producer to add words.';
export function subscribeLyrics(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function timedWords(text) {
  return text.trim().split(/\r?\n/).map((line, i) => {
    const match = line.trim().match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(.+)$/);
    if (!match || +match[2] <= +match[1]) throw Error(`Line ${i + 1} needs start seconds, end seconds and a word.`);
    return { start: +match[1], end: +match[2], w: match[3], p: 1 };
  });
}

// `score` is the Living Score controller (open(), subscribe(fn), info()); the Arrangement panel
// puts it on the session as `session.livingScore`, so the Producer mount needs no new parameter.
export function lyricControls(session, json, offerPlan, score = null) {
  const button = (text, onclick) => h('button', { type: 'button', class: 'button', text, onclick });
  const select = h('select', { 'aria-label': 'Lead vocal clip', style: { width: '100%' } });
  const note = h('p', { class: 'daw__ins-sub', role: 'status' });
  const result = h('p', { role: 'status' });
  const editor = h('textarea', { rows: 6, 'aria-label': 'Timed words', placeholder: '0.25 0.80 Hello', style: { width: '100%' } });
  const sets = new Map();
  const selected = () => sets.get(select.value);
  const drafts = new Map();
  editor.oninput = () => drafts.set(selected(), editor.value);
  const update = () => {
    const id = selected();
    note.textContent = id ? lyricNote(id) : 'Place a vocal stem to begin.';
    // Assign only a change: a response must not move the caret while the musician types.
    const text = drafts.get(id) ?? wordsFor(id).map(t => `${t.start} ${t.end} ${t.w}`).join('\n');
    if (editor.value !== text) editor.value = text;
    editor.disabled = save.disabled = !id;
    transcribe.disabled = !id || busy.has(id);
  };
  // Only the controls and note move on a response. The editor text is rewritten only by update(),
  // which prefers the unsaved draft, and only while this vocal is the selected one.
  const refreshControls = id => {
    if (selected() !== id) return;
    note.textContent = lyricNote(id);
    transcribe.disabled = busy.has(id);
  };
  async function request(id, method, words, savedText) {
    if (!id) return;
    const isSave = method === 'PUT';
    if (!isSave && busy.has(id)) return;
    const startGen = saveGen.get(id) ?? 0;
    const running = savesRunning.get(id) ?? new Set();
    savesRunning.set(id, running);
    const readFrom = running.size ? Math.min(...running) : startGen + 1;
    let myGen = 0, failure = null;
    if (isSave) {
      myGen = startGen + 1;
      saveGen.set(id, myGen);
      running.add(myGen);
      savesInFlight.set(id, (savesInFlight.get(id) ?? 0) + 1);
    } else busy.set(id, method);
    refreshControls(id);
    try {
      const options = words ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words }) } : { method };
      const data = await json('/api/stem-sets/' + encodeURIComponent(id) + '/lyrics', options);
      if (!Array.isArray(data?.words)) throw Error('Lyrics unavailable. Check the Studio server.');
      if (isSave) {
        // A Save always applies, unless a newer Save already landed.
        if (myGen > (savesApplied.get(id) ?? 0)) {
          savesApplied.set(id, myGen);
          records.set(id, data);
        }
        // Clear only what was actually saved: text typed meanwhile stays as the draft.
        if (drafts.get(id) === savedText) drafts.delete(id);
      } else if (savesInFlight.get(id)) {
        heldResults.set(id, { data, readFrom }); // decided when the running Save settles
      } else if (!staleRead(id, readFrom)) {
        records.set(id, data);
      }
      if (selected() === id) update();
    } catch (err) {
      failure = err;
      records.set(id, { ...records.get(id), note: err.message });
    } finally {
      if (isSave) {
        savesInFlight.set(id, savesInFlight.get(id) - 1);
        running.delete(myGen);
        const held = heldResults.get(id);
        if (held && !savesInFlight.get(id)) {
          heldResults.delete(id);
          // The Save failed or an older one finished: keep the words that were read, unless saved words landed.
          if (!staleRead(id, held.readFrom)) records.set(id, failure ? { ...held.data, note: failure.message } : held.data);
          if (selected() === id) update();
        }
      } else busy.delete(id);
      refreshControls(id);
      for (const fn of listeners) fn(id);
    }
  }
  const transcribe = button('Transcribe locally', () => {
    if (drafts.has(selected())) { note.textContent = 'Save your timed words before transcribing.'; return; }
    void request(selected(), 'POST');
  });
  const save = button('Save timed words', () => {
    try { const text = editor.value;
      void request(selected(), 'PUT', timedWords(text), text); }
    catch (err) { note.textContent = err.message; }
  });
  select.onchange = () => { result.textContent = ''; update(); };
  function propose(mode) {
    sync();
    try {
      const plan = vocalPlan(session.state, wordsFor, mode, select.value);
      result.textContent = plan.commands.length ? offerPlan(plan) : plan.lines.join(' ');
    } catch (err) { result.textContent = err.message; }
  }
  const living = () => score ?? session.livingScore ?? null;
  const scoreNote = h('p', { class: 'daw__ins-sub', role: 'status' });
  const scoreButton = button('Open Living Score', () => { living()?.open(); });
  const showScore = info => { scoreNote.textContent = info.text; };
  const hostScore = living();
  if (hostScore) { showScore(hostScore.info()); hostScore.subscribe(showScore); } else { scoreButton.disabled = true; scoreNote.textContent = 'The Living Score is not available here: it opens from the Arrangement.'; }
  const actions = (...nodes) => h('div', { class: 'daw__ins-actions' }, nodes);
  const root = h('details', { class: 'daw__lyric-controls' }, [
    h('summary', { text: 'Lyric Lens' }),
    h('p', { class: 'daw__ins-sub', text: 'Choose each voice to transcribe, then choose your lead. Hold the bubble on a vocal clip to read three bars.' }),
    select, note, transcribe,
    h('details', {}, [h('summary', { text: 'Edit timed words' }),
      h('p', { text: 'One word per line with start and end in original file seconds. Saving replaces the transcript for this vocal across projects.' }),
      editor, save]),
    actions(button('Lead & backing', () => propose('lead')), button('Duet', () => propose('duet'))), result,
    h('div', { class: 'daw__score-launch' }, [scoreButton, scoreNote]),
  ]);
  let signature;
  function sync() {
    const state = session.state;
    const clips = (state.clips ?? []).filter(c => state.assets[c.assetId]?.source?.role === 'vocals');
    const rows = clips.map(c => {
      const src = state.assets[c.assetId].source;
      return [c.id, src.stemSetId, `Lane ${c.trackIndex + 1} · ${src.title || 'Vocal'} · beat ${c.timelineStartBeat + 1}`];
    }).filter(row => row[1]);
    const key = JSON.stringify(rows);
    if (key === signature) return;
    signature = key;
    const old = select.value;
    sets.clear();
    select.replaceChildren(...rows.map(([value, id, text]) => {
      sets.set(value, id);
      return h('option', { value, text });
    }));
    if (sets.has(old)) select.value = old;
    result.textContent = '';
    update();
    for (const id of sets.values()) if (!records.has(id)) void request(id, 'GET');
  }
  root.ontoggle = sync;
  // A chat turn can arrive before the panel's next periodic sync. Join
  // existing reads only. Never start or wait for a transcription job.
  function readyForScore(signal) {
    sync();
    const ids = new Set(sets.values());
    const loading = () => [...ids].some(id => busy.get(id) === 'GET');
    if (signal.aborted || !loading()) return;
    return new Promise(resolve => {
      const done = () => {
        unsubscribe();
        signal.removeEventListener('abort', done);
        resolve();
      };
      const unsubscribe = subscribeLyrics(() => { if (!loading()) done(); });
      signal.addEventListener('abort', done, { once: true });
    });
  }
  return { root, sync, readyForScore };
}
