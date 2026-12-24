import { auditionRoom } from './audition-room.js';
// Private auditions use the Studio preview player and the export renderer.
import { transitionReview } from './transition-review.js';
import { createElement as h } from '../dom.js';

let preview;
export function useAuditionAudio(controller) { preview = controller; }

export function soundcheckControls(session, title) {
  const toggle = h('button', { type: 'button', class: 'button', text: 'Soundcheck', 'aria-expanded': 'false' });
  const status = h('span', { role: 'status' });
  const render = h('button', { type: 'button', class: 'button button--primary', text: 'Render private draft' });
  const list = h('select', { 'aria-label': 'Private auditions' });
  const play = h('button', { type: 'button', class: 'button', text: 'Listen' });
  const inspect = h('button', { type: 'button', class: 'button', text: 'Check transitions' });
  const panel = h('section', { class: 'daw__project', hidden: true, 'aria-label': 'Soundcheck' }, [
    render, list, play, inspect, status,
  ]);
  const request = async (suffix = '', options) => {
    const res = await session.deps.fetchImpl('/api/auditions' + suffix, options);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.error?.message || (res.status === 404
        ? 'Soundcheck unavailable. Save your work and restart Studio with the latest code.'
        : `Soundcheck unavailable (${res.status})`));
    }
    return res.json();
  };
  const describe = draft => {
    const m = draft.measures;
    status.textContent = `${m.durationSec.toFixed(1)} s · sample peak ${m.samplePeakDbfs ?? '−∞'} dBFS · RMS ${m.rmsDbfs ?? '−∞'} dBFS`;
  };
  const fail = err => { status.textContent = err.message; };
  function listen(id, name, from = 0) {
    if (!id || !preview) return;
    preview.play({ kind: 'preview', jobId: id, title: name, url: `/api/auditions/${id}/audio` });
    if (from) preview.seek(from);
  }
  const option = item => h('option', {
    value: item.id, text: `${item.name} · ${new Date(item.savedAt * 1000).toLocaleString()}`,
  });
  const review = transitionReview({
    session, request, play: listen,
    added(item) { list.append(option(item)); room.add(item); },
    busy,
  });
  const room = auditionRoom({ session, request, listen, refresh, fail,
    select(id, check) {
      if (list.disabled) return;
      list.value = id;
      list.onchange();
      if (check) inspect.onclick();
    },
  });
  function busy(value) {
    room.root.inert = toggle.disabled = render.disabled = list.disabled = value;
    play.disabled = inspect.disabled = value || !list.value;
  }
  panel.append(review.root, room.root);
  inspect.onclick = () => review.show(list.value).catch(fail);
  let reading = 0;
  async function refresh(created) {
    const token = ++reading;
    review.reset();
    inspect.disabled = play.disabled = true;
    list.disabled = true;
    const [{ items }, memory] = await Promise.all([request(), request("/memory")]);
    if (token !== reading) return;
    room.show(items, memory);
    list.disabled = false;
    list.replaceChildren(...items.map(option));
    if (created) list.value = created.id;
    inspect.disabled = play.disabled = !list.value;
    if (created) describe(created);
    else status.textContent = 'Render the current arrangement privately. Open saved and the Library stay unchanged.';
  }
  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden && !render.disabled) refresh().catch(fail);
  };
  list.onchange = async () => {
    review.reset();
    status.textContent = 'Reading draft…';
    const token = ++reading;
    try {
      const draft = await request('/' + list.value);
      if (token === reading) describe(draft);
    } catch (err) { if (token === reading) fail(err); }
  };
  play.onclick = () => listen(list.value, list.selectedOptions[0]?.textContent);
  render.onclick = async () => {
    review.reset();
    busy(true);
    ++reading;
    status.textContent = 'Rendering the whole draft…';
    try {
      const created = await session.createAudition(title());
      await refresh(created);
    } catch (err) { fail(err); }
    finally { busy(false); }
  };
  return { toggle, panel };
}
