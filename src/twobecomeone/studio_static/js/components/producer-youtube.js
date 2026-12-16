import { createElement as h } from '../dom.js';

const roles = ['vocals', 'drums', 'bass', 'other'];
const delay = () => new Promise(resolve => setTimeout(resolve, 1500));

function post(value, signal) {
  return { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value), signal };
}

// Import queues auto separation itself. Follow that job and verify the files
// before offering a source handle. Never substitute a centre/sides split.
export async function importCandidate(json, url, signal, report, current, pause = delay) {
  const check = () => {
    if (signal.aborted || !current()) throw Error('The session changed. Check Activity for any queued jobs.');
  };
  const deadline = Date.now() + 3600000;
  async function wait(job) {
    while (['queued', 'running'].includes(job.status)) {
      check();
      if (Date.now() > deadline) throw Error('Stopped waiting. Check Activity for progress.');
      report(job.message || job.status);
      await pause();
      check();
      job = await json('/api/jobs/' + encodeURIComponent(job.id), { signal });
    }
    check();
    if (job.status !== 'complete') throw Error(job.error || job.message || 'Job failed.');
    return job.result;
  }
  check();
  const result = await wait(await json('/api/imports/youtube', post({ url }, signal)));
  if (!result?.track_id) throw Error('Import returned no recording.');
  const trackId = result.track_id;
  const path = '/api/tracks/' + encodeURIComponent(trackId);
  const jobs = await json('/api/jobs?kind=separate&limit=100', { signal });
  const active = jobs.items.find(j => j.request?.track_id === trackId && ['running', 'queued'].includes(j.status));
  if (active) await wait(active);
  async function quad() {
    const { variants } = await json(path + '/stems', { signal });
    const stems = variants.filter(v => v.method === 'demucs' && v.audio_url && v.stem_set_id);
    return stems.find(s => roles.every(r => stems.some(v => v.stem_set_id === s.stem_set_id && v.name === r)));
  }
  let stem = await quad();
  if (!stem && !active) {
    check();
    await wait(await json(path + '/separations', post({ method: 'demucs' }, signal)));
    stem = await quad();
  }
  check();
  if (!stem) throw Error('The recording is in Library but four Demucs stems are unavailable.');
  return { trackId, stemSetId: stem.stem_set_id };
}

export function youtubeFallback(json, choose) {
  const query = h('input', { type: 'search', maxlength: 120, placeholder: 'deep house instrumental 123 BPM',
    style: { width: '100%', minHeight: '44px' } });
  const results = h('div', { 'aria-live': 'polite' });
  const root = h('details', { class: 'daw__ins-sub' }, [
    h('summary', { text: 'YouTube fallback in Jam' }),
    h('label', {}, ['If Producer returns no action, search YouTube with only these words. Leave blank to disable.', query]),
    results,
  ]);
  async function search(request, current) {
    root.open = true;
    results.textContent = 'Searching YouTube…';
    try {
      const { items, demucs } = await json('/api/producer/youtube-search', post({ query: request.query }, request.auth.signal));
      if (!current()) return;
      results.textContent = !demucs ? 'Local Demucs unavailable.' : items.length
        ? 'Check permission before importing. Tempo and fit are unverified. Stop ends the wait. Queued jobs can continue.'
        : 'No videos between 30 seconds and 10 minutes. Try different search words.';
      for (const item of items) {
        if (!/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(item.url)) continue;
        const link = h('a', { style: { display: 'block', minHeight: '44px' }, href: item.url, target: '_blank', rel: 'noopener noreferrer',
          text: item.title + ' · ' + item.channel + ' · ' + item.seconds + ' s' });
        const button = h('button', { type: 'button', class: 'button', style: { whiteSpace: 'normal', minHeight: '44px' }, text: 'I have permission · Import and arrange',
          onclick: () => {
            if (!current()) { results.textContent = 'Send a fresh request first.'; return; }
            results.replaceChildren();
            query.value = '';
            choose(request, item.url, current);
          } });
        results.append(h('p', { style: { overflowWrap: 'anywhere' } }, [link, demucs && button]));
      }
    } catch (err) {
      if (current()) results.textContent = err.message;
    }
  }
  return { root, search, query: () => query.value.trim(), reset: () => results.replaceChildren() };
}
