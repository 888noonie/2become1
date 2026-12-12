import { createElement as h } from '../dom.js';
import { previewPage } from '../arrangement/eclipse.js';

// Project-local controls only. A slot holds the usual versioned save document.
// PCM and pending downloads never enter a slot or the Producer's context.
export function snapshotControls(session, region) {
  const status = h('p', { role: 'status', class: 'daw__note' });
  const rows = h('div');
  const link = h('a', { hidden: true, download: 'snapshot-comparison.html', text: 'Download Eclipse comparison' });
  const root = h('details', { class: 'daw__snapshots' }, [
    h('summary', { text: 'Snapshots' }), rows, status, link,
  ]);
  let project, engine, ticket = 0;
  const endpoint = () => '/api/arrangements/' + encodeURIComponent(project) + '/snapshots';
  function clearDownload() {
    if (link.href) URL.revokeObjectURL(link.href);
    link.removeAttribute('href');
    link.hidden = true;
  }
  async function request(path, init) {
    const response = await session.deps.fetchImpl(endpoint() + path, init);
    if (response.status === 204) return;
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || 'Snapshot unavailable.');
    return data;
  }
  async function run(action) {
    const id = ++ticket;
    const current = () => id === ticket && project === session.projectId && engine === session.edit;
    clearDownload();
    rows.inert = true;
    status.textContent = 'Working…';
    try {
      const message = await action(current);
      if (current()) status.textContent = message;
    } catch (error) {
      if (current()) status.textContent = error.message;
    } finally {
      if (current()) rows.inert = false;
    }
  }
  const button = (text, action) => {
    const element = h('button', { type: 'button', class: 'button', text });
    element.addEventListener('click', () => run(action));
    return element;
  };
  async function refresh(current, message = '') {
    const { items } = await request('');
    if (!current()) return;
    rows.replaceChildren();
    for (const slot of ['1', '2']) {
      const saved = items.find(item => item.id === slot);
      const name = h('input', { 'aria-label': 'Name for snapshot ' + slot, maxlength: '80', placeholder: 'Snapshot ' + slot });
      name.value = saved?.name ?? '';
      const path = '/' + slot;
      const row = h('div', { class: 'daw__project', role: 'group', 'aria-label': 'Snapshot ' + slot }, [
        h('strong', { text: slot }), name,
        button(saved ? 'Replace snapshot' : 'Save snapshot', async live => {
          const label = name.value.trim();
          if (!label) return 'Give this snapshot a name.';
          if (saved && !window.confirm('Replace “' + saved.name + '”?')) return 'Snapshot unchanged.';
          const document = JSON.parse(session.edit.serialize());
          document.transport.isPlaying = false;
          await request(path, {
            method: 'PUT', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: label, project: document }),
          });
          if (live()) return refresh(live, 'Snapshot saved. Your main save is unchanged.');
        }),
      ]);
      if (saved) row.append(
        button('Recall ' + saved.name, async live => {
          const revision = engine.revision;
          const alive = () => live() && revision === engine.revision && !session.pendingTransitions;
          const data = await request(path);
          if (!alive()) return 'The arrangement changed. Try again.';
          const candidate = await session.prepareSnapshot(data.project, alive);
          if (!alive()) return 'The arrangement changed. Try again.';
          session.restoreSnapshot(candidate);
          return 'Recalled “' + data.name + '”.';
        }),
        button('Delete', async live => {
          if (!window.confirm('Delete “' + saved.name + '”?')) return 'Snapshot unchanged.';
          await request(path, { method: 'DELETE' });
          if (live()) return refresh(live, 'Snapshot deleted.');
        }),
      );
      rows.append(row);
    }
    if (items.length === 2) rows.append(button('Compare selected bars', compare));
    return message || 'Snapshots save separately. Select up to 30 seconds on the ruler to compare two versions.';
  }
  async function compare(live) {
    const span = region();
    if (!span) return 'Drag across the ruler to select a passage.';
    const revision = engine.revision;
    const alive = () => live() && engine.revision === revision && !session.pendingTransitions
      && JSON.stringify(span) === JSON.stringify(region());
    const { startBeat, endBeat, trackIndices } = span;
    const { masterBpm, timeSignature } = engine.state.transport;
    if (endBeat - startBeat > masterBpm / 2) return 'Select up to 30 seconds.';
    const takes = [];
    for (const slot of ['1', '2']) {
      const data = await request('/' + slot);
      if (!alive()) return 'The selection changed. Try again.';
      const { state, staged } = await session.prepareSnapshot(data.project, alive);
      if (state.transport.masterBpm !== masterBpm || String(state.transport.timeSignature) !== String(timeSignature)) {
        return 'The snapshots and current arrangement need the same tempo and meter.';
      }
      const mix = await session.renderExcerpt(state, {
        staged, startBeat, endBeat, tracks: trackIndices, maxRenderSeconds: 90,
      });
      if (!alive()) return 'The selection changed. Try again.';
      takes.push({ ...mix, label: data.name });
    }
    const response = await session.deps.fetchImpl('/assets/eclipse.txt');
    if (!response.ok) throw new Error('Eclipse player unavailable.');
    const template = await response.text();
    if (!alive()) return 'The selection changed. Try again.';
    const title = 'Bars ' + (1 + startBeat / timeSignature[0]) + ' to ' + (1 + endBeat / timeSignature[0])
      + (trackIndices.length === 1 ? ' · Lane ' + (trackIndices[0] + 1) : ' · Full mix');
    link.href = URL.createObjectURL(previewPage(template, {
      title, takes, sampleRate: takes[0].sampleRate, span: { startFrame: 0, endFrame: takes[0].l.length },
    }));
    link.hidden = false;
    return title + ' · This offline page contains audio from both snapshots.';
  }
  function sync() {
    if (engine === session.edit && project === session.projectId) return;
    ticket++;
    clearDownload();
    project = session.projectId;
    engine = session.edit;
    rows.replaceChildren();
    rows.inert = false;
    status.textContent = project ? '' : 'Save the arrangement first to enable its two snapshot slots.';
    if (root.open && project) run(refresh);
  }
  root.addEventListener('toggle', () => {
    if (root.open && project && !rows.children.length && !rows.inert) run(refresh);
  });
  return { root, sync, dispose() { ticket++; clearDownload(); } };
}
