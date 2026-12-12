// One Studio, one source transcript per exact vocal set. Never enters chat or ProjectState.
import { createElement as h } from '../dom.js';
import { vocalPlan } from '../arrangement/vocal-map.js';

const records = new Map();
const listeners = new Set();
export const wordsFor = id => records.get(id)?.words ?? [];
export const lyricNote = id => records.get(id)?.note || 'Open Lyric Lens in Producer to add words.';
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

export function lyricControls(session, json, offerPlan) {
  const button = (text, onclick) => h('button', { type: 'button', class: 'button', text, onclick });
  const select = h('select', { 'aria-label': 'Lead vocal clip', style: { width: '100%' } });
  const note = h('p', { class: 'daw__ins-sub', role: 'status' });
  const result = h('p', { role: 'status' });
  const editor = h('textarea', { rows: 6, 'aria-label': 'Timed words', placeholder: '0.25 0.80 Hello', style: { width: '100%' } });
  const sets = new Map();
  const selected = () => sets.get(select.value);
  const pending = new Set();
  const drafts = new Map();
  editor.oninput = () => drafts.set(selected(), editor.value);
  const update = () => {
    const id = selected();
    note.textContent = id ? lyricNote(id) : 'Place a vocal stem to begin.';
    editor.value = drafts.get(id) ?? wordsFor(id).map(t => `${t.start} ${t.end} ${t.w}`).join('\n');
    editor.disabled = save.disabled = transcribe.disabled = !id || pending.has(id);

  };
  async function request(id, method, words) {
    if (!id || pending.has(id)) return;
    pending.add(id);
    const prior = records.get(id);
    records.set(id, { ...prior, note: method === 'POST' ? 'Transcribing locally…' : 'Loading words…' });
    if (selected() === id) {
      note.textContent = lyricNote(id);
      editor.disabled = save.disabled = transcribe.disabled = true;
    }
    try {
      const options = words ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words }) } : { method };
      const data = await json('/api/stem-sets/' + encodeURIComponent(id) + '/lyrics', options);
      if (!Array.isArray(data?.words)) throw Error('Lyrics unavailable. Check the Studio server.');
      if (words) drafts.delete(id);
      records.set(id, data);
      if (selected() === id) update();
    } catch (err) {
      records.set(id, { ...prior, note: err.message });
    } finally {
      pending.delete(id);
      if (selected() === id) {
        note.textContent = lyricNote(id);
        editor.disabled = save.disabled = transcribe.disabled = false;
      }
      for (const fn of listeners) fn(id);
    }
  }
  const transcribe = button('Transcribe locally', () => {
    if (drafts.has(selected())) { note.textContent = 'Save your timed words before transcribing.'; return; }
    void request(selected(), 'POST');
  });
  const save = button('Save timed words', () => {
    try { void request(selected(), 'PUT', timedWords(editor.value)); }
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
  const actions = (...nodes) => h('div', { class: 'daw__ins-actions' }, nodes);
  const root = h('details', { class: 'daw__lyric-controls' }, [
    h('summary', { text: 'Lyric Lens' }),
    h('p', { class: 'daw__ins-sub', text: 'Choose each voice to transcribe, then choose your lead. Hold the bubble on a vocal clip to read three bars.' }),
    select, note, transcribe,
    h('details', {}, [h('summary', { text: 'Edit timed words' }),
      h('p', { text: 'One word per line with start and end in original file seconds. Saving replaces the transcript for this vocal across projects.' }),
      editor, save]),
    actions(button('Lead & backing', () => propose('lead')), button('Duet', () => propose('duet'))), result,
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
  return { root, sync };
}
