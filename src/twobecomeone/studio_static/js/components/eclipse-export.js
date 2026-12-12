import { createElement as h } from '../dom.js';
import { previewPage } from '../arrangement/eclipse.js';

export function previewRequest(message) {
  if (/^(?:remember|pin) (?:this |the )?(?:mix|take) for eclipse[.!]?$/i.test(message)) return 'pin';
  if (/^forget (?:the )?eclipse (?:mix|take)[.!]?$/i.test(message)) return 'forget';
  const subject = message.toLowerCase().replace(/[.!?]$/, '')
    .replace(/^(please |can you |could you )?(make|build|create|export|generate|give|save|open|launch) (me )?/, '')
    .replace(/^(a|an|the|my) /, '');
  const target = subject.match(/ (?:of|for) (?:(?:this|the|my) )?(mix|arrangement|handoff)$/);
  const page = target ? subject.slice(0, target.index) : subject;
  if (/^(eclipse( preview)?|((standalone|offline) )?html preview)( page| file)?$/.test(page)) {
    return !target ? 'auto' : target[1] === 'handoff' ? 'handoff' : 'mix';
  }
  return null;
}

// Only this panel retains a pin and a download URL. Neither enters project
// state, history, the Producer request or persistent storage.
export function eclipseExport(session, compare) {
  const link = h('a', { class: 'button button--primary', hidden: true });
  let url, pin, generation, ticket = 0;

  function revoke() {
    if (url) URL.revokeObjectURL(url);
    url = null;
    link.hidden = true;
    link.removeAttribute('href');
  }
  function clear() {
    ticket++;
    revoke();
    pin = null;
  }
  function sync() {
    if (generation !== session.transitions || session.pendingTransitions) clear();
    generation = session.transitions;
  }
  async function create(mode, live) {
    sync();
    if (mode === 'forget') {
      clear();
      return 'Cleared the Eclipse pin and download.';
    }
    if (session.pendingTransitions) return 'Wait for the arrangement to open first.';
    revoke();
    const turn = ++ticket;
    const revision = session.edit.revision;
    const valid = () => live() && turn === ticket && generation === session.transitions
      && !session.pendingTransitions && session.edit.revision === revision;
    const pair = compare.previewPair();
    const usePair = mode === 'handoff' || (mode === 'auto' && !pin && pair);
    const title = session.projectName && session.projectName !== 'Untitled arrangement'
      ? session.projectName : 'Midnight Studio';
    let page;
    if (usePair) {
      if (!pair) return 'There are no measured handoff alternatives yet.';
      page = { ...pair, title: title + ' · Handoff' };
    } else {
      const state = session.edit.snapshot();
      if (!state.clips.length) return 'Put audio on the Arrangement lanes first. A pending idea needs Hear it.';
      const bpm = state.transport.masterBpm;
      const endBeat = Math.min(bpm / 2, Math.max(...state.clips.map(c => c.timelineStartBeat + c.durationBeats)));
      const mix = await session.renderExcerpt(state, { endBeat, maxRenderSeconds: 31 });
      if (!valid()) return 'The arrangement changed. Ask again for a fresh preview.';
      if (mode === 'pin') {
        pin = { ...mix, label: 'Pinned mix', bpm };
        return 'Mix pinned for Eclipse. Change your mix, then ask “Make an HTML preview” to compare both.';
      }
      const pinned = mode === 'auto' && pin;
      if (pinned && pin.bpm !== bpm) return 'The tempo changed. Pin the mix again or ask for an HTML preview of this mix.';
      const endFrame = pinned ? Math.min(pin.l.length, mix.l.length) : mix.l.length;
      page = {
        title, sampleRate: mix.sampleRate, span: { startFrame: 0, endFrame },
        takes: [...(pinned ? [pin] : []), { ...mix, label: 'Current mix' }],
      };
    }
    const response = await fetch('/assets/eclipse.txt');
    if (!response.ok) throw new Error('Could not load the Eclipse player.');
    const template = await response.text();
    if (!valid() || (usePair && pair !== compare.previewPair())) return 'The preview changed. Please ask again.';
    const file = previewPage(template, page);
    url = URL.createObjectURL(file);
    const seconds = (page.span.endFrame - page.span.startFrame) / page.sampleRate;
    const subject = usePair ? 'the measured handoff alternatives' : page.takes.length === 2 ? 'your pinned and current mixes' : 'the current mix';
    link.href = url;
    link.download = 'Eclipse - ' + page.title.replace(/[^a-z0-9 ._-]/gi, '_').slice(0,80) + '.html';
    link.textContent = 'Download Eclipse HTML · ' + (file.size / 1e6).toFixed(1) + ' MB';
    link.hidden = false;
    return 'Eclipse is ready with ' + subject + ' (' + seconds.toFixed(1) + ' s). The HTML contains the audio and works offline.';
  }
  return { link, create, clear, sync };
}
