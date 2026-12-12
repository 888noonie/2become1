import { interpretations } from '../arrangement/interpretations.js';
import { createElement as h } from '../dom.js';
import { integratedLevel, previewPage } from '../arrangement/eclipse.js';

// “Give me a spacious version and a driving version of this chorus.”
// One deliberate pair, from the same vocal and time window, differing first in
// the drums' fade-in (Spacious: one bar; Driving: a quarter beat). This is a
// LOCAL command: it never reaches a model.
const CREATIVE = /^(?:please |can you |could you )?(?:give me|make|create|build|show me) (?:a |an )?spacious(?: version)? and (?:a |an )?driving(?: version)? (?:of|for) (?:this|the|my) chorus[.!?]?$/i;

export function previewRequest(message) {
  if (CREATIVE.test(String(message).trim())) return 'creative';
  if (/^(?:remember|pin) (?:this |the )?selection for eclipse[.!]?$/i.test(message)) return 'pinSelection';
  if (/^(?:remember|pin) (?:this |the )?(?:mix|take) for eclipse[.!]?$/i.test(message)) return 'pin';
  if (/^forget (?:the )?eclipse (?:mix|take)[.!]?$/i.test(message)) return 'forget';
  const subject = message.toLowerCase().replace(/[.!?]$/, '')
    .replace(/^(please |can you |could you )?(make|build|create|export|generate|give|save|open|launch) (me )?/, '')
    .replace(/^(a|an|the|my) /, '');
  const target = subject.match(/ (?:of|for) (?:(?:this|the|my) )?(mix|arrangement|handoff|selection|range)$/);
  const page = target ? subject.slice(0, target.index) : subject;
  if (/^(eclipse( preview)?|((standalone|offline) )?html preview)( page| file)?$/.test(page)) {
    if (target && ['selection', 'range'].includes(target[1])) return 'selection';
    return !target ? 'auto' : target[1] === 'handoff' ? 'handoff' : 'mix';
  }
  return null;
}

function fullMix(region, trackCount) {
  const lanes = region?.trackIndices;
  if (!Array.isArray(lanes) || lanes.length !== trackCount) return false;
  return Array.from({ length: trackCount }, (_, lane) => lane).every((lane) => lanes.includes(lane));
}

/**
 * Validate the two interpretations before either reaches the player. The
 * module that builds them owns the musical edits (only the drums' fade-in
 * changes). This side owns what the page needs: one each of the two styles,
 * a real command list, and one shared time window.
 */
function interpretationsForPage(items) {
  if (!Array.isArray(items) || items.length !== 2) {
    throw new Error('The two interpretations are incomplete. Ask again.');
  }
  const styles = items.map((item) => item?.style);
  if (styles[0] === styles[1] || !styles.includes('spacious') || !styles.includes('driving')) {
    throw new Error('The two interpretations are not one Spacious and one Driving. Ask again.');
  }
  const first = items[0];
  const frames = first?.l?.length;
  if (!first || !first.r || !first.sampleRate || !Number.isFinite(frames) || frames <= 0
      || !items.every((item) => item.l?.length === frames && item.r?.length === frames
        && item.sampleRate === first.sampleRate)) {
    throw new Error('The two interpretations do not share one time window. Ask again.');
  }
  for (const item of items) {
    if (!Array.isArray(item.commands) || !item.commands.length) {
      throw new Error(`The ${item.style} interpretation has no edit. Ask again.`);
    }
  }
  return items;
}

// Only this panel retains a pin, a download URL and the latest pair.
// None of them enters project state, history, the Producer request or storage.
export function eclipseExport(session, compare, currentRegion = () => null, deps = {}) {
  const link = h('a', { class: 'button button--primary', hidden: true });
  let url, pin, generation, ticket = 0;
  // A creative pair is offered only while the project, edit, selection and
  // preview it describes are all unchanged. Its conversation turn is NOT part
  // of this: the musician answers on a later turn ("Offer spacious").
  let offer = null;

  function retireChoice() {
    offer = null;
    ticket++;
  }
  function revoke() {
    if (url) URL.revokeObjectURL(url);
    url = null;
    link.hidden = true;
    link.removeAttribute('href');
  }
  function clear() {
    revoke();
    pin = null;
    retireChoice();
  }
  function sync() {
    if (generation !== session.transitions || session.pendingTransitions) clear();
    generation = session.transitions;
  }

  function describeRegion(region, meter) {
    const first = Math.floor(region.startBeat / meter[0]) + 1;
    const last = Math.ceil(region.endBeat / meter[0]);
    return first === last ? 'Bar ' + first : 'Bars ' + first + '–' + last;
  }

  function choice(style) {
    const wanted = String(style ?? '').toLowerCase();
    if (!offer || (wanted !== 'spacious' && wanted !== 'driving')) return null;
    const context = offer.context;
    const current = currentRegion();
    const fresh = context.engine === session.edit
      && context.revision === session.edit.revision
      && context.transitions === session.transitions
      && (session.pendingTransitions ?? 0) === 0
      && context.generation === generation
      && context.region === JSON.stringify(current);
    if (!fresh) {
      offer = null;
      return null;
    }
    return offer.items[wanted] ?? null;
  }

  async function create(mode, live) {
    sync();
    if (mode === 'forget') {
      clear();
      return 'Cleared the Eclipse pin and download.';
    }
    if (session.pendingTransitions) return 'Wait for the arrangement to open first.';
    revoke();
    // A new render, or anything after it, ends the previous reveal's offer.
    retireChoice();
    const turn = ticket;
    const revision = session.edit.revision;
    const engine = session.edit;
    const selected = mode === 'selection' || mode === 'pinSelection' || mode === 'creative';
    const region = selected && currentRegion();
    if (selected && !region) return 'Drag across the Arrangement ruler to select a range first.';
    const selectionKey = JSON.stringify(region);
    const valid = () => live() && turn === ticket && generation === session.transitions
      && !session.pendingTransitions && session.edit === engine
      && session.edit.revision === revision
      && (!selected || selectionKey === JSON.stringify(currentRegion()));
    const pair = compare.previewPair();
    const usePair = mode === 'handoff' || (mode === 'auto' && !pin && pair);
    const title = session.projectName && session.projectName !== 'Untitled arrangement'
      ? session.projectName : 'Midnight Studio';
    let page;
    let passage = '';
    let items = null;
    if (mode === 'creative') {
      const state = session.edit.snapshot();
      const bpm = state.transport.masterBpm;
      const meter = state.transport.timeSignature ?? [4, 4];
      const seconds = (region.endBeat - region.startBeat) * 60 / bpm;
      if (!(region.endBeat > region.startBeat) || seconds > 30) {
        return 'Select a passage of up to 30 seconds on the Arrangement ruler.';
      }
      if (!fullMix(region, state.tracks.length)) {
        return 'The two interpretations compare the full mix. Set “Range on” to all lanes and select the passage again.';
      }
      if (!state.clips.length) return 'Put audio on the Arrangement lanes first. A pending idea needs Hear it.';
      passage = ' · ' + describeRegion(region, meter) + ' · full mix';
      const build = deps.interpretations ?? interpretations;
      items = interpretationsForPage(await build(
        session, { ...region, trackIndices: [...region.trackIndices] }, valid));
      if (!valid()) return 'The arrangement or selection changed. Ask again for a fresh pair of interpretations.';
      const first = items[0];
      page = {
        title: title + passage, sampleRate: first.sampleRate,
        span: { startFrame: 0, endFrame: first.l.length },
        takes: items.map((item) => ({ ...item, label: item.label || item.style })),
      };
    } else if (usePair) {
      if (!pair) return 'There are no measured handoff alternatives yet.';
      page = { ...pair, title: title + ' · Handoff' };
    } else {
      const state = session.edit.snapshot();
      if (!state.clips.length) return 'Put audio on the Arrangement lanes first. A pending idea needs Hear it.';
      const bpm = state.transport.masterBpm;
      const meter = state.transport.timeSignature ?? [4, 4];
      const startBeat = region ? region.startBeat : 0;
      const endBeat = region ? region.endBeat :
        Math.min(bpm / 2, Math.max(...state.clips.map(c => c.timelineStartBeat + c.durationBeats)));
      const trackIndices = region ? [...region.trackIndices] : null;
      if (selected && !(endBeat > startBeat && endBeat - startBeat <= bpm / 2)) {
        return 'Select a passage of up to 30 seconds on the Arrangement ruler.';
      }
      const spanKey = JSON.stringify([startBeat, endBeat, trackIndices, bpm, meter]);
      const pinned = (mode === 'auto' || mode === 'selection') && pin;
      if (pinned && pin.spanKey !== spanKey) {
        return 'The pinned range, lanes, tempo or meter differ. Pin again or say “Forget the Eclipse mix”.';
      }
      if (region) {
        const bars = describeRegion(region, meter);
        const scope = trackIndices.length === 1 ? 'lane ' + (trackIndices[0] + 1) : 'full mix';
        passage = ' · ' + bars + ' · ' + scope;
      }
      const mix = await session.renderExcerpt(state, region
        ? { startBeat, endBeat, tracks: trackIndices, maxRenderSeconds: 90 }
        : { endBeat, maxRenderSeconds: 31 });
      if (!valid()) return 'The arrangement or selection changed. Ask again for a fresh preview.';
      if (mode === 'pin' || mode === 'pinSelection') {
        integratedLevel([mix.l, mix.r]);
        pin = { ...mix, label: 'Pinned mix', spanKey };
        const request = selected ? 'Make an HTML preview of this selection' : 'Make an HTML preview';
        return 'Mix pinned for Eclipse' + passage + '. Change your mix, then ask “' + request + '” to compare both.';
      }
      const endFrame = mix.l.length;
      page = {
        title: title + passage, sampleRate: mix.sampleRate, span: { startFrame: 0, endFrame },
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
    if (mode === 'creative') {
      offer = {
        items: Object.fromEntries(items.map(({ style, commands, label }) => [style, { style, commands, label }])),
        context: {
          engine, revision, transitions: session.transitions,
          generation, region: selectionKey,
        },
      };
    }
    const subject = usePair ? 'the measured handoff alternatives'
        : page.takes.length === 2 ? 'your pinned and current mixes' : 'the current mix';
    link.href = url;
    link.download = 'Eclipse - ' + page.title.replace(/[^a-z0-9 ._-]/gi, '_').slice(0,80) + '.html';
    link.textContent = 'Download Eclipse HTML · ' + (file.size / 1e6).toFixed(1) + ' MB';
    link.hidden = false;
    if (mode === 'creative') {
      return 'Eclipse is ready with two interpretations' + passage + ' (' + seconds.toFixed(1)
        + ' s). They share the vocal and time window and differ only in the drums’ fade-in.'
        + ' Listen blind and pick a favourite to reveal which is Spacious and which is Driving.'
        + ' Then say “Offer spacious” or “Offer driving” to preview your choice with Hear it.';
    }
    return 'Eclipse is ready with ' + subject + passage + ' (' + seconds.toFixed(1) + ' s). The HTML contains the audio and works offline.';
  }
  return { link, create, clear, sync, choice, retireChoice };
}
