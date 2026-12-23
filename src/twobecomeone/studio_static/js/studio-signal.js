import { createElement } from './dom.js';

// The header follows the shared job store and the Producer's real controls.
// Other panels can request attention with data-prompt on an enabled button.
export function jobMessage(job, library, sourceName) {
  const req = job.request || {};
  const title = req.display_name || library.find(t => t.id === req.track_id)?.name || sourceName || req.original_name;
  const name = title ? ' “' + title + '”' : '';
  const youtube = req.source_kind === 'youtube';
  const verb = job.status === 'queued' ? 'Queued' : ({
    import: youtube ? 'Downloading' : 'Importing', separate: 'Processing stems', render: 'Rendering',
  })[job.kind] || job.message || job.kind;
  return verb + name + (youtube ? ' from YouTube' : '') + (job.progress > 0 ? ' · ' + Math.round(job.progress) + '%' : '');
}

export function mountSignal(store, listJobs, workspaceSidebar) {
  const line = createElement('span');
  const link = createElement('button', { class: 'signal-link', type: 'button' }, [line]);
  const pause = createElement('button', {
    type: 'button', class: 'signal-pause', 'aria-label': 'Pause scrolling', text: 'Ⅱ',
  });
  const signal = createElement('div', { class: 'studio-signal' }, [link, pause]);
  const sidebar = document.querySelector('#sidebar-open');
  sidebar.before(signal);
  const activity = document.querySelector('[data-route="activity"]');
  let target;
  let prompt;
  let frame;
  function update() {
    const { jobs, library } = store.getState();
    const active = jobs.items.filter(j => ['queued', 'running'].includes(j.status));
    const confirm = document.querySelector('.daw__confirm:not(.daw__analyzing) button:enabled');
    const action = confirm || document.querySelector('button[data-prompt]:enabled');
    const messages = active.map(j => {
      const source = jobs.items.find(item => item.kind === 'import' && item.result?.track_id &&
        item.result.track_id === j.request?.track_id);
      return jobMessage(j, library.items, source?.result?.name);
    });
    if (action) {
      messages.unshift(confirm ? 'Producer · ' + confirm.parentElement.getAttribute('aria-label')
        : action.dataset.prompt + ' · ' + action.textContent);
    }
    prompt = action;
    const tab = document.querySelector('button[data-tab="producer"]');
    const next = action ? [action, tab, sidebar].find(el => el?.getClientRects().length) || link : activity;
    if (next !== target) target?.classList.remove('signal-target');
    target = next;
    target.classList.toggle('signal-target', Boolean(messages.length));
    signal.classList.toggle('is-request', Boolean(action));
    const text = messages.join('     ✦     ') || 'Studio ready';
    if (line.textContent !== text) {
      line.textContent = text;
      link.title = text;
      link.setAttribute('aria-label', text + (action ? ' · Show Producer' : ' · Show Activity'));
    }
    signal.style.setProperty('--window', link.clientWidth + 'px');
    signal.classList.toggle('is-long', line.scrollWidth > link.clientWidth - 4);
  }
  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      update();
    });
  }
  link.onclick = () => {
    if (!prompt) activity.click();
    else if (!prompt.getClientRects().length) {
      const surface = prompt.dataset.prompt === 'Performance' ? 'performance' : 'arrangement';
      const hash = '#/studio/' + surface;
      if (location.hash !== hash) location.hash = hash;
      requestAnimationFrame(() => {
        document.querySelector('button[data-tab="producer"]')?.click();
        if (!prompt?.getClientRects().length) workspaceSidebar.openSheet({ tab: 'producer', trigger: link });
        prompt?.focus();
      });
    }
    else {
      target.focus();
      target.scrollIntoView({ block: 'nearest' });
    }
  };
  pause.onclick = () => {
    const paused = signal.classList.toggle('is-paused');
    pause.textContent = paused ? '▶' : 'Ⅱ';
    pause.setAttribute('aria-label', paused ? 'Resume scrolling' : 'Pause scrolling');
  };
  const observer = new MutationObserver(records => {
    if (records.some(r => r.target.closest?.('.desk-rail, .workspace-sidebar, .workspace-sheet, [data-prompt]') ||
        r.target === sidebar || r.target.matches?.('[data-surface]'))) schedule();
  });
  observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ['disabled', 'hidden', 'open'] });
  const resize = new ResizeObserver(schedule);
  resize.observe(link);
  const offJobs = store.subscribeSlice('jobs', schedule);
  const offLibrary = store.subscribeSlice('library', schedule);
  schedule();
  // Discover automatic separation and jobs submitted outside the current view.
  // The coordinator takes over progress and terminal events for each new job.
  let checking = false;
  const timer = setInterval(async () => {
    if (document.hidden || checking) return;
    checking = true;
    try {
      const data = await listJobs({ limit: 100, status: 'running' });
      const known = new Set(store.getState().jobs.items.map(j => j.id));
      for (const job of data.items || data.jobs || []) {
        if (!known.has(job.id) && ['queued', 'running'].includes(job.status)) {
          store.dispatch({ type: 'jobs/upsert', job });
        }
      }
    } catch { /* The existing connection indicator handles offline state. */ }
    finally { checking = false; }
  }, 5000);
  return () => {
    clearInterval(timer);
    observer.disconnect();
    resize.disconnect();
    offJobs();
    offLibrary();
    cancelAnimationFrame(frame);
  };
}
