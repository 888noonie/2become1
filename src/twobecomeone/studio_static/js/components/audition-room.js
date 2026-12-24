import { createElement as h } from '../dom.js';
import { memoryCommands } from '../arrangement/musical-memory.js';

const button = (text, onclick) => h('button', { type: 'button', class: 'button', text, onclick });

export function auditionRoom({ session, request, listen, select, refresh, fail }) {
  const root = h('section', { class: 'audition', 'aria-label': 'Audition Room' });
  const cards = h('div', { class: 'audition__cards' });
  const feedback = h('div', { class: 'audition__bar' });
  const page = h('span');
  const previous = button('Previous', () => { start -= 3; draw(); });
  const next = button('Next', () => { start += 3; draw(); });
  const filter = button('★ Keepers', () => {
    onlyKept = !onlyKept;
    filter.setAttribute('aria-pressed', String(onlyKept));
    start = 0;
    draw();
  });
  filter.setAttribute('aria-pressed', 'false');
  const message = h('span', { role: 'status' });
  root.append(h('div', { class: 'audition__bar' }, [
    h('strong', { text: 'Audition Room' }), filter, previous, page, next,
    button('Refresh drafts', () => refresh().catch(fail)),
  ]), cards, h('details', {}, [
    h('summary', { text: 'Musical memory' }),
    h('p', { text: 'Remember levels across songs on this Studio. Choose Original to forget a level. Ask the Producer “audition with my sound” or try these levels on a draft below.' }),
    feedback,
  ]), message);
  let items = [], memory = { keepers: [], levels: {} }, start = 0, onlyKept = false;
  let pending = false;

  async function remember(key, value) {
    if (pending) return;
    pending = true;
    feedback.inert = cards.inert = true;
    try {
      memory = await request('/memory', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value }),
      });
      message.textContent = key.length === 32 ? (value ? 'Marked as a keeper.' : 'Keeper removed.')
        : (value ? 'Remembered ' + key + ' ' + value + ' dB.' : 'Forgot ' + key + ' preference.');
    } catch (err) { fail(err); }
    finally { pending = false; feedback.inert = cards.inert = false; draw(); }
  }

  const waves = new Map();
  function card(item) {
    const id = item.id;
    const kept = memory.keepers.includes(id);
    const star = button(kept ? '★ Keeper' : '☆ Keep', () => remember(id, kept ? 0 : 1));
    star.setAttribute('aria-pressed', String(kept));
    const wave = h('div', { class: 'audition__wave', 'aria-hidden': 'true' });
    if (!waves.has(id)) waves.set(id, request('/' + id + '/waveform'));
    waves.get(id).then(({ peaks }) => {
      wave.replaceChildren(...peaks.map(v => h('i', { style: { height: Math.sqrt(v) * 100 + '%' } })));
    }).catch(() => { waves.delete(id); wave.textContent = 'Waveform unavailable'; });
    const save = button('Add to Open saved', async () => {
      save.disabled = true;
      try {
        const saved = await request('/' + id + '/promote', { method: 'POST' });
        message.textContent = 'Open “' + saved.name + '” from Saved arrangements. Your current edit is unchanged.';
        save.textContent = 'Saved copy ✓';
      } catch (err) { fail(err); save.disabled = false; }
    });
    const remix = button('Try my levels', async () => {
      remix.disabled = true;
      root.inert = true;
      try {
        const { project } = await request('/' + id);
        const commands = memoryCommands(project, memory.levels);
        if (!commands.length) throw new Error('No matching levels to change. Choose levels under Musical memory.');
        message.textContent = 'Rendering a separate take…';
        const result = await session.createAudition(item.name.slice(0, 105) + ' · My sound', { project, commands });
        await refresh(result);
        message.textContent = commands.length + ' clip levels changed in the new take.';
      } catch (err) { message.textContent = err.message; }
      finally { remix.disabled = false; root.inert = false; }
    });
    return h('article', { class: 'audition__card' }, [
      h('strong', { text: item.name }),
      h('small', { text: new Date(item.savedAt * 1000).toLocaleString() + ' · ' + item.clipCount + ' clips' }),
      wave, h('div', { class: 'audition__bar' }, [
        button('▶ Play', () => { select(id); listen(id, item.name); }), star,
        button('Review', () => select(id, true)), remix, save,
      ]),
    ]);
  }

  function draw() {
    const visible = onlyKept ? items.filter(x => memory.keepers.includes(x.id)) : items;
    start = Math.max(0, Math.min(start, 3 * Math.floor((visible.length - 1) / 3)));
    previous.disabled = start === 0;
    next.disabled = start + 3 >= visible.length;
    page.textContent = visible.length ? (start + 1) + '–' + Math.min(start + 3, visible.length) + ' of ' + visible.length : 'No drafts here yet';
    cards.replaceChildren(...visible.slice(start, start + 3).map(card));
    feedback.replaceChildren(...['vocals', 'drums', 'bass', 'other'].map(role => {
      const choice = h('select', { 'aria-label': role + ' preference' }, [
        h('option', { value: '-1', text: 'Softer −1 dB' }), h('option', { value: '0', text: 'Original' }),
        h('option', { value: '1', text: 'Louder +1 dB' }),
      ]);
      choice.value = String(memory.levels[role] || 0);
      choice.onchange = () => remember(role, Number(choice.value));
      return h('label', {}, [role + ' ', choice]);
    }));
  }
  return { root, add(item) { items.unshift(item); start = 0; draw(); },
    show(rows, choices) {
      items = rows;
      memory = choices;
      start = 0;
      onlyKept = false;
      filter.setAttribute('aria-pressed', 'false');
      draw();
    } };
}
