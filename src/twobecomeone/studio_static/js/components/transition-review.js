import { createElement as h } from '../dom.js';
import { beatsToSeconds, secondsToBeats } from '../arrangement/time-math.js';

const button = text => h('button', { type: 'button', class: 'button', text });
const db = v => v === null ? '−∞' : v.toFixed(1);
const clock = t => {
  const tenths = Math.round(t * 10);
  return Math.floor(tenths / 600) + ':' + (tenths % 600 / 10).toFixed(1).padStart(4, '0');
};

export function fadeAlternative(project, row, longer) {
  const clip = project.clips.find(c => c.id === row.clipId);
  const bpm = project.transport.masterBpm;
  const key = row.edge === 'in' ? 'fadeInBeats' : 'fadeOutBeats';
  const args = { clipId: clip.id, fadeInBeats: clip.fadeInBeats, fadeOutBeats: clip.fadeOutBeats };
  const room = clip.durationBeats - clip.fadeInBeats - clip.fadeOutBeats;
  const old = args[key];
  const next = longer ? old + Math.min(room, secondsToBeats(0.5, bpm)) : old / 2;
  if (Math.abs(next - old) < secondsToBeats(0.005, bpm)) return null;
  args[key] = next;
  const seconds = beats => beatsToSeconds(beats, bpm).toFixed(3);
  return { command: { name: 'setClipFades', args }, label: `${seconds(old)} → ${seconds(next)} s` };
}

function reading(row) {
  const level = (name, before, after) => h('div', { class: 'handoff__reading' }, [
    h('span', { text: name }),
    ...[before, after].map(v => h('span', { class: 'handoff__level', text: db(v),
      style: { '--fill': (v === null ? 0 : Math.max(0, Math.min(100, (v + 60) / 0.6))) + '%' } })),
  ]);
  return h('div', { class: 'handoff__metrics' }, [
    h('div', { class: 'handoff__reading' }, ['RMS · dBFS', 'Before', 'After'].map(text => h('strong', { text }))),
    level('Mix', row.before, row.after), level('Below 180 Hz', row.lowBefore, row.lowAfter),
    h('span', { text: row.flags.join(' · ') || 'No flags in this window' }),
  ]);
}

export function transitionReview({ session, request, play, busy, added }) {
  const root = h('section', { class: 'handoff', hidden: true, 'aria-label': 'Transition review' });
  let token = 0;
  function reset() {
    token++;
    root.hidden = true;
    root.replaceChildren();
  }
  async function show(id) {
    reset();
    const run = token;
    const [draft, report] = await Promise.all([request('/' + id), request('/' + id + '/transitions')]);
    if (run !== token) return;
    root.hidden = false;
    const rows = report.items;
    if (!rows.length) {
      root.textContent = 'No internal clip edges with half a second of audio on each side.';
      return;
    }
    const choose = h('select', { 'aria-label': 'Transition to review' }, rows.map((r, i) =>
      h('option', { value: String(i), text: `${r.flags.length ? '△ ' : ''}${clock(r.at)} · ${r.lane} · ${r.edge}` })));
    choose.selectedIndex = Math.max(0, rows.findIndex(r => r.flags.length));
    const body = h('div', { class: 'handoff__body' });
    root.append(choose, h('span', { text: 'Half a second either side · △ check by ear' }), body);
    function draw() {
      const row = rows[choose.selectedIndex];
      const hear = button('Hear A');
      const from = Math.max(0, row.at - 3);
      hear.onclick = () => play(id, draft.name, from);
      const result = h('div', { class: 'handoff__result', role: 'status' });
      const actions = h('div', { class: 'handoff__actions' }, [hear]);
      const longer = fadeAlternative(draft.project, row, true);
      const shorter = fadeAlternative(draft.project, row, false);
      const select = h('select', { 'aria-label': 'Alternative fade' });
      // An entry that coincides with a dip needs a different first experiment
      // from one that coincides with a swell. Keep both choices available.
      const soften = row.edge === 'in' ? row.jump > 0 : row.jump < 0;
      const options = (soften ? [longer, shorter] : [shorter, longer]).filter(Boolean);
      for (const alt of options) {
        select.append(h('option', { text: `Fade ${row.edge} · ${alt.label}` }));
      }
      if (options.length) {
        select.onchange = () => result.replaceChildren();
        const render = button('Render B');
        actions.append(select, render);
        render.onclick = async () => {
          const alt = options[select.selectedIndex];
          busy(true);
          render.disabled = select.disabled = choose.disabled = true;
          result.textContent = 'Rendering a separate private take…';
          try {
            const name = draft.name.slice(0, 90) + ' · B ' + clock(row.at) + ' ' + row.edge;
            const b = await session.createAudition(name, { project: draft.project, commands: [alt.command] });
            if (run !== token) return;
            added(b);
            const updated = await request('/' + b.id + '/transitions');
            if (run !== token) return;
            const match = updated.items.find(x => x.clipId === row.clipId && x.edge === row.edge);
            if (!match) throw new Error('The revised boundary is unavailable.');
            const compare = button('Hear B');
            compare.onclick = () => play(b.id, name, from);
            const delta = row.jump === null || match.jump === null ? 'One side is silent.'
              : `Absolute step · A ${Math.abs(row.jump)} dB → B ${Math.abs(match.jump)} dB`;
            result.replaceChildren(h('strong', { text: 'B · ' + alt.label }), reading(match), delta, compare);
          } catch (err) { if (run === token) result.textContent = err.message; }
          finally {
            render.disabled = select.disabled = choose.disabled = false;
            busy(false);
          }
        };
      }
      body.replaceChildren(h('div', {}, [
        h('strong', { text: 'A · ' + clock(row.at) + (row.jump === null ? '' : ` · ${row.jump > 0 ? '+' : ''}${row.jump} dB`) }),
        reading(row),
        h('span', { text: row.overlaps.length ? 'Clips across this edge · ' + row.overlaps.join(', ') : 'No other clip spans this edge' }),
        actions,
      ]), result);
    }
    choose.onchange = draw;
    draw();
  }
  return { root, show, reset };
}
