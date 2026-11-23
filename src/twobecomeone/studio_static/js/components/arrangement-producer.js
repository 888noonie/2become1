// js/components/arrangement-producer.js — the AI Producer inside the arrangement.
//
// OPERATION FULL HOUSE, Stage D. The accepted Hear it / Hear mine / Keep /
// Undo interaction (OPERATION TWO BECOME ONE) on the arrangement's own data:
//
//   * A suggestion is a list of ordinary edit commands. It is dry-run through
//     EditEngine.propose() first; an invalid one is never shown as playable.
//   * Hear it / Hear mine / Keep / Undo each apply ONE validated batch through
//     the same DawSession.apply path as a hand edit. There is no second
//     snapshot or project system: the captured "before" is just the values of
//     the fields the suggestion touches, read from ProjectState.
//   * Human edits win. A field the musician changes after the idea arrived is
//     theirs: no flip, Keep or Undo writes it again.
//   * Nothing here starts playback.

import { createElement as h, replaceChildren } from '../dom.js';
import { GROUP_BASE, ROLES, SAMPLE_RATE, peaksFor } from '../arrangement/daw-session.js';
import { beatsToSourceSeconds, sourceAdvanceRate } from '../arrangement/time-math.js';
import { MIN_CLIP_DURATION_BEATS } from '../arrangement/time-math.js';
import { applyIntent, buildIdea, clipObject, entranceRequest, fmtPos, keptOnLane, halfBeatOnly, laneIndex, localCommand, mmss, projectSummary, refusalText } from '../arrangement/producer-intent.js';
import { EditEngine } from '../arrangement/edit-api.js';
import { compareCandidates, describeMeasures, measureExcerpt } from '../arrangement/audition.js';
import { compareSpan, mountTakeCompare } from './take-compare.js';
import { DECK_REVISIONS, arrangementBeatForSource, arrangementPlans, bedDipPoints, chorusUtterance, creativeDirection, deckChoice, descriptorFrom, entrancePoints, explainCandidate, measurePlan, pickPlan, pitchFor, playbackSpeed, scoredRows, stylePlan, targetSection } from '../arrangement/chorus-fit.js';

/**
 * The same musical rule as the accepted Stem Desk suggester, as arrangement
 * commands: A keeps drums and bass, B keeps vocals and other. Lanes with no
 * clips are left alone.
 */
export function suggestArrangementIdea(state) {
  const keep = new Set([GROUP_BASE.A + ROLES.indexOf('drums'), GROUP_BASE.A + ROLES.indexOf('bass'),
    GROUP_BASE.B + ROLES.indexOf('vocals'), GROUP_BASE.B + ROLES.indexOf('other')]);
  const used = new Set(state.clips.map((c) => c.trackIndex));
  const fields = [];
  for (const track of state.tracks) {
    if (!used.has(track.trackIndex)) continue;
    fields.push({ trackIndex: track.trackIndex, field: 'mute', value: !keep.has(track.trackIndex) });
  }
  return {
    rationale: 'A keeps its drums and bass; B brings its vocals and other parts over them.',
    fields,
  };
}

// A proposal is a list of FIELDS. A field names one value in ProjectState, how
// to read it, and the ordinary edit command that writes it. The same shape
// serves the mix idea (track mutes) and the clip idea (position, source
// in-point, length, gain, fades), so Hear it / Hear mine / Keep / Undo and the
// "your moves win" rule are one piece of code.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clipOf = (state, id) => state.clips.find((c) => c.id === id);

function trackField(f) {
  return {
    key: `${f.trackIndex}:${f.field}`,
    value: f.value,
    label: (state) => state.tracks[f.trackIndex].name,
    read: (state) => state.tracks[f.trackIndex][f.field],
    command: (_state, value) => (f.field === 'mute'
      ? { name: 'setTrackMute', args: { trackIndex: f.trackIndex, mute: value } }
      : { name: 'setTrackVolume', args: { trackIndex: f.trackIndex, volumeDb: value } }),
    show: (value) => (f.field === 'mute' ? (value ? 'muted' : 'playing') : `${value} dB`),
  };
}

const fmtSec = (v) => `${Number(v).toFixed(3)} s`;
const fmtBar = (beat, bpb) => `bar ${Math.floor(beat / bpb) + 1} · beat ${Math.floor(beat % bpb) + 1}`;

/**
 * Where each phrase of a stem begins, in source seconds, found from the
 * decoded loudness peaks: a phrase starts when sound returns after at least
 * `gapSec` of near-silence. This is a loudness heuristic, not lyric or note
 * recognition.
 */
export function phraseStarts(peaks, { gapSec = 0.4, floorRatio = 0.08 } = {}) {
  if (!peaks?.max?.length) return [];
  const level = (i) => Math.max(Math.abs(peaks.min[i]), Math.abs(peaks.max[i]));
  let top = 0;
  for (let i = 0; i < peaks.max.length; i += 1) top = Math.max(top, level(i));
  if (top <= 0) return [];
  const floor = top * floorRatio;
  const gapBuckets = Math.ceil((gapSec * SAMPLE_RATE) / peaks.bucketFrames);
  const starts = [];
  let quiet = gapBuckets; // the stem start counts as preceded by silence
  for (let i = 0; i < peaks.max.length; i += 1) {
    if (level(i) >= floor) {
      if (quiet >= gapBuckets) starts.push((i * peaks.bucketFrames) / SAMPLE_RATE);
      quiet = 0;
    } else quiet += 1;
  }
  return starts;
}

/**
 * A structured clip idea: put `clipId` at `startBar`, play the stem from
 * `sourceOffsetSec` (or from the start of detected phrase number `phrase`),
 * fade in over `fadeInBeats` and change the clip gain to `gainDb`. Each part
 * is optional. Natural-language requests are NOT interpreted here: the caller
 * supplies typed values. When the later in-point leaves too little stem for the
 * clip's current length, the idea also shortens the clip's end, and says so.
 */
export function suggestClipIdea(state, spec, { peaks } = {}) {
  const clip = clipOf(state, spec.clipId);
  if (!clip) return { refusal: 'That clip is not on the lanes.', fields: [] };
  const asset = state.assets[clip.assetId];
  const bpm = state.transport.masterBpm;
  const bpb = state.transport.timeSignature[0];
  const parts = [];
  const fields = [];
  let offset = clip.sourceOffsetSec;
  let duration = clip.durationBeats;
  const name = state.tracks[clip.trackIndex].name;

  if (Number.isFinite(spec.phrase) && spec.sourceOffsetSec == null) {
    const starts = phraseStarts(peaks ?? peaksFor(asset.bufferReference));
    if (starts.length < spec.phrase) {
      return { refusal: `Only ${starts.length} phrase${starts.length === 1 ? '' : 's'} found in this stem, so there is no phrase ${spec.phrase}.`, fields: [] };
    }
    spec = { ...spec, sourceOffsetSec: Math.round(starts[spec.phrase - 1] * 1000) / 1000 };
  }
  if (Number.isFinite(spec.sourceOffsetSec)) {
    offset = spec.sourceOffsetSec;
    if (offset !== clip.sourceOffsetSec) {
      // Keep the clip inside the stem: shorten its end only if it must.
      const rate = sourceAdvanceRate(clip, asset, bpm);
      const maxSpan = Math.max(0, asset.durationSec - offset);
      const maxBeats = Math.floor((maxSpan / rate / (60 / bpm)) * 1e6) / 1e6;
      if (beatsToSourceSeconds(duration, clip, asset, bpm) > maxSpan + 1e-9) {
        duration = Math.max(MIN_CLIP_DURATION_BEATS, maxBeats);
        fields.push({
          key: `${clip.id}:length`, value: duration,
          label: () => `${name} length`,
          read: (st) => clipOf(st, clip.id).durationBeats,
          command: (st, v) => ({ name: 'trimClip', args: { clipId: clip.id, edge: 'end', deltaBeats: v - clipOf(st, clip.id).durationBeats } }),
          show: (v) => `${(v / bpb).toFixed(2)} bars`,
        });
        parts.push('shortened to fit the rest of the stem');
      }
      fields.push({
        key: `${clip.id}:slip`, value: offset,
        label: () => `${name} source in-point`,
        read: (st) => clipOf(st, clip.id).sourceOffsetSec,
        command: (_st, v) => ({ name: 'slipClip', args: { clipId: clip.id, sourceOffsetSec: v } }),
        show: fmtSec,
      });
      parts.push(`starting from ${fmtSec(offset)} of the stem`);
    }
  }
  if (Number.isFinite(spec.startBar)) {
    const beat = (spec.startBar - 1) * bpb;
    if (beat !== clip.timelineStartBeat) {
      fields.push({
        key: `${clip.id}:position`, value: beat,
        label: () => `${name} position`,
        read: (st) => clipOf(st, clip.id).timelineStartBeat,
        command: (st, v) => ({ name: 'moveClip', args: { clipId: clip.id, newTrackIndex: clipOf(st, clip.id).trackIndex, newStartBeat: v } }),
        show: (v) => fmtBar(v, bpb),
      });
      parts.push(`at bar ${spec.startBar}`);
    }
  }
  if (Number.isFinite(spec.gainDb) && spec.gainDb !== clip.clipGainDb) {
    fields.push({
      key: `${clip.id}:gain`, value: spec.gainDb,
      label: () => `${name} clip gain`,
      read: (st) => clipOf(st, clip.id).clipGainDb,
      command: (_st, v) => ({ name: 'setClipGain', args: { clipId: clip.id, gainDb: v } }),
      show: (v) => `${v > 0 ? '+' : ''}${v} dB`,
    });
    parts.push(`${spec.gainDb} dB`);
  }
  if (Number.isFinite(spec.fadeInBeats) || Number.isFinite(spec.fadeOutBeats)) {
    const want = {
      in: Number.isFinite(spec.fadeInBeats) ? spec.fadeInBeats : clip.fadeInBeats,
      out: Number.isFinite(spec.fadeOutBeats) ? spec.fadeOutBeats : clip.fadeOutBeats,
    };
    if (want.in !== clip.fadeInBeats || want.out !== clip.fadeOutBeats) {
      fields.push({
        key: `${clip.id}:fades`, value: want,
        label: () => `${name} fades`,
        read: (st) => { const c = clipOf(st, clip.id); return { in: c.fadeInBeats, out: c.fadeOutBeats }; },
        command: (_st, v) => ({ name: 'setClipFades', args: { clipId: clip.id, fadeInBeats: v.in, fadeOutBeats: v.out } }),
        show: (v) => `in ${v.in} · out ${v.out} beats`,
      });
      parts.push(`fade in ${want.in} beat${want.in === 1 ? '' : 's'}`);
    }
  }
  return { rationale: `${name}: ${parts.join(', ') || 'nothing to change'}.`, fields, clipId: clip.id };
}


const SECTION_LABELS = ['intro', 'verse', 'pre-chorus', 'chorus', 'bridge', 'instrumental', 'breakdown', 'outro', 'section'];
const flat = (cmd) => [].concat(cmd ?? []);

/**
 * The AI Producer card: the accepted Hear it / Hear mine / Keep / Undo
 * interaction, the typed examples, and (OPERATION THE LISTENING ROOM) a
 * conversation with a language model about the songs on the lanes.
 *
 * Returns {dispose, preview}; `preview()` lists the idea's clips that are not
 * on the lanes yet so the timeline can draw them as outlines.
 */
const MOVE_WORDS = {
  energy: 'more energy', gentle: 'a gentler entrance', different: 'a different structure',
  'previous-vocal': 'the previous vocal', 'take-over': 'you taking over', surprise: 'a surprise',
};

export function mountArrangementProducer({ container, session, onAnnounce = () => {}, rerender = () => {}, selectedClipId = () => null, fetchImpl = null }) {
  /** idea: { fields, before: Map, last: Map, touched: Set, hearing: 'idea'|'mine'|'kept', spec? } */
  let idea = null;
  const fetcher = fetchImpl ?? session.deps?.fetchImpl ?? ((...a) => fetch(...a));
  const conv = { spec: null, history: [], analyses: {}, busy: false, model: null, absorbed: null, pending: null, mode: 'jam', harmony: null, decks: null, epoch: 0, turn: 0, loadAbort: null };

  function captureAuthority() {
    const { turn, epoch, mode } = conv;
    const engine = session.edit;
    const projectGeneration = session.transitions ?? 0;
    const current = () => conv.turn === turn && conv.epoch === epoch && conv.mode === mode
      && !conv.cancelled && !projectMoved(engine, projectGeneration);
    return { turn, epoch, mode, engine, projectGeneration, current };
  }

  async function playFor(current) {
    if (!current() || typeof session.play !== 'function') return false;
    const token = session.transportToken?.();
    const playing = await session.play(token, current);
    if (current()) return playing;
    session.stopOwned?.(token);
    return false;
  }

  function pendingAudition({ requestId, projectGeneration }) {
    const report = session.lastAudition;
    if (session.activeAuditionRequest === requestId && report?.requestId === requestId
      && report.projectGeneration === projectGeneration && report.status === 'pending') return report;
    return null;
  }

  function markAuditionCancelled(request, error) {
    const report = pendingAudition(request);
    if (report) session.lastAudition = { ...report, ok: false, status: 'cancelled', error };
  }

  const status = h('p', { class: 'daw__producer-status', role: 'status', 'aria-live': 'polite' });
  const youPlay = h('button', { type: 'button', class: 'button', text: 'You play', 'aria-pressed': 'false' });
  const jam = h('button', { type: 'button', class: 'button is-on', text: 'Jam together', 'aria-pressed': 'true' });
  const decks = h('button', { type: 'button', class: 'button', text: 'Take the decks', 'aria-pressed': 'false' });
  const takeBack = h('button', { type: 'button', class: 'button', text: 'Take back', title: 'Stop me and put the lanes back as they were before I took the decks' });
  // What the Producer is doing right now, in one line a musician can read mid-take.
  const nowState = h('strong', { class: 'daw__now-state' });
  const nowHint = h('span', { class: 'daw__now-hint' });
  const nowKept = h('p', { class: 'daw__now-kept', hidden: true });
  const now = h('div', { class: 'daw__producer-now', role: 'status', 'aria-live': 'polite', dataset: { state: 'jam' } }, [nowState, ' ', nowHint]);
  // One tap per musical direction while I hold the decks. Same path as typing.
  const tryAnother = h('button', { type: 'button', class: 'button', text: 'Try another', title: 'A different structure from the same songs' });
  const moreEnergy = h('button', { type: 'button', class: 'button', text: 'More energy', title: 'Bring the vocal in sooner with a shorter entrance' });
  const prevVocal = h('button', { type: 'button', class: 'button', text: 'Previous vocal', title: 'Put back the vocal passage from my last take' });
  const takeOver = h('button', { type: 'button', class: 'button button--primary', text: 'Take over', title: 'Stop me and keep the arrangement exactly as it is now' });
  const restore = h('button', { type: 'button', class: 'button', text: 'Restore previous arrangement', title: 'Put the lanes back as they were before I took the decks', hidden: true });
  const direct = h('div', { class: 'daw__ins-actions daw__direct', role: 'group', 'aria-label': 'Direct the Producer', hidden: true }, [tryAnother, moreEnergy, prevVocal, takeOver]);
  const ask = h('button', { type: 'button', class: 'button', text: 'Ask for an idea' });
  const askClip = h('button', { type: 'button', class: 'button', text: 'Ask for a clip idea' });
  const hear = h('button', { type: 'button', class: 'button', text: 'Hear it' });
  const keep = h('button', { type: 'button', class: 'button button--primary', text: 'Keep it' });
  const reject = h('button', { type: 'button', class: 'button', text: 'Reject' });
  const details = h('ul', { class: 'daw__producer-list' });
  const input = h('input', {
    type: 'text', class: 'daw__talk-input', maxlength: '400', autocomplete: 'off', spellcheck: 'true',
    'aria-label': 'Tell the Producer', placeholder: 'e.g. find the second chorus in the other song and put its vocals at bar 17',
  });
  const send = h('button', { type: 'submit', class: 'button button--primary', text: 'Send' });
  const talk = h('form', { class: 'daw__talk', 'aria-label': 'Talk to the Producer' }, [input, send]);
  const log = h('ol', { class: 'daw__talk-log', 'aria-label': 'Conversation with the Producer' });
  const modelLine = h('p', { class: 'daw__hint daw__talk-model', text: 'Checking the Producer’s model…' });
  const heardBox = h('details', { class: 'daw__heard' }, [h('summary', { text: 'What I heard in the songs' })]);
  // OPERATION FIRST ENCORE: both measured takes, side by side for the ear.
  const compare = mountTakeCompare({
    createContext: () => (session.deps?.createContext ? session.deps.createContext() : new AudioContext({ sampleRate: SAMPLE_RATE })),
    // Pressing Play here is the musician's gesture: the transport stops.
    beforePlay: () => { if (session.isPlaying?.()) session.stop(); },
    onAnnounce: (text) => onAnnounce(text),
    // Listening is kept apart from the measurement it may disagree with.
    onPrefer: (verdict) => {
      session.lastListening = verdict;
      conv.history.push({ role: 'musician', text: `By ear I prefer the take ${verdict.preferred}${verdict.blind ? ' (blind)' : ''}.` });
    },
  });
  container.replaceChildren(h('section', { class: 'daw__producer-card', 'aria-label': 'AI Producer' }, [
    h('h3', { class: 'daw__ins-title', text: 'AI Producer' }),
    h('p', { class: 'daw__ins-sub', text: 'You play, jam together, or hand me the decks. Hear it, compare it with yours, then keep it or go back. Your own moves always win.' }),
    h('div', { class: 'daw__ins-actions daw__modes' }, [youPlay, jam, decks, takeBack]),
    now,
    nowKept,
    direct,
    restore,
    talk,
    modelLine,
    log,
    h('div', { class: 'daw__ins-actions' }, [hear, keep, reject]),
    details,
    status,
    compare.el,
    heardBox,
    h('div', { class: 'daw__ins-actions daw__producer-examples' }, [ask, askClip]),
  ]));

  function say(text) { status.textContent = text; onAnnounce(text); }

  function line(role, text, extra = '') {
    log.append(h('li', { class: `daw__talk-${role}${extra ? ` ${extra}` : ''}`, text }));
    log.dataset.lines = String(Number(log.dataset.lines || 0) + 1); // the log shows only the last 8
    while (log.children.length > 8) log.firstElementChild.remove();
    conv.history.push({ role: role === 'you' ? 'musician' : 'producer', text });
    if (conv.history.length > 16) conv.history.splice(0, conv.history.length - 16);
  }

  /** Fields the musician changed since we last wrote them become theirs. */
  function noteHumanMoves() {
    if (!idea) return;
    const state = session.state;
    const drop = [];
    const touchedBefore = idea.touched.size;
    for (const f of idea.fields) {
      if (f.envelope) {
        const tr = state.tracks[f.trackIndex];
        const pointsNow = tr?.gainPoints ?? [];
        if (tr && (tr.volumeDb !== f.anchorVolumeDb || !same(pointsNow, idea.last.get(f.key)))) drop.push(f);
        continue;
      }
      if (!idea.touched.has(f.key) && !same(f.read(state), idea.last.get(f.key))) idea.touched.add(f.key);
    }
    if (drop.length || idea.touched.size > touchedBefore) {
      conv.yieldedTracks ??= new Set();
      for (const f of drop) conv.yieldedTracks.add(f.trackIndex);
      if (conv.mode === 'decks') {
        conv.mode = 'jam';
        conv.epoch += 1;
        say('You moved that. I have left the decks.');
      }
    }
    if (!drop.length) return;
    // A hand edit of that entrance replaces the pending curve. Hear it must not write it back.
    idea.fields = idea.fields.filter((f) => !drop.includes(f));
    if (conv.spec?.envelopes) for (const f of drop) delete conv.spec.envelopes[f.trackIndex];
    if (!idea.fields.length) {
      idea = null;
      conv.spec = null;
      say('Your edit stands. That level move is set aside.');
    }
    rerender(); // the lane stops marking that curve as an idea
  }

  /**
   * Write `values(f)` to every field the musician has not touched, as ONE
   * edit (or one step of a gesture). Going back runs the commands in reverse
   * so a lengthened clip is restored only after its in-point has moved back.
   */
  function writeAll(values, reverse = false, gestureKey = null) {
    // While Open or New is in flight the outgoing project is not written.
    if ((session.pendingTransitions ?? 0) > 0) return false;
    noteHandBeds();
    const commands = [];
    const wrote = [];
    const ordered = reverse ? [...idea.fields].reverse() : idea.fields;
    let state = session.state;
    for (const f of ordered) {
      if (idea.touched.has(f.key)) continue;
      const v = values(f);
      if (!same(f.read(state), v)) commands.push(...flat(f.command(state, v)));
      wrote.push(f);
    }
    conv.writing = true;
    let ok;
    try {
      ok = commands.length ? session.apply({ name: 'batch', args: { commands } }, gestureKey).ok : true;
    } finally {
      conv.writing = false;
    }
    // A Producer write (Hear it, Hear mine, Undo) during a load is not a hand edit.
    if (ok && conv.loadBase) for (const f of wrote) conv.loadOwn.set(f.key, f.read(session.state));
    // Remember what the project now holds (the edit API may round or clamp),
    // so only a real human move counts as one.
    state = session.state;
    if (ok) for (const f of wrote) idea.last.set(f.key, f.read(state));
    // The Producer's own bed trims are not hand edits. A bed the musician
    // already changed stays theirs (noteHandBeds runs before every write).
    if (ok) {
      conv.bedLast ??= new Map();
      conv.handBeds ??= new Set();
      conv.bedWritten ??= new Set();
      for (const clip of bedClips()) {
        if (conv.handBeds.has(clip.id)) continue;
        const now = JSON.stringify(clip);
        if (conv.bedLast.has(clip.id) && conv.bedLast.get(clip.id) !== now) conv.bedWritten.add(clip.id);
        conv.bedLast.set(clip.id, now);
      }
    }
    return ok;
  }

  /**
   * The card is new (a reload) or a different arrangement is open (Open,
   * New). Producer clips already on the lanes then have no pending idea behind
   * them: the musician saved or kept them, so they are kept. Nothing is added
   * to ProjectState; the clip ids it stores are enough.
   */
  function followArrangement() {
    if (conv.engine === session.edit) return;
    conv.engine = session.edit;
    idea = null;
    conv.spec = null;
    conv.decks = null;
    conv.plan = null;
    conv.partIds = [];
    conv.vocalChoices = [];
    conv.harmony = null;
    conv.yieldedTracks = new Set();
    conv.bedLast = new Map();
    conv.bedFirst = new Map();
    conv.handBeds = new Set();
    conv.bedWritten = new Set();
    rememberBeds();
    conv.musicianClips = new Set(session.state.clips.filter((clip) => String(clip.id).startsWith('idea-')).map((clip) => clip.id));
    if (conv.mode === 'decks') { conv.mode = 'jam'; conv.epoch += 1; }
  }

  function sync() {
    // The session transport and the comparison never sound together.
    if (compare.playing && session.isPlaying?.()) compare.stop();
    // Another project is open: these takes belong to the last one.
    if (compare.offered && compare.offered.projectGeneration !== (session.transitions ?? 0)) compare.clear();
    followArrangement();
    noteHumanMoves();
    noteHandBeds();
    const ready = session.state.clips.length > 0;
    ask.disabled = !ready;
    askClip.disabled = !ready;
    for (const [button, on] of [[youPlay, conv.mode === 'you-play'], [jam, conv.mode === 'jam'], [decks, conv.mode === 'decks']]) {
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    send.disabled = conv.busy;
    input.disabled = conv.busy;
    showNow();
    hear.disabled = !idea || idea.hearing === 'kept';
    keep.disabled = !idea;
    reject.disabled = !idea || idea.hearing === 'kept';
    hear.textContent = idea?.hearing === 'idea' ? 'Hear mine' : 'Hear it';
    keep.textContent = !idea ? 'Keep it' : idea.hearing === 'kept' ? 'Undo' : idea.hearing === 'mine' ? 'Keep mine' : 'Keep it';
    replaceChildren(details, idea ? idea.fields.map((f) => h('li', {
      class: idea.touched.has(f.key) ? 'is-yours' : '',
      dataset: { field: f.key },
      text: `${f.label(session.state)}: ${f.show(f.value)}${f.clip ? ` (was ${f.show(idea.before.get(f.key))})` : ''}${idea.touched.has(f.key) ? ' — yours now' : ''}`,
    })) : []);
  }

  /**
   * One of: you-play, jam, idea, creating, playing, finished, yours.
   * `yours` is after a take ended with the lanes still holding it; Restore can
   * still put back what was there before.
   */
  function nowShape() {
    const playing = typeof session.isPlaying === 'function' && session.isPlaying();
    const restorable = Boolean(conv.decks?.before) && !arrangementDirty();
    if (conv.mode === 'you-play') return { state: 'you-play', title: 'You’re playing.', hint: 'I am listening only. I will not move a clip.' };
    if (conv.mode === 'decks') {
      if (conv.busy) return { state: 'creating', title: 'Creating…', hint: 'Take over or Take back at any moment; I stop at once.' };
      if (!conv.plan) return { state: 'waiting', title: 'Holding the decks; nothing placed yet.', hint: 'That attempt did not land. Take the decks again, or take over.' };
      const title = conv.plan.title.replace(/\.$/, '');
      if ((conv.decks?.steps ?? 0) >= DECK_REVISIONS) {
        return { state: playing ? 'playing' : 'finished', title: `${playing ? 'Playing' : 'Finished'}: ${title}.`, hint: `I have revised this ${DECK_REVISIONS} times. Take over to keep it, Take back to undo it, or tell me the one change you want.` };
      }
      if (playing) return { state: 'playing', title: `Playing my take: ${title}.`, hint: 'Direct me below, or take over.' };
      return { state: 'finished', title: `Finished: ${title}.`, hint: 'Press Play to hear it, direct me below, or take over.' };
    }
    if (restorable) return { state: 'yours', title: 'The decks are yours.', hint: 'My last take is still on the lanes. Restore previous arrangement puts back what was there before it.' };
    if (idea && idea.hearing !== 'kept') return { state: 'idea', title: idea.hearing === 'idea' ? 'Hearing my idea.' : 'An idea is waiting.', hint: idea.hearing === 'idea' ? 'Keep it, or Hear mine to compare.' : 'Hear it, keep it, or reject it. Nothing changes until you press Hear it.' };
    return { state: 'jam', title: 'Jamming, waiting for your direction.', hint: 'Ask for an idea, or hand me the decks.' };
  }

  function showNow() {
    const shape = nowShape();
    if (now.dataset.state !== shape.state || nowState.textContent !== shape.title) {
      now.dataset.state = shape.state;
      nowState.textContent = shape.title;
      nowHint.textContent = shape.hint;
    }
    const holding = conv.mode === 'decks';
    direct.hidden = !holding;
    const ready = holding && !conv.busy && Boolean(conv.plan) && (conv.decks?.steps ?? 0) < DECK_REVISIONS;
    tryAnother.disabled = !ready;
    moreEnergy.disabled = !ready;
    prevVocal.disabled = !ready || !(conv.vocalChoices ?? []).slice(0, -1).length;
    takeOver.disabled = false;
    restore.hidden = holding || !(conv.decks?.before) || arrangementDirty();
    restore.disabled = conv.busy;
    const kept = keptClips();
    nowKept.hidden = !kept.length;
    const bpb = session.state.transport.timeSignature[0];
    const keptText = kept.length
      ? `Kept from earlier: ${kept.map((clip) => `${session.state.tracks[clip.trackIndex].name} at ${fmtPos(clip.timelineStartBeat, bpb)}`).join(', ')}. ${kept.length === 1 ? 'It stays' : 'They stay'} in every new take, and nothing plays on top.`
      : '';
    if (nowKept.textContent !== keptText) nowKept.textContent = keptText;
  }

  /** Dry-run the idea through propose(); only a valid one becomes an idea. */
  function offer(proposal, empty, spec = null) {
    followArrangement();
    // Every idea passes here, so this is where a kept clip is protected: no
    // write to it, no mute or level cut on its lane, no solo that silences it.
    const kept = keptClips();
    if (kept.length) {
      const keptIds = new Set(kept.map((clip) => clip.id));
      const keptLanes = new Set(kept.map((clip) => clip.trackIndex));
      const silences = (f) => {
        const m = /^(\d+):(mute|solo|volumeDb)$/.exec(f.key);
        if (!m) return false;
        const lane = Number(m[1]);
        if (m[2] === 'solo') return f.value === true && !keptLanes.has(lane);
        if (!keptLanes.has(lane)) return false;
        return m[2] === 'mute' ? f.value === true : f.value < session.state.tracks[lane].volumeDb;
      };
      // Clip fields are keyed `<clipId>:<what>` (:clip, :position, :slip, :gain …).
      const allowed = proposal.fields.filter((f) => !keptIds.has(String(f.key).split(':')[0]) && !silences(f));
      if (allowed.length !== proposal.fields.length) {
        proposal = { ...proposal, fields: allowed, rationale: `${proposal.rationale} Your kept clips are left as they are.` };
        if (!allowed.length) { say('That idea would change a clip you kept, so I have left it alone.'); return false; }
      }
    }
    if (!proposal.fields.length) { say(proposal.refusal ?? empty); return false; }
    const commands = proposal.fields.flatMap((f) => flat(f.command(session.state, f.value)));
    const dry = commands.length ? session.edit.propose({ name: 'batch', args: { commands } }) : { status: 'pending' };
    if (dry.status !== 'pending') { say(`The idea did not validate: ${dry.errors?.[0]?.message ?? 'refused'}.`); return false; }
    const state = session.state;
    for (const f of proposal.fields) f.clip = proposal.clipId !== undefined || f.key.endsWith(':clip');
    idea = {
      fields: proposal.fields,
      before: new Map(proposal.fields.map((f) => [f.key, f.read(state)])),
      last: new Map(proposal.fields.map((f) => [f.key, f.read(state)])),
      touched: new Set(),
      hearing: 'mine',
      spec,
      rationale: proposal.rationale,
    };
    say(`Idea: ${proposal.rationale} Nothing changes until you press Hear it.`);
    sync();
    rerender();
    return true;
  }

  /** True (and the idea set aside) when another arrangement opened since the idea. */
  function ideaIsStale() {
    if (conv.engine === session.edit) return false;
    const had = Boolean(idea);
    followArrangement();
    if (had) { say('Another arrangement is open, so that idea was set aside.'); rerender(); }
    return true;
  }

  function hearToggle() {
    if (ideaIsStale()) return false;
    if (!idea || idea.hearing === 'kept') return false;
    noteHumanMoves();
    if (!idea || idea.hearing === 'kept') return false;
    if (idea.hearing === 'idea') {
      if (writeAll((f) => idea.before.get(f.key), true)) idea.hearing = 'mine';
      say('Hearing your version.');
    } else {
      if (writeAll((f) => f.value)) idea.hearing = 'idea';
      else { say('The idea could not be applied as it stands; nothing changed.'); }
      if (idea.hearing === 'idea') say('Hearing the idea. Move anything you like; your moves stay yours.');
    }
    if (conv.spec) {
      conv.spec.heard = idea.hearing === 'idea';
      if (idea.hearing === 'idea') delete conv.spec.fresh;
    }
    sync();
    rerender();
    return true;
  }

  function keepOrUndo() {
    if (ideaIsStale()) return false;
    if (!idea) return false;
    noteHumanMoves();
    if (!idea) return false;
    if (idea.hearing === 'kept') {
      writeAll((f) => idea.before.get(f.key), true);
      const owned = idea.fields.filter((f) => f.key.endsWith(':clip')).map((f) => f.key.slice(0, -5));
      if (conv.musicianClips) for (const id of owned) conv.musicianClips.delete(id);
      idea = null;
      conv.spec = null;
      say('Back to your version from before the idea. Your own moves were kept.');
    } else if (idea.hearing === 'mine') {
      idea = null;
      conv.spec = null;
      say('Kept your version. The idea was set aside.');
    } else {
      const owned = idea.fields.filter((f) => f.key.endsWith(':clip')).map((f) => f.key.slice(0, -5));
      conv.musicianClips = new Set([...(conv.musicianClips ?? []), ...owned]);
      conv.partIds = (conv.partIds ?? []).filter((id) => !conv.musicianClips.has(id));
      // What the musician keeps is theirs: Restore and Take back stop here.
      if (conv.decks) {
        const now = editingSerial();
        conv.decks.before = now;
        conv.decks.after = now;
        conv.decks.revision = session.edit.revision;
      }
      idea.hearing = 'kept';
      conv.spec = null;
      say('Kept the idea. Undo returns to your version from before it.');
    }
    sync();
    rerender();
    return true;
  }

  function rejectIdea() {
    if (ideaIsStale()) return;
    if (!idea) return;
    noteHumanMoves();
    if (!idea) return;
    if (idea.hearing === 'idea') writeAll((f) => idea.before.get(f.key), true);
    idea = null;
    conv.spec = null;
    say('Idea rejected. Your arrangement is as it was.');
    sync();
    rerender();
  }

  youPlay.addEventListener('click', () => {
    // A take still loading or measuring is retired exactly as Take over
    // retires it: the turn moves on, the fetch is aborted, the input returns.
    const retired = conv.busy;
    if (retired) {
      conv.turn += 1;
      conv.loadAbort?.abort();
      conv.busy = false;
    }
    conv.cancelled = true;
    conv.epoch += 1;
    if (typeof session.stop === 'function') session.stop();
    setMode('you-play');
    if (retired) {
      // The retired take will not answer, so its answer is given here.
      const reply = 'You play is on, so I have not placed it. The lanes stay yours.';
      line('producer', reply, 'is-local');
      say(reply);
    } else say('You play. The lanes stay yours.');
    sync();
  });
  jam.addEventListener('click', () => {
    conv.cancelled = false;
    setMode('jam');
    say('Jam together. An idea waits until you press Hear it.');
  });
  decks.addEventListener('click', () => {
    input.value = 'Take the decks';
    talk.dispatchEvent(new container.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
  });
  const speak = (phrase) => {
    input.value = phrase;
    talk.dispatchEvent(new container.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
  };
  takeBack.addEventListener('click', () => speak('Take back'));
  tryAnother.addEventListener('click', () => speak('Try another arrangement'));
  moreEnergy.addEventListener('click', () => speak('More energy'));
  prevVocal.addEventListener('click', () => speak('Previous vocal'));
  takeOver.addEventListener('click', () => speak('I’ll take over'));
  restore.addEventListener('click', () => speak('Restore the arrangement'));

  ask.addEventListener('click', () => {
    const proposal = suggestArrangementIdea(session.state);
    conv.spec = null;
    offer({ rationale: proposal.rationale, fields: proposal.fields.map(trackField) }, 'Bring stems onto the lanes first.');
  });

  askClip.addEventListener('click', () => {
    const state = session.state;
    const bVocals = GROUP_BASE.B + ROLES.indexOf('vocals');
    const clip = state.clips.find((c) => c.id === selectedClipId()) ?? state.clips.find((c) => c.trackIndex === bVocals) ?? state.clips[0];
    if (!clip) { say('Bring stems onto the lanes first.'); return; }
    if (keptClips().some((item) => item.id === clip.id)) {
      say(`You kept that ${session.state.tracks[clip.trackIndex].name} clip, so I will not change it. Select another clip.`);
      return;
    }
    conv.spec = null;
    offer(suggestClipIdea(state, { clipId: clip.id, startBar: 9, phrase: 2, fadeInBeats: 1, gainDb: -3 }),
      'That clip already matches the idea.');
  });

  hear.addEventListener('click', () => { void commitIdea(); });
  keep.addEventListener('click', () => { keepOrUndo(); if (keep.isConnected) keep.focus(); });
  reject.addEventListener('click', rejectIdea);

  // ------------------------------------------------------------ listening

  async function json(url, init) {
    const res = await fetcher(url, init);
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(body?.error?.message || `${url} answered ${res.status}`);
      err.code = body?.error?.code;
      err.status = res.status;
      throw err;
    }
    return body;
  }

  /** The analysis of every song on the lanes (cached by the server per recording). */
  async function analysesFor(groups, { compute = false } = {}) {
    for (const [g, info] of Object.entries(groups)) {
      if (conv.analyses[g]?.trackId === info.trackId) continue;
      try {
        conv.analyses[g] = await json(`/api/tracks/${encodeURIComponent(info.trackId)}/listening`, compute ? { method: 'POST' } : undefined);
      } catch (err) {
        if (err.status !== 404) throw err;
        delete conv.analyses[g];
      }
    }
    for (const g of Object.keys(conv.analyses)) if (!groups[g]) delete conv.analyses[g];
    renderHeard(groups);
    return conv.analyses;
  }

  function renderHeard(groups) {
    const rows = [h('summary', { text: 'What I heard in the songs' })];
    for (const [g, info] of Object.entries(groups)) {
      const a = conv.analyses[g];
      if (!a) {
        const go = h('button', { type: 'button', class: 'button', text: `Listen to ${g}` });
        go.addEventListener('click', async () => {
          go.disabled = true;
          go.textContent = 'Listening…';
          try { await analysesFor({ [g]: info }, { compute: true }); } catch (err) { say(`Could not listen to ${info.title}: ${err.message}`); }
        });
        rows.push(h('div', { class: 'daw__heard-song' }, [h('p', { class: 'daw__ins-sub', text: `${g} · ${info.title}: not listened to yet.` }), go]));
        continue;
      }
      const items = a.sections.map((s) => {
        const select = h('select', { 'aria-label': `${g} ${s.name}, bars ${s.startBar} to ${s.startBar + s.bars - 1}: name this part` },
          SECTION_LABELS.map((label) => h('option', { value: label, text: label, selected: label === s.label ? 'selected' : undefined })));
        select.value = s.label;
        select.addEventListener('change', () => { void relabel(g, s.id, select.value); });
        const words = s.lyrics?.text ? ` · heard (rough): “${s.lyrics.text.slice(0, 70)}${s.lyrics.text.length > 70 ? '…' : ''}”` : '';
        return h('li', { class: s.basis === 'musician' ? 'is-yours' : '' }, [
          select,
          h('span', { text: ` ${s.name} · song bars ${s.startBar}–${s.startBar + s.bars - 1} · ${mmss(s.startSec)}–${mmss(s.endSec)} · ${s.basis === 'musician' ? 'named by you' : `estimate ${Math.round(s.confidence * 100)}%`}${words}` }),
        ]);
      });
      rows.push(h('div', { class: 'daw__heard-song' }, [
        h('p', { class: 'daw__ins-sub', text: `${g} · ${a.title} · ${a.bpm} BPM · ${a.lyrics?.available ? a.lyrics.note : `no lyrics: ${a.lyrics?.note ?? ''}`}` }),
        h('ol', { class: 'daw__heard-list' }, items),
      ]));
    }
    replaceChildren(heardBox, rows);
  }

  async function relabel(song, sectionId, label) {
    const a = conv.analyses[song];
    if (!a) return;
    const sections = a.sections.map((s) => ({ startSec: s.startSec, endSec: s.endSec, label: s.id === sectionId ? label : s.label }));
    try {
      conv.analyses[song] = await json(`/api/tracks/${encodeURIComponent(a.trackId)}/listening/sections`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sections }),
      });
      renderHeard(session.groups());
      const named = conv.analyses[song].sections.find((s) => s.startSec === a.sections.find((x) => x.id === sectionId)?.startSec);
      const text = `Noted: that part of ${a.title} is ${named?.name ?? label} now. I'll remember it for this recording.`;
      say(text);
      return text;
    } catch (err) {
      say(`Could not rename it: ${err.message}`);
      return null;
    }
  }

  // ------------------------------------------------------------ conversation

  function mineGroup() {
    const clip = session.state.clips.find((c) => c.id === selectedClipId());
    if (clip) return clip.trackIndex < 4 ? 'A' : 'B';
    return session.groups().A ? 'A' : null;
  }

  /** The musician's own moves on the idea become the base of the next version. */
  function absorbHumanMoves(spec) {
    if (!idea || !spec?.main) return spec;
    const main = idea.fields.find((f) => f.main);
    if (main && idea.touched.has(main.key)) {
      const now = clipObject(session.state, spec.main.clipId);
      if (now.exists) {
        Object.assign(spec.main, {
          startBeat: now.startBeat, pitch: now.pitch, fadeIn: now.fadeIn, fadeOut: now.fadeOut, gainDb: now.gainDb,
          sourceOffsetSec: now.sourceOffsetSec, durationBeats: now.durationBeats,
        });
        // Their move is now part of the idea: the refined version keeps it,
        // and Hear mine / Undo still return to the arrangement from before.
        conv.absorbed = main.key;
      }
    }
    return spec;
  }

  /** Turn a spec into fields, decode its passage (silently) if needed, then offer or re-hear it. */
  /** Another project is open, or an Open/New has begun and not finished. */
  function projectMoved(engine, transitions) {
    return session.edit !== engine || (session.transitions ?? 0) !== transitions || (session.pendingTransitions ?? 0) > 0;
  }

  // Bed clips (the songs' own clips, not idea-*) as the Producer last saw or
  // left them. A bed that differs from that was changed by the musician, and
  // stays theirs for this project: no later take trims it.
  function bedClips(state = session.state) {
    return state.clips.filter((clip) => !String(clip.id).startsWith('idea-'));
  }
  function rememberBeds() {
    conv.bedLast ??= new Map();
    for (const clip of bedClips()) conv.bedLast.set(clip.id, JSON.stringify(clip));
  }
  /** Record bed clips the Producer has not seen yet, as they first appear. */
  function seeBeds() {
    if (conv.engine !== session.edit) return;
    conv.bedLast ??= new Map();
    conv.bedFirst ??= new Map();
    for (const clip of bedClips()) {
      if (conv.bedFirst.has(clip.id)) continue;
      const now = JSON.stringify(clip);
      conv.bedFirst.set(clip.id, now);
      if (!conv.bedLast.has(clip.id)) conv.bedLast.set(clip.id, now);
    }
  }

  function noteHandBeds() {
    // session.apply notifies synchronously: a Producer write in progress is
    // not a hand edit.
    if (conv.writing) return;
    conv.bedLast ??= new Map();
    conv.bedFirst ??= new Map();
    conv.handBeds ??= new Set();
    for (const clip of bedClips()) {
      const now = JSON.stringify(clip);
      if (!conv.bedFirst.has(clip.id)) conv.bedFirst.set(clip.id, now);
      const last = conv.bedLast.get(clip.id);
      if (last == null) conv.bedLast.set(clip.id, now);
      else if (now === conv.bedFirst.get(clip.id)) {
        // Back exactly as it came onto the lanes (an Undo, say): not an edit.
        conv.handBeds.delete(clip.id);
        conv.bedLast.set(clip.id, now);
      } else if (last !== now && conv.bedWritten?.has(clip.id)) {
        // Changed by hand AFTER the Producer wrote it: the musician overrode a
        // Producer decision, so it is theirs. A bed shaped before the Producer
        // ever touched it follows the accepted trim contract (split pieces are
        // trimmed or moved so two vocals do not collide, and the reply names them).
        conv.handBeds.add(clip.id);
      } else if (last !== now) conv.bedLast.set(clip.id, now);
    }
  }

  async function realise(spec, guard = null) {
    const stopped = () => ({
      ok: false,
      text: conv.mode === 'you-play' ? 'You play is on, so I have not placed it.' : 'The decks are yours, so I have not placed it.',
    });
    const replaced = () => ({ ok: false, text: 'A new arrangement is open, so I have not placed it.' });
    const current = guard?.current ?? captureAuthority().current;
    const retired = () => !current();
    // An audition that ran first hands over the project and songs it was asked
    // about, so a change during its load or render is still seen here.
    const engine = guard?.engine ?? session.edit;
    const bank = guard?.bank ?? bankStamp();
    const transitions = guard?.transitions ?? session.transitions ?? 0;
    const moved = () => projectMoved(engine, transitions);
    if (moved()) return replaced();
    if (bankStamp() !== bank) return { ok: false, text: 'The songs on the lanes changed, so I have not placed it.' };
    const groups = session.groups();
    const ctx = { analyses: conv.analyses, groups, records: session.buffers };
    let built = buildIdea(session.state, spec, ctx);
    let loads = 0;
    // What the lanes held when the request was made. A field that changed by
    // hand while the passage loaded belongs to the musician: the write is dropped.
    // A measured audition already opened this snapshot when the take was
    // asked for, and may have done the loading: a hand edit made during the
    // audition is then judged against the lanes from before it.
    // Inherited only when the snapshot is still the one that audition made.
    const inherited = Boolean(guard?.load && conv.loadBase === guard.load.base);
    if (!inherited) {
      conv.loadBase = structuredClone(session.state);
      conv.loadOwn = new Map();
    }
    const myBase = conv.loadBase;
    const abort = new AbortController();
    conv.loadAbort = abort;
    // Release only this call's snapshot: a newer turn's protection stays.
    const dropLoad = () => {
      if (conv.loadAbort === abort) conv.loadAbort = null;
      if (conv.loadBase === myBase) {
        conv.loadBase = null;
        conv.loadOwn = null;
      }
    };
    while (built.needsSource && loads < 6) {
      say('Fetching that passage of the stem…');
      try { await session.loadSource(built.needsSource, { signal: abort.signal }); } catch (err) {
        dropLoad();
        if (retired()) return stopped();
        return { ok: false, text: `I couldn't load that passage: ${err.message}` };
      }
      if (moved()) { dropLoad(); return replaced(); }
      if (bankStamp() !== bank) {
        dropLoad();
        return { ok: false, text: 'The songs on the lanes changed, so I have not placed it.' };
      }
      if (retired()) { dropLoad(); return stopped(); }
      loads += 1;
      built = buildIdea(session.state, spec, ctx);
    }
    if (conv.loadAbort === abort) conv.loadAbort = null;
    if (moved()) { dropLoad(); return replaced(); }
    // A hand move or a Keep made while the passage loaded is read now, not at
    // the next poll: the write below must not roll it back or drop it.
    noteHumanMoves();
    if (retired()) { dropLoad(); return stopped(); }
    spec = respectKept(followTempo(spec));
    built = buildIdea(session.state, spec, ctx);
    if (built.refusal) { dropLoad(); return { ok: false, text: built.refusal }; }
    const keptIds = new Set(keptClips().map((clip) => clip.id));
    const onKept = built.fields.find((f) => f.key.endsWith(':clip') && keptIds.has(f.key.slice(0, -5)));
    if (onKept) {
      dropLoad();
      return { ok: false, text: `You kept ${onKept.label(session.state)}, so I have not changed it. Ask again and I will build around it.` };
    }
    if (conv.loadBase !== myBase) return stopped();
    const asked = conv.loadBase;
    const own = conv.loadOwn ?? new Map();
    conv.loadBase = null;
    conv.loadOwn = null;
    // The value before the load, or the value a Producer write left during it.
    const baseOf = (f) => (own.has(f.key) ? own.get(f.key) : f.read(asked));
    let handKeys = new Set();
    if ((loads || inherited) && asked) {
      // A field changed by hand while the passage loaded keeps the hand value:
      // that field is left out of the write. If it is the Producer clip being
      // rewritten, the whole write is dropped, since the passage was that clip.
      const byHand = built.fields.filter((f) => typeof f.read === 'function'
        && !same(baseOf(f), f.read(session.state)) && !same(f.read(session.state), f.value));
      const rewritten = byHand.find((f) => f.key.endsWith(':clip') && String(f.key).startsWith('idea-')
        && baseOf(f)?.exists);
      if (rewritten) {
        return { ok: false, text: `You changed ${rewritten.label(session.state)} while I was loading that passage, so I have not replaced it. Ask again and I will start from your version.` };
      }
      if (byHand.length) {
        handKeys = new Set(byHand.map((f) => f.key));
        built = { ...built, fields: built.fields.filter((f) => !handKeys.has(f.key)), rationale: `${built.rationale}; your edit to ${byHand.map((f) => f.label(session.state)).join(' and ')} stands` };
        if (!built.fields.length) return { ok: false, text: 'You already made that change by hand while I was loading it.' };
      }
    }
    const wasHearing = idea?.hearing === 'idea';
    const old = idea;
    const key = `producer-${Date.now()}`;
    conv.absorbed = null;
    const beforeWrite = editingSerial();
    const beforeRevision = session.edit.revision;
    if (wasHearing) {
      // Undo the previous idea before writing the next one. A clip this command
      // will write again may be replaced. A clip the musician changed, and which
      // this command does not name, is left on the lanes.
      const rewritten = new Set([spec?.main, ...(spec?.parts ?? [])].filter((part) => part?.clipId).map((part) => part.clipId));
      for (const id of Object.keys(spec?.clips ?? {})) rewritten.add(id);
      for (const fieldKey of [...idea.touched]) {
        if (String(fieldKey).endsWith(':clip') && rewritten.has(fieldKey.slice(0, -5))) idea.touched.delete(fieldKey);
      }
      writeAll((f) => idea.before.get(f.key), true, key);
      const rationale = built.rationale;
      built = buildIdea(session.state, spec, ctx);
      // The rebuild must not bring back a field the musician set by hand.
      if (handKeys.size && built.fields) built = { ...built, fields: built.fields.filter((f) => !handKeys.has(f.key)), rationale };
      if (built.refusal || built.needsSource) { idea = old; writeAll((f) => f.value, false, key); session.endGesture(); return { ok: false, text: built.refusal ?? 'Try that again.' }; }
    }
    const commands = built.fields.flatMap((f) => flat(f.command(session.state, f.value)));
    const dry = commands.length ? session.edit.propose({ name: 'batch', args: { commands } }) : { status: 'pending' };
    if (dry.status !== 'pending') {
      if (wasHearing) { idea = old; writeAll((f) => f.value, false, key); session.endGesture(); }
      return { ok: false, text: refusalText(dry.errors?.[0] ?? dry.error) };
    }
    if (!commands.length && !wasHearing) return { ok: true, text: 'That is already how it sounds.' };
    conv.spec = spec;
    offer(built, 'Nothing to change.', spec);
    if (wasHearing) {
      if (writeAll((f) => f.value, false, key)) idea.hearing = 'idea';
      session.endGesture();
      spec.heard = true;
      delete spec.fresh;
      say(`Hearing the new version: ${built.rationale}`);
    }
    sync();
    rerender();
    conv.bank = bankStamp();
    return { ok: true, wrote: wasHearing, before: beforeWrite, revision: beforeRevision, text: `${wasHearing ? 'Now playing' : 'Idea'}: ${built.rationale}.${wasHearing ? '' : ' Press Hear it to listen.'}` };
  }

  /** True when a waiting preview would now sound on top of a kept clip. */
  function previewHitsKept() {
    if (!idea) return false;
    const kept = keptClips();
    return idea.fields.some((f) => f.key.endsWith(':clip') && f.value?.exists && kept.some((clip) => clip.id !== f.key.slice(0, -5)
      && clip.trackIndex === f.value.trackIndex
      && clip.timelineStartBeat < f.value.startBeat + f.value.durationBeats - 1e-9
      && clip.timelineStartBeat + clip.durationBeats > f.value.startBeat + 1e-9));
  }

  async function commitIdea() {
    if (ideaIsStale()) return false;
    if (conv.mode === 'you-play') { say('You play is on, so I have not placed it.'); return false; }
    if (conv.bank && bankStamp() !== conv.bank) {
      idea = null;
      conv.spec = null;
      rerender();
      say('The songs on the lanes changed, so I have not placed it.');
      return false;
    }
    if (idea && idea.hearing !== 'idea' && idea.hearing !== 'kept') {
      const next = followTempo(conv.spec);
      if (next && (next !== conv.spec || previewHitsKept())) {
        const authority = captureAuthority();
        const heard = await realise(next);
        if (!authority.current()) return false;
        if (!heard.ok) { say(heard.text); return false; }
      }
    }
    return hearToggle();
  }

  async function control(kind) {
    if (!idea) return 'There is no idea to do that with yet.';
    if (kind === 'hear_idea') {
      if (conv.mode === 'you-play') return 'You play is on, so I have not placed it.';
      if (conv.bank && bankStamp() !== conv.bank) {
        idea = null;
        conv.spec = null;
        rerender();
        return 'The songs on the lanes changed, so I have not placed it.';
      }
      if (idea.hearing !== 'idea' && idea.hearing !== 'kept') {
        return (await commitIdea()) ? 'Hearing the idea.' : 'The idea could not be applied as it stands; nothing changed.';
      }
      return 'Hearing the idea.';
    }
    if (kind === 'hear_mine') {
      if (idea.hearing === 'idea') {
        return hearToggle() ? 'Hearing your version.' : 'Your edit stands. That level move is set aside.';
      }
      // Kept means their mix is no longer what is playing. Undo for real, or the words are a lie.
      if (idea.hearing === 'kept') { keepOrUndo(); return 'Back to your version from before the idea.'; }
      return 'Hearing your version.';
    }
    // While the preview is still theirs, Keep mine discards the idea. It must not apply it.
    if (kind === 'keep') {
      if (idea.hearing === 'mine') { keepOrUndo(); return 'Kept your version. The idea was set aside.'; }
      if (idea.hearing === 'idea') { keepOrUndo(); return 'Kept it.'; }
      return 'There is nothing new to keep.';
    }
    if (kind === 'reject') { rejectIdea(); return 'Rejected. Your arrangement is as it was.'; }
    if (kind === 'undo_idea') {
      if (idea.hearing === 'kept') keepOrUndo(); else rejectIdea();
      return 'Undone. Back to your version.';
    }
    return '';
  }

  /** Say the outcome of applyIntent. `via` is set only when a model answered. */
  async function settle(outcome, via) {
    const turn = conv.turn;
    conv.pending = outcome.pending ?? null;
    let reply;
    if (outcome.control === 'relabel') {
      reply = (await relabel(outcome.song, outcome.sectionId, outcome.label)) ?? 'I could not rename that part.';
    } else if (outcome.control) {
      reply = await control(outcome.control);
    } else if (outcome.ask) {
      if (outcome.spec) conv.spec = outcome.spec;
      reply = outcome.ask;
    } else if (outcome.say) {
      reply = outcome.say;
    } else if (outcome.spec) {
      if (outcome.spec.fresh && idea && idea.hearing === 'idea') writeAll((f) => idea.before.get(f.key), true);
      if (outcome.spec.fresh) { idea = null; delete outcome.spec.fresh; }
      reply = (await realise(outcome.spec)).text;
    }
    const spoken = reply || via?.reply || 'OK.';
    if (conv.turn !== turn) return;
    line('producer', spoken, via ? `is-${via.action}` : 'is-local');
    if (via?.model) {
      log.lastElementChild.title = `${via.model.name} (${via.model.local ? 'on this machine' : 'external'}) chose “${via.action}” in ${via.model.elapsedMs} ms`;
    }
    say(spoken);
  }

  function editingSerial() {
    const copy = JSON.parse(session.edit.serialize());
    if (copy.transport) {
      delete copy.transport.playheadBeat;
      delete copy.transport.isPlaying;
    }
    return JSON.stringify(copy);
  }

  function setMode(mode) {
    if (conv.mode !== mode) conv.epoch += 1;
    conv.mode = mode;
    sync();
  }

  function clipSpeed(applyStretch, song) {
    const sourceBpm = Number(session.groups()[song]?.bpm);
    const projectRatio = sourceBpm > 0 ? session.state.transport.masterBpm / sourceBpm : null;
    return playbackSpeed(applyStretch ?? null, projectRatio);
  }

  function currentFitSpeed() {
    const row = conv.harmony?.rank ? scoredRows(conv.harmony.rank)[conv.harmony.index ?? 0] : null;
    if (!row || !conv.harmony) return null;
    const sourceBpm = Number(session.groups()[conv.harmony.sourceSong]?.bpm) || row.tempo?.sourceBpm;
    const projectRatio = sourceBpm > 0 ? session.state.transport.masterBpm / sourceBpm : null;
    return playbackSpeed(row.tempo?.applyStretch ?? null, projectRatio);
  }

  function slideCurves(spec) {
    if (!spec?.main || spec.main.startBeat == null || !spec.envelopes) return;
    const bpb = session.state.transport.timeSignature[0];
    const start = spec.main.startBeat;
    const yielded = conv.yieldedTracks ?? new Set();
    const vocal = laneIndex(spec.main.song, spec.main.stem || 'vocals');
    if (!yielded.has(vocal) && spec.envelopes[vocal]) spec.envelopes[vocal] = entrancePoints(start, bpb);
    const bed = laneIndex(spec.main.song === 'A' ? 'B' : 'A', 'vocals');
    if (!yielded.has(bed) && spec.envelopes[bed]) {
      const bars = Number(conv.harmony?.target?.bars) || 4;
      spec.envelopes[bed] = bedDipPoints(start, bars * bpb);
    }
  }

  /** Re-read tempo and the heard chorus after a wait. A bar the musician named stays put. */
  function followTempo(spec) {
    if (!spec?.main || !conv.harmony) return spec;
    const mainField = idea?.fields?.find((field) => field.main);
    if (mainField && idea.touched.has(mainField.key)) return spec;
    const speed = spec.main.speedLock ? null : currentFitSpeed();
    let start = spec.main.startBeat;
    if (spec.main.chorusAlign && conv.harmony.target?.startSec != null) {
      const beat = arrangementBeatForSource(session.state, conv.harmony.targetSong, conv.harmony.target.startSec);
      if (beat != null) start = Math.round(beat * 1e9) / 1e9;
    }
    const partsNeed = Array.isArray(spec.parts) && spec.parts.some((part) => part.applyStretch !== undefined && clipSpeed(part.applyStretch, part.song) !== part.speed);
    if ((!speed || spec.main.speed === speed) && start === spec.main.startBeat && !partsNeed) return spec;
    const next = structuredClone(spec);
    const previous = spec.main.startBeat;
    if (speed) next.main.speed = speed;
    next.main.startBeat = start;
    if (Array.isArray(next.parts)) {
      const delta = Number.isFinite(previous) ? start - previous : 0;
      next.parts = next.parts.map((part) => ({
        ...part,
        speed: part.applyStretch !== undefined ? clipSpeed(part.applyStretch, part.song) : part.speed,
        startBeat: part.afterVocal ? part.startBeat : part.startBeat + delta,
      }));
    }
    slideCurves(next);
    return next;
  }

  function bankStamp() {
    return ['A', 'B'].map((key) => {
      const group = session.groups()[key];
      return `${group?.trackId ?? ''}:${group?.stemSetId ?? ''}:${session.importGeneration?.[key] ?? 0}`;
    }).join('|');
  }

  function rememberWrite(beforeWrite, beforeRevision, count) {
    const after = editingSerial();
    const revision = session.edit.revision;
    if (!conv.decks) {
      conv.decks = { before: beforeWrite, after, revision, steps: count ? 1 : 0 };
      return;
    }
    // Same values can hide a fader edit that was put back. The revision catches it.
    if (beforeWrite !== conv.decks.after || beforeRevision !== conv.decks.revision) conv.decks.before = beforeWrite;
    conv.decks.after = after;
    conv.decks.revision = revision;
    if (count) conv.decks.steps += 1;
  }

  async function rankedFit(request) {
    const stamp = bankStamp();
    const groups = session.groups();
    await analysesFor(groups, { compute: true });
    if (bankStamp() !== stamp) return { say: 'The songs on the lanes changed, so I have not placed it.' };
    const targetSong = conv.harmony?.targetSong ?? request.targetSong ?? 'A';
    const sourceSong = conv.harmony?.sourceSong ?? request.sourceSong ?? 'B';
    const targetAnalysis = conv.analyses[targetSong];
    const sourceAnalysis = conv.analyses[sourceSong];
    if (!targetAnalysis || !sourceAnalysis) return { say: 'I need a fresh listen to both songs before I can compare them.' };
    const label = request.label ?? conv.harmony?.label ?? 'chorus';
    const target = request.kind === 'choose' && conv.harmony?.target
      ? targetAnalysis.sections.find((s) => s.id === conv.harmony.target.id) ?? targetSection(targetAnalysis, label)
      : targetSection(targetAnalysis, label);
    if (!target) return { say: `I can't find a ${label} in song ${targetSong}. Name the passage and I'll use that.` };
    if (bankStamp() !== stamp) return { say: 'The songs on the lanes changed, so I have not placed it.' };
    const rank = await json('/api/chorus-fit', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target: descriptorFrom(targetAnalysis, target),
        candidates: sourceAnalysis.sections.map((section) => descriptorFrom(sourceAnalysis, section)),
      }),
    });
    if (bankStamp() !== stamp) return { say: 'The songs on the lanes changed, so I have not placed it.' };
    return { groups: session.groups(), targetSong, sourceSong, target, targetAnalysis, sourceAnalysis, rank };
  }

  function rowAt(rank, index) {
    const rows = scoredRows(rank);
    if (!rows.length) return null;
    const at = Math.max(0, Math.min(index, rows.length - 1));
    return { row: rows[at], index: at, rows };
  }

  async function offerHarmony(found, { index, commit }) {
    const picked = rowAt(found.rank, index);
    if (!picked) return 'I do not have a chroma match to offer. Missing evidence is not a low score.';
    const section = found.sourceAnalysis.sections.find((s) => s.id === picked.row.id);
    if (!section) return 'That section is no longer in the analysis.';
    const previous = conv.harmony;
    const sameTarget = previous && previous.target?.id === found.target.id && previous.sourceSong === found.sourceSong;
    const pitch = pitchFor(picked.row, { auto: commit });
    const sourceBpm = Number(found.groups[found.sourceSong]?.bpm) || picked.row.tempo?.sourceBpm;
    const projectRatio = sourceBpm > 0 ? session.state.transport.masterBpm / sourceBpm : null;
    const speed = playbackSpeed(picked.row.tempo?.applyStretch, projectRatio);
    const intent = {
      action: 'propose', song: found.sourceSong, stem: previous?.stem || 'vocals', section: `${found.sourceSong}:${section.id}`, speed,
    };
    const placeOnChorus = !sameTarget || conv.spec?.main?.startBeat == null;
    const chorusBeat = placeOnChorus ? arrangementBeatForSource(session.state, found.targetSong, found.target.startSec) : null;
    if (placeOnChorus && chorusBeat == null) {
      intent.bar = found.target.startBar || 1;
      intent.beat = 1;
    }
    const spec = absorbHumanMoves(conv.spec ? structuredClone(conv.spec) : null);
    const mainField = idea?.fields?.find((field) => field.main);
    const handsOnClip = Boolean(mainField && idea.touched.has(mainField.key));
    if (!handsOnClip) intent.pitch = pitch.semitones;
    if (commit) intent.fade_in = 1;
    const outcome = applyIntent(spec, intent, {
      state: session.state, analyses: conv.analyses, groups: found.groups, sentence: '', mine: mineGroup(),
    });
    if (!outcome.spec) return outcome.ask || outcome.say || 'I could not place that passage.';
    if (placeOnChorus && chorusBeat != null && outcome.spec.main) {
      outcome.spec.main.startBeat = Math.round(chorusBeat * 1e9) / 1e9;
      outcome.spec.main.chorusAlign = true;
    }
    if (commit && outcome.spec.main) {
      const bpb = session.state.transport.timeSignature[0];
      const start = outcome.spec.main.startBeat ?? 0;
      const length = (section.bars || 4) * bpb;
      const vocal = laneIndex(found.sourceSong, outcome.spec.main.stem);
      const yielded = conv.yieldedTracks ?? new Set();
      outcome.spec.envelopes = { ...(outcome.spec.envelopes ?? {}) };
      if (!yielded.has(vocal)) outcome.spec.envelopes[vocal] = entrancePoints(start, bpb);
      const bedSong = found.sourceSong === 'A' ? 'B' : 'A';
      const bed = laneIndex(bedSong, 'vocals');
      if (!yielded.has(bed) && session.state.clips.some((c) => c.trackIndex === bed)) {
        outcome.spec.envelopes[bed] = bedDipPoints(start, length);
      }
    }
    const pitchNote = pitch.note && pitch.note !== picked.row.pitch?.note ? ` ${pitch.note}` : '';
    conv.harmony = {
      targetSong: found.targetSong, sourceSong: found.sourceSong, target: found.target, label: found.target.label,
      stem: outcome.spec.main?.stem || 'vocals', rank: found.rank, index: picked.index,
    };
    const text = explainCandidate(picked.row, {
      targetName: `${found.target.name || found.target.label} of song ${found.targetSong}`,
      sourceTitle: found.groups[found.sourceSong]?.title || `song ${found.sourceSong}`,
      rank: found.rank,
    });
    const runner = picked.rows[picked.index + 1];
    const alt = runner?.harmonic?.cosine != null
      ? ` Next is ${runner.label || runner.id} (cosine ${runner.harmonic.cosine.toFixed(2)}).`
      : '';
    const qualified = picked.row.tempo?.applyStretch;
    const tempoNote = speed === 'natural' && typeof qualified === 'number'
      ? ` The project tempo would play this at ${projectRatio == null ? 'an unknown rate' : projectRatio.toFixed(3)} rather than the qualified ${qualified.toFixed(3)}, so the passage keeps its own speed.`
      : '';
    if (commit) {
      const authority = captureAuthority();
      const { engine, projectGeneration: transitions } = authority;
      const guard = { current: authority.current, engine, transitions };
      const heard = await realise(outcome.spec, guard);
      if (projectMoved(engine, transitions)) return 'A new arrangement is open, so I have not placed it.';
      if (!authority.current()) return heard.ok ? 'The decks are yours. I have stopped.' : 'The decks are yours, so I have not placed it.';
      if (!heard.ok) return `${text}${pitchNote}${alt}${tempoNote} ${heard.text}`.trim();
      if (!idea || idea.hearing === 'kept') return heard.text || text;
      if (heard.wrote) rememberWrite(heard.before, heard.revision, true);
      else {
        const beforeWrite = editingSerial();
        const beforeRevision = session.edit.revision;
        if (idea.hearing !== 'idea') hearToggle();
        if (!idea || idea.hearing !== 'idea') return `${text}${pitchNote}${alt} The arrangement did not change.`;
        rememberWrite(beforeWrite, beforeRevision, true);
      }
      if ((outcome.spec.main?.stem || 'vocals') === 'vocals') {
        conv.vocalChoices = conv.vocalChoices ?? [];
        if (conv.vocalChoices.at(-1) !== section.id) conv.vocalChoices.push(section.id);
      }
      if (projectMoved(engine, transitions)) return 'A new arrangement is open, so I have not played my take.';
      const playing = await playFor(authority.current);
      if (!authority.current()) return 'The decks are yours. I have stopped.';
      const surprise = deckChoice(found.rank);
      const extra = surprise?.adventurous ? ' I took a playable neighbour of the closest chroma match, not only the safest one.' : '';
      const unsure = found.rank.ask ? ' The readings were close, so this is a choice, not a proof.' : '';
      const heardWord = playing ? "It's playing." : "It's on the lanes.";
      return `${text}${pitchNote}${alt}${tempoNote}${extra}${unsure} ${heardWord} Take back returns the decks, or change anything and I will leave that control alone.`;
    }
    const heard = await realise(outcome.spec);
    return `${text}${pitchNote}${alt}${tempoNote} ${heard.text || ''}`.trim();
  }

  /**
   * Every write path goes through here: a kept clip is never dropped, never
   * doubled (buildIdea moves the new part after it) and never sits under a new
   * lane curve. A curve on a kept lane becomes the new clip's own fade-in.
   */
  function respectKept(spec) {
    if (!spec) return spec;
    const mine = conv.musicianClips ?? new Set();
    const kept = keptClips().map((clip) => clip.id);
    if (!mine.size && !kept.length) return spec;
    spec.protect = [...new Set([...(spec.protect ?? []), ...mine])];
    spec.kept = kept;
    if (Array.isArray(spec.drop)) spec.drop = spec.drop.filter((id) => !mine.has(id));
    if (spec.envelopes) {
      const bpb = session.state.transport.timeSignature[0];
      for (const lane of Object.keys(spec.envelopes)) {
        if (!keptOnLane(session.state, kept, Number(lane)).length) continue;
        const points = spec.envelopes[lane];
        delete spec.envelopes[lane];
        if (spec.main && laneIndex(spec.main.song, spec.main.stem || 'vocals') === Number(lane)) {
          const span = Array.isArray(points) && points.length > 1 ? points.at(-1).beat - points[0].beat : bpb;
          const half = Math.max(1, Math.floor(((spec.main.passage?.bars || 4) * bpb) / 2));
          spec.main.fadeIn = Math.max(spec.main.fadeIn || 0, Math.min(span, half));
          spec.main.chorusAlign = false;
        }
      }
    }
    return spec;
  }

  /** The plan as it stands on the lanes: a bar the musician named replaces the plan's. */
  function planAsPlaced() {
    if (!conv.plan) return null;
    const plan = structuredClone(conv.plan);
    const placed = conv.spec?.main?.startBeat;
    if (Number.isFinite(placed) && Math.abs(placed - plan.vocal.startBeat) > 1e-9) {
      for (const trim of plan.trims ?? []) if (trim.endBeat === plan.vocal.startBeat) trim.endBeat = placed;
      plan.vocal.startBeat = placed;
    }
    return plan;
  }

  /** The clips the musician kept that are still on the lanes, as one sentence. */
  function keptClips() {
    const mine = conv.musicianClips ?? new Set();
    return session.state.clips.filter((clip) => mine.has(clip.id) && String(clip.id).startsWith('idea-'));
  }

  function keptSummary() {
    const kept = keptClips();
    if (!kept.length) return '';
    const bpb = session.state.transport.timeSignature[0];
    const names = kept.map((clip) => `${session.state.tracks[clip.trackIndex].name} at ${fmtPos(clip.timelineStartBeat, bpb)}`);
    return ` Your kept ${names.join(' and ')} ${kept.length === 1 ? 'stays' : 'stay'} in this arrangement, untouched; nothing new plays on top of ${kept.length === 1 ? 'it' : 'them'}.`;
  }

  function relinquish() {
    conv.cancelled = true;
    conv.epoch += 1;
    if (typeof session.stop === 'function') session.stop();
    if (conv.mode !== 'jam') setMode('jam');
  }

  function arrangementDirty() {
    return !conv.decks || editingSerial() !== conv.decks.after || session.edit.revision !== conv.decks.revision;
  }

  function restoreTake() {
    if (!conv.decks?.before) return 'I have not taken the decks in this session.';
    if (arrangementDirty()) return 'The decks are yours. I will not take that away. Undo walks one step when you want it to.';
    const checkpoint = conv.decks.before;
    const started = editingSerial();
    if (started === checkpoint) return 'There is nothing of mine to put back: the lanes are as you kept them.';
    let guard = 0;
    noteHandBeds();
    conv.writing = true;
    try {
      while (editingSerial() !== checkpoint && guard < 32) {
        if (!session.undo()) break;
        guard += 1;
      }
    } finally {
      conv.writing = false;
    }
    for (const clip of bedClips()) if (!conv.handBeds?.has(clip.id)) conv.bedLast?.set(clip.id, JSON.stringify(clip));
    if (editingSerial() !== checkpoint) {
      while (editingSerial() !== started) { if (!session.redo()) break; }
      return 'I could not restore the arrangement from before I played.';
    }
    conv.decks = null;
    idea = null;
    conv.spec = null;
    rerender();
    return 'The decks are yours. That experiment is put back.';
  }

  async function commitArrangement(found, style, options = {}) {
    const authority = captureAuthority();
    const requestId = (session.activeAuditionRequest ?? 0) + 1;
    const request = { ...authority, requestId, current: () => authority.current() && session.activeAuditionRequest === requestId };
    session.activeAuditionRequest = requestId;
    session.lastAudition = { ok: false, status: 'pending', requestId, projectGeneration: request.projectGeneration };
    // A new take retires the last comparison: its takes are no longer the choice.
    compare.clear();
    try {
      return await placeMeasuredTake(found, style, options, request);
    } finally {
      markAuditionCancelled(request, 'the take did not complete');
    }
  }

  async function placeMeasuredTake(found, style, options, request) {
    const bpb = session.state.transport.timeSignature[0];
    const chorusBeat = arrangementBeatForSource(session.state, found.targetSong, found.target.startSec);
    if (chorusBeat == null) return 'I cannot see where that chorus sits on the lanes yet.';
    const sections = found.sourceAnalysis.sections ?? [];
    const choruses = sections.filter((section) => section.label === 'chorus').sort((a, b) => a.startSec - b.startSec);
    const secondId = choruses[1]?.id ?? null;
    const built = arrangementPlans({
      rank: found.rank,
      sections,
      chorusBeat: Math.round(chorusBeat * 1e9) / 1e9,
      bpb,
      secondChorusId: style === 'second' ? secondId : null,
    });
    if (!built.plans.length) return built.note;
    const index = style === 'another' ? (conv.planIndex ?? 1) : 0;
    let plan = options.plan ?? pickPlan(built.plans, { surprise: style === 'surprise', index });
    if (!options.plan) plan = stylePlan(plan, style === 'energy' ? 'energy' : style === 'transition' ? 'transition' : null, { bpb });
    if (options.vocalSectionId) {
      plan = structuredClone(plan);
      plan.vocal.sectionId = options.vocalSectionId;
      plan.vocal.stem = 'vocals';
    }
    if (style === 'second' && !secondId) plan.issues = [...plan.issues, 'Song B has no second chorus in the analysis, so the vocal choice stays.'];
    const reading = measurePlan(plan);
    const section = sections.find((item) => item.id === plan.vocal.sectionId);
    if (!section) return 'That section is no longer in the analysis.';
    const outcome = applyIntent(null, {
      action: 'propose', song: plan.vocal.song, stem: plan.vocal.stem,
      section: `${plan.vocal.song}:${section.id}`, speed: plan.vocal.speed, pitch: 0,
      fade_in: 1, fade_out: plan.vocal.fadeOut || 0,
    }, {
      state: session.state, analyses: conv.analyses, groups: found.groups, sentence: '', mine: mineGroup(),
    });
    if (!outcome.spec?.main) return outcome.ask || outcome.say || 'I could not place that passage.';
    const placed = Number.isFinite(plan.vocal.startBeat) ? plan.vocal.startBeat : chorusBeat;
    outcome.spec.main.startBeat = Math.round(placed * 1e9) / 1e9;
    outcome.spec.main.chorusAlign = Math.abs(outcome.spec.main.startBeat - chorusBeat) < 1e-6;
    outcome.spec.parts = [];
    const takenIds = new Set(session.state.clips.map((clip) => clip.id));
    if (outcome.spec.main?.clipId) takenIds.add(outcome.spec.main.clipId);
    const freshId = () => {
      let n = 1;
      while (takenIds.has(`idea-${n}`)) n += 1;
      const id = `idea-${n}`;
      takenIds.add(id);
      return id;
    };
    let longFadeBeats = null;
    for (const part of plan.parts) {
      const source = sections.find((item) => item.id === part.sectionId);
      if (!source) continue;
      // A normal handoff fades in over one bar. A longer transition is honoured
      // up to half the passage, so the drums are still heard at full level.
      const fadeIn = part.longFade
        ? Math.min(part.fadeIn, Math.max(1, Math.floor(((source.bars || 4) * bpb) / 2)))
        : Math.min(part.fadeIn, bpb);
      if (part.longFade) longFadeBeats = fadeIn;
      outcome.spec.parts.push({
        song: part.song, stem: part.stem, passage: { ...source, evidence: source.evidence ?? [] },
        startBeat: part.startBeat, pitch: 0, fadeIn, fadeOut: part.fadeOut || 0,
        gainDb: 0, speed: clipSpeed(part.applyStretch, part.song), applyStretch: part.applyStretch ?? null,
        afterVocal: part.afterVocal === true, clipId: freshId(),
      });
    }
    // A trim that ends the other song's vocal at this vocal's entrance follows
    // the entrance when the musician later names a bar or nudges it.
    outcome.spec.trims = plan.trims.map((trim) => (trim.stem === 'vocals' && trim.song !== plan.vocal.song
      && Math.abs(trim.endBeat - plan.vocal.startBeat) < 1e-9 ? { ...trim, atVocalStart: true } : trim));
    const kept = new Set([outcome.spec.main.clipId, ...outcome.spec.parts.map((part) => part.clipId)]);
    const mine = conv.musicianClips ?? new Set();
    const touchedIds = new Set([...(idea?.touched ?? [])].filter((key) => String(key).endsWith(':clip')).map((key) => key.slice(0, -5)));
    // A bed clip the musician changed after the Producer last wrote it is
    // theirs for this project (conv.handBeds): no later take trims it.
    noteHandBeds();
    outcome.spec.protect = [...new Set([...mine, ...(conv.handBeds ?? [])])];
    // Only a part the Producer wrote and the musician kept owns its lane time.
    outcome.spec.kept = keptClips().map((clip) => clip.id);
    // A clip the musician changed is not deleted to make room for the new plan.
    // The same clip can still be retargeted when this command names it.
    outcome.spec.drop = (conv.partIds ?? []).filter((id) => !kept.has(id) && !mine.has(id) && !touchedIds.has(id));
    const start = outcome.spec.main.startBeat;
    const length = (section.bars || 4) * bpb;
    const vocal = laneIndex(plan.vocal.song, plan.vocal.stem);
    const yielded = conv.yieldedTracks ?? new Set();
    outcome.spec.envelopes = {};
    // A lane curve is heard by every clip on the lane. Where the musician kept
    // a clip, a new entrance curve would silence it, so the entrance becomes
    // the new clip's own fade and the kept clip's curve stays as it was.
    const keptVocal = keptOnLane(session.state, outcome.spec.kept, vocal).length > 0;
    if (keptVocal) {
      outcome.spec.main.fadeIn = Math.min((plan.entranceBars || 4) * bpb, Math.max(1, length / 2));
      outcome.spec.main.chorusAlign = false;
    } else if (!yielded.has(vocal)) outcome.spec.envelopes[vocal] = entrancePoints(start, bpb, plan.entranceBars || 4);
    const bed = laneIndex(plan.vocal.song === 'A' ? 'B' : 'A', 'vocals');
    if (!yielded.has(bed) && !keptOnLane(session.state, outcome.spec.kept, bed).length && session.state.clips.some((clip) => clip.trackIndex === bed)) {
      outcome.spec.envelopes[bed] = bedDipPoints(start, length);
    }
    conv.harmony = {
      targetSong: found.targetSong, sourceSong: found.sourceSong, target: found.target, label: found.target.label,
      stem: plan.vocal.stem, rank: found.rank, index: 0,
    };
    conv.partIds = [...kept];
    const priorPlan = conv.plan;
    conv.plan = plan;
    conv.planStyle = style;
    if (conv.cancelled || conv.mode !== 'decks') return 'The decks are yours, so I have not placed it.';
    // OPERATION FIRST HEARING: render the take (and one measured alternative)
    // through the export path before anything is written, then choose.
    const audition = await auditionTake(outcome.spec, plan, bpb, request);
    if (audition.stopped || !request.current()) {
      // A retired take touches nothing a newer turn owns.
      if (conv.plan === plan) conv.plan = priorPlan;
      (audition.release ?? audition.load?.release)?.();
      return audition.text ?? 'The decks are yours, so I have not placed it.';
    }
    const asked = outcome.spec;
    if (audition.valid && !audition.valid()) {
      // Something changed between the measurement and the write: the numbers
      // describe lanes that are no longer there, so they are not used.
      audition.spec = null;
      audition.crossfade = false;
      audition.report = null;
      audition.line = ' The lanes changed after I measured, so I set the measurement aside and did not audition the audio.';
      markAuditionCancelled(request, 'the lanes changed before the write');
    }
    outcome.spec = audition.spec ?? asked;
    if (audition.crossfade) conv.plan = { ...plan, crossfade: true };
    const { engine, projectGeneration: transitions } = request;
    const guard = { current: request.current, load: audition.load, engine, bank: audition.bank, transitions };
    const myPlan = conv.plan;
    const heard = await realise(outcome.spec, guard);
    if (!request.current()) {
      if (conv.plan === myPlan) conv.plan = priorPlan;
      if (projectMoved(engine, transitions)) return 'A new arrangement is open, so I have not placed it.';
      return heard.ok ? 'The decks are yours. I have stopped.' : 'The decks are yours, so I have not placed it.';
    }
    // Only this take's plan is put back; a newer turn's plan stays.
    if (!heard.ok && conv.plan === myPlan) conv.plan = priorPlan;
    // A measurement is published only for the write it measured, once it landed.
    if (audition.report && !heard.ok) markAuditionCancelled(request, `the take was not written: ${heard.text}`);
    else {
      conv.vocalChoices = conv.vocalChoices ?? [];
      if (conv.vocalChoices.at(-1) !== plan.vocal.sectionId) conv.vocalChoices.push(plan.vocal.sectionId);
    }
    if (!heard.ok) return heard.text;
    if (!idea || idea.hearing === 'kept') return heard.text || plan.title;
    if (heard.wrote) rememberWrite(heard.before, heard.revision, true);
    else {
      // realise() only offered the idea; the write is the Hear it below. An
      // edit that landed in between makes the measurement describe other lanes.
      if (audition.report && audition.valid && !audition.valid(true)) {
        markAuditionCancelled(request, 'the lanes changed before the write');
        audition.line = ' The lanes changed after I measured, so I set the measurement aside and did not audition the audio.';
        audition.report = null;
      }
      const beforeWrite = editingSerial();
      const beforeRevision = session.edit.revision;
      if (idea.hearing !== 'idea') hearToggle();
      if (!idea || idea.hearing !== 'idea') return `${plan.title} The arrangement did not change.`;
      rememberWrite(beforeWrite, beforeRevision, true);
    }
    if (projectMoved(engine, transitions)) return 'A new arrangement is open, so I have not played my take.';
    if (!request.current()) return 'The decks are yours. I have stopped.';
    // Publish the measurement for the write that just landed. Its originating
    // request and project were recorded before measuring and remain attached.
    const pending = pendingAudition(request);
    if (pending && audition.report) session.lastAudition = { ...pending, ...audition.report };
    const playing = await playFor(request.current);
    if (!request.current()) {
      if (projectMoved(engine, transitions)) return 'A new arrangement is open, so I have not played my take.';
      return conv.mode === 'you-play' ? 'You play is on, so I have not placed it.' : 'The decks are yours. I have stopped.';
    }
    const keptLine = keptSummary();
    // A bed the take would have trimmed but that is the musician's still plays as they set it.
    const owned = new Set(outcome.spec.protect ?? []);
    const sparedNames = [...new Set((plan.trims ?? []).map((trim) => laneIndex(trim.song, trim.stem))
      .filter((lane) => session.state.clips.some((clip) => clip.trackIndex === lane && owned.has(clip.id) && !String(clip.id).startsWith('idea-')))
      .map((lane) => session.state.tracks[lane].name))];
    const sparedLine = sparedNames.length ? ` Your ${sparedNames.join(' and ')} ${sparedNames.length === 1 ? 'clip stays' : 'clips stay'} as you set it, so ${sparedNames.length === 1 ? 'it' : 'they'} may still play under my take.` : '';
    const layered = [...(heard.text ?? '').matchAll(/another ([A-Z] [A-Za-z]+) clip also plays from (bar [0-9]+(?: beat [0-9.]+)?)/g)];
    const resumes = [...(heard.text ?? '').matchAll(/the ([A-Z] [A-Za-z]+) clip (?:from (bar [0-9]+(?: beat [0-9.]+)?) |that started there )?now comes back at (bar [0-9]+(?: beat [0-9.]+)?)/g)];
    const layerLine = `${layered.length ? ` ${layered.length === 1 ? 'Another' : 'Other'} ${layered.map((m) => `${m[1]} clip${layered.length === 1 ? ' also plays' : ''} from ${m[2]}`).join(', ')}${layered.length === 1 ? '' : ' also play'}, under mine: mute or trim ${layered.length === 1 ? 'it' : 'them'} if you do not want both.` : ''}${resumes.length
      ? ` To keep mine on its own, ${resumes.map((m) => `your ${m[1]} clip${m[2] ? ` from ${m[2]}` : ''} now comes back at ${m[3]}`).join(', and ')}; Hear mine puts it back.`
      : ''}`;
    const placedClip = session.state.clips.find((clip) => clip.id === outcome.spec.main.clipId);
    const heldBack = placedClip && placedClip.timelineStartBeat > plan.vocal.startBeat + 1e-6;
    const fadeBars = longFadeBeats != null ? Math.round((longFadeBeats / bpb) * 100) / 100 : null;
    const issue = fadeBars != null
      ? ` The ${plan.parts[0].song} ${plan.parts[0].stem} now fade in over ${fadeBars} ${fadeBars === 1 ? 'bar' : 'bars'}, half the passage at most.`
      : heldBack
        ? ` Your kept clip holds that lane, so my ${plan.vocal.stem === 'vocals' ? 'vocal comes' : `${plan.vocal.stem} come`} in at ${fmtPos(placedClip.timelineStartBeat, bpb)} instead of ${fmtPos(plan.vocal.startBeat, bpb)}.`
        : plan.issues[0] ? ` ${plan.issues[0]}` : '';
    const unsure = found.rank.ask ? ' The readings were close, so this is a choice, not a proof.' : '';
    const heardWord = playing ? "It's playing." : "It's on the lanes.";
    const handoff = plan.transition ? 'the handoff is a real edit' : 'this sketch has no later handoff';
    const report = pendingAudition(request);
    if (playing && report?.ok && request.current()) session.lastAudition = { ...report, status: 'completed' };
    // Offer both takes to the ear only for the measurement that described this
    // write, still in this project, for this request.
    const compareLine = report?.ok && request.current() && audition.comparePair && compare.offer(audition.comparePair)
      ? ' You can hear both takes round the handoff under Compare by ear; the lanes stay as they are.'
      : '';
    return `${plan.title}. ${reading.count} measurable checks held: both songs are in it, ${handoff}, and no pitch was applied.${audition.line}${keptLine}${sparedLine}${layerLine}${issue}${unsure}${compareLine} ${heardWord}`;
  }

  // ------------------------------------------------ OPERATION FIRST HEARING
  //
  // A candidate is measured on a scratch EditEngine built from a snapshot of
  // the lanes: the musician's project, its undo history and the sources are
  // never touched. The scratch copy gets exactly the write realise() would
  // make (a heard idea is set aside first), and DawSession.renderExcerpt
  // bounces it through the export path. These are signal measurements only.

  /** The ProjectState a spec would produce, without writing it. */
  async function candidateState(specIn, gone) {
    const groups = session.groups();
    const ctx = { analyses: conv.analyses, groups, records: session.buffers };
    const spec = respectKept(followTempo(structuredClone(specIn)));
    const scratch = new EditEngine({ project: session.edit.snapshot() });
    if (idea?.hearing === 'idea') {
      const rewritten = new Set([spec.main, ...(spec.parts ?? [])].filter((part) => part?.clipId).map((part) => part.clipId));
      for (const id of Object.keys(spec.clips ?? {})) rewritten.add(id);
      const revert = [];
      for (const f of [...idea.fields].reverse()) {
        const id = String(f.key).endsWith(':clip') ? f.key.slice(0, -5) : null;
        if (idea.touched.has(f.key) && !(id && rewritten.has(id))) continue;
        const v = idea.before.get(f.key);
        if (!same(f.read(scratch.state), v)) revert.push(...flat(f.command(scratch.state, v)));
      }
      if (revert.length) scratch.run({ name: 'batch', args: { commands: revert } });
    }
    let built = buildIdea(scratch.state, spec, ctx);
    let loads = 0;
    while (built.needsSource && loads < 6) {
      const abort = new AbortController();
      conv.loadAbort = abort;
      try { await session.loadSource(built.needsSource, { signal: abort.signal }); } finally {
        if (conv.loadAbort === abort) conv.loadAbort = null;
      }
      if (gone()) return null;
      loads += 1;
      built = buildIdea(scratch.state, spec, ctx);
    }
    if (built.refusal) throw new Error(built.refusal);
    if (built.needsSource) throw new Error('a passage did not load');
    const commands = built.fields.flatMap((f) => flat(f.command(scratch.state, f.value)));
    if (commands.length) scratch.run({ name: 'batch', args: { commands } });
    return scratch.snapshot();
  }

  /**
   * The same take with the outgoing drums running on under the incoming
   * drums for the length of their entrance: a crossfade instead of two fades
   * that meet at zero. Null when the plan has no drum handoff to repair.
   */
  function crossfadeVariant(spec, plan, bpb, measured = null) {
    if (plan.drumBreak) return null;
    const placed = (id) => measured?.state?.clips.find((clip) => clip.id === id) ?? null;
    const next = structuredClone(spec);
    let changed = false;
    for (const trim of next.trims ?? []) {
      if (trim.stem !== 'drums') continue;
      const near = (beat) => Number.isFinite(beat) && Math.abs(beat - trim.endBeat) < 1e-6;
      const incoming = trim.atVocalEnd
        ? (next.parts ?? []).find((part) => part.stem === 'drums' && part.afterVocal)
        : [next.main, ...(next.parts ?? [])].find((part) => part?.stem === 'drums' && near(part.startBeat));
      if (!incoming) continue;
      const curve = next.envelopes?.[laneIndex(incoming.song, 'drums')];
      const rise = curve?.length > 1 ? curve.at(-1).beat - curve[0].beat : 0;
      // Measured from where the parts actually landed: a kept clip can push
      // the incoming drums later than the plan's boundary.
      const main = placed(next.main?.clipId);
      const nominalEnd = trim.atVocalEnd && main ? main.timelineStartBeat + main.durationBeats : trim.endBeat;
      const arrives = placed(incoming.clipId)?.timelineStartBeat ?? nominalEnd;
      trim.overlapBeats = Math.max(0, arrives - nominalEnd) + Math.max(incoming.fadeIn || 0, rise, bpb);
      changed = true;
    }
    return changed ? next : null;
  }

  /** Where the take's entrances, handoff and any chosen break sit on the candidate lanes. */
  function marksFor(state, spec, plan, bpb) {
    const clipOf = (id) => state.clips.find((clip) => clip.id === id);
    const busOf = (stem, song) => (stem === 'drums' ? 'drums' : stem === 'vocals' ? `vocals${song}` : null);
    const main = clipOf(spec.main.clipId);
    if (!main) return null;
    const entrances = [];
    const busLanes = { drums: [laneIndex('A', 'drums'), laneIndex('B', 'drums')], vocalsA: [laneIndex('A', 'vocals')], vocalsB: [laneIndex('B', 'vocals')] };
    // An entrance is timed only when its clip is the one clip on its lane
    // group from a beat before to two beats after it; otherwise the sound
    // cannot be told apart from the clip next to it.
    const alone = (bus, clip) => !state.clips.some((other) => other.id !== clip.id && busLanes[bus].includes(other.trackIndex)
      && other.timelineStartBeat < clip.timelineStartBeat + 2 && other.timelineStartBeat + other.durationBeats > clip.timelineStartBeat - 1);
    const mainBus = busOf(spec.main.stem, spec.main.song);
    if (mainBus) entrances.push({ bus: mainBus, beat: main.timelineStartBeat, label: `the ${spec.main.song} ${spec.main.stem}`, alone: alone(mainBus, main) });
    let handoffBeat = spec.main.stem === 'drums' ? main.timelineStartBeat : null;
    let returnFade = spec.main.stem === 'drums' ? main.fadeInBeats : 0;
    for (const part of spec.parts ?? []) {
      const clip = clipOf(part.clipId);
      if (!clip) continue;
      const bus = busOf(part.stem, part.song);
      if (bus) entrances.push({ bus, beat: clip.timelineStartBeat, label: `the ${part.song} ${part.stem}`, alone: alone(bus, clip) });
      if (part.stem === 'drums' && handoffBeat == null) {
        handoffBeat = clip.timelineStartBeat;
        returnFade = clip.fadeInBeats;
      }
    }
    const mainEnd = main.timelineStartBeat + main.durationBeats;
    const drumHandoff = handoffBeat != null;
    if (handoffBeat == null) handoffBeat = mainEnd;
    // Drum continuity is scored only when the incoming drums can be heard: a
    // muted (or solo-silenced) incoming lane is the musician's choice.
    const anySolo = state.tracks.some((t) => t.solo);
    const incomingSong = spec.main.stem === 'drums' ? spec.main.song : (spec.parts ?? []).find((part) => part.stem === 'drums')?.song;
    const incomingLane = incomingSong ? laneIndex(incomingSong, 'drums') : null;
    const incomingAudible = incomingLane == null ? false : (anySolo ? state.tracks[incomingLane].solo : !state.tracks[incomingLane].mute);
    const breaks = [];
    if (plan.drumBreak) {
      const from = (spec.trims ?? []).find((trim) => trim.stem === 'drums')?.endBeat;
      // The break runs until the drums are back, including their fade-in.
      if (Number.isFinite(from)) breaks.push({ bus: 'drums', fromBeat: from, toBeat: handoffBeat + (returnFade || 0), reason: plan.title });
    }
    const lastEnd = Math.max(...state.clips.map((clip) => clip.timelineStartBeat + clip.durationBeats));
    let startBeat = Math.max(0, Math.min(main.timelineStartBeat, handoffBeat) - bpb);
    let endBeat = Math.min(lastEnd, Math.max(handoffBeat, main.timelineStartBeat) + 2 * bpb);
    // Bound the measured span to about 40 s, centred on the handoff so a bar
    // either side of it is always inside (the measure says when it is not).
    const spb = 60 / state.transport.masterBpm;
    const capBeats = 40 / spb;
    if (endBeat - startBeat > capBeats) {
      // Never past the cap. When a bar either side does not fit in 40 s, the
      // measure reports the handoff as not covered instead of guessing.
      startBeat = Math.max(0, handoffBeat - capBeats / 2);
      endBeat = Math.min(lastEnd, startBeat + capBeats);
    }
    return { window: { startBeat, endBeat }, marks: { handoffBeat, entrances, breaks, scoreDrums: drumHandoff && incomingAudible } };
  }

  /**
   * Bounce the mix and the drum and vocal lane groups in parallel. A lane
   * group whose clips, track settings and sources match a group already
   * rendered for the other candidate is not rendered twice: its samples
   * would be the same.
   */
  async function measureCandidate(state, where, cache) {
    const endBeat = where.window.endBeat;
    const groups = { drums: [laneIndex('A', 'drums'), laneIndex('B', 'drums')], vocalsA: [laneIndex('A', 'vocals')], vocalsB: [laneIndex('B', 'vocals')] };
    const keyOf = (tracks) => JSON.stringify([endBeat, state.transport, state.master ?? null, tracks.map((t) => [
      state.tracks[t], state.clips.filter((clip) => clip.trackIndex === t).map((clip) => [clip, state.assets[clip.assetId]?.bufferReference]),
    ])]);
    // Only lane groups the musician's mix lets through are scored: a group
    // muted, or silenced by another lane's solo, is not "missing".
    const anySolo = state.tracks.some((t) => t.solo);
    const audible = (t) => (anySolo ? state.tracks[t].solo : !state.tracks[t].mute);
    const jobs = [['mix', null]];
    for (const [name, all] of Object.entries(groups)) {
      const tracks = all.filter(audible);
      if (tracks.length && state.clips.some((clip) => tracks.includes(clip.trackIndex))) jobs.push([name, tracks]);
    }
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Every bounce settles before anything else happens, so a failed one
    // never lets the unmeasured fallback write while the others still run.
    const settled = await Promise.allSettled(jobs.map(([name, tracks]) => {
      if (!tracks) return session.renderExcerpt(state, { endBeat });
      const key = keyOf(tracks);
      if (!cache.has(key)) cache.set(key, session.renderExcerpt(state, { endBeat, tracks }));
      return cache.get(key);
    }));
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    const rendered = settled.map((r) => r.value);
    const wallMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const mix = rendered[0];
    const buses = Object.fromEntries(jobs.slice(1).map(([name], i) => [name, rendered[i + 1]]));
    const measures = measureExcerpt({
      mix, buses, sampleRate: mix.sampleRate, bpm: state.transport.masterBpm,
      beatsPerBar: state.transport.timeSignature[0], window: where.window, marks: where.marks,
    });
    return { measures: { ...measures, renderMs: Math.round(wallMs), renders: jobs.length }, mix };
  }

  /**
   * Render and measure the take, and a crossfade alternative when there is a
   * drum handoff. Returns the spec to write, or `stopped` when control moved.
   */
  async function auditionTake(spec, plan, bpb, request) {
    const unheard = ' I did not audition the audio.';
    const { turn, epoch, engine, projectGeneration: transitions } = request;
    const bank = bankStamp();
    if (typeof session.renderExcerpt !== 'function') return { line: unheard, bank };
    const serial = editingSerial();
    // The lanes as the take was asked for. realise() inherits this snapshot,
    // so a hand edit made while the audition loads or renders keeps the hand value.
    const load = { base: structuredClone(session.state), own: new Map() };
    conv.loadBase = load.base;
    conv.loadOwn = load.own;
    load.release = () => {
      if (conv.loadBase === load.base) {
        conv.loadBase = null;
        conv.loadOwn = null;
      }
    };
    // Keep, Hear it and Hear mine change who owns what without an edit
    // revision; a measurement is only valid for the ownership it was made under.
    const owners = () => JSON.stringify([[...(conv.musicianClips ?? [])].sort(), idea?.hearing ?? null, idea?.fields?.map((f) => f.key) ?? null]);
    const ownedAs = owners();
    const keptAs = JSON.stringify([...(conv.musicianClips ?? [])].sort());
    const stopped = () => ({ stopped: true, text: conv.mode === 'you-play' ? 'You play is on, so I have not placed it.' : 'The decks are yours, so I have not placed it.' });
    // Why the audition must stop, checked after every load and every render.
    const halt = () => {
      if (projectMoved(engine, transitions)) return { stopped: true, release: load.release, text: 'A new arrangement is open, so I have not placed it.' };
      if (!request.current()) return { ...stopped(), release: load.release };
      if (bankStamp() !== bank) return { stopped: true, release: load.release, text: 'The songs on the lanes changed, so I have not placed it.' };
      return null;
    };
    const candidates = [{ label: 'as planned', spec }];
    const cache = new Map();
    const measure = async (c) => {
      const state = await candidateState(c.spec, () => Boolean(halt()));
      if (!state || halt()) return false;
      const where = marksFor(state, c.spec, plan, bpb);
      if (!where) throw new Error('the take did not place its main clip');
      const done = await measureCandidate(state, where, cache);
      c.measures = done.measures;
      c.mix = done.mix;
      c.state = state;
      return !halt();
    };
    say('Rendering and measuring the take before I place it…');
    try {
      if (!(await measure(candidates[0]))) return halt() ?? { ...stopped(), release: load.release };
      // The alternative is built only when the measurement found something it
      // can repair: a drum dropout, or a level jump, at the handoff.
      const trigger = candidates[0].measures.problems.find((code) => code === 'DRUM_DROPOUT' || code === 'LEVEL_JUMP');
      const alt = trigger ? crossfadeVariant(spec, plan, bpb, candidates[0]) : null;
      if (alt) {
        candidates.push({ label: 'with a drum crossfade', spec: alt, crossfade: true });
        say(`${trigger === 'DRUM_DROPOUT' ? 'The drums drop out at the handoff' : 'The level jumps at the handoff'} in what I measured. Measuring a crossfade before I place it…`);
        if (!(await measure(candidates[1]))) return halt() ?? { ...stopped(), release: load.release };
      }
    } catch (err) {
      if (halt()) return halt();
      markAuditionCancelled(request, err.message);
      return { bank, load, line: ` I could not render the take to measure it (${err.message}), so I did not audition the audio.` };
    }
    if (halt()) return halt();
    if (editingSerial() !== serial) {
      markAuditionCancelled(request, 'the lanes changed during the measurement');
      return { bank, load, line: ' The lanes changed while I measured, so I set the measurement aside and did not audition the audio.' };
    }
    if (owners() !== ownedAs) {
      markAuditionCancelled(request, 'what you kept or are hearing changed during the measurement');
      return { bank, load, line: ' What you kept or were hearing changed while I measured, so I set the measurement aside and did not audition the audio.' };
    }
    const verdict = compareCandidates(candidates);
    const chosen = verdict.choice;
    const m = candidates[0].measures;
    const span = `${fmtPos(m.window.startBeat, bpb)} to ${fmtPos(m.window.endBeat, bpb)}`;
    const report = {
      ok: true,
      plan: plan.id,
      chosen: chosen.label,
      reason: verdict.reason,
      // BLOCKER 3: the existing authoritative lifecycle markers of the take
      // that produced this measurement. Timing evidence can then be verified
      // as fresh instead of an old report being mistaken for the current take.
      turn,
      epoch,
      candidates: candidates.map((c) => ({ label: c.label, crossfade: Boolean(c.crossfade), measures: c.measures })),
    };
    const heardAs = candidates.map((c) => `${c.label[0].toUpperCase()}${c.label.slice(1)}: ${describeMeasures(c.measures)}`).join('. ');
    const choice = candidates.length > 1
      ? ` I used the take ${chosen.label}, because ${verdict.reason}.`
      : '';
    const remaining = chosen.measures.findings.filter((f) => f.kind === 'problem').map((f) => f.text);
    const left = remaining.length ? ` Still measured: ${remaining.join('; ')}.` : '';
    const chosenBreak = chosen.measures.findings.find((f) => f.code === 'CHOSEN_DRUM_BREAK' || f.code === 'CHOSEN_SILENCE');
    const breakLine = chosenBreak ? ` ${chosenBreak.text[0].toUpperCase()}${chosenBreak.text.slice(1)}.` : '';
    // Both rendered mixes, for Compare by ear. Only when there were two takes.
    let comparePair = null;
    if (candidates.length === 2 && candidates.every((c) => c.mix && c.measures?.handoff)) {
      const mix0 = candidates[0].mix;
      const span = compareSpan({
        handoffBeat: m.handoff.beat, windowStartBeat: m.window.startBeat, windowEndBeat: m.window.endBeat,
        bpm: session.state.transport.masterBpm, beatsPerBar: bpb, sampleRate: mix0.sampleRate,
        frames: Math.min(...candidates.map((c) => c.mix.l.length)),
      });
      if (span) {
        comparePair = {
          requestId: request.requestId, projectGeneration: transitions, sampleRate: mix0.sampleRate, span,
          measuredChoice: chosen.label, onLanes: chosen.label, reason: verdict.reason,
          takes: candidates.map((c) => ({ label: c.label, l: c.mix.l, r: c.mix.r, summary: describeMeasures(c.measures) })),
        };
      }
    }
    return {
      bank,
      load,
      report,
      comparePair,
      // Still the lanes, ownership and project that were measured? After
      // realise() has offered the idea, the idea itself is the Producer's own
      // change, so only the lanes, the project and what was kept are compared.
      valid: (offered = false) => !halt() && editingSerial() === serial
        && (offered ? keptAs === JSON.stringify([...(conv.musicianClips ?? [])].sort()) : owners() === ownedAs),
      spec: chosen.spec,
      crossfade: Boolean(chosen.crossfade),
      line: ` Before placing it I rendered ${span} (${m.window.seconds} s) through the export engine and measured the signal. That is measurement, not listening: I did not judge how it sounds. ${heardAs}.${choice}${breakLine}${left}`,
    };
  }

  async function harmonyTurn(request) {
    let authority = captureAuthority();
    const abandoned = () => !authority.current();
    if (request.kind === 'you-play') {
      conv.cancelled = true;
      conv.epoch += 1;
      if (typeof session.stop === 'function') session.stop();
      setMode('you-play');
      return 'You play. I will not move a clip until you jam with me or hand me the decks.';
    }
    if (request.kind === 'jam') { setMode('jam'); return 'Jam together. I will show an idea, and nothing is written until you press Hear it.'; }
    if (request.kind === 'take-over') {
      relinquish();
      return 'The decks are yours. The arrangement stays as it is.';
    }
    if (request.kind === 'take-back') {
      const had = Boolean(conv.decks?.before);
      relinquish();
      if (!had) return 'I have not taken the decks in this session.';
      return restoreTake();
    }
    if (request.kind === 'restore') return restoreTake();
    if (request.kind === 'previous-vocal') {
      if (conv.mode !== 'decks') return 'Take the decks when you want me to change the vocal.';
      if ((conv.decks?.steps ?? 0) >= 4) return 'I have revised this four times. Take back, or tell me the one change you want.';
      const earlier = (conv.vocalChoices ?? []).slice(0, -1).at(-1);
      if (!earlier) return 'I have only placed one vocal so far.';
      const found = await rankedFit({ kind: 'fit', targetSong: 'A', sourceSong: 'B', label: 'chorus' });
      if (found.say) return found.say;
      if (abandoned()) return 'The decks are yours, so I have not placed it.';
      if (!conv.plan) return 'I do not have an arrangement to keep.';
      // The passage changes; where it sits does not. A bar the musician named stays.
      return commitArrangement(found, conv.planStyle || 'lock', { plan: planAsPlaced(), vocalSectionId: earlier });
    }
    if (request.kind === 'another-plan') {
      if (conv.mode === 'you-play') return 'You play is on, so I will not write another arrangement.';
      if (conv.mode !== 'decks') return 'Take the decks when you want me to write a different arrangement.';
      if ((conv.decks?.steps ?? 0) >= 4) return 'I have revised this four times. Take back, or tell me the one change you want.';
      const found = await rankedFit({ kind: 'fit', targetSong: 'A', sourceSong: 'B', label: 'chorus' });
      if (found.say) return found.say;
      if (abandoned()) return 'The decks are yours, so I have not placed it.';
      conv.planIndex = (conv.planIndex ?? 0) + 1;
      return commitArrangement(found, 'another');
    }
    if (request.kind === 'decks') {
      if (conv.mode !== 'decks' && conv.decks) conv.decks.steps = 0;
      if ((conv.decks?.steps ?? 0) >= 4) return 'I have revised this four times. Take back, or tell me the one change you want.';
      if ((request.style === 'energy' || request.style === 'transition') && conv.mode === 'decks' && conv.plan) {
        const found = await rankedFit({ kind: 'fit', targetSong: 'A', sourceSong: 'B', label: 'chorus' });
        if (found.say) return found.say;
        if (abandoned()) return 'The decks are yours, so I have not placed it.';
        const current = planAsPlaced();
        const styled = stylePlan(current, request.style, { bpb: session.state.transport.timeSignature[0] });
        if (request.style === 'energy' && styled.vocal.startBeat === current.vocal.startBeat
          && styled.vocal.fadeIn === current.vocal.fadeIn && styled.entranceBars === current.entranceBars) {
          return 'The vocal already enters as early as it can with a one-bar entrance. More energy has nothing left to move here, so I have left the take as it is. Try another structure.';
        }
        return commitArrangement(found, request.style, { plan: styled });
      }
      conv.cancelled = false;
      setMode('decks');
      authority = captureAuthority();
      const found = await rankedFit({ kind: 'fit', targetSong: 'A', sourceSong: 'B', label: 'chorus' });
      if (found.say) return found.say;
      if (abandoned()) return 'The decks are yours, so I have not placed it.';
      conv.planIndex = request.style === 'surprise' ? 1 : 0;
      return commitArrangement(found, request.style || 'lock');
    }
    if (conv.mode === 'you-play' && (request.kind === 'place' || request.kind === 'gentler' || request.kind === 'nudge' || request.kind === 'choose')) {
      return 'You play is on, so I will not move that. Say “jam together” when you want an idea.';
    }
    if (request.kind === 'speed') {
      if (conv.bank && bankStamp() !== conv.bank) return 'The songs on the lanes changed, so I have not moved that passage.';
      if (conv.mode === 'you-play') return 'You play is on, so I will not move that. Say “jam together” when you want an idea.';
      if (!conv.spec?.main) return 'I do not have a passage in mind yet. Ask which part of B fits this chorus.';
      const spec = absorbHumanMoves(structuredClone(conv.spec));
      spec.main.speed = request.speed;
      spec.main.speedLock = true;
      const heard = await realise(spec);
      if (conv.decks && heard.ok && heard.wrote) rememberWrite(heard.before, heard.revision, false);
      return heard.ok ? 'The passage keeps its own speed.' : heard.text;
    }
    if (request.kind === 'place' || request.kind === 'gentler' || request.kind === 'nudge') {
      if (conv.bank && bankStamp() !== conv.bank) return 'The songs on the lanes changed, so I have not moved that passage.';
      if (!conv.spec?.main && !conv.harmony) return 'I do not have a passage in mind yet. Ask which part of B fits this chorus.';
      const intent = { action: 'adjust' };
      if (request.kind === 'place') { intent.bar = request.bar; intent.beat = 1; }
      if (request.kind === 'gentler') intent.fade_in_change = 4;
      if (request.kind === 'nudge') intent.shift_beats = request.beats;
      const outcome = applyIntent(absorbHumanMoves(conv.spec ? structuredClone(conv.spec) : null), intent, {
        state: session.state, analyses: conv.analyses, groups: session.groups(), sentence: '', mine: mineGroup(),
      });
      if (!outcome.spec) return outcome.ask || outcome.say || 'I could not change that.';
      if (outcome.spec.main && (request.kind === 'place' || request.kind === 'nudge')) {
        outcome.spec.main.chorusAlign = false;
        slideCurves(outcome.spec);
      }
      const heard = await realise(outcome.spec);
      if (conv.decks && heard.ok) {
        if (heard.wrote) rememberWrite(heard.before, heard.revision, false);
        else if (idea && idea.hearing !== 'idea' && idea.hearing !== 'kept') {
          const beforeWrite = editingSerial();
          const beforeRevision = session.edit.revision;
          hearToggle();
          rememberWrite(beforeWrite, beforeRevision, false);
        }
      }
      return heard.text;
    }
    if (conv.mode === 'decks' && (conv.decks?.steps ?? 0) >= DECK_REVISIONS && (request.kind === 'choose' || request.kind === 'fit')) {
      return `I have revised this ${DECK_REVISIONS} times. Take back, or tell me the one change you want.`;
    }
    const found = await rankedFit(request);
    if (found.say) return found.say;
    if (abandoned()) return 'The decks are yours, so I have not placed it.';
    if (conv.mode === 'you-play') {
      conv.harmony = {
        targetSong: found.targetSong, sourceSong: found.sourceSong, target: found.target, label: found.target.label,
        stem: 'vocals', rank: found.rank, index: 0,
      };
      const top = scoredRows(found.rank)[0];
      const said = explainCandidate(top, {
        targetName: found.target.name || 'the chorus',
        sourceTitle: found.groups[found.sourceSong]?.title || 'song B',
        rank: found.rank,
      });
      return `${said} You play is on, so I have not placed it.`;
    }
    if (request.kind === 'fit' && request.another && conv.harmony?.rank) {
      return offerHarmony(found, { index: (conv.harmony.index ?? 0) + 1, commit: conv.mode === 'decks' });
    }
    if (request.kind === 'fit' && found.rank.ask && conv.mode !== 'decks') {
      conv.harmony = { targetSong: found.targetSong, sourceSong: found.sourceSong, target: found.target, label: found.target.label, stem: 'vocals', rank: found.rank, index: 0 };
      const names = scoredRows(found.rank).slice(0, 2).map((row) => row.label || row.id).join(' or ');
      return `${explainCandidate(found.rank.candidates[0], { targetName: found.target.name || 'the chorus', sourceTitle: found.groups[found.sourceSong]?.title || 'song B', rank: found.rank })} Say “try the strongest match” or name ${names}.`;
    }
    if (request.kind === 'choose') {
      if (!conv.harmony?.rank && !found.rank) return 'Ask which part fits, and then I can try the next one.';
      const index = request.index === 'next' ? (conv.harmony?.index ?? 0) + 1 : 0;
      if (request.stem) conv.harmony = { ...(conv.harmony || {}), stem: request.stem };
      return offerHarmony(found, { index, commit: conv.mode === 'decks' });
    }
    const choice = conv.mode === 'decks' ? deckChoice(found.rank) : { index: 0 };
    return offerHarmony(found, { index: choice?.index ?? 0, commit: conv.mode === 'decks' });
  }

  async function converse(text) {
    followArrangement();
    const urgent = chorusUtterance(text);
    if (conv.busy) {
      if (urgent?.kind === 'take-back' || urgent?.kind === 'take-over' || urgent?.kind === 'you-play') {
        conv.cancelled = true;
        conv.epoch += 1;
        conv.turn += 1;
        conv.loadAbort?.abort();
        conv.busy = false;
        if (typeof session.stop === 'function') session.stop();
        if (urgent.kind === 'you-play') setMode('you-play');
        else if (conv.mode !== 'jam') setMode('jam');
        const reply = urgent.kind === 'you-play'
          ? 'You play. I have stopped.'
          : urgent.kind === 'take-back'
            ? 'The decks are yours. I have stopped mid-take. Restore previous arrangement puts back what was there before I played.'
            : 'The decks are yours. I have stopped. I will not place anything else.';
        line('you', text.trim());
        line('producer', reply, 'is-local');
        say(reply);
        sync();
      }
      return;
    }
    if (urgent?.kind !== 'take-back' && urgent?.kind !== 'take-over' && urgent?.kind !== 'you-play') conv.cancelled = false;
    const message = text.trim();
    if (!message) return;
    const myTurn = ++conv.turn;
    const live = () => conv.turn === myTurn;
    const answer = (reply, kind = 'is-local') => {
      if (!live()) return;
      line('producer', reply, kind);
      say(reply);
    };
    conv.busy = true;
    sync();
    line('you', message);
    try {
      const groups = session.groups();
      noteHumanMoves();
      const spec = absorbHumanMoves(conv.spec ? structuredClone(conv.spec) : null);
      const project = projectSummary(session.state, {
        groups: Object.fromEntries(Object.entries(groups).map(([g, v]) => [g, { trackId: v.trackId, title: v.title, bpm: v.bpm }])),
        selectedClipId: selectedClipId(), spec, mine: mineGroup(),
      });
      const local = localCommand(message, project);
      if (local?.transport && typeof session[local.transport] === 'function') {
        let reply;
        if (local.transport === 'play' && (session.pendingTransitions ?? 0) > 0) reply = 'An arrangement is opening, so I have not started playback.';
        else if (local.transport === 'play') {
          const authority = captureAuthority();
          const playing = await playFor(authority.current);
          reply = playing && authority.current() ? 'Playing.' : 'Play did not start.';
        } else { session.stop(); reply = 'Stopped.'; }
        answer(reply);
        return;
      }
      if (local?.control) {
        const reply = await control(local.control);
        answer(reply);
        return;
      }
      if (!Object.keys(groups).length) { answer('Bring a song onto the lanes first, then tell me what to do with it.'); return; }
      const intentCtx = () => ({
        state: session.state, analyses: conv.analyses, groups, selectedClipId: selectedClipId(), pending: conv.pending,
        sentence: message, mine: project.mine,
      });
      // A curve, a refused effect on that curve, or a half-beat nudge we can
      // already name must not wait on the model. The matcher says the effect
      // is unavailable and does not offer Hear it.
      const chorusNudge = halfBeatOnly(message);
      if (chorusNudge !== null && conv.mode === 'you-play') {
        answer('You play is on, so I will not move that. Say “jam together” when you want an idea.');
        return;
      }
      if (chorusNudge !== null && (conv.harmony || conv.decks)) {
        conv.spec = spec;
        answer(await harmonyTurn({ kind: 'nudge', beats: chorusNudge }));
        return;
      }
      if (entranceRequest(message) || chorusNudge !== null) {
        const outcome = applyIntent(spec, { action: 'adjust' }, { ...intentCtx(), resolved: {} });
        if (entranceRequest(message)?.refused && idea && idea.hearing !== 'idea' && idea.hearing !== 'kept') {
          idea = null;
          conv.spec = null;
        }
        if (live()) await settle(outcome, null);
        return;
      }
      const musical = chorusUtterance(message);
      if (musical) {
        conv.spec = spec;
        answer(await harmonyTurn(musical));
        return;
      }
      if (conv.mode === 'decks') {
        const moves = {
          energy: { kind: 'decks', style: 'energy' },
          different: { kind: 'another-plan' },
          'previous-vocal': { kind: 'previous-vocal' },
          'take-over': { kind: 'take-over' },
          gentle: { kind: 'gentler' },
          surprise: { kind: 'decks', style: 'surprise' },
        };
        const read = creativeDirection(message);
        if (read) {
          answer(`${await harmonyTurn(moves[read.move])} I took “${read.words}” as ${MOVE_WORDS[read.move]}, from the words alone; no model was used.`);
          return;
        }
        try {
          const authority = captureAuthority();
          conv.askedModel = true;
          const classified = await json('/api/producer/creative', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, project }),
          });
          if (!authority.current()) {
            answer('The decks are yours, so I have not placed it.');
            return;
          }
          const mapped = moves[classified.move];
          if (!mapped) {
            answer('I did not map that onto a musical change. I can give it more energy, try a different structure, bring the previous vocal back, or hand the decks back.');
            return;
          }
          const reply = await harmonyTurn(mapped);
          const heardBy = classified.local ? ` The local model ${classified.model} read that as ${MOVE_WORDS[classified.move] ?? classified.move}. The edit itself was checked here.` : '';
          answer(`${reply}${heardBy}`);
          return;
        } catch (err) {
          answer(`The local model did not classify that (${err.message}). I can give it more energy, try a different structure, bring the previous vocal back, or hand the decks back.`);
          return;
        }
      }
      if (!live()) return;
      say('Thinking…');
      conv.askedModel = true;
      const modelAnswer = await json('/api/producer/converse', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message, project, history: conv.history.slice(-8) }),
      });
      if (!live()) return;
      await analysesFor(groups);
      if (!live()) return;
      const { intent, resolved, model } = modelAnswer;
      const outcome = applyIntent(spec, intent, { ...intentCtx(), analyses: conv.analyses, resolved });
      await settle(outcome, { action: intent.action, reply: intent.reply, model });
    } catch (err) {
      const text = err.status === 503
        ? `The Producer's model isn't answering (${err.message}). Every edit still works by hand.`
        : `Something went wrong: ${err.message}`;
      answer(text, 'is-error');
    } finally {
      if (live()) {
        conv.busy = false;
        sync();
        if (conv.askedModel) { conv.askedModel = false; void refreshModel(); }
      }
    }
  }

  talk.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const text = input.value;
    input.value = '';
    void converse(text).then(() => { if (input.isConnected) input.focus(); });
  });

  const refreshModel = () => json('/api/producer/model').then((m) => {
    conv.model = m;
    const where = m.local ? 'on this machine; nothing leaves it' : 'external: lyrics are not sent';
    modelLine.textContent = !m.available
      ? `Producer model unavailable: ${m.note}. The buttons and clear words still work without it.`
      : m.answered
        ? `Producer model: ${m.model} via Ollama, ${where}.`
        : `Producer model: ${m.model} is installed in Ollama, ${where}; it has not answered yet in this session.`;
  }).catch(() => { modelLine.textContent = 'The Producer’s model could not be reached. Every edit still works by hand.'; });
  void refreshModel();

  sync();
  let lastGroups = '';
  const timer = container.ownerDocument.defaultView.setInterval(() => {
    if (!container.isConnected) return;
    sync();
    const groups = session.groups();
    const sig = JSON.stringify(groups);
    if (sig !== lastGroups) { lastGroups = sig; void analysesFor(groups).catch(() => {}); }
  }, 500);
  return {
    dispose: () => {
      compare.clear();
      conv.epoch += 1;
      container.ownerDocument.defaultView.clearInterval(timer);
    },
    /** The idea's clips that are not playing yet, for the timeline outline. */
    // The panel asks for this on every render, which follows every session
    // change: that is where a bed clip is first seen (at import).
    preview: () => (seeBeds(), idea && idea.hearing === 'mine' ? idea.fields.filter((f) => f.preview && !idea.touched.has(f.key)).map((f) => f.preview) : []),
    /**
     * The idea's gain curves while they are still an idea, so the lane can
     * draw them apart from the musician's own: 'proposed' before Hear it (not
     * in the project), 'hearing' while Hear it has written them. Kept, rejected
     * or hand-edited curves are the musician's and are not listed.
     */
    envelopes: () => (idea && (idea.hearing === 'mine' || idea.hearing === 'idea')
      ? idea.fields.filter((f) => f.envelope).map((f) => ({
        trackIndex: f.trackIndex,
        points: f.value.map((p) => ({ beat: p.beat, db: p.db })),
        status: idea.hearing === 'idea' ? 'hearing' : 'proposed',
      }))
      : []),
    /** The lane calls this after a point or fader edit, before the next poll. */
    dropEnvelopePreview(trackIndex) {
      if (!idea) return;
      const field = idea.fields.find((f) => f.envelope && f.trackIndex === trackIndex);
      if (!field) return;
      sync(); // notes the hand move and refreshes Hear it / Keep at once
    },
    converse,
    get idea() { return idea; },
    get compare() { return compare; },
    get spec() { return conv.spec; },
  };
}
