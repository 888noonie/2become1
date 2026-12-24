import { memoryCommands } from '../arrangement/musical-memory.js';
import { producerTeam } from './producer-team.js';
import { TimingConflict, developRequest, readMoment, development, variationCommands } from '../arrangement/develop.js?v=2';
import { youtubeFallback, importCandidate } from './producer-youtube.js';
import { lyricControls, wordsFor } from "./lyric-source.js";
import { producerScoreFor, scoreUsedLine } from '../arrangement/score-reasons.js';
import { eclipseExport, previewRequest } from './eclipse-export.js';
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
import { EXPORT_CLIP_LIMIT, GROUP_BASE, ROLES, SAMPLE_RATE, peaksFor } from '../arrangement/daw-session.js';
import { beatsToSourceSeconds, sourceAdvanceRate } from '../arrangement/time-math.js';
import { MIN_CLIP_DURATION_BEATS } from '../arrangement/time-math.js';
import { applyIntent, buildIdea, clipObject, composeClipIds, composeLaneIndex, composeSpec, entranceRequest, fmtPos, keptOnLane, halfBeatOnly, laneIndex, localCommand, mmss, passageSource, projectSummary, refusalText, validateAwaitAnalysis, validateComposeAction } from '../arrangement/producer-intent.js';
import { mountProducerChat } from './producer-chat.js';
import { EditEngine } from '../arrangement/edit-api.js';
import { compareCandidates, describeMeasures, measureExcerpt } from '../arrangement/audition.js';
import { compareSpan, mountTakeCompare } from './take-compare.js';

// The one-sound-at-a-time handshake shared with the panel, desk and previews.
const EXCLUSIVE_PLAY_EVENT = 'twobecomeone:exclusive-play';
/**
 * ABRACADABRA-0: how long the Producer waits for the analysis of a recording
 * the musician named before it gives up (ANALYSIS_TIMEOUT) and places nothing.
 * Default 300 s; the PM sets the measured value later. A test passes
 * `analysisWaitSec` to mountArrangementProducer instead of waiting this long.
 */
export const ANALYSIS_WAIT_SEC = 300;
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

// ------------------------------------------------------------ CALL & RESPONSE
//
// The pure engine (js/arrangement/call-response.js, findCallResponse) finds the
// proposals; this file only offers one as an ordinary idea. A proposal becomes
// ONE clip field (a single loadStemToTrack that reuses the answer asset), so
// Hear it / Hear mine / Keep / Undo, the kept-clip rule and the musician's
// ownership of what they touch are the existing ones.

/** At most this many proposals are asked for; Try another walks them. */
const CR_MAX = 8;
/** A recheck asks for more, so a still-valid opening is never lost to a cap. */
const CR_RECHECK_MAX = 64;

const crNorm = (text) => String(text ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[“”"’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const CR_ASK = /\bcall (?:and )?response\b|\banswer (?:her|him|them)\b|\b(?:let|have) them answer each other\b/;
const CR_NEXT = /^(?:(?:please )?try )?(?:another|a different|the next|next)(?: (?:answer|one|opening|place|reply))?$|^(?:give me )?(?:a )?(?:different|another) answer$/;

/**
 * The words that ask for a call and response, read from the words alone (a
 * keyword map like creativeDirection: no model, and the reply says so).
 * `next` is read only while an answer is on offer: "try another" is not a
 * global phrase. Returns {kind: 'ask'|'next', words} or null.
 */
export function callResponseDirection(text, { next = false } = {}) {
  const n = crNorm(text);
  if (!n) return null;
  const ask = n.match(CR_ASK);
  if (ask) return { kind: 'ask', words: ask[0] };
  if (next && CR_NEXT.test(n)) return { kind: 'next', words: n };
  return null;
}

/** The idea field for one proposal, or {refusal}. The clip id is `idea-cr-<id>`, made unique on the lanes. */
function callResponseField(state, proposal) {
  const place = proposal?.place;
  const asset = state.assets?.[place?.assetId];
  if (!asset) return { refusal: 'The audio for that answer is not on the lanes any more, so I have not placed it.' };
  const lane = place.trackIndex;
  const numbers = [place.timelineStartBeat, place.durationBeats, place.sourceOffsetSec, place.fadeInBeats, place.fadeOutBeats];
  if (!Number.isInteger(lane) || lane < 0 || lane > 7 || !numbers.every((n) => Number.isFinite(n)) || !(place.durationBeats > 0)) {
    return { refusal: 'That answer did not come with a placement I can check, so I have not placed it.' };
  }
  const fit = place.stretch === 'beat_sync';
  if (fit && !(asset.nativeBpm > 0)) return { refusal: 'That answer asked to be fitted to the tempo, but its song has no measured tempo, so I have not placed it.' };
  const base = `idea-cr-${String(proposal.id ?? 'x').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'x'}`;
  let clipId = base;
  for (let n = 2; state.clips.some((c) => c.id === clipId); n += 1) clipId = `${base}-${n}`;
  const bpb = state.transport.timeSignature[0];
  // Key order is clipObject's, so what the lanes read back compares equal.
  const want = {
    exists: true, ref: asset.bufferReference, trackIndex: lane, startBeat: place.timelineStartBeat, sourceOffsetSec: place.sourceOffsetSec,
    durationBeats: place.durationBeats, pitch: 0, fadeIn: place.fadeInBeats, fadeOut: place.fadeOutBeats, gainDb: 0, speed: fit ? 'fit' : 'natural',
  };
  // The SAME asset: reuseAsset matches on reference, tempo and length.
  const audioFile = { name: asset.name, durationSec: asset.durationSec, bufferReference: asset.bufferReference, nativeBpm: asset.nativeBpm ?? null };
  const title = asset.source?.title || asset.name || 'The answer';
  return {
    clipId,
    field: {
      key: `${clipId}:clip`, value: want, clip: true,
      label: () => `${title} answer`,
      read: (st) => clipObject(st, clipId),
      command: (st, v) => {
        const have = clipObject(st, clipId).exists;
        if (!v.exists) return have ? [{ name: 'deleteClip', args: { clipId } }] : [];
        if (have) return [];
        return [
          { name: 'loadStemToTrack', args: { trackIndex: v.trackIndex, newClipId: clipId, startBeat: v.startBeat, reuseAsset: true, naturalSpeed: v.speed === 'natural', sourceOffsetSec: v.sourceOffsetSec, durationBeats: v.durationBeats, audioFile } },
          { name: 'setClipFades', args: { clipId, fadeInBeats: v.fadeIn, fadeOutBeats: v.fadeOut } },
        ];
      },
      show: (v) => (v?.exists ? `${fmtPos(v.startBeat, bpb)}, ${Math.round(v.durationBeats * 100) / 100} beats, ${v.speed === 'fit' ? 'fitted to the project tempo' : 'at its own speed'}` : 'not on the lanes'),
      preview: { trackIndex: lane, startBeat: place.timelineStartBeat, durationBeats: place.durationBeats, label: `${title} · answer`, clipId },
    },
  };
}

const rt9 = (v) => Math.round(v * 1e9) / 1e9;

/** The ordinary commands that take an existing clip from what it is to `want` (no loading). */
function clipDiffCommands(state, clipId, want) {
  const have = clipObject(state, clipId);
  if (!want.exists) return have.exists ? [{ name: 'deleteClip', args: { clipId } }] : [];
  if (!have.exists) return [];
  const cmds = [];
  if (want.speed !== have.speed) {
    const ratioOrAuto = want.speed === 'fit' ? 'auto' : want.speed === 'natural' ? 1 : Number(String(want.speed).slice(1));
    cmds.push({ name: want.durationBeats === have.durationBeats ? 'setClipStretch' : 'stretchClipKeepingSource', args: { clipId, ratioOrAuto } });
  }
  if (want.trackIndex !== have.trackIndex || want.startBeat !== have.startBeat) {
    cmds.push({ name: 'moveClip', args: { clipId, newTrackIndex: want.trackIndex, newStartBeat: want.startBeat } });
  }
  if (want.sourceOffsetSec !== have.sourceOffsetSec || want.durationBeats !== have.durationBeats) {
    const shortest = Math.min(have.durationBeats, want.durationBeats);
    if (shortest !== have.durationBeats) cmds.push({ name: 'trimClip', args: { clipId, edge: 'end', deltaBeats: rt9(shortest - have.durationBeats) } });
    if (want.sourceOffsetSec !== have.sourceOffsetSec) cmds.push({ name: 'slipClip', args: { clipId, sourceOffsetSec: want.sourceOffsetSec } });
    if (want.durationBeats !== shortest) cmds.push({ name: 'trimClip', args: { clipId, edge: 'end', deltaBeats: rt9(want.durationBeats - shortest) } });
  }
  if (want.pitch !== have.pitch) cmds.push({ name: 'setClipPitch', args: { clipId, semitones: want.pitch, preserveFormants: clipOf(state, clipId)?.preserveFormants === true } });
  if (want.gainDb !== have.gainDb) cmds.push({ name: 'setClipGain', args: { clipId, gainDb: want.gainDb } });
  if (want.fadeIn !== have.fadeIn || want.fadeOut !== have.fadeOut) cmds.push({ name: 'setClipFades', args: { clipId, fadeInBeats: want.fadeIn, fadeOutBeats: want.fadeOut } });
  return cmds;
}

const TRACK_PROPS = {
  volumeDb: (i, v) => ({ name: 'setTrackVolume', args: { trackIndex: i, volumeDb: v } }),
  pan: (i, v) => ({ name: 'setTrackPan', args: { trackIndex: i, pan: v } }),
  mute: (i, v) => ({ name: 'setTrackMute', args: { trackIndex: i, mute: v } }),
  solo: (i, v) => ({ name: 'setTrackSolo', args: { trackIndex: i, solo: v } }),
  eq: (i, v) => ({ name: 'setTrackEq', args: { trackIndex: i, eq: v } }),
  name: (i, v) => ({ name: 'setTrackName', args: { trackIndex: i, name: v } }),
  gainPoints: (i, v) => ({ name: 'setTrackGainEnvelope', args: { trackIndex: i, points: v ?? [] } }),
  panPoints: (i, v) => ({ name: 'setTrackPanEnvelope', args: { trackIndex: i, points: v ?? [] } }),
};
const PROP_WORDS = { volumeDb: 'level', pan: 'pan', mute: 'mute', solo: 'solo', eq: 'EQ', name: 'name', gainPoints: 'level curve', panPoints: 'pan curve' };

/**
 * The independent controls of one existing clip, as idea FIELDS: position and
 * lane, source in-point (slip), length (trim), gain, fades, pitch. Each is its
 * own field, so a hand edit of one (a gain move) leaves the others (the move)
 * the idea's, and Hear mine restores them. Only what must change together is
 * grouped: a speed change carries the length and in-point that stretching
 * implies. A field's command reads the clip as it is NOW and diffs only its
 * own keys, so the forward and backward replays are the same code.
 */
function clipControlFields(live, before, id, a, bpb) {
  const b = clipObject(before, id);
  const lane = before.clips.find((c) => c.id === id).trackIndex;
  const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));
  const make = (suffix, word, keys, show) => ({
    key: `${id}:${suffix}`, value: pick(a, keys), clip: true, keptClip: id,
    label: (st) => `${st.tracks[lane].name} clip ${word}`,
    read: (st) => pick(clipObject(st, id), keys),
    command: (st, v) => clipDiffCommands(st, id, { ...clipObject(st, id), ...v }),
    show,
  });
  const out = [];
  const diff = (keys) => keys.some((k) => !same(a[k], b[k]));
  const sec = (v) => fmtSec(v.sourceOffsetSec);
  const bars = (v) => `${(v.durationBeats / bpb).toFixed(2)} bars`;
  if (a.speed !== b.speed) {
    // Stretching moves the length and the in-point with it: one field.
    out.push(make('speed', 'speed', ['speed', 'durationBeats', 'sourceOffsetSec'], (v) => `${v.speed}, ${bars(v)}, in-point ${sec(v)}`));
  }
  if (diff(['trackIndex', 'startBeat'])) out.push(make('position', 'position', ['trackIndex', 'startBeat'], (v) => fmtPos(v.startBeat, bpb)));
  if (a.speed === b.speed) {
    const slip = diff(['sourceOffsetSec']) ? make('slip', 'in-point', ['sourceOffsetSec'], sec) : null;
    const length = diff(['durationBeats']) ? make('length', 'length', ['durationBeats'], bars) : null;
    // A shorter clip is trimmed before it slips later; a longer one after it has slipped.
    if (length && slip && a.durationBeats < b.durationBeats) out.push(length, slip);
    else out.push(...[slip, length].filter(Boolean));
  }
  if (diff(['pitch'])) out.push(make('pitch', 'pitch', ['pitch'], (v) => `${v.pitch > 0 ? '+' : ''}${v.pitch} semitones`));
  if (diff(['gainDb'])) out.push(make('gain', 'gain', ['gainDb'], (v) => `${v.gainDb > 0 ? '+' : ''}${v.gainDb} dB`));
  if (diff(['fadeIn', 'fadeOut'])) out.push(make('fades', 'fades', ['fadeIn', 'fadeOut'], (v) => `in ${v.fadeIn} · out ${v.fadeOut} beats`));
  return out;
}

/**
 * Turn the registry's idea commands into the Producer's idea FIELDS, so a
 * control idea is heard, compared, kept and undone by the same code as any
 * other idea. The commands are run on a scratch engine to learn the result;
 * each lane value, clip and the tempo that differ become one field with its own
 * forward and backward commands. The set is accepted only when replaying the
 * fields forward reproduces the scratch result and replaying them back
 * reproduces the arrangement as it is: otherwise nothing is offered.
 */
export function controlIdeaFields(session, commands) {
  const live = session.edit;
  const before = live.snapshot();
  const creators = new Map();
  let n = 0;
  const prepared = commands.map((c) => {
    if (c?.name !== 'splitClipAtBeat' && c?.name !== 'duplicateClip') return c;
    const id = c.args?.newClipId || `ctl-${Date.now().toString(36)}-${(n += 1)}`;
    const out = { name: c.name, args: { ...c.args, newClipId: id } };
    creators.set(id, out);
    return out;
  });
  const sorted = (st) => [...st.clips].sort((a, b) => (a.id < b.id ? -1 : 1));
  const digest = (st) => JSON.stringify({
    tracks: st.tracks, clips: sorted(st), master: st.master?.volumeDb ?? 0,
    bpm: st.transport.masterBpm, loop: st.transport.loopRange ?? null,
  });
  const scratch = live.scratch();
  try { scratch.run({ name: 'batch', args: { commands: prepared } }); } catch (err) { return { refusal: refusalText(err), fields: [] }; }
  const after = scratch.snapshot();
  const bpb = after.transport.timeSignature[0];
  const fields = [];
  const ids = new Set([...before.clips.map((c) => c.id), ...after.clips.map((c) => c.id)]);
  const showClip = (v) => (v?.exists ? `${fmtPos(v.startBeat, bpb)}, ${rt9(v.durationBeats)} beats, ${v.gainDb} dB` : 'not on the lanes');
  for (const id of [...ids].filter((x) => !before.clips.some((c) => c.id === x))) {
    const creator = creators.get(id);
    if (!creator) return { refusal: 'a clip would appear that I cannot make again', fields: [] };
    const lane = after.clips.find((c) => c.id === id).trackIndex;
    fields.push({
      key: `${id}:clip`, value: clipObject(after, id), clip: true,
      label: (st) => `${st.tracks[lane].name} clip (new)`,
      read: (st) => clipObject(st, id),
      command: (st, v) => {
        if (!v.exists) return clipDiffCommands(st, id, v);
        if (clipObject(st, id).exists) return clipDiffCommands(st, id, v);
        const sc = live.scratch();
        sc.run(creator);
        return [creator, ...clipDiffCommands(sc.snapshot(), id, v)];
      },
      show: showClip,
    });
  }
  for (const id of before.clips.map((c) => c.id)) {
    const a = clipObject(after, id);
    if (!a.exists) return { refusal: 'that would remove a clip, which needs your confirmation', fields: [] };
    if (same(clipObject(before, id), a)) continue;
    fields.push(...clipControlFields(live, before, id, a, bpb));
  }
  after.tracks.forEach((t, i) => {
    for (const prop of Object.keys(TRACK_PROPS)) {
      if (same(t[prop], before.tracks[i][prop])) continue;
      fields.push({
        key: `${i}:${prop}`, value: t[prop],
        label: (st) => `${st.tracks[i].name} ${PROP_WORDS[prop]}`,
        read: (st) => st.tracks[i][prop],
        command: (_st, v) => TRACK_PROPS[prop](i, v),
        show: (v) => (v === undefined || v === null ? 'none' : typeof v === 'object' ? 'changed' : String(v)),
      });
    }
  });
  if (after.transport.masterBpm !== before.transport.masterBpm) {
    fields.push(tempoField(after.transport.masterBpm));
  }
  if (!same(after.transport.loopRange ?? null, before.transport.loopRange ?? null)) {
    fields.push({
      key: 'transport:loop', value: after.transport.loopRange ?? null,
      label: () => 'Loop', read: (st) => st.transport.loopRange ?? null,
      command: (_st, v) => ({ name: 'setLoopRange', args: { startBeat: v ? v[0] : null, endBeat: v ? v[1] : null } }),
      show: (v) => (v ? `${fmtPos(v[0], bpb)} to ${fmtPos(v[1], bpb)}` : 'none'),
    });
  }
  // The master level is a real idea field beside the clip and lane moves: it is
  // heard, compared, kept and undone with them, and a hand move on it wins.
  const masterDb = (st) => st.master?.volumeDb ?? 0;
  if (masterDb(after) !== masterDb(before)) {
    fields.push({
      key: 'master:volumeDb', value: masterDb(after),
      label: () => 'Master level', read: masterDb,
      command: (_st, v) => ({ name: 'setMasterVolume', args: { volumeDb: v } }),
      show: (v) => `${v > 0 ? '+' : ''}${v} dB`,
    });
  }
  if (!fields.length) return { refusal: 'that would not change anything', fields: [] };
  // Proof by replay, both ways, before anything is offered.
  const replay = (engine, values) => {
    for (const f of values) {
      for (const cmd of flat(f.command(engine.snapshot(), f.v))) engine.run(cmd);
    }
  };
  try {
    const forward = live.scratch();
    replay(forward, fields.map((f) => ({ command: f.command, v: f.value })));
    const back = live.scratch();
    back.run({ name: 'batch', args: { commands: prepared } });
    replay(back, restoreOrder(fields).map((f) => ({ command: f.command, v: f.read(before) })));
    if (digest(forward.snapshot()) !== digest(after) || digest(back.snapshot()) !== digest(before)) throw new Error('replay differs');
  } catch {
    return { refusal: 'I could not set that up as an idea you can compare with your own version', fields: [] };
  }
  return { fields, rationale: fields.map((f) => f.label(after)).join(', ') };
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
 * The order fields are put back in when an idea is undone. A clip's source
 * in-point and length must be restored before its fades (a long fade does not
 * fit a still-short clip), and its in-point before a longer length (the
 * original offset must be back before the original length is asked for).
 * Everything else keeps the order it was offered in.
 */
function tempoField(value) {
  return {
    key: 'tempo:masterBpm', value,
    label: () => 'Project tempo', read: st => st.transport.masterBpm,
    command: (_st, masterBpm) => ({ name: 'setMasterBpm', args: { masterBpm } }),
    show: v => `${v} BPM`,
  };
}

// Remove new clips before restoring a slower tempo that could extend their source spans.
const RESTORE_RANK = { masterBpm: 7, speed: 0, slip: 1, length: 2, pitch: 3, gain: 4, fades: 5, position: 6 };
function restoreOrder(fields) {
  return fields.map((f, i) => [f, i]).sort((a, b) => {
    const ra = RESTORE_RANK[String(a[0].key).split(':')[1]] ?? 0;
    const rb = RESTORE_RANK[String(b[0].key).split(':')[1]] ?? 0;
    return ra - rb || a[1] - b[1];
  }).map(([f]) => f);
}

/**
 * The ordered commands that carry `fields` to `values(f)`, each command built
 * from the state the batch will have when it actually runs: an earlier split
 * or trim is visible to a later field. `engine` is any EditEngine (the live
 * one or a scratch); its scratch copy is only read, never committed.
 * Returns {ok:true, commands} or {ok:false, error}.
 */
function buildCommands(engine, fields, values) {
  const scratch = engine.scratch();
  const commands = [];
  for (const f of fields) {
    if (typeof f?.command !== 'function') continue;
    const v = values(f);
    if (typeof f.read === 'function' && same(f.read(scratch.state), v)) continue;
    let produced;
    try { produced = flat(f.command(scratch.state, v)); } catch (err) { return { ok: false, error: err }; }
    for (const cmd of produced) {
      try { scratch.run(cmd); } catch (err) { return { ok: false, error: err }; }
      commands.push(cmd);
    }
  }
  return { ok: true, commands };
}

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

export function mountArrangementProducer({ container, session, onAnnounce = () => {}, rerender = () => {}, selectedClipId = () => null, currentRegion = () => null, fetchImpl = null, bringIn = null, play = null, registry = null, panel: panelHooks = null, producerHooks = null, analysisWaitSec = ANALYSIS_WAIT_SEC, mountChat = mountProducerChat, scoreDeps = {}, callResponse = null }) {
  // The Arrangement panel hands its Export and Full length hooks over as producerHooks.
  const panel = panelHooks ?? producerHooks;
  // The Studio's control registry (js/arrangement/action-registry.js). Loaded on
  // first use so a Producer without controls still mounts; a caller (the panel,
  // a test) may hand one in. `panel` is the panel's own owner-only hooks.
  let registryPromise = registry ? Promise.resolve(registry) : null;
  const getRegistry = () => {
    registryPromise ??= import('../arrangement/action-registry.js').then((m) => m, () => null);
    return registryPromise;
  };
  // The panel's own Play (it fires exclusive-play first); a bare session is the
  // fallback. A guard may carry {token, alive}; `alive` is the turn's own
  // retirement, checked again after engine preparation and before it starts.
  const startPlay = (guard) => (typeof play === 'function' ? play(guard) : session.play(guard));
  /** idea: { fields, before: Map, last: Map, touched: Set, hearing: 'idea'|'mine'|'kept', spec? } */
  let idea = null;
  const fetcher = fetchImpl ?? session.deps?.fetchImpl ?? ((...a) => fetch(...a));
  const conv = { spec: null, analyses: {}, sources: null, wait: null, busy: false, model: null, absorbed: null, pending: null, mode: 'jam', harmony: null, decks: null, epoch: 0, turn: 0, loadAbort: null, confirm: null, cards: new Set(), statusOwner: null, turnAbort: null, turnMeta: null, scoreUsed: null, scoreMeta: null, scoreSent: null, thinkingModel: '', writeError: null };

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
    const playing = await startPlay({ transport: token, alive: current });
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
  const makePage = h('button', { type: 'button', class: 'button', text: 'HTML preview',
    title: 'Download an offline listening page. Say “Pin this mix for Eclipse” before an edit to compare versions.' });
  const askClip = h('button', { type: 'button', class: 'button', text: 'Ask for a clip idea' });
  const hear = h('button', { 'data-prompt': 'Arrangement', type: 'button', class: 'button', text: 'Hear it' });
  const keep = h('button', { type: 'button', class: 'button button--primary', text: 'Keep it' });
  const reject = h('button', { type: 'button', class: 'button', text: 'Reject' });
  const details = h('ul', { class: 'daw__producer-list' });
  // CALL & RESPONSE: the button, and the card that shows the sentence for the answer on offer.
  const callBtn = h('button', { type: 'button', class: 'button', text: 'Call & Response', title: 'Find a place where one singer answers another. It may find none, and says so.' });
  const crSentence = h('button', { type: 'button', class: 'daw__cr-sentence', title: 'Show this opening in the Living Score' });
  const crNext = h('button', { type: 'button', class: 'button', text: 'Try another', title: 'The next answer I would stand behind' });
  const crHint = h('p', { class: 'daw__hint daw__cr-hint', text: 'Press the sentence to see the opening in the Living Score. Escape clears it. The words stay on this machine.' });
  const crCard = h('div', { class: 'daw__cr-card', role: 'group', 'aria-label': 'Call and response idea', hidden: true }, [crSentence, crHint, crNext]);
  // The chat panel (producer-chat.js) is the one conversation view: transcript,
  // model and thinking choices, input, Thinking / Stop. The Producer below owns
  // the turn; the panel owns only what is drawn and remembered per project.
  // onSubmit / onUrgent: the chat owns the form and the urgent phrases (stop,
  // cancel, stop everything); these two are what it calls. Both are declared below.
  const chat = mountChat({
    fetchJson: (url, init) => json(url, init), onStop: () => stopTurn(), onAnnounce,
    onSubmit: (text) => submitText(text), onUrgent: (kind) => onUrgent(kind),
  });
  const { input, send, form: talk, log } = chat;
  const team = producerTeam((text, target) => {
    // Open can replace the engine between panel refreshes. Never send the old question.
    if (conv.engine !== session.edit) { followArrangement(); return; }
    if (!session.pendingTransitions) void converse(text, target);
  });
  session.compass?.bind(currentRegion, team);
  const modelLine = h('p', { class: 'daw__hint daw__talk-model', text: 'Checking the Producer’s model…' });
  const heardBox = h('details', { class: 'daw__heard' }, [h('summary', { text: 'What I heard in the songs' })]);
  // OPERATION FIRST ENCORE: both measured takes, side by side for the ear.
  const compare = mountTakeCompare({
    createContext: () => (session.deps?.createContext ? session.deps.createContext() : new AudioContext({ sampleRate: SAMPLE_RATE })),
    // Pressing Play here is the musician's gesture. The comparison joins the
    // exclusive-play handshake (Golden Ear review #1): the Arrangement (its
    // pending Play too), the Performance desk and any preview stop. A bare
    // session without the panel is stopped directly.
    beforePlay: () => {
      const view = container.ownerDocument.defaultView;
      view.dispatchEvent(new view.CustomEvent(EXCLUSIVE_PLAY_EVENT, { detail: { owner: 'compare' } }));
      if (typeof play !== 'function') session.stop();
    },
    // Never while another arrangement is opening, and never for takes that
    // belong to a project that has since been replaced.
    canStart: () => (session.pendingTransitions ?? 0) === 0
      && (!compare.offered || compare.offered.projectGeneration === (session.transitions ?? 0)),
    onAnnounce: (text) => onAnnounce(text),
    // Listening is kept apart from the measurement it may disagree with.
    onPrefer: (verdict) => {
      session.lastListening = verdict;
      chat.line('you', `By ear I prefer the take ${verdict.preferred}${verdict.blind ? ' (blind)' : ''}.`);
    },
  });
  const lyrics = lyricControls(session, json, ({ commands, lines }) => {
    followArrangement();
    if (conv.busy || session.pendingTransitions || conv.decks) return 'Finish the current turn or take back the decks first.';
    if (conv.mode === 'you-play') return 'Choose Jam together to try a vocal idea.';
    if (idea && idea.hearing !== 'kept') return 'Keep or reject the current idea first.';
    const built = controlIdeaFields(session, commands);
    if (built.refusal) return built.refusal;
    for (const f of built.fields) {
      const i = Number(f.key.split(':')[0]);
      if (f.key.endsWith(':gainPoints')) {
        Object.assign(f, { envelope: true, trackIndex: i, anchorVolumeDb: session.state.tracks[i].volumeDb,
          read: st => st.tracks[i].gainPoints ?? [], show: v => v.length ? v.length + ' points' : 'none' });
      }
      if (keptClips().some(c => c.trackIndex === i || f.key.startsWith(c.id + ':'))) return 'This plan would affect a kept vocal. Choose another part.';
    }
    if (!offer({ fields: built.fields, rationale: lines.join(' ') }, 'Nothing to change.')) return 'Could not offer this vocal plan.';
    conv.spec = null;
    idea.generation = session.generation;
    return 'Press Hear it to try the vocal arrangement.';
  });
  const eclipse = eclipseExport(session, compare, currentRegion);
  const unlimited = h('input', { type: 'checkbox', class: 'daw__unlimited' });
  unlimited.checked = Boolean(session.unlimitedArrangementAudio);
  unlimited.addEventListener('change', () => { session.unlimitedArrangementAudio = unlimited.checked; });
  const youtube = youtubeFallback(json, async (request, url, current) => {
    const { auth } = request;
    conv.busy = true;
    conv.asking = false;
    sync();
    say('Importing recording. Stop ends the wait. Queued jobs can continue.');
    try {
      const source = await importCandidate(json, url, auth.signal, text => say(text), current);
      if (!current()) return;
      const table = conv.sources ??= [];
      let row = table.find(r => r.trackId === source.trackId && r.stemSetId === source.stemSetId);
      if (!row) {
        row = { ...source, handle: 'S' + (++conv.sourceHandleHighWater), title: 'Imported recording' };
        table.push(row);
      }
      auth.query = '';
      await resumeRequest({ ...request, message: request.message + '\nUse the newly separated ' + row.handle + ' for suitable backing parts.' });
    } catch (err) {
      if (auth.alive()) say(err.message);
    } finally {
      if (auth.alive()) { conv.busy = false; sync(); }
    }
  });
  const production = h('input', { type: 'checkbox', class: 'daw__production' });
  const automatic = h('input', { type: 'checkbox', class: 'daw__automatic' });
  container.replaceChildren(h('section', { class: 'daw__producer-card', 'aria-label': 'AI Producer' }, [
    h('h3', { class: 'daw__ins-title', text: 'AI Producer' }),
    h('p', { class: 'daw__ins-sub', text: 'You play, jam together, or hand me the decks. Hear it, compare it with yours, then keep it or go back. Your own moves always win.' }),
    h('div', { class: 'daw__ins-actions daw__modes' }, [youPlay, jam, decks, takeBack]),
    now,
    nowKept,
    direct,
    restore,
    h('label', { class: 'daw__ins-sub' }, [production, ' Produce full track in Jam. Draft, review and measure one arrangement. Up to 32 clips including yours.']),
    h('label', { class: 'daw__ins-sub' }, [automatic, ' Apply new Producer compositions and edit ideas automatically. Hear mine reverses them.']),
    h('label', { class: 'daw__ins-sub' }, [unlimited, ' Remove the total Arrangement memory limit this session. High memory use can crash this tab. Save first.']),
    modelLine,
    team.root,
    chat.root,
    h('details', { class: 'daw__ins-sub' }, [
      h('summary', { text: 'Develop a vocal from the Living Score' }),
      'Try “Inspect 40 · 4 · 480” or “Develop 40 · 4 · 480” locally. Add “with model keep it sparse” to send timing, clip settings and your direction to the selected model. The latest vocal entrance wins an overlap. Save creates a separate version.',
    ]),
    youtube.root,
    eclipse.link,
    h('div', { class: 'daw__ins-actions' }, [hear, keep, reject]),
    details,
    crCard,
    status,
    compare.el,
    lyrics.root,
    heardBox,
    h('div', { class: 'daw__ins-actions daw__producer-examples' }, [ask, askClip, callBtn, makePage]),
  ]));

  /** `owner` (an operation's guard) is remembered so only it may clear its own words. */
  /** The Living Score for a request body, built at send time (never cached); {} when there is none. */
  function scoreField() {
    const score = producerScoreFor(session, { peaksFor, wordsFor, includeWords: (chat.privacy?.() ?? 'off') !== 'off', ...scoreDeps });
    conv.scoreSent = { score, noClips: session.state.clips.length === 0 };
    return score ? { score } : {};
  }
  function say(text, owner = null) { status.textContent = text; conv.statusOwner = owner; onAnnounce(text); }

  // A line written after New or Open first starts that project's conversation.
  function line(role, text, extra = '') { followArrangement(); return chat.line(role, text, extra); }

  /** Fields the musician changed since we last wrote them become theirs. */
  function noteHumanMoves() {
    if (!idea || conv.writing) return;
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
      if (!idea.touched.has(f.key) && !same(f.read(state), idea.last.get(f.key))) {
        idea.touched.add(f.key);
        const id = f.key.endsWith(':clip') ? f.key.slice(0, -5) : f.keptClip;
        if (id?.startsWith('idea-')) conv.handIdeaClips.add(id);
      }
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

  /** The commands that put `target`'s untouched fields back to what they were before it, in restore order. */
  function restoreCommands(engine, target) {
    const fields = restoreOrder([...target.fields].filter((f) => !target.touched.has(f.key)));
    const built = buildCommands(engine, fields, (f) => target.before.get(f.key));
    if (!built.ok) throw built.error;
    return built.commands;
  }

  /**
   * Write `values(f)` to every field the musician has not touched, as ONE
   * edit (or one step of a gesture). Going back uses the restore order (a
   * clip's in-point and length before its fades) so a lengthened clip is
   * restored only after its in-point has moved back. The batch is built
   * against an evolving scratch state, so a split made by an earlier field is
   * visible to a later one. A failed build or apply writes nothing and records
   * the reason in conv.writeError.
   */
  function writeAll(values, reverse = false, gestureKey = null) {
    // While Open or New is in flight the outgoing project is not written.
    if ((session.pendingTransitions ?? 0) > 0) {
      conv.writeError = new Error('an arrangement is opening');
      return false;
    }
    noteHandBeds();
    const untouched = idea.fields.filter((f) => !idea.touched.has(f.key));
    const ordered = reverse ? restoreOrder(untouched) : untouched;
    const built = buildCommands(session.edit, ordered, values);
    if (!built.ok) {
      conv.writeError = built.error;
      return false;
    }
    // Hear mine may restore our fields after a hand edit. Advance only the
    // claims that still hold before this synchronous write, so the restore
    // cannot grant re-Hear authority over an edited lane.
    const auth = idea.compose?.auth;
    const writesTempo = auth?.production && auth.tempoOwned()
      && built.commands.some(cmd => cmd.name === 'setMasterBpm');
    const ownedLanes = auth ? auth.targets.filter((lane) => auth.lanesOwned([lane])) : [];
    // session.apply notifies synchronously: this write is not a hand edit.
    conv.writing = true;
    let applied;
    try {
      applied = built.commands.length
        ? session.apply({ name: 'batch', args: { commands: built.commands } }, gestureKey)
        : { ok: true };
    } finally {
      conv.writing = false;
    }
    if (!applied.ok) { conv.writeError = applied.error; return false; }
    if (writesTempo) auth.tempoToken = session.reclaim(auth.tempoToken);
    if (ownedLanes.length && built.commands.length) {
      const after = session.reclaim(auth.laneToken);
      for (const lane of ownedLanes) auth.laneToken.lanes[lane] = after.lanes[lane];
    }
    conv.writeError = null;
    // A Producer write (Hear it, Hear mine, Undo) during a load is not a hand edit.
    if (conv.loadBase) for (const f of ordered) conv.loadOwn.set(f.key, f.read(session.state));
    // Remember what the project now holds (the edit API may round or clamp),
    // so only a real human move counts as one.
    for (const f of ordered) idea.last.set(f.key, f.read(session.state));
    // The Producer's own bed trims are not hand edits. A bed the musician
    // already changed stays theirs (noteHandBeds runs before every write).
    conv.bedLast ??= new Map();
    conv.handBeds ??= new Set();
    conv.bedWritten ??= new Set();
    for (const clip of bedClips()) {
      if (conv.handBeds.has(clip.id)) continue;
      const now = JSON.stringify(clip);
      if (conv.bedLast.has(clip.id) && conv.bedLast.get(clip.id) !== now) conv.bedWritten.add(clip.id);
      conv.bedLast.set(clip.id, now);
    }
    return true;
  }

  /** The musician's words when a restore was refused: what could not be put back, and why. */
  function restoreFailureText() {
    const why = refusalText(conv.writeError).replace(/[.\s]+$/, '');
    return `I could not put your version back: ${why}. The idea is still here and your own changes were kept.`;
  }

  /**
   * The card is new (a reload) or a different arrangement is open (Open,
   * New). Producer clips already on the lanes then have no pending idea behind
   * them: the musician saved or kept them, so they are kept. Nothing is added
   * to ProjectState; the clip ids it stores are enough.
   */
  function followArrangement() {
    if (conv.engine === session.edit) return;
    // New or Open: a different project, a new conversation (history is per project).
    if (conv.engine) { chat.clear(); team.reset(); session.compass?.reset(); }
    conv.engine = session.edit;
    conv.sources = null; // handles belong to one conversation
    conv.sourceHandleHighWater = 0;
    retireWait('a different arrangement was opened');
    idea?.compose?.stage?.clear(); // a composition never heard is dropped, uncharged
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
    conv.handIdeaClips = new Set();
    conv.bedWritten = new Set();
    rememberBeds();
    conv.musicianClips = new Set(session.state.clips.filter((clip) => String(clip.id).startsWith('idea-')).map((clip) => clip.id));
    if (conv.mode === 'decks') { conv.mode = 'jam'; conv.epoch += 1; }
  }

  // Another instrument started (the Arrangement, its pending Play, the desk or
  // a preview): the comparison stops, including a start still waiting on the
  // audio device, so the two never sound together (Golden Ear review #1).
  const onExclusivePlay = (ev) => { if (ev.detail?.owner !== 'compare') compare.stop(); };
  container.ownerDocument.defaultView.addEventListener(EXCLUSIVE_PLAY_EVENT, onExclusivePlay);

  function sync() {
    eclipse.sync();
    retireStaleInterpretation();
    // The session transport and the comparison never sound together.
    if (compare.playing && session.isPlaying?.()) compare.stop();
    // Another project is open or opening: these takes belong to the last one.
    if (compare.offered && (compare.offered.projectGeneration !== (session.transitions ?? 0)
      || (session.pendingTransitions ?? 0) > 0)) compare.clear();
    followArrangement();
    if (idea && ideaBankExpired()) dropBankExpiredIdea();
    noteHumanMoves();
    if (conv.confirm && !confirmStands(conv.confirm)) expireConfirm();
    for (const c of [...conv.cards]) if (!cardStands(c)) closeCard(c);
    noteHandBeds();
    const ready = session.state.clips.length > 0;
    makePage.disabled = !ready || conv.busy || Boolean(session.pendingTransitions);
    ask.disabled = !ready;
    askClip.disabled = !ready;
    callBtn.disabled = !ready;
    for (const [button, on] of [[youPlay, conv.mode === 'you-play'], [jam, conv.mode === 'jam'], [decks, conv.mode === 'decks']]) {
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    team.busy(conv.busy);
    chat.setBusy(conv.busy, { model: conv.thinkingModel ?? '' });
    // The model list is fetched the first time the panel is on screen.
    if (container.isConnected && !container.closest('[hidden]')) void chat.ensureModels();
    showNow();
    hear.disabled = !idea || idea.hearing === 'kept';
    keep.disabled = !idea;
    reject.disabled = !idea || idea.hearing === 'kept';
    hear.textContent = idea?.hearing === 'idea' ? 'Hear mine' : 'Hear it';
    keep.textContent = !idea ? 'Keep it' : idea.hearing === 'kept' ? 'Undo' : idea.hearing === 'mine' ? 'Keep mine' : 'Keep it';
    syncCallResponseCard();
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
    const built = buildCommands(session.edit, proposal.fields, (f) => f.value);
    if (!built.ok) { say(`The idea did not validate: ${refusalText(built.error)}`); return false; }
    const commands = built.commands;
    const dry = commands.length ? session.edit.propose({ name: 'batch', args: { commands } }) : { status: 'pending' };
    if (dry.status !== 'pending') { say(`The idea did not validate: ${dry.errors?.[0]?.message ?? 'refused'}.`); return false; }
    const state = session.state;
    for (const f of proposal.fields) f.clip = f.clip === true || proposal.clipId !== undefined || f.key.endsWith(':clip');
    idea = {
      fields: proposal.fields,
      before: new Map(proposal.fields.map((f) => [f.key, f.read(state)])),
      last: new Map(proposal.fields.map((f) => [f.key, f.read(state)])),
      touched: new Set(),
      hearing: 'mine',
      spec,
      rationale: proposal.rationale,
      // The recordings (and stem sets) this idea's clips and lanes belong to.
      // A replacement of any of them makes the idea stale, never a write.
      identity: new Map([...ideaLanes(proposal.fields)].map((lane) => [lane, identityForLane(lane)])),
    };
    say(`Idea: ${proposal.rationale} Nothing changes until you press Hear it.`);
    sync();
    rerender();
    return true;
  }

  /** True (and the idea set aside) when another arrangement opened since the idea. */
  function ideaIsStale() {
    if (retireStaleInterpretation()) { sync(); rerender(); return true; }
    if (conv.engine === session.edit) return false;
    const had = Boolean(idea);
    followArrangement();
    if (had) { say('Another arrangement is open, so that idea was set aside.'); rerender(); }
    return true;
  }

  /**
   * A control idea carries the project generation of the claim it was made
   * under. While an Open or New is pending the generation has moved, though
   * the engine is the old one still: Hear it, Keep, Reject and Undo then
   * refuse and say so, rather than write into a project that is being replaced.
   */
  function ideaGenerationMoved() {
    if (!idea || idea.generation === undefined || idea.generation === session.generation) return false;
    say('The arrangement is being opened or replaced, so I did nothing to that idea and set it aside. Ask me again.');
    idea = null;
    conv.spec = null;
    sync();
    rerender();
    return true;
  }

  function hearToggle() {
    if (ideaIsStale()) return false;
    if (ideaGenerationMoved()) return false;
    if (dropBankExpiredIdea()) { sync(); rerender(); return false; }
    if (!idea || idea.hearing === 'kept') return false;
    noteHumanMoves();
    if (!idea || idea.hearing === 'kept') return false;
    if (idea.hearing === 'idea') {
      if (writeAll((f) => idea.before.get(f.key), true)) {
        idea.hearing = 'mine';
        say('Hearing your version.');
      } else {
        say(restoreFailureText());
        sync();
        rerender();
        return false;
      }
    } else {
      // ABRACADABRA-0: a composition's decoded passages were only STAGED. Now,
      // with the authority re-checked and no await in between, they are
      // published and the ONE batch is written in this same tick.
      if (idea.compose && !commitComposition()) return false;
      if (writeAll((f) => f.value)) {
        delete idea.pendingInterpretation;
        idea.hearing = 'idea';
        // The published audio is now live. A later failed re-Hear must not
        // take it away from clips the musician edited or copied.
        if (idea.compose) idea.compose.published = [];
      } else if (idea.compose) { abandonComposition('The composition could not be applied as it stands, so nothing was placed.'); return false; }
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

  /** The clips an idea's fields belong to: a whole-clip field, or a control of an existing clip. */
  const ownedClipIds = (fields) => [...new Set(fields.map((f) => (f.key.endsWith(':clip') ? f.key.slice(0, -5) : f.keptClip)).filter(Boolean))];

  function keepOrUndo() {
    if (ideaIsStale()) return false;
    if (ideaGenerationMoved()) return false;
    if (dropBankExpiredIdea()) { sync(); rerender(); return false; }
    if (!idea) return false;
    noteHumanMoves();
    if (!idea) return false;
    if (idea.hearing === 'kept') {
      if (!writeAll((f) => idea.before.get(f.key), true)) {
        say(restoreFailureText());
        sync();
        rerender();
        return false;
      }
      const owned = ownedClipIds(idea.fields);
      if (conv.musicianClips) for (const id of owned) conv.musicianClips.delete(id);
      idea = null;
      conv.spec = null;
      say('Back to your version from before the idea. Your own moves were kept.');
    } else if (idea.hearing === 'mine') {
      idea = null;
      conv.spec = null;
      say('Kept your version. The idea was set aside.');
    } else {
      if (idea.compose && !idea.compose.auth.tempoOwned()) {
        const text = 'AUTHORITY_LOST: the project tempo changed after you sent that, so I did not keep this fit. Use Hear mine or Reject to set it aside.';
        line('producer', text, 'is-error');
        say(text);
        return false;
      }
      const owned = ownedClipIds(idea.fields);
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
    if (ideaIsStale()) return false;
    if (ideaGenerationMoved()) return false;
    if (dropBankExpiredIdea()) { sync(); rerender(); return false; }
    if (!idea) return false;
    noteHumanMoves();
    if (!idea) return false;
    if (idea.hearing === 'idea' && !writeAll((f) => idea.before.get(f.key), true)) {
      say(restoreFailureText());
      sync();
      rerender();
      return false;
    }
    idea.compose?.stage.clear(); // never heard: nothing was published or charged
    idea = null;
    conv.spec = null;
    say('Idea rejected. Your arrangement is as it was.');
    sync();
    rerender();
    return true;
  }

  // ------------------------------------------------------------ call & response

  // The engine is read once. An injected one (a test, a worker) wins; otherwise
  // the module loads on first use, so a Studio that never asks never loads it.
  let crEngine = typeof callResponse === 'function' ? callResponse : null;
  let crLoad = null;
  const loadCrEngine = () => {
    crLoad ??= import('../arrangement/call-response.js').then((m) => (typeof m.findCallResponse === 'function' ? m.findCallResponse : null), () => null);
    return crLoad;
  };
  const crDeps = () => ({ peaksFor, wordsFor, ...scoreDeps });
  const crAsk = (state, args, max) => crEngine(state, { ...crDeps(), call: args.call ?? null, answer: args.answer ?? null, keptClipIds: keptClips().map((clip) => clip.id), max });
  // Lit in the Living Score right now (the sentence was pressed), and what clears it.
  let crLit = null; // { proposalId, content, off }

  /** The card shows the sentence while an answer is on offer (waiting or heard). */
  function syncCallResponseCard() {
    const cr = idea?.callResponse;
    const show = Boolean(cr) && idea.hearing !== 'kept';
    crCard.hidden = !show;
    if (show && crSentence.textContent !== cr.proposal.sentence) crSentence.textContent = cr.proposal.sentence;
    crNext.disabled = !show || conv.crBusy === true;
    if (crLit && (!show || crLit.proposalId !== cr.proposal.id)) clearOpening();
  }

  function clearOpening() {
    const lit = crLit;
    crLit = null;
    if (!lit) return;
    lit.off();
    try { lit.content?.clearHighlight?.(); } catch (err) { console.error(err); }
  }

  /** Pressing the sentence: open or focus the Living Score, scroll to the opening and light it. */
  function showOpening(ev) {
    const cr = idea?.callResponse;
    if (!cr || idea.hearing === 'kept') return false;
    const host = session.livingScore ?? null;
    if (!host || typeof host.open !== 'function') { say('The Living Score is not available here, so I cannot show the opening. The sentence says where it is.'); return false; }
    clearOpening();
    host.open();
    const content = host.content?.() ?? null;
    if (typeof content?.highlight !== 'function') { say('The Living Score did not open, so I cannot show the opening.'); return false; }
    const p = cr.proposal;
    const lit = content.highlight({
      lanes: [...new Set([p.callPhrase.lane, p.place.trackIndex])], fromBeat: p.opening.startBeat, toBeat: p.opening.endBeat,
      callLane: p.callPhrase.lane, answerLane: p.place.trackIndex, callFromBeat: p.callPhrase.startBeat, callToBeat: p.callPhrase.endBeat,
    });
    if (lit === false) { say('I could not light that opening in the Living Score.'); return false; }
    // Escape anywhere in the Studio, or the next click here, puts the score back.
    const doc = container.ownerDocument;
    const onKey = (key) => { if (key.key === 'Escape') clearOpening(); };
    const onClick = (click) => { if (click !== ev) clearOpening(); };
    doc.addEventListener('keydown', onKey);
    doc.addEventListener('click', onClick, true);
    crLit = { proposalId: p.id, content, off: () => { doc.removeEventListener('keydown', onKey); doc.removeEventListener('click', onClick, true); } };
    say('The opening is lit in the Living Score. Escape or a click clears it.');
    return true;
  }

  /**
   * A waiting answer is checked again when Hear it is pressed: if the musician
   * changed the lanes since it was found, the engine must still offer the same
   * answer, or the idea is set aside and nothing is written.
   */
  function crStillOpen() {
    const cr = idea?.callResponse;
    if (!cr || idea.hearing !== 'mine' || typeof crEngine !== 'function') return true;
    let found = null;
    try { found = crAsk(session.state, cr.args, CR_RECHECK_MAX); } catch { found = null; }
    if ((found?.proposals ?? []).some((p) => p.id === cr.proposal.id)) return true;
    idea = null;
    conv.spec = null;
    say('The lanes changed after I found that opening, so it is not free any more. I have set the idea aside and nothing was applied. Ask again and I will look again.');
    return false;
  }

  /**
   * THE one function behind the button, the typed words and the tool. It finds
   * an answer with the pure engine, then offers ONE idea through offer(): a
   * single clip, dry-run, never applied until Hear it. `next` replaces the
   * answer on offer with the next one (a heard one is replaced as ONE undo
   * step). Compute and offer happen in the same tick; if the lanes move while
   * the engine runs, it runs again, and an opening that is no longer free is
   * dropped. Returns {ok, offered, text, sentence?}.
   */
  async function callAndResponse({ call = null, answer = null, next = false } = {}) {
    followArrangement();
    const refuse = (text) => ({ ok: false, offered: false, text });
    if (conv.mode === 'you-play') return refuse('You play is on, so I have not looked for an answer. The lanes stay yours.');
    if (conv.decks) return refuse('I am holding the decks. Take over or take back first, then ask for a call and response.');
    if ((session.pendingTransitions ?? 0) > 0) return refuse('An arrangement is opening, so I have not looked for an answer.');
    if (!session.state.clips.length) return refuse('Bring stems onto the lanes first.');
    if (conv.crBusy) return refuse('I am already looking for an answer.');
    noteHumanMoves();
    const current = idea?.callResponse && idea.hearing !== 'kept' ? idea : null;
    // A fresh ask never replaces an idea that is on the lanes, a call and
    // response answer included: its clip would stay behind with nothing to take
    // it back. Only Try another (`next`) swaps a heard answer, as one undo step.
    if (idea && idea.hearing === 'idea' && !next) return refuse('An idea is on the lanes right now. Keep it or press Hear mine, then ask again.');
    if (next && !current) return refuse('There is no answer on offer to replace. Ask for a call and response first.');
    if (next && current.hearing === 'idea' && current.touched.size) {
      return refuse('You changed the answer you are hearing, so it is yours now. Keep it, or press Hear mine, then ask again.');
    }
    const args = { call: call ?? (next ? current.callResponse.args.call : null), answer: answer ?? (next ? current.callResponse.args.answer : null) };
    const authority = captureAuthority();
    const ideaAtAsk = idea;
    const hearingAtAsk = idea?.hearing ?? null;
    conv.crBusy = true;
    syncCallResponseCard();
    try {
      if (!crEngine) {
        crEngine = await loadCrEngine();
        if (!crEngine) return refuse('The call and response engine is not available here, so I have not looked for an answer.');
        if (!authority.current()) return refuse('Something else was asked while I got ready, so I have not placed an answer.');
        // An idea offered, heard or set aside while the engine loaded is the musician's now.
        if (idea !== ideaAtAsk || (idea?.hearing ?? null) !== hearingAtAsk) return refuse('Another idea changed while I got ready, so I have not placed an answer. Ask again.');
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const revision = session.edit.revision;
        // The lanes as the musician has them: a heard answer is taken back first, on a scratch copy.
        let view;
        try {
          if (next && current.hearing === 'idea') {
            const engine = session.edit.scratch();
            const commands = restoreCommands(engine, current);
            if (commands.length) engine.run({ name: 'batch', args: { commands } });
            view = { engine, state: engine.state, prior: current };
          } else view = { engine: session.edit, state: session.state, prior: null };
        } catch (err) { return refuse(`I could not put your version back to look again, so I have not changed anything: ${refusalText(err).replace(/[.\s]+$/, '')}.`); }
        let found;
        try { found = crAsk(view.state, args, CR_MAX); } catch (err) {
          return refuse(`I could not look for an answer: ${String(err?.message ?? err).replace(/[.\s]+$/, '')}. Nothing was placed.`);
        }
        if (!authority.current()) return refuse('The arrangement changed while I was looking, so I have not placed an answer.');
        // The musician (or an edit) moved the lanes while the engine ran: what it found is not about these lanes.
        if (session.edit.revision !== revision) continue;
        const proposals = Array.isArray(found?.proposals) ? found.proposals : [];
        if (found?.declined || !proposals.length) {
          const why = String(found?.declined?.reason ?? 'I did not find an opening I would stand behind.').trim();
          return refuse(next ? `I have no other answer I would stand behind. ${why} The one you have stays as it is.` : `${why} I have placed nothing.`);
        }
        const shown = next ? (conv.crShown ??= new Set()) : (conv.crShown = new Set());
        const pick = proposals.find((p) => !shown.has(p.id));
        if (!pick) return refuse('That was the last answer I would stand behind. The one you have stays as it is.');
        const made = callResponseField(view.state, pick);
        if (made.refusal) return refuse(made.refusal);
        const meta = { proposal: pick, args, count: proposals.length };
        const finish = () => { idea.callResponse = meta; idea.generation = session.generation; conv.spec = null; shown.add(pick.id); };
        if (!view.prior) {
          idea?.compose?.stage?.clear();
          if (!offer({ fields: [made.field], rationale: pick.sentence }, 'Nothing to change.')) return refuse(status.textContent);
          finish();
          sync();
          rerender();
          return { ok: true, offered: true, sentence: pick.sentence, text: `Idea: ${pick.sentence} Nothing changes until you press Hear it.` };
        }
        // The answer being heard is replaced by the next one as ONE undo step.
        const built = buildCommands(view.engine, [made.field], (f) => f.value);
        if (!built.ok) return refuse(`The next answer did not validate: ${refusalText(built.error)}`);
        const dry = built.commands.length ? view.engine.propose({ name: 'batch', args: { commands: built.commands } }) : { status: 'pending' };
        if (dry.status !== 'pending') return refuse(`The next answer did not validate: ${refusalText(dry.errors?.[0] ?? dry.error)}`);
        const old = idea;
        const key = `producer-${Date.now()}`;
        if (!writeAll((f) => old.before.get(f.key), true, key)) { session.endGesture(); return refuse(restoreFailureText()); }
        if (!offer({ fields: [made.field], rationale: pick.sentence }, 'Nothing to change.')) {
          const why = status.textContent;
          idea = old;
          writeAll((f) => f.value, false, key);
          session.endGesture();
          return refuse(why);
        }
        finish();
        const heard = writeAll((f) => f.value, false, key);
        session.endGesture();
        if (heard) idea.hearing = 'idea';
        say(heard ? `Hearing the next answer: ${pick.sentence}` : `The next answer is ready: ${pick.sentence} Press Hear it to listen.`);
        sync();
        rerender();
        return { ok: true, offered: true, sentence: pick.sentence, text: heard ? `Now hearing the next answer: ${pick.sentence}` : `The next answer is ready: ${pick.sentence} Press Hear it to listen.` };
      }
      return refuse('The lanes kept changing while I looked, so I have not placed an answer. Ask again.');
    } finally {
      conv.crBusy = false;
      syncCallResponseCard();
    }
  }

  /** The button's and the card's own presses: the answer goes into the conversation. */
  async function askCallResponse(options) {
    followArrangement();
    const result = await callAndResponse(options);
    line('producer', result.text, 'is-local');
    say(result.text);
    sync();
    return result;
  }
  callBtn.addEventListener('click', () => { void askCallResponse({}); });
  crNext.addEventListener('click', () => { void askCallResponse({ next: true }); });
  crSentence.addEventListener('click', (ev) => { showOpening(ev); });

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
  // A direction button is the musician's own press, not typing: it goes straight
  // to the Producer, so Take over and Take back still act while a turn runs (the
  // chat holds only TYPED non-urgent text while busy). The draft in the box stays.
  const speak = (phrase) => submitText(phrase);
  makePage.addEventListener('click', () => speak('Make an HTML preview'));
  takeBack.addEventListener('click', () => speak('Take back'));
  tryAnother.addEventListener('click', () => speak('Try another arrangement'));
  moreEnergy.addEventListener('click', () => speak('More energy'));
  prevVocal.addEventListener('click', () => speak('Previous vocal'));
  takeOver.addEventListener('click', () => speak('I’ll take over'));
  restore.addEventListener('click', () => speak('Restore the arrangement'));

  // The Ask buttons offer a new idea; an idea on the lanes (a heard Call &
  // Response answer included) would be left there with nothing to take it back.
  const heardIdeaBlocks = () => {
    if (idea?.hearing !== 'idea') return false;
    say('An idea is on the lanes right now. Keep it or press Hear mine, then ask again.');
    return true;
  };
  ask.addEventListener('click', () => {
    if (heardIdeaBlocks()) return;
    const proposal = suggestArrangementIdea(session.state);
    conv.spec = null;
    offer({ rationale: proposal.rationale, fields: proposal.fields.map(trackField) }, 'Bring stems onto the lanes first.');
  });

  askClip.addEventListener('click', () => {
    if (heardIdeaBlocks()) return;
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

  /**
   * The analysis of every song on the lanes (cached by the server per recording).
   * `alive` is the caller's own liveness (Take over, a newer turn): once it is
   * false a late answer is neither kept nor drawn.
   */
  async function analysesFor(groups, { compute = false, alive = null } = {}) {
    for (const [g, info] of Object.entries(groups)) {
      if (conv.analyses[g]?.trackId === info.trackId) continue;
      let got = null;
      try {
        got = await json(`/api/tracks/${encodeURIComponent(info.trackId)}/listening`, compute ? { method: 'POST' } : undefined);
      } catch (err) {
        if (err.status !== 404) throw err;
      }
      if (alive && !alive()) return conv.analyses; // retired work publishes nothing
      // An answer belongs to the recording that was on this bank when it was
      // asked for. If another recording holds the bank now, it is not for it.
      if (session.groups()[g]?.trackId !== info.trackId) continue;
      if (got) conv.analyses[g] = got; else delete conv.analyses[g];
    }
    const live = session.groups();
    // Only the bank keys follow the lanes. An analysis keyed by track id (a
    // composition's recordings) belongs to that recording, wherever it sits.
    for (const g of Object.keys(conv.analyses)) if (GROUP_BASE[g] !== undefined && !live[g]) delete conv.analyses[g];
    renderHeard(live);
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
      const renamed = await json(`/api/tracks/${encodeURIComponent(a.trackId)}/listening/sections`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sections }),
      });
      // The rename is saved for that recording; it is shown only if it is still on the bank.
      if (session.groups()[song]?.trackId === a.trackId) conv.analyses[song] = renamed;
      renderHeard(session.groups());
      const named = renamed.sections.find((s) => s.startSec === a.sections.find((x) => x.id === sectionId)?.startSec);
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

  /** Turn a spec into fields, decode its passage (silently) if needed, then offer or re-hear it. */
  async function realise(spec, guard = null, claim = null, { supersede = false } = {}) {
    const turn = conv.turn;
    // A fresh idea asked for while another is being heard replaces it. The
    // heard idea stays on the lanes until the new one has been validated
    // against the arrangement the musician will actually have (theirs, with
    // the heard idea taken back); only then is it taken back, in one edit that
    // is this operation's own commit.
    const prior = supersede && idea?.hearing === 'idea' ? idea : null;
    const viewOf = () => {
      if (!prior) return { engine: session.edit, state: session.state };
      const engine = session.edit.scratch();
      const commands = restoreCommands(engine, prior);
      if (commands.length) engine.run({ name: 'batch', args: { commands } });
      return { engine, state: engine.state };
    };
    const stopped = () => ({
      ok: false,
      text: conv.mode === 'you-play' ? 'You play is on, so I have not placed it.' : 'The decks are yours, so I have not placed it.',
    });
    const replaced = () => ({ ok: false, text: 'A new arrangement is open, so I have not placed it.' });
    // ONE authority for this request: the caller's (a measured take hands
    // over its own) or one captured now. It covers turn, epoch, mode, Stop
    // and the project; the Selector's claim adds its banks and tempo.
    const current = guard?.current ?? captureAuthority().current;
    const retired = () => conv.turn !== turn || !current() || claim?.status() === 'retired';
    // An audition that ran first hands over the project and songs it was asked
    // about, so a change during its load or render is still seen here.
    const engine = guard?.engine ?? session.edit;
    const bank = guard?.bank ?? bankStamp();
    const transitions = guard?.transitions ?? session.transitions ?? 0;
    const mine = session.claim([]); // this project, from now until the idea is offered
    const moved = () => projectMoved(engine, transitions) || !session.current(mine);
    if (moved()) return replaced();
    if (bankStamp() !== bank) return { ok: false, text: 'The songs on the lanes changed, so I have not placed it.' };
    const groups = session.groups();
    // A passage decoded for this idea is held here, not in the session, until
    // the idea is accepted (offered): a refused idea publishes and charges nothing.
    const staged = new Map();
    const records = Object.create(session.buffers);
    const ctx = { analyses: conv.analyses, groups, records };
    let built = buildIdea(viewOf().state, spec, ctx);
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
      try {
        await session.loadSource(built.needsSource, { signal: abort.signal, token: mine, alive: () => !retired(), stage: staged });
        for (const [url, record] of staged) records[url] = record;
      } catch (err) {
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
      built = buildIdea(viewOf().state, spec, ctx);
    }
    if (conv.loadAbort === abort) conv.loadAbort = null;
    if (moved()) { dropLoad(); return replaced(); }
    // A hand move or a Keep made while the passage loaded is read now, not at
    // the next poll: the write below must not roll it back or drop it.
    noteHumanMoves();
    if (retired()) { dropLoad(); return stopped(); }
    // The operation's own claim (the Selector's banks and tempo): an edit to
    // a claimed bank while the passage loaded means the idea was built for
    // material that is not there any more. Nothing is offered or rewritten.
    if (claim && claim.status() === 'changed') {
      dropLoad();
      return { ok: false, text: 'The songs on the lanes changed while I was loading that passage, so I have not placed the idea.' };
    }
    spec = respectKept(followTempo(spec));
    built = buildIdea(viewOf().state, spec, ctx);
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
    const wasHearing = !prior && idea?.hearing === 'idea';
    const old = idea;
    const key = `producer-${Date.now()}`;
    conv.absorbed = null;
    const beforeWrite = editingSerial();
    const beforeRevision = session.edit.revision;
    if (prior) {
      // The musician kept, rejected or replaced the heard idea while the passage loaded: it is theirs now.
      if (idea !== prior || prior.hearing === 'kept') return { ok: false, text: 'The idea you were hearing changed while I was working, so I have not placed another.' };
      let view;
      try { view = viewOf(); } catch (err) { return { ok: false, text: refusalText(err) }; }
      built = buildIdea(view.state, spec, ctx);
      if (handKeys.size && built.fields) built = { ...built, fields: built.fields.filter((f) => !handKeys.has(f.key)), rationale: built.rationale };
      if (built.refusal || built.needsSource) return { ok: false, text: built.refusal ?? 'Try that again.' };
      const builtNext = buildCommands(view.engine, built.fields, (f) => f.value);
      if (!builtNext.ok) return { ok: false, text: refusalText(builtNext.error) };
      const next = builtNext.commands;
      const check = next.length ? view.engine.propose({ name: 'batch', args: { commands: next } }) : { status: 'pending' };
      if (check.status !== 'pending') return { ok: false, text: refusalText(check.errors?.[0] ?? check.error) };
      if (!next.length) return { ok: true, text: 'That is already how it sounds.' };
      if (!session.commitStaged(staged, mine)) return { ok: false, text: 'There is no room left for that passage, so I have not placed it.' };
      // Verified. Take the heard idea back through the one edit path; this is
      // the operation's own commit, so the claim is re-taken right after it
      // (no await since the claim was checked above).
      if (!writeAll((f) => prior.before.get(f.key), true)) return { ok: false, text: 'The idea you were hearing could not be set aside, so I have not placed another.' };
      idea = null;
      conv.spec = null;
      session.endGesture();
      if (claim) claim.adopt(session.reclaim(claim.token));
      built = buildIdea(session.state, spec, ctx);
      if (handKeys.size && built.fields) built = { ...built, fields: built.fields.filter((f) => !handKeys.has(f.key)), rationale: built.rationale };
      if (built.refusal || built.needsSource) return { ok: false, text: built.refusal ?? 'Try that again.' };
    }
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
    const builtBatch = buildCommands(session.edit, built.fields, (f) => f.value);
    if (!builtBatch.ok) {
      if (wasHearing) { idea = old; writeAll((f) => f.value, false, key); session.endGesture(); }
      return { ok: false, text: refusalText(builtBatch.error) };
    }
    const commands = builtBatch.commands;
    const dry = commands.length ? session.edit.propose({ name: 'batch', args: { commands } }) : { status: 'pending' };
    if (dry.status !== 'pending') {
      if (wasHearing) { idea = old; writeAll((f) => f.value, false, key); session.endGesture(); }
      return { ok: false, text: refusalText(dry.errors?.[0] ?? dry.error) };
    }
    if (!commands.length && !wasHearing) return { ok: true, text: 'That is already how it sounds.' };
    // Accepted: only now does the passage become the session's (and charged).
    if (!session.commitStaged(staged, mine)) {
      if (wasHearing) { idea = old; writeAll((f) => f.value, false, key); session.endGesture(); }
      return { ok: false, text: 'There is no room left for that passage, so I have not placed it.' };
    }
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
    // Our own commit (if any) was made just now, with no await since the check
    // above: only here is the operation's claim re-taken.
    if (claim) claim.adopt(session.reclaim(claim.token));
    return { ok: true, wrote: wasHearing, rationale: built.rationale, before: beforeWrite, revision: beforeRevision, text: `${wasHearing ? 'Now playing' : 'Idea'}: ${built.rationale}.${wasHearing ? '' : ' Press Hear it to listen.'}` };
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
    if (dropBankExpiredIdea()) { sync(); rerender(); return false; }
    // A call and response answer is only good while its opening is still free.
    if (!crStillOpen()) { sync(); rerender(); return false; }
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
    if (dropBankExpiredIdea()) { sync(); rerender(); return 'The songs on the lanes changed, so I have set that idea aside. Nothing was applied.'; }
    if (kind === 'hear_idea') {
      if (conv.mode === 'you-play') return 'You play is on, so I have not placed it.';
      if (idea.hearing !== 'idea' && idea.hearing !== 'kept') {
        return (await commitIdea()) ? 'Hearing the idea.' : 'The idea could not be applied as it stands; nothing changed.';
      }
      return 'Hearing the idea.';
    }
    if (kind === 'hear_mine') {
      if (idea.hearing === 'idea') {
        return hearToggle() ? 'Hearing your version.' : restoreFailureText();
      }
      // Kept means their mix is no longer what is playing. Undo for real, or the words are a lie.
      if (idea.hearing === 'kept') { return keepOrUndo() ? 'Back to your version from before the idea.' : restoreFailureText(); }
      return 'Hearing your version.';
    }
    // While the preview is still theirs, Keep mine discards the idea. It must not apply it.
    if (kind === 'keep') {
      if (idea.hearing === 'mine') { keepOrUndo(); return 'Kept your version. The idea was set aside.'; }
      if (idea.hearing === 'idea') return keepOrUndo() ? 'Kept it.' : '';
      return 'There is nothing new to keep.';
    }
    if (kind === 'reject') { return rejectIdea() ? 'Rejected. Your arrangement is as it was.' : restoreFailureText(); }
    if (kind === 'undo_idea') {
      const done = idea.hearing === 'kept' ? keepOrUndo() : rejectIdea();
      return done ? 'Undone. Back to your version.' : restoreFailureText();
    }
    return '';
  }

  /** Say the outcome of applyIntent. `via` is set only when a model answered. */
  async function settle(outcome, via, claim = null) {
    const turn = conv.turn;
    conv.pending = outcome.pending ?? null;
    let reply;
    let realised = null;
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
      // A heard idea is taken back only by realise, after the new one has been
      // validated: removing it here would change the banks under the claim.
      const supersede = Boolean(outcome.spec.fresh && idea && idea.hearing === 'idea');
      if (outcome.spec.fresh) { if (!supersede) idea = null; delete outcome.spec.fresh; }
      realised = await realise(outcome.spec, null, claim, { supersede });
      reply = realised.text;
    }
    const spoken = reply || via?.reply || (via?.quiet ? '' : 'OK.');
    const result = { ok: realised?.ok === true, text: reply || '', rationale: realised?.rationale };
    if (conv.turn !== turn) return { ok: false, text: '' };
    if (via?.silent) return result;
    if (!spoken) return result; // the Selector already said its words; the idea card is enough
    line('producer', spoken, via ? `is-${via.action}` : 'is-local');
    if (via?.model) {
      log.lastElementChild.title = `${via.model.name} (${via.model.local ? 'on this machine' : 'external'}) chose “${via.action}” in ${via.model.elapsedMs} ms`;
    }
    say(spoken);
    return result;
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
    if (conv.mode !== mode) { conv.epoch += 1; expireConfirm(); }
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

  /** The recording and stem set a lane belongs to, as one comparable string. */
  function identityForLane(lane) {
    if (!Number.isInteger(lane) || lane < 0 || lane > 7) return null;
    const group = session.groups()[lane < 4 ? 'A' : 'B'];
    return group ? `${group.trackId ?? ''}:${group.stemSetId ?? ''}` : null;
  }

  /** Every lane an idea's fields touch: lane property, clip control or new clip. */
  function ideaLanes(fields) {
    const lanes = new Set();
    for (const f of fields) {
      if (f.envelope && Number.isInteger(f.trackIndex)) { lanes.add(f.trackIndex); continue; }
      const m = /^(\d+):([A-Za-z]+)$/.exec(String(f.key));
      if (m && Object.prototype.hasOwnProperty.call(TRACK_PROPS, m[2])) { lanes.add(Number(m[1])); continue; }
      const prefix = String(f.key).split(':')[0];
      const clip = f.keptClip ? clipOf(session.state, f.keptClip) : clipOf(session.state, prefix);
      if (clip) { lanes.add(clip.trackIndex); }
      // A move idea touches its destination lane as well as where the clip is now.
      if (f.value?.exists && Number.isInteger(f.value.trackIndex)) lanes.add(f.value.trackIndex);
    }
    return lanes;
  }

  /** True when a song an idea touches has been replaced since it was offered. */
  function ideaBankExpired() {
    if (!idea?.identity) return false;
    for (const [lane, was] of idea.identity) if (identityForLane(lane) !== was) return true;
    return false;
  }

  /** Set the waiting idea aside with a plain sentence; nothing is applied. */
  function dropBankExpiredIdea() {
    if (!ideaBankExpired()) return false;
    idea = null;
    conv.spec = null;
    say('The songs on the lanes changed, so I have set that idea aside. Nothing was applied.');
    return true;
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
      ? ' You can hear both takes round the handoff under Compare by ear; the lanes stay as they are. Ask “Make an HTML preview of the handoff” for an offline blind comparison.'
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

  /**
   * The Selector: the server researches the library with read-only tools and
   * returns at most bring_in / propose / transport. Every action is carried
   * out here, through the paths the musician's own buttons use. Returns true
   * when the turn is finished (answered, refused or abandoned), false when the
   * agent is unavailable and the plain converse call should run instead.
   *
   * OWNERSHIP. The turn belongs to the project that was open when Send was
   * pressed (`token`, generation only). When the answer arrives it claims the
   * banks the plan will touch, and from then on `guard.status()` is asked after
   * every await: 'retired' (a newer turn, Take over, a mode change, New or
   * Open: write nothing, say nothing), 'changed' (same project, but a claimed
   * bank was edited: say so and stop) or 'ok'. An operation's own commit
   * adopts the fresh token its step returned.
   */
  const SEARCHING = 'Searching the library…';
  const lanesOf = (group) => (group === 'A' ? [0, 1, 2, 3] : [4, 5, 6, 7]);
  const occupied = (group) => session.state.clips.some((c) => lanesOf(group).includes(c.trackIndex));
  const quote = (t) => `“${t}”`;
  const sentenceEnd = (t) => `${String(t ?? '').trim().replace(/[.\s]+$/, '')}.`;
  const CHANGED = 'The songs on the lanes changed while I was working, so I stopped there.';
  /** The banks a plan will touch, EMPTY ones it will fill included. */
  function banksOf(plan) {
    const banks = new Set(plan.reads ?? []);
    for (const a of plan.actions) {
      if (a?.type === 'bring_in' && (a.group === 'A' || a.group === 'B')) banks.add(a.group);
      if (a?.type === 'propose') { banks.add('A'); banks.add('B'); }
      // A control names clips and lanes from the session text read at Send: both banks.
      if (a?.type === 'control') { banks.add('A'); banks.add('B'); }
    }
    return [...banks];
  }
  /**
   * The banks the model READ to make its plan: a bank whose recording appears
   * in a research step's arguments (match_tracks track_id, compatibility
   * track_a / track_b ...) is a dependency even when no action writes to it.
   * Resolved against the banks as they were when the message was sent.
   */
  function banksRead(steps, project) {
    const held = Object.entries(project?.groups ?? {}).filter(([g, v]) => (g === 'A' || g === 'B') && v?.trackId).map(([g, v]) => [g, String(v.trackId)]);
    if (!held.length) return [];
    const seen = new Set();
    const walk = (value, depth = 0) => {
      if (depth > 4 || value == null) return;
      if (typeof value === 'string' || typeof value === 'number') seen.add(String(value));
      else if (Array.isArray(value)) value.forEach((v) => walk(v, depth + 1));
      else if (typeof value === 'object') Object.values(value).forEach((v) => walk(v, depth + 1));
    };
    for (const step of steps) walk(step?.args);
    return held.filter(([, id]) => seen.has(id)).map(([g]) => g);
  }
  /** True when a plan places an idea: its answer depends on both songs and the shared tempo. */
  const needsTempo = (plan) => plan.actions.some((a) => a?.type === 'propose') || ctlIdeaCommands(plan).length > 0;
  /** The registry's lists may be arrays or absent: read them the same way. */
  const ctlList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  const ctlIdeaCommands = (plan) => ctlList(plan.ctl?.idea?.commands);
  const saidList = (said) => ctlList(said).map((t) => String(t ?? '').trim()).filter(Boolean);
  /** Which recording (and stem set) each bank holds, as one comparable string. */
  const identityOf = (groups) => ['A', 'B'].map((g) => `${groups[g]?.trackId ?? ''}:${groups[g]?.stemSetId ?? ''}`).join('|');

  /** One guard for one operation. `token` is its claim (Send's, or a confirm's). */
  function captureGuard(live, token = session.claim([])) {
    const epoch = conv.epoch;
    const abort = new AbortController();
    conv.loadAbort = abort;
    const guard = {
      abort, token,
      status() {
        if (!live() || conv.cancelled || conv.epoch !== epoch || !session.current(guard.token)) return 'retired';
        return session.owns(guard.token) ? 'ok' : 'changed';
      },
      still: () => guard.status() === 'ok',
      claim(banks, opts) { guard.token = session.claim(banks, opts); },
      adopt(fresh) { guard.token = fresh; },
      done: () => { if (conv.loadAbort === abort) conv.loadAbort = null; },
    };
    return guard;
  }

  async function selectorTurn({ message, project, intentCtx, live, spec, token, compose = null }) {
    const guard = captureGuard(live, token);
    try {
      return await selectorBody({ message, project, intentCtx, spec, guard, compose });
    } finally {
      guard.done();
      // Only the operation that wrote "Searching…" may take it away.
      if (conv.statusOwner === guard && status.textContent === SEARCHING) { status.textContent = ''; conv.statusOwner = null; }
    }
  }

  async function selectorBody({ message, project, intentCtx, spec, guard, compose = null }) {
    if (guard.status() !== 'retired') say(SEARCHING, guard);
    let answer;
    const pick = chat.selection();
    const asked = { think: pick.think, ...(pick.model ? { model: pick.model } : {}) };
    const startedAt = Date.now();
    const previewRevision = session.edit.revision;
    const previewRegion = JSON.stringify(currentRegion());
    try {
      answer = await json('/api/producer/agent', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        // Send the source table and its allocation watermark on every turn.
        body: JSON.stringify({ message, project: { ...project, ...sourceTable(), ...(compose?.production ? { production: true } : {}), eclipseReady: Boolean(session.state.clips.length) }, history: chat.history.forModel(), ...asked, ...scoreField() }),
        signal: conv.turnAbort?.signal,
      });
    } catch (err) {
      conv.asking = false;
      // A turn that was overtaken never falls back to Converse, whatever the failure was.
      if (guard.status() === 'retired') return true;
      // A model the musician selected is the model they get: its failure is shown
      // in the chat (the caller's catch), never quietly answered by another route.
      if (pick.model) throw err;
      if (err.status === undefined || err.status === 503) return false; // the default model's Selector is unavailable: converse
      throw err;
    }
    conv.asking = false;
    if (guard.status() === 'retired') return true;
    conv.scoreUsed = answer?.scoreUsed ?? null;
    conv.scoreMeta = { privacy: answer?.privacy ?? null, model: typeof answer?.model === 'string' ? answer.model : (answer?.model?.name ?? '') };
    adoptSources(answer); // the server may have minted or retired handles
    // Which model answered, how it thought and how long it took: shown small under the turn.
    const answeredBy = typeof answer?.model === 'string' ? answer.model : (answer?.model?.name ?? pick.model);
    conv.turnMeta = { model: answeredBy || conv.model?.model || '', think: answer?.think ?? pick.think, seconds: answer?.seconds ?? (Date.now() - startedAt) / 1000 };
    if (answeredBy) chat.markTried(answeredBy);
    const plan = {
      actions: Array.isArray(answer?.actions) ? answer.actions : [],
      steps: Array.isArray(answer?.steps) ? answer.steps : [],
      notes: (Array.isArray(answer?.notes) ? answer.notes : []).map((n) => String(n ?? '').trim()).filter(Boolean),
      refused: (Array.isArray(answer?.refused) ? answer.refused : []).filter((r) => r && typeof r === 'object'),
      model: typeof answer?.model === 'string' ? { name: answer.model } : answer?.model,
      expandChecks: Boolean(conv.turnMeta.think && conv.turnMeta.think !== 'off'),
      automatic: compose.automatic,
      message, intentCtx,
    };
    plan.reads = banksRead(plan.steps, project);
    plan.reply = String(answer?.reply || '').trim() || (plan.actions.length ? '' : 'I looked, and have nothing to change.');
    const show = showFor(plan);
    if (!plan.actions.length && plan.refused.length && !compose?.query && guard.still()) {
      team.suggest(message, 'Studio refused the proposed action. Astra can suggest alternatives under the same limits.');
    }
    if (!plan.actions.length && compose?.query) {
      show(plan.reply, 'is-agent');
      const current = () => compose.status() === 'ok' && session.owns(compose.laneToken)
        && session.owns(compose.tempoToken) && previewRevision === session.edit.revision;
      if (current()) await youtube.search({ query: compose.query, auth: compose, token: guard.token, message }, current);
      return true;
    }
    if (plan.actions.some(action => action?.type === 'create_preview_page')) {
      const changedScope = plan.actions[0]?.source === 'selection' && previewRegion !== JSON.stringify(currentRegion());
      if (changedScope || plan.actions.length !== 1 || !guard.still() || previewRevision !== session.edit.revision) {
        show('Please ask for a fresh HTML preview on its own.', 'is-local');
      } else {
        const text = await eclipse.create(plan.actions[0].source ?? 'auto', guard.still);
        if (guard.still()) show(text, 'is-local');
      }
      return true;
    }
    if (compose?.production && plan.actions.some(a => !['compose', 'await_analysis'].includes(a?.type))) {
      show('Full track mode requires a reviewed composition. Nothing was placed.', 'is-error');
      return true;
    }
    if (conv.mode === 'you-play' && plan.actions.length > 0) {
      show(`${plan.reply} You play is on, so I have not placed or changed anything.`.trim(), 'is-agent');
      return true;
    }
    // A composition, or a wait for an analysis, is the whole answer.
    if (plan.actions.some((a) => a?.type === 'compose' || a?.type === 'await_analysis')) {
      await composeFlow(plan, { guard, auth: compose, show, message, token: guard.token });
      return true;
    }
    const imports = plan.actions.filter((a) => a?.type === 'bring_in' && (a.group === 'A' || a.group === 'B'));
    if (imports.length && typeof bringIn !== 'function') {
      show('Bringing a song in from here is not available, so I have not placed anything.', 'is-error');
      return true;
    }
    // Studio controls (mixer, transport, clips, tempo ...): the registry sorts them by tier.
    const controls = plan.actions.filter((a) => a?.type === 'control');
    if (controls.length) {
      const reg = await getRegistry();
      if (guard.status() === 'retired') return true;
      if (!reg || typeof reg.planTurn !== 'function') {
        show('The Studio controls are not available here, so I have not changed anything.', 'is-error');
        return true;
      }
      try {
        if (typeof reg.loadActions === 'function') await reg.loadActions();
        plan.ctl = await reg.planTurn(controls, { session });
        plan.reg = reg;
      } catch (err) {
        if (guard.status() === 'retired') return true;
        show(`I could not read those controls, so I have changed nothing: ${String(err?.message ?? err).replace(/[.\s]+$/, '')}.`, 'is-error');
        return true;
      }
      if (guard.status() === 'retired') return true;
      // One refused control refuses the turn whole: half of a request that
      // was meant as one move is worse than none.
      const refused = ctlList(plan.ctl.refused);
      if (refused.length) {
        show([...refused.map((r) => sentenceEnd(r.said || 'That control was refused')), 'I have not changed anything.'].join(' '), 'is-error');
        return true;
      }
    }
    // The answer was planned against the banks as they were at Send. If any
    // bank its actions touch (or a propose references) changed while the model
    // was thinking, the same ids may now name different material: do nothing.
    const touched = banksOf(plan);
    if (!session.owns(guard.token, { only: touched, tempo: needsTempo(plan) })) {
      const moved = touched.filter((g) => !session.owns(guard.token, { only: [g], tempo: false }));
      const what = moved.length ? `Song ${moved.join(' and ')}` : 'The tempo';
      show(`${what} changed while I was thinking, so I have done nothing. Ask me again.`, 'is-error');
      return true;
    }
    // From here the plan owns every bank it will touch, empty or not.
    guard.claim(touched, { tempo: needsTempo(plan) });
    // A song is never replaced on the strength of words: if any group the
    // plan would fill already holds clips, nothing runs until the musician
    // presses Replace.
    const full = [...new Set(imports.map((a) => a.group))].filter(occupied);
    if (full.length) { offerReplace(plan, imports, full, show); return true; }
    await carryOut(plan, { guard, spec });
    return true;
  }

  /** The card's words for this answer, with What I checked under them. */
  function showFor(plan) {
    return (text, kind) => {
      if (!text) return null;
      line('producer', text, kind);
      const li = log.lastElementChild;
      if (kind === 'is-agent' && plan.model?.name) li.title = `${plan.model.name} (${plan.model.local ? 'on this machine' : 'external'}) answered in ${plan.model.elapsedMs ?? '?'} ms`;
      if (plan.steps.length) {
        li.append(h('details', { class: 'daw__checked', ...(plan.expandChecks ? { open: true } : {}) }, [
          h('summary', { text: 'What I checked' }),
          h('ul', {}, plan.steps.map((st) => {
            const refused = st?.ok === false || st?.refused === true || Boolean(st?.error);
            // A refused step reads "Refused: <reason>", not "Refused: tool refused: <reason>".
            const said = String((refused && st?.error) || st?.summary || st?.error || st?.tool || '');
            return h('li', { class: refused ? 'is-refused' : '', text: refused ? `Refused: ${said}` : said });
          })),
        ]));
      }
      say(text);
      return li;
    };
  }

  const TOOL_WORDS = { bring_in: 'bring a song in', propose: 'place an idea', transport: 'change playback' };

  /**
   * Carry out the plan's actions in order, each checked before it starts and
   * after it finishes, then write the words so they match what happened. The
   * guard's token covers every bank the plan fills (empty or confirmed), so a
   * hand edit to any of them stops the run; each import returns the token
   * re-taken after its own commit. A step that throws still leaves the
   * receipts of the steps before it.
   */
  async function carryOut(plan, { guard, spec }) {
    const { abort } = guard;
    const { actions } = plan;
    const show = showFor(plan);
    const account = []; // the Studio's own sentences, in order
    let failed = false;
    let rationale = '';
    let proposed = false;
    let pendingIdea = null;
    let played = null; // null: no Play asked, else true/false
    const whys = []; // the reasons the model gave for what the Studio actually did
    const reasonOf = (action) => String(action?.why ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    for (const action of actions) {
      const before = guard.status();
      if (before === 'retired') return;
      if (before === 'changed') { failed = true; account.push(CHANGED); break; }
      try {
        if (action?.type === 'bring_in' && (action.group === 'A' || action.group === 'B')) {
          const { group } = action;
          const name = quote(action.title || 'that song');
          if (failed) { account.push(`I did not bring ${name} in as ${group}.`); continue; }
          say(`Bringing ${name} in as ${group}…`);
          const done = await bringIn(group, { trackId: action.track_id, startSec: action.start_sec ?? 0, seconds: action.seconds ?? 60 }, {
            signal: abort.signal, token: guard.token, isCurrent: () => guard.status() !== 'retired',
          });
          // Our own commit changed the bank: the claim is re-taken, not broken.
          if (done?.ok) guard.adopt(done.token ?? session.reclaim(guard.token));
          if (guard.status() === 'retired') return;
          if (done?.ok) {
            account.push(`I brought in ${name} as ${group}.`);
            if (reasonOf(action)) whys.push(`Why: ${sentenceEnd(reasonOf(action))}`);
          }
          else { failed = true; account.push(`I could not bring ${name} in as ${group}${done?.reason ? `: ${String(done.reason).replace(/[.\s]+$/, '')}` : ''}.`); }
        } else if (action?.type === 'propose' && action.intent) {
          if (failed) { account.push('I did not place an idea.'); continue; }
          const groups = session.groups();
          await analysesFor(groups, { alive: () => guard.status() !== 'retired' });
          const st = guard.status();
          if (st === 'retired') return;
          // The recordings on the lanes must be the ones this idea and its
          // lyric match were made for, read again now that the listening is done.
          if (st === 'changed' || identityOf(session.groups()) !== identityOf(groups)) {
            failed = true;
            account.push('The songs on the lanes changed while I was listening, so I have not placed the idea.');
            break;
          }
          const intent = action.intent;
          const outcome = applyIntent(structuredClone(spec ?? null), intent, {
            ...plan.intentCtx(), groups, analyses: conv.analyses, resolved: action.resolved ?? {}, strictResolved: true,
          });
          // realise re-takes the claim itself, right after its own commit.
          const result = await settle(outcome, { action: intent.action, reply: '', quiet: true, silent: true, model: plan.model }, guard);
          if (guard.status() === 'retired') return;
          if (result?.ok) {
            rationale = result.rationale ?? '';
            proposed = true;
            if (reasonOf(action)) whys.push(`Why this idea: ${sentenceEnd(reasonOf(action))}`);
            // Said from the card's real state: the idea is on the lanes only once Hear it (or a rewrite of a heard idea) wrote it.
            if (rationale && idea && idea.hearing !== 'idea') pendingIdea = { idea, index: account.length };
            account.push(rationale && idea?.hearing === 'idea' ? `The idea is on the lanes: ${rationale}.` : result.text);
          } else {
            failed = true;
            const why = result?.text || 'it was not built';
            account.push(`No idea was built: ${why.replace(/[.\s]+$/, '')}.`);
          }
        } else if (action?.type === 'transport' && (action.op === 'play' || action.op === 'stop')) {
          if (action.op === 'play') {
            if (failed || plan.refused.length) { account.push('I did not start playback.'); played = false; failed = true; continue; }
            played = Boolean(await startPlay({ token: guard.token, alive: () => guard.status() !== 'retired' }));
            if (guard.status() === 'retired') return;
            if (!played) { failed = true; account.push(guard.status() === 'changed' ? CHANGED : 'Play did not start.'); }
          } else {
            session.stop();
            played = null;
            account.push('Stopped.');
          }
        }
      } catch (err) {
        if (guard.status() === 'retired') return;
        failed = true;
        const what = TOOL_WORDS[action?.type] ?? 'carry on';
        account.push(`I could not ${what}: ${String(err?.message ?? err).replace(/[.\s]+$/, '')}.`);
        break;
      }
    }
    if (guard.status() === 'retired') return;
    // Studio controls come after any song or idea this turn placed: the idea
    // first (nothing sounds until Hear it), then the free moves, then the cards
    // that wait for the musician's own press.
    if (plan.ctl && !failed) {
      const ctl = plan.ctl;
      const ideaCommands = ctlIdeaCommands(plan);
      if (ideaCommands.length) {
        if (proposed) {
          // One idea per turn: this turn's Selector idea already holds it. The
          // control changes are refused, not merged, and the musician is told.
          account.push('I can place one idea per turn, and this turn already has one, so I have set the control changes aside. Ask for them again once you have heard it.');
        } else if (idea?.hearing === 'idea') {
          account.push('An idea is on the lanes right now. Keep it or press Hear mine, then ask again; I have not placed this one.');
        } else {
          const built = controlIdeaFields(session, ideaCommands);
          const said = saidList(ctl.idea?.said).map((t) => t.replace(/[.\s]+$/, ''));
          const applied = ctlList(ctl.idea?.applied);
          if (built.refusal) {
            failed = true;
            account.push(`No idea was built: ${built.refusal.replace(/[.\s]+$/, '')}.`);
          } else {
            conv.spec = null;
            // Only the controls whose command changes the draft are claimed.
            const text = said.filter((_, i) => applied[i] !== false).join('; ') || built.rationale;
            if (offer({ fields: built.fields, rationale: text }, 'Nothing to change.', null)) {
              idea.generation = guard.token.generation; // the project this idea was made for
              proposed = true;
              rationale = text;
              pendingIdea = { idea, index: account.length };
              account.push(`Idea: ${text}. Press Hear it to listen.`);
            } else {
              failed = true;
              account.push(`No idea was built: ${status.textContent.replace(/[.\s]+$/, '')}.`);
            }
          }
        }
      }
      // call_response: the same function as the button and the typed words. One idea per turn.
      const crItems = ctlList(ctl.callResponse);
      if (crItems.length) {
        if (proposed) account.push('I can place one idea per turn, and this turn already has one, so I did not look for an answer. Ask again once you have heard it.');
        else {
          if (crItems.length > 1) account.push('I look for one answer per turn, so I used only the first request.');
          const found = await callAndResponse({ call: crItems[0].call ?? null, answer: crItems[0].answer ?? null, next: crItems[0].next === true });
          if (guard.status() === 'retired') return;
          account.push(found.text);
          if (found.offered) { proposed = true; rationale = found.sentence ?? ''; }
        }
      }
      let free = ctlList(ctl.free);
      // A refused control anywhere in the turn stops Play: half a request is not played.
      if (plan.refused.length && free.some((item) => item.kind === 'transport' && item.op === 'play')) {
        free = free.filter((item) => !(item.kind === 'transport' && item.op === 'play'));
        account.push('I did not start playback.');
      }
      if (free.length && !failed) {
        // Play goes through the panel's own Play (exclusive-play first); the guard stops a retired turn after each await.
        const results = await plan.reg.runFree(free, { session, token: guard.token, play: startPlay, guard });
        if (guard.status() === 'retired') return;
        // The registry re-claims after its own edits; later steps use that token.
        if (results?.token) guard.adopt(results.token);
        const seen = new Set();
        for (const r of ctlList(results)) {
          if (r?.ok === false) failed = true;
          const said = r?.said ? sentenceEnd(r.said) : '';
          if (said && !seen.has(said)) { seen.add(said); account.push(said); } // a failed batch repeats its reason on every item
        }
      }
      if (!failed) {
        const items = [...free, ...ctlList(ctl.idea?.items), ...ctlList(ctl.callResponse), ...ctlList(ctl.confirm), ...ctlList(ctl.owner)];
        for (const item of items) {
          const why = String(item?.why ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
          if (why) whys.push(`Why: ${sentenceEnd(why)}`);
        }
      }
    }
    if (guard.status() === 'retired') return;
    for (const r of plan.refused) {
      failed = true;
      const what = TOOL_WORDS[r.tool] ?? `run ${String(r.tool ?? 'that step')}`;
      account.push(`I could not ${what}${r.error ? `: ${r.code ? `${r.code}: ` : ''}${String(r.error).replace(/[.\s]+$/, '')}` : ''}.`);
    }
    if (!failed) {
      // What the Studio DID is said by the Studio, from what actually happened.
      // The model's free reply is not the Producer's account of an action
      // turn: it may claim what did not happen. The reasons the model gave for
      // each action (`why`) are shown under the Studio's sentences, and its
      // final reply only when nothing was proposed or played (a bring-in alone
      // may keep a one-sentence remark).
      const outcome = [...account];
      if (plan.automatic && automatic.checked && pendingIdea && pendingIdea.idea === idea
          && idea.hearing !== 'idea' && guard.status() === 'ok' && hearToggle() && idea?.hearing === 'idea') {
        outcome[pendingIdea.index] = `Applied: ${rationale}. Hear mine restores your version.`;
      }
      const waiting = proposed && Boolean(rationale) && idea?.hearing !== 'idea';
      if (played) outcome.push(waiting ? 'Playing your arrangement; the idea is waiting behind Hear it.' : 'Playing your arrangement.');
      else if (played === null && (proposed || actions.some((a) => a?.type === 'bring_in')) && !actions.some((a) => a?.type === 'transport')) {
        outcome.push(session.isPlaying() ? 'Your arrangement is playing.' : 'Nothing is playing.');
      }
      const said = outcome.filter(Boolean).join(' ');
      const remark = actions.length && !actions.some((a) => a?.type === 'propose' || a?.type === 'transport' || a?.type === 'control') ? plan.reply : '';
      const first = said || (actions.length ? '' : plan.reply);
      const cardsDue = ctlList(plan.ctl?.confirm).length + ctlList(plan.ctl?.owner).length > 0;
      if (first) { show(first, actions.length ? 'is-local' : 'is-agent'); }
      else if (plan.ctl && !cardsDue) show('That is already how it is, so I have changed nothing.', 'is-local');
      if (whys.length) { line('producer', whys.join(' '), 'is-local'); say(whys.join(' ')); }
      if (remark && remark !== first) { if (first) { line('producer', remark, 'is-agent'); say(remark); } else show(remark, 'is-agent'); }
      if (plan.notes.length) { line('producer', plan.notes.join(' '), 'is-local'); say(plan.notes.join(' ')); }
      if (plan.ctl) offerControlCards(plan, guard);
      return;
    }
    // Something did not happen: the model's words may claim it did, so the
    // Studio's own account replaces them.
    show([...account, ...plan.notes.map(sentenceEnd)].filter(Boolean).join(' '), 'is-error');
  }

  // ------------------------------------------------------------ the replace confirm

  /**
   * The one place a song is replaced. The card says what the plan would do and
   * what is on the lanes; Replace runs the plan as a NEW turn, Keep runs
   * nothing. The offer is good only while it owns every bank the plan will
   * touch (the occupied ones it replaces AND the empty ones it fills): the
   * claim is taken now and checked at the press.
   */
  /** Every clip a bank import would displace, with its recording and whether it is the musician's. */
  function displacedBy(banks) {
    const state = session.state;
    const owned = new Set(handOwnedClips(state).map((clip) => clip.id));
    const out = [];
    for (const bank of banks) {
      const base = GROUP_BASE[bank];
      for (const clip of state.clips) {
        if (clip.trackIndex < base || clip.trackIndex >= base + 4) continue;
        const src = state.assets[clip.assetId]?.source;
        out.push({
          clipId: clip.id, bank, lane: state.tracks[clip.trackIndex].name,
          title: src?.title ?? state.assets[clip.assetId]?.name ?? 'a recording', role: src?.role ?? ROLES[clip.trackIndex - base],
          hand: owned.has(clip.id),
        });
      }
    }
    return out;
  }

  function offerReplace(plan, imports, full, show) {
    expireConfirm();
    const held = session.groups();
    // ABRACADABRA-0: a bank that holds more than one recording is replaced only
    // after the musician has seen every clip it would displace.
    const mixedBanks = full.filter((g) => held[g]?.mixed);
    const displaced = mixedBanks.length ? displacedBy(full) : [];
    if (mixedBanks.length) {
      const hand = displaced.filter((d) => d.hand);
      if (hand.length) {
        show(`REPLACE_HAND_OWNED: replacing song ${mixedBanks.join(' and ')} would remove ${hand.map((d) => `${d.lane} (${d.title}, ${d.role})`).join(', ')}, which you placed, edited or kept. `
          + 'I have changed nothing and I am not offering a Replace. Edit the bank directly (move or delete those clips yourself), then ask again.', 'is-error');
        return;
      }
    }
    const wasOn = (g) => quote(held[g]?.title || 'your clips');
    const incoming = (g) => quote(imports.find((a) => a.group === g)?.title || 'that song');
    const verbs = plan.actions.map((a) => {
      if (a?.type === 'bring_in' && (a.group === 'A' || a.group === 'B')) return `bring in ${quote(a.title || 'that song')} as ${a.group}`;
      if (a?.type === 'propose') return 'place an idea';
      if (a?.type === 'transport') return a.op === 'play' ? 'start playback' : 'stop playback';
      return null;
    }).filter(Boolean);
    const holds = full.map((g) => `song ${g} already holds ${wasOn(g)}`).join(' and ');
    const sentence = `I would ${verbs.join(', then ')}, but ${holds}, so I have changed nothing yet.`;
    const replaceLabel = `Replace ${full.map((g) => `${g} (${wasOn(g)}) with ${incoming(g)}`).join(' and ')}`;
    const mixed = mixedBanks.length > 0;
    // A mixed bank: "Keep current bank" is the default (first, focused, and
    // what Escape does); Replace is the second button.
    const keepLabel = mixed ? 'Keep current bank' : `Keep ${full.join(' and ')}`;
    const li = show(mixed
      ? `${sentence} Replacing ${full.length > 1 ? 'those banks' : `song ${full[0]}`} would displace: ${displaced.map((d) => `${d.lane} (${d.title}, ${d.role})`).join('; ')}.`
      : sentence, 'is-local is-confirm');
    const replaceBtn = h('button', { type: 'button', class: mixed ? 'button' : 'button button--primary', text: replaceLabel, 'aria-label': replaceLabel });
    const keepBtn = h('button', { type: 'button', class: mixed ? 'button button--primary' : 'button', text: keepLabel, 'aria-label': keepLabel });
    const note = h('span', { class: 'daw__confirm-note', role: 'status' });
    const list = mixed
      ? h('ul', { class: 'daw__confirm-list', 'aria-label': 'Clips that Replace would displace' }, displaced.map((d) => h('li', {
        dataset: { clip: d.clipId, recording: d.title }, text: `${d.lane}: ${d.title} (${d.role})`,
      })))
      : null;
    const buttons = mixed ? [keepBtn, replaceBtn, note] : [replaceBtn, keepBtn, note];
    const group = h('div', { class: 'daw__confirm', role: 'group', 'aria-label': `Replace or keep song ${full.join(' and ')}` }, buttons);
    if (list) li?.append(list);
    li?.append(group);
    const c = {
      open: true, plan, full, group, replaceBtn, keepBtn, note, epoch: conv.epoch, mixed, displaced,
      token: session.claim(banksOf(plan), { tempo: needsTempo(plan) }),
    };
    conv.confirm = c;
    replaceBtn.addEventListener('click', () => { void pressReplace(c); });
    keepBtn.addEventListener('click', () => pressKeep(c));
    if (mixed) {
      // Escape is Keep: nothing is replaced unless Replace is pressed.
      group.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); pressKeep(c); } });
      keepBtn.focus?.();
    }
  }

  /** True while the project, the banks and the turn are what the offer was made for. */
  function confirmStands(c) {
    return c.open && conv.epoch === c.epoch && session.owns(c.token);
  }

  function closeConfirm(c, chose = null) {
    if (!c.open) return;
    c.open = false;
    c.replaceBtn.disabled = true;
    c.keepBtn.disabled = true;
    // A press is the musician's answer, not an expiry: say which one they chose.
    c.note.textContent = chose === 'replace' ? 'You chose Replace.' : chose === 'keep' ? 'You chose Keep.'
      : c.mixed ? 'CONFIRM_EXPIRED: the bank changed while this was open, so nothing was replaced.' : 'This request has expired';
    if (!chose && c.mixed) say('CONFIRM_EXPIRED: the bank changed while the Replace question was open, so nothing was replaced.');
    if (conv.confirm === c) conv.confirm = null;
  }
  function expireConfirm() {
    if (conv.confirm) closeConfirm(conv.confirm);
    for (const c of [...conv.cards]) closeCard(c);
  }

  // ------------------------------------------------------------ control cards

  const CARD_WORDS = {
    clip_delete: { yes: 'Delete clip', no: 'Keep it' },
    new_project: { yes: 'Start a new arrangement', no: 'Keep this one' },
    open_arrangement: { yes: 'Open that arrangement', no: 'Stay here' },
    save: { yes: 'Save over it', no: 'Do not save' },
  };
  /** "Delete clip X." becomes the question the card asks. */
  const questionOf = (said) => `${String(said ?? 'Go ahead').trim().replace(/[.?!\s]+$/, '')}?`;

  function cardStands(c) { return c.open && conv.epoch === c.epoch && session.owns(c.token); }

  function closeCard(c, chose = null) {
    if (!c.open) return;
    c.open = false;
    c.yesBtn.disabled = true;
    c.noBtn.disabled = true;
    c.note.textContent = chose === 'yes' ? `You chose ${c.yesBtn.textContent}.` : chose === 'no' ? `You chose ${c.noBtn.textContent}.` : 'This request has expired';
    conv.cards.delete(c);
  }

  /**
   * A control that needs the musician's yes: one question, two buttons named
   * for what pressing each does. Nothing runs until Yes is pressed, and then
   * only if the project, both banks and the tempo are still what the question
   * was asked about.
   */
  function offerConfirmCard(reg, item) {
    const words = CARD_WORDS[item.name] ?? {};
    const question = questionOf(item.ask || item.said);
    const li = line('producer', question, 'is-local is-confirm');
    const yesBtn = h('button', { type: 'button', class: 'button button--primary', text: words.yes ?? 'Do it' });
    const noBtn = h('button', { type: 'button', class: 'button', text: words.no ?? 'Not now' });
    const note = h('span', { class: 'daw__confirm-note', role: 'status' });
    const group = h('div', { class: 'daw__confirm', role: 'group', 'aria-label': question }, [yesBtn, noBtn, note]);
    li.append(group);
    const c = { open: true, group, yesBtn, noBtn, note, epoch: conv.epoch, token: session.claim(['A', 'B'], { tempo: true }) };
    conv.cards.add(c);
    say(question);
    noBtn.addEventListener('click', () => {
      if (!c.open) return;
      closeCard(c, 'no');
      const text = 'I have changed nothing.';
      line('producer', text, 'is-local');
      say(text);
    });
    yesBtn.addEventListener('click', async () => {
      if (!c.open) return;
      if (!cardStands(c) || conv.busy) { closeCard(c); return; }
      closeCard(c, 'yes');
      // The turn and project epoch the press was made in. A later Send, New or
      // Open retires this confirmation: it is re-asked after the destination
      // lookup and immediately before Save's PUT.
      const pressTurn = conv.turn;
      const pressEpoch = conv.epoch;
      const alive = () => conv.turn === pressTurn && conv.epoch === pressEpoch && session.owns(c.token);
      let result;
      try { result = await reg.runConfirmed(item, { session, token: c.token, alive }); } catch (err) { result = { ok: false, said: `I could not do that: ${String(err?.message ?? err)}` }; }
      const text = sentenceEnd(result?.said || (result?.ok ? 'Done' : 'That did not happen'));
      line('producer', text, result?.ok === false ? 'is-error' : 'is-local');
      say(text);
      sync();
    });
  }

  /** A press that stays the musician's: the card is ready, and only their click runs it. */
  function offerOwnerCard(reg, item) {
    let ready = null;
    try { ready = reg.ownerButton(item, { panel }); } catch { ready = null; }
    const said = sentenceEnd(item.said || 'That is yours to press');
    if (!ready || typeof ready.run !== 'function') {
      line('producer', `${said} It is not available from here.`, 'is-local');
      return;
    }
    const li = line('producer', `${said} I have got it ready; the button is yours to press.`, 'is-local is-owner');
    const go = h('button', { type: 'button', class: 'button button--primary', text: String(ready.label || 'Go') });
    const note = h('span', { class: 'daw__confirm-note', role: 'status' });
    li.append(h('div', { class: 'daw__confirm', role: 'group', 'aria-label': String(ready.label || 'Your button') }, [go, note]));
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const out = await ready.run();
        note.textContent = typeof out === 'string' ? out : out?.said ?? '';
        if (out && out.ok === false) note.dataset.state = 'error';
      } catch (err) { note.textContent = `That did not work: ${String(err?.message ?? err)}`; }
      go.disabled = false;
    });
  }

  function offerControlCards(plan) {
    for (const item of ctlList(plan.ctl?.confirm)) offerConfirmCard(plan.reg, item);
    for (const item of ctlList(plan.ctl?.owner)) offerOwnerCard(plan.reg, item);
  }

  function pressKeep(c) {
    if (!c.open) return;
    if (!confirmStands(c)) { closeConfirm(c); return; }
    closeConfirm(c, 'keep');
    const where = c.full.length > 1 ? `Songs ${c.full.join(' and ')} stay` : `Song ${c.full[0]} stays`;
    const text = `Nothing was replaced. ${where} as ${c.full.length > 1 ? 'they are' : 'it is'}, and I placed nothing.`;
    line('producer', text, 'is-local');
    say(text);
    sync();
  }

  async function pressReplace(c) {
    if (!c.open) return;
    // Ownership is checked at the press, and the same token runs the plan.
    if (!confirmStands(c) || conv.busy) { closeConfirm(c); return; }
    if (c.mixed && displacedBy(c.full).some((d) => d.hand)) {
      closeConfirm(c, 'keep');
      const text = 'REPLACE_HAND_OWNED: that bank now holds clips you placed, edited or kept, so I have not replaced it. Edit the bank directly.';
      line('producer', text, 'is-error');
      say(text);
      return;
    }
    closeConfirm(c, 'replace');
    // A new turn with guards captured now: its own turn number and epoch, the offer's claim.
    conv.cancelled = false;
    const myTurn = ++conv.turn;
    const live = () => conv.turn === myTurn;
    const guard = captureGuard(live, c.token);
    conv.busy = true;
    sync();
    noteHumanMoves();
    try {
      await carryOut(c.plan, { guard, spec: conv.spec ? structuredClone(conv.spec) : null });
    } catch (err) {
      if (guard.status() !== 'retired') { line('producer', `Something went wrong: ${err.message}`, 'is-error'); say(`Something went wrong: ${err.message}`); }
    } finally {
      guard.done();
      if (live()) { conv.busy = false; sync(); }
    }
  }

  // ============================================================ ABRACADABRA-0
  //
  // Three independently sourced passages in ONE composition. See
  // docs/abracadabra-0-contract.md. Nothing here adds an engine, a transport,
  // an AudioContext or a ProjectState field: the composition is ordinary
  // loadStemToTrack commands in one batch, through the same Hear it / Keep path.

  const COMPOSE_NOTHING = 'I have placed nothing.';
  const SOURCE_ROLES = ['vocals', 'drums', 'bass', 'other'];

  // ---- the handle table (contract section 1)

  /**
   * conv.sources: the `source-handle/v1` records for this conversation. Seeded
   * from the banked recordings, kept across turns, replaced by the server's
   * `sources` when it sends them, and rebuilt when the conversation restarts
   * (New, Open). Handles never enter ProjectState, a saved arrangement or history.
   */
  function sourceTable() {
    followArrangement();
    const state = session.state;
    const table = (conv.sources ??= []);
    const keyOf = (trackId, stemSetId) => `${trackId}|${stemSetId ?? ''}`;

    const bankOf = new Map();
    for (const [bank, base] of Object.entries(GROUP_BASE)) {
      const found = new Map();
      for (const clip of state.clips) {
        if (clip.trackIndex < base || clip.trackIndex >= base + 4) continue;
        const asset = state.assets[clip.assetId];
        const src = asset?.source;
        if (!src?.trackId) continue;
        const key = keyOf(src.trackId, src.stemSetId);
        if (!found.has(key)) found.set(key, { src, asset, roles: new Set() });
        found.get(key).roles.add(src.role);
      }
      for (const [key, got] of found) {
        if (!bankOf.has(key)) bankOf.set(key, bank);
        if (table.some((r) => keyOf(r.trackId, r.stemSetId) === key)) continue;
        if (conv.sourceHandleHighWater >= Number.MAX_SAFE_INTEGER) continue;
        const { src, asset } = got;
        const bpm = Number.isFinite(asset.nativeBpm) && asset.nativeBpm > 0 ? asset.nativeBpm : null;
        table.push({
          handle: `S${++conv.sourceHandleHighWater}`,
          trackId: src.trackId,
          stemSetId: src.stemSetId ?? null,
          title: src.title ?? asset.name ?? 'a recording',
          bpm,
          bpmSource: bpm === null ? null : (asset.nativeBpmSource === 'owner' ? 'entered' : 'measured'),
          key: conv.analyses[src.trackId]?.key ?? conv.analyses[bank]?.key ?? null,
          roles: Object.fromEntries(SOURCE_ROLES.map((role) => [role, got.roles.has(role)])),
          // The Studio only separates with Demucs, or takes the owner's own stems.
          method: src.method === 'imported' ? 'imported' : 'demucs',
          bank,
        });
      }
    }
    for (const r of table) r.bank = bankOf.get(keyOf(r.trackId, r.stemSetId)) ?? null;
    return { sources: structuredClone(table), sourceHandleHighWater: conv.sourceHandleHighWater };
  }

  /** Replace the active table, but never rewind the conversation's allocation. */
  function adoptSources(answer) {
    const { sources: list, sourceHandleHighWater: watermark } = answer ?? {};
    if (!Array.isArray(list)) return;
    const ok = list.every((r) => r && typeof r.handle === 'string' && /^S[1-9][0-9]*$/.test(r.handle)
      && Number.isSafeInteger(Number(r.handle.slice(1))) && typeof r.trackId === 'string'
      && (r.stemSetId === null || typeof r.stemSetId === 'string') && typeof r.title === 'string');
    if (!ok) return;
    if (Number.isSafeInteger(watermark) && watermark >= 0) {
      conv.sourceHandleHighWater = Math.max(conv.sourceHandleHighWater, watermark);
    }
    for (const row of list) {
      conv.sourceHandleHighWater = Math.max(conv.sourceHandleHighWater, Number(row.handle.slice(1)));
    }
    conv.sources = structuredClone(list);
  }

  // ---- the compose authority (contract section 5)

  /**
   * ONE value captured at Send and re-checked after every await and right
   * before the stage commit, propose and the Hear-it batch. Built from the
   * existing pieces: captureAuthority (turn, epoch, mode, project), projectMoved,
   * the session's claim / owns for the lanes and the tempo. The old guards are
   * not touched.
   */
  function captureCompose(abort) {
    const base = captureAuthority();
    const auth = {
      turn: base.turn,
      epoch: base.epoch,
      transitions: base.projectGeneration,
      engine: base.engine,
      query: conv.mode === 'jam' ? youtube.query() : '',
      production: production.checked && conv.mode === 'jam',
      automatic: automatic.checked,
      laneToken: session.claim([], { lanes: 'all' }), // every lane, now: the model chooses its lanes later
      tempoToken: session.claim([], { tempo: true }),
      signal: abort.signal,
      abort,
      targets: null, // the lanes a composition writes, known when the answer arrives
      fit: false,
      analysed: new Set(),
      /** The project, epoch and (while the turn runs) the turn are still the ones captured at Send. */
      alive({ turnMatters = true } = {}) {
        if (conv.epoch !== auth.epoch || conv.mode !== base.mode || conv.cancelled || projectMoved(auth.engine, auth.transitions)) return false;
        return !turnMatters || (conv.turn === auth.turn && !auth.signal.aborted);
      },
      lanesOwned: (lanes = auth.targets) => !lanes || session.owns(auth.laneToken, { onlyLanes: lanes }),
      tempoOwned: () => !auth.fit || session.owns(auth.tempoToken, { tempo: true }),
      /** 'retired' (Stop, a newer turn, Open, New), 'changed' (a lane or the tempo moved) or 'ok'. */
      status(options) {
        if (!auth.alive(options) || !session.current(auth.laneToken)) return 'retired';
        return auth.lanesOwned() && auth.tempoOwned() ? 'ok' : 'changed';
      },
      /** Which hand edit made the status 'changed', in words. */
      why() {
        const lane = (auth.targets ?? []).find((i) => !session.owns(auth.laneToken, { onlyLanes: [i] }));
        if (lane !== undefined) return `${session.state.tracks[lane]?.name ?? `Lane ${lane + 1}`} changed after you sent that`;
        return 'The project tempo changed after you sent that, and a fit depends on it';
      },
    };
    return auth;
  }

  // ---- which clips are the musician's

  /**
   * The clips nothing of the Producer's may move, trim, delete or replace: a
   * kept idea, a bed clip changed by hand since it first appeared, and
   * anything placed by hand (a Library stem, a paste or a split). An `idea-*`
   * clip is the Producer's own only if it was neither kept nor edited by hand.
   */
  function handOwnedClips(state = session.state) {
    seeBeds();
    noteHumanMoves();
    const kept = conv.musicianClips ?? new Set();
    return state.clips.filter((clip) => {
      const id = String(clip.id);
      if (id.startsWith('idea-')) return kept.has(id) || conv.handIdeaClips.has(id);
      const src = state.assets[clip.assetId]?.source;
      // An import bed carries the bank it came in as. Anything else was placed by hand.
      if (!src || src.origin === 'library-stem' || (src.group !== 'A' && src.group !== 'B')) return true;
      if (conv.handBeds?.has(id)) return true;
      return conv.bedFirst?.get(id) !== JSON.stringify(clip);
    });
  }

  // ---- the compose turn (contract sections 4, 6, 8)

  const roleWord = (role) => String(role).toLowerCase();
  const partWords = (part) => `the ${roleWord(part.role)} from “${part.title}” (${part.section.name})`;

  /** A reply the Studio writes itself, from what validated. Every refusal says what was not placed. */
  function composeRefusal(show, code, text) {
    show(`${code ? `${code}: ` : ''}${sentenceEnd(text)} ${COMPOSE_NOTHING}`, 'is-error');
  }

  /**
   * `await_analysis` and `compose` end the model's turn. A composition is
   * staged, dry-run, measured and offered; nothing is published or charged
   * until Hear it.
   */
  async function composeFlow(plan, { guard, auth, show, message, token }) {
    const asked = plan.actions.filter((a) => a?.type === 'compose' || a?.type === 'await_analysis');
    if (plan.actions.length !== 1 || asked.length !== 1) {
      composeRefusal(show, 'COMPOSE_INVALID', 'a composition or a wait for an analysis must be the whole answer, not one step among others');
      return;
    }
    if (!auth) {
      composeRefusal(show, null, 'compositions are not available here');
      return;
    }
    const action = asked[0];
    if (action.type === 'await_analysis') { startWait(action, { auth, show, message, token }); return; }
    await composeTurn(plan, action, { guard, auth, show });
  }

  async function composeTurn(plan, action, { guard, auth, show }) {
    if (Boolean(action.song) !== Boolean(auth.production)) {
      composeRefusal(show, 'COMPOSE_INVALID', 'the response does not match the selected production mode');
      return;
    }
    const checked = validateComposeAction(action);
    if (!checked.ok) { composeRefusal(show, checked.code, checked.part ? `${checked.error} (part ${checked.part})` : checked.error); return; }
    if (plan.refused.length) { composeRefusal(show, 'COMPOSE_INVALID', 'part of the request was refused, and a composition is placed whole or not at all'); return; }
    const { parts } = checked;
    if (action.song && session.state.clips.length + parts.length > EXPORT_CLIP_LIMIT) {
      composeRefusal(show, 'TOO_MANY_PARTS', 'the full arrangement would exceed the 32-clip export limit');
      return;
    }
    auth.targets = action.song ? session.state.tracks.map(t => t.trackIndex) : parts.map(p => composeLaneIndex(p.lane));
    auth.fit = action.song || parts.some((p) => p.speed === 'fit');
    if (conv.mode === 'you-play') { show('You play is on, so I have not placed anything.', 'is-local'); return; }
    if ((session.pendingTransitions ?? 0) > 0) { show('An arrangement is opening, so I have placed nothing.', 'is-local'); return; }
    if (idea?.hearing === 'idea') {
      show('An idea is on the lanes right now. Keep it or press Hear mine, then ask again; I have not placed this one.', 'is-local');
      return;
    }
    const stage = new Map(); // decoded passages, held HERE until Hear it
    const stageAbort = new AbortController();
    if (auth.signal.aborted) stageAbort.abort();
    else auth.signal.addEventListener('abort', () => stageAbort.abort(), { once: true });
    conv.loadAbort = stageAbort;
    const release = () => { if (conv.loadAbort === stageAbort) conv.loadAbort = null; };
    // Checked after every await. 'changed' is said; 'retired' was already said (Stop, Cancel) or is nothing to say.
    const stop = () => {
      const st = auth.status();
      if (st === 'ok') return false;
      stage.clear(); // dropped, uncharged
      release();
      if (st === 'changed') composeRefusal(show, 'AUTHORITY_LOST', auth.why());
      return true;
    };
    try {
      // 1. The listening of each recording (cached by the server; never computed here).
      for (const part of parts) {
        if (conv.analyses[part.trackId]?.stemSetId === part.stemSetId && conv.analyses[part.trackId]?.trackId === part.trackId) continue;
        let doc = null;
        try {
          doc = await json(`/api/tracks/${encodeURIComponent(part.trackId)}/listening`, { signal: stageAbort.signal });
        } catch (err) {
          if (stop()) return;
          if (err.status !== 404) { stage.clear(); composeRefusal(show, 'ANALYSIS_FAILED', `I could not read the listening for “${part.title}”: ${err.message}`); return; }
        }
        if (stop()) return;
        if (!doc) { stage.clear(); composeRefusal(show, 'ANALYSIS_MISSING', `“${part.title}” has not been analysed`); return; }
        if (doc.stemSetId && doc.stemSetId !== part.stemSetId) {
          stage.clear();
          composeRefusal(show, 'ANALYSIS_MISMATCH', `the listening for “${part.title}” belongs to a different stem set`);
          return;
        }
        conv.analyses[part.trackId] = doc;
      }
      if (stop()) return;
      // 2. The parts as a spec: the lane clips that are the musician's stay where they are.
      const state0 = session.state;
      const bpb = state0.transport.timeSignature[0];
      const hand = (action.song ? state0.clips : handOwnedClips(state0)).map((clip) => clip.id);
      const clipIds = composeClipIds(state0, parts.length);
      const spec = composeSpec(parts, { bpb, clipIds, hand });
      const urls = [];
      for (const [i, m] of spec.parts.entries()) {
        const src = passageSource(conv.analyses[parts[i].trackId], m.source, m.stem, m.passage, { lengthBars: m.lengthBars, exact: true });
        if (src.refusal) { stage.clear(); composeRefusal(show, null, `${src.refusal} (${partWords(parts[i])})`); return; }
        urls.push(src.url);
      }
      // 3. Stage every section decode. The budget is checked on the SUM, against
      //    what is already committed; any failure drops the stage and names the part.
      for (const [i, url] of urls.entries()) {
        say(`Fetching ${partWords(parts[i])}…`);
        let record;
        try {
          record = await session.loadSource(url, { signal: stageAbort.signal, token: auth.laneToken, alive: () => auth.status() === 'ok', stage });
        } catch (err) {
          if (stop() || auth.status() !== 'ok') return;
          stage.clear();
          release();
          if (err?.name === 'AbortError') return;
          composeRefusal(show, err?.code === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : null, `I could not load ${partWords(parts[i])}: ${String(err?.message ?? err).replace(/[.\s]+$/, '')}`);
          return;
        }
        if (record?.retired || stop()) { stage.clear(); release(); return; }
      }
      release();
      const records = Object.create(session.buffers);
      for (const [url, record] of stage) records[url] = record;
      const build = () => {
        const state = session.state;
        const change = action.bpm !== undefined && action.bpm !== state.transport.masterBpm;
        const projected = change ? { ...state, transport: { ...state.transport, masterBpm: action.bpm } } : state;
        const draft = buildIdea(projected, spec, { analyses: conv.analyses, groups: {}, records });
        if (change && draft.fields?.length) draft.fields.unshift(tempoField(action.bpm));
        return draft;
      };
      let built = build();
      if (built.refusal || built.needsSource || !built.fields.length) {
        stage.clear();
        composeRefusal(show, null, built.refusal ?? 'a passage did not load');
        return;
      }
      const batch = buildCommands(session.edit, built.fields, (f) => f.value);
      if (!batch.ok) { stage.clear(); composeRefusal(show, null, refusalText(batch.error)); return; }
      // 4. The dry run of the WHOLE composition. A refusal drops the stage, charged nothing.
      if (stop()) return;
      const dry = batch.commands.length ? session.edit.propose({ name: 'batch', args: { commands: batch.commands } }) : { status: 'pending' };
      if (dry.status !== 'pending') {
        stage.clear();
        composeRefusal(show, null, refusalText(dry.errors?.[0] ?? dry.error));
        return;
      }
      // 5. Measurement of the scratch project (never the live one; nothing written).
      const measurementRevision = session.edit.revision;
      let measured = null;
      let measureNote = '';
      try {
        const scratch = new EditEngine({ project: session.edit.snapshot() });
        scratch.run({ name: 'batch', args: { commands: batch.commands } });
        say('Measuring the proposed mix before preview…');
        measured = await measureComposition(scratch.snapshot(), built.composed, stage, action.song);
        if (stop()) return;
        if (action.song) {
          measureNote = ' I measured the opening only.';
          if (measured.peakDbfs >= -1) {
            // Compare the same opening at a lower clip gain, leaving every existing clip alone.
            for (const m of spec.parts) m.gainDb = Math.max(-24, m.gainDb - 3);
            const lower = build();
            if (lower.fields.length && !lower.refusal) {
              const trial = new EditEngine({ project: session.edit.snapshot() });
              const commands = buildCommands(trial, lower.fields, f => f.value);
              if (commands.ok && !trial.run({ name: 'batch', args: { commands: commands.commands } }).noop) {
                say('Checking a quieter version of the opening…');
                const second = await measureComposition(trial.snapshot(), lower.composed, stage, true);
                if (stop()) return;
                const problems = m => m.findings.filter(f => f.kind === 'problem');
                const original = problems(measured);
                if (second.peakDbfs < measured.peakDbfs && second.peakDbfs >= -12
                    && problems(second).every(f => original.some(o => o.code === f.code))) {
                  measureNote += ` Reducing the new clips by up to 3 dB lowered the peak from ${measured.peakDbfs} to ${second.peakDbfs} dBFS.`;
                  built = lower;
                  measured = second;
                } else measureNote += ' I checked a quieter version and kept the first draft.';
              }
            }
          }
        }
      } catch (err) {
        if (measured) measureNote += ' The quieter comparison failed. I kept the first draft.';
        else measureNote = ` I could not render it to measure it (${String(err?.message ?? err).replace(/[.\s]+$/, '')}), so I did not measure the audio. Hear it still works.`;
      }
      if (stop()) return;
      if (action.song && measurementRevision !== session.edit.revision) {
        stage.clear();
        composeRefusal(show, 'AUTHORITY_LOST', 'the arrangement changed during measurement');
        return;
      }
      // 6. Offer it: ONE idea, Hear it / Hear mine / Keep / Reject / Undo as always.
      const before = idea;
      conv.spec = null;
      if (!offer({ fields: built.fields, rationale: built.rationale }, 'Nothing to change.', null)) {
        stage.clear();
        show(`${status.textContent || 'The composition did not validate.'} ${COMPOSE_NOTHING}`.trim(), 'is-error');
        return;
      }
      if (before?.compose && before !== idea) before.compose.stage.clear();
      idea.identity = null; // the lanes may hold several recordings now; the compose authority owns this idea
      idea.generation = session.generation;
      idea.compose = { stage, auth, parts, composed: built.composed, committed: false, published: [] };
      const applyNow = (!action.song || production.checked) && auth.automatic && automatic.checked && !plan.refused.length && auth.status() === 'ok';
      if (applyNow && !hearToggle()) return;
      composeCard(show, built, parts, measured, measureNote, applyNow);
    } finally {
      release();
    }
  }

  /** The reply and the card: what validated, then what was measured. Never what it sounds like. */
  function composeCard(show, built, parts, measured, measureNote, applied) {
    const rounding = Math.max(...built.composed.map((c) => c.roundingSec));
    const halfSample = Math.min(...built.composed.map((c) => 0.5 / c.sampleRate));
    const fit = built.composed.filter((c) => c.speed === 'fit');
    const song = parts[0].lengthBars != null;
    const endBar = Math.max(...parts.map(p => p.bar + (p.lengthBars ?? 1) - 1));
    const head = song ? `Reviewed arrangement through bar ${endBar} with ${parts.length} new clips at ${built.composed[0].projectBpm} BPM.` : `A composition of ${built.composed.length} part${built.composed.length === 1 ? '' : 's'} is ready: ${built.rationale}.`;
    const timing = ` Each passage starts on a whole sample of its own stem; against the analysis time the largest rounding is ${(rounding * 1e6).toFixed(1)} µs (at most ${(halfSample * 1e6).toFixed(1)} µs for the stem's rate).`;
    const fitted = fit.length ? ` ${fit.length === 1 ? 'The fit is' : 'The fits are'} a tempo fit of the whole clip only, using ${fit.every((c) => c.bpmSource === 'entered') ? 'an entered' : fit.some((c) => c.bpmSource === 'entered') ? 'measured and entered' : 'a measured'} tempo; it is not beat matched.` : '';
    const kept = built.composed.some((c) => c.moved) ? ' A part that would have played over a clip of yours comes in after it instead; your clip is untouched.' : '';
    const m = measured;
    const measureLine = m
      ? ` I rendered ${fmtPos(m.window.startBeat, session.state.transport.timeSignature[0])} to ${fmtPos(m.window.endBeat, session.state.transport.timeSignature[0])} (${m.window.seconds} s) through the export engine and measured the signal. That is measurement, not listening: ${describeMeasures(m)}.`
        + `${m.findings.filter((f) => f.kind === 'problem').length ? ` Still measured: ${m.findings.filter((f) => f.kind === 'problem').map((f) => f.text).join('; ')}.` : ''}`
      : '';
    const result = applied ? 'Applied automatically. Hear mine restores your version.' : 'Nothing is placed until you press Hear it.';
    const li = show(`${head}${timing}${fitted}${kept}${measureLine}${measureNote} ${result}`, 'is-agent is-compose');
    if (li) {
      li.append(h('div', { class: 'daw__compose', role: 'group', 'aria-label': 'The composition' }, [
        h('ul', { class: 'daw__compose-parts' }, built.composed.map((c, i) => h('li', {
          dataset: { role: c.role, lane: String(c.trackIndex) },
          text: `${c.title} · ${c.role} · ${c.passage} · ${session.state.tracks[c.trackIndex].name}, ${fmtPos(c.startBeat, session.state.transport.timeSignature[0])} ${song ? 'for ' + parts[i].lengthBars + ' bars at ' + c.gainDb + ' dB · ' : '· '}${c.speed === 'fit' ? `fit, ratio ${Math.round(c.rate * 1000) / 1000} (${c.bpmSource === 'entered' ? 'entered' : 'measured'} tempo), not beat matched` : 'its own speed'}`,
        }))),
        measured ? h('p', { class: 'daw__compose-measure', text: `Measured: ${describeMeasures(measured)}. That is measurement, not listening.` }) : null,
      ].filter(Boolean)));
    }
  }

  /** Render the scratch project around the entrances and measure it (First Hearing's tools). */
  async function measureComposition(scratchState, composed, stage, opening = false) {
    if (typeof session.renderExcerpt !== 'function') throw new Error('rendering is not available here');
    const bpb = scratchState.transport.timeSignature[0];
    const all = { drums: [laneIndex('A', 'drums'), laneIndex('B', 'drums')], vocalsA: [laneIndex('A', 'vocals')], vocalsB: [laneIndex('B', 'vocals')] };
    const anySolo = scratchState.tracks.some((t) => t.solo);
    const audible = (t) => (anySolo ? scratchState.tracks[t].solo : !scratchState.tracks[t].mute);
    const busOf = (c) => (c.role === 'drums' ? 'drums' : c.role === 'vocals' ? (c.trackIndex < 4 ? 'vocalsA' : 'vocalsB') : null);
    // Overlap measures the candidate mix, not just stems added by this idea.
    const used = new Set(['vocalsA', 'vocalsB', ...composed.map(busOf).filter(Boolean)]);
    const buses = {};
    for (const name of used) {
      const lanes = all[name].filter(audible);
      if (lanes.length && scratchState.clips.some((clip) => lanes.includes(clip.trackIndex))) buses[name] = lanes;
    }
    const entrances = [];
    for (const c of composed) {
      const bus = busOf(c);
      const clip = scratchState.clips.find((x) => x.id === c.clipId);
      if (!bus || !buses[bus] || !clip) continue;
      const alone = !scratchState.clips.some((other) => other.id !== clip.id && all[bus].includes(other.trackIndex)
        && other.timelineStartBeat < clip.timelineStartBeat + 2 && other.timelineStartBeat + other.durationBeats > clip.timelineStartBeat - 1);
      entrances.push({ bus, beat: clip.timelineStartBeat, label: `the ${c.title} ${c.role}`, alone });
    }
    const starts = composed.map((c) => scratchState.clips.find((x) => x.id === c.clipId)).filter(Boolean).map((clip) => clip.timelineStartBeat);
    if (!starts.length) throw new Error('the composition did not place a clip');
    const lastEnd = Math.max(...scratchState.clips.map((clip) => clip.timelineStartBeat + clip.durationBeats));
    const startBeat = opening ? 0 : Math.max(0, Math.min(...starts) - bpb);
    const endBeat = opening ? Math.min(lastEnd, 16 * bpb, 39 * scratchState.transport.masterBpm / 60)
      : Math.min(lastEnd, Math.max(...starts) + 2 * bpb);
    if (opening && Math.min(...starts) >= endBeat) throw new Error('the first new clip is outside the opening window');
    const window = { startBeat, endBeat };
    const jobs = [['mix', null], ...Object.entries(buses)];
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Keep the export's frame-zero history for fades, automation and DSP. If
    // that prefix exceeds the budget, report no measurement, not a truncated one.
    const settled = await Promise.allSettled(jobs.map(([, tracks]) => session.renderExcerpt(scratchState, {
      endBeat, tracks, staged: stage, maxRenderSeconds: 40,
    })));
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    const rendered = settled.map((r) => r.value);
    const mix = rendered[0];
    const pcm = Object.fromEntries(jobs.slice(1).map(([name], i) => [name, rendered[i + 1]]));
    const result = measureExcerpt({
      mix, buses: pcm, sampleRate: mix.sampleRate, bpm: scratchState.transport.masterBpm, beatsPerBar: bpb, window,
      marks: { handoffBeat: null, entrances: entrances.filter(e => e.beat < endBeat), breaks: [], scoreDrums: false },
    });
    return { ...result, renderMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0), renders: jobs.length };
  }

  /** The musician's Hear it on a composition: re-check, then publish and write in ONE tick. */
  function commitComposition() {
    const c = idea.compose;
    const lost = c.auth.status({ turnMatters: false });
    if (lost !== 'ok') {
      abandonComposition(lost === 'changed' ? `AUTHORITY_LOST: ${sentenceEnd(c.auth.why())}. ${COMPOSE_NOTHING}` : `AUTHORITY_LOST: the arrangement moved on after you sent that. ${COMPOSE_NOTHING}`);
      return false;
    }
    if (c.committed) return true; // already published, but authority still matters
    if (c.auth.production && session.state.clips.length + c.parts.length > EXPORT_CLIP_LIMIT) {
      abandonComposition('The arrangement now exceeds the 32-clip export limit. Nothing was placed.');
      return false;
    }
    const built = buildCommands(session.edit, idea.fields, (f) => f.value);
    const dry = built.ok && built.commands.length ? session.edit.propose({ name: 'batch', args: { commands: built.commands } }) : { status: built.ok ? 'pending' : 'refused', errors: [built.error] };
    if (dry.status !== 'pending') { abandonComposition(`The DAW refused the composition now: ${refusalText(dry.errors?.[0] ?? dry.error).replace(/[.\s]+$/, '')}. ${COMPOSE_NOTHING}`); return false; }
    const fresh = [...c.stage.keys()].filter((url) => !session.buffers[url]);
    if (!session.commitStaged(c.stage, c.auth.laneToken)) {
      abandonComposition(`BUDGET_EXCEEDED: there is no room left to hold those passages. ${COMPOSE_NOTHING}`);
      return false;
    }
    c.published = fresh;
    c.committed = true;
    return true;
  }

  /** A composition that cannot be heard: the stage is dropped, the idea set aside, with the reason. */
  function abandonComposition(text) {
    const c = idea?.compose;
    if (c) {
      if (c.committed && c.published.length) session.unpublish(c.published);
      c.stage.clear();
    }
    idea = null;
    conv.spec = null;
    line('producer', text, 'is-error');
    say(text);
    sync();
    rerender();
  }

  /** A newer request, Stop everything or Open/New: a composition not yet heard is dropped, uncharged. */
  function dropPendingComposition(why) {
    const c = idea?.compose;
    if (!c || c.committed || idea.hearing === 'idea' || idea.hearing === 'kept') return false;
    c.stage.clear();
    idea = null;
    conv.spec = null;
    const text = `${why} The composition I had ready was dropped, and nothing was placed or charged.`;
    line('producer', text, 'is-local');
    say(text);
    sync();
    rerender();
    return true;
  }

  // ---- waiting for an analysis (contract section 3, PM decision 4)

  /** Nothing is placed; each case says which it was. */
  function endWait(wait, code, text, kind = 'is-error') {
    if (wait.state !== 'waiting') return;
    wait.state = code;
    const win = container.ownerDocument.defaultView;
    win.clearTimeout(wait.timer);
    if (conv.wait === wait) conv.wait = null;
    wait.cancel.disabled = true;
    wait.note.textContent = code === 'CANCELLED' ? 'Cancelled.' : code;
    const sameProject = wait.auth.engine === session.edit;
    if (sameProject) line('producer', text, kind);
    say(text);
    sync();
  }

  function startWait(action, { auth, show, message, token }) {
    const asked = validateAwaitAnalysis(action);
    if (!asked.ok) { composeRefusal(show, asked.code, asked.error); return; }
    if (auth.analysed.has(asked.trackId)) {
      composeRefusal(show, 'ANALYSIS_FAILED', `“${asked.title}” was analysed, but I still cannot read it`);
      return;
    }
    retireWait('another wait began');
    const win = container.ownerDocument.defaultView;
    const abort = new AbortController();
    const li = line('producer', `Analyzing ${asked.title}`, 'is-local is-analyzing');
    const cancel = h('button', { type: 'button', class: 'button', text: 'Cancel', 'aria-label': `Cancel analyzing ${asked.title}` });
    const note = h('span', { class: 'daw__confirm-note', role: 'status' });
    li.append(h('div', { class: 'daw__confirm daw__analyzing', role: 'group', 'aria-label': `Analyzing ${asked.title}` }, [cancel, note]));
    const wait = { trackId: asked.trackId, title: asked.title, auth, message, token, abort, state: 'waiting', timer: null, cancel, note, li };
    conv.wait = wait;
    say(`Analyzing ${asked.title}`);
    cancel.addEventListener('click', () => cancelWait());
    wait.timer = win.setTimeout(() => {
      if (wait.state !== 'waiting') return;
      abort.abort();
      endWait(wait, 'ANALYSIS_TIMEOUT', `ANALYSIS_TIMEOUT: ${asked.title} was still not analysed after ${analysisWaitSec} s, so I stopped waiting. ${COMPOSE_NOTHING} The server may still finish and keep the analysis, so asking again may be quicker.`);
    }, Math.max(0, analysisWaitSec * 1000));
    void runAnalysis(wait);
  }

  async function runAnalysis(wait) {
    let doc = null;
    try {
      doc = await json(`/api/tracks/${encodeURIComponent(wait.trackId)}/listening`, { method: 'POST', signal: wait.abort.signal });
    } catch (err) {
      if (wait.state === 'waiting') {
        endWait(wait, 'ANALYSIS_FAILED', `ANALYSIS_FAILED: ${wait.title} could not be analysed (${String(err?.message ?? err).replace(/[.\s]+$/, '')}). ${COMPOSE_NOTHING}`);
      }
      return;
    }
    if (wait.state === 'retired') {
      // A newer request (or Open/New) ended this wait first. The analysis is kept by the server; nothing is placed.
      const text = `AUTHORITY_LOST: ${wait.title} finished analysing after ${wait.finished}, so I placed nothing for that earlier request. The analysis is kept, so asking again is quick.`;
      if (wait.auth.engine === session.edit) line('producer', text, 'is-local');
      say(text);
      return;
    }
    if (wait.state !== 'waiting') {
      // Cancelled or timed out first: the analysis may be cached on the server, and nothing here uses it.
      return;
    }
    // An answer that arrives after the request went stale (Stop everything, a
    // newer request, Open or New, a mode change) places nothing.
    if (!wait.auth.alive()) {
      endWait(wait, 'AUTHORITY_LOST', `AUTHORITY_LOST: ${wait.title} finished analysing after your request was overtaken (Stop everything, a newer request, Open or New). ${COMPOSE_NOTHING}`);
      return;
    }
    if (doc && typeof doc === 'object') conv.analyses[wait.trackId] = doc;
    wait.auth.analysed.add(wait.trackId);
    wait.note.textContent = 'Analysis ready.';
    wait.cancel.disabled = true;
    wait.state = 'done';
    container.ownerDocument.defaultView.clearTimeout(wait.timer);
    if (conv.wait === wait) conv.wait = null;
    await resumeRequest(wait);
  }

  /**
   * The analysis is ready and the request is still current: the SAME request
   * runs again from the musician's own words, shown as the continuation, under
   * the authority captured at Send. This is waiting for information, not a new
   * or queued intent.
   */
  async function resumeRequest(wait) {
    // Under the Send-time authority, never a fresh one: a fresh one would call
    // a request that was overtaken current again.
    const auth = wait.auth;
    conv.busy = true;
    conv.asking = true;
    conv.turnAbort = auth.abort;
    conv.turnMeta = null;
    conv.scoreUsed = null;
    conv.scoreMeta = null;
    conv.scoreSent = null;
    sync();
    line('you', wait.message, 'is-continued');
    const live = () => auth.alive();
    try {
      const { groups, spec, project } = describeNow();
      const intentCtx = () => ({
        state: session.state, analyses: conv.analyses, groups, selectedClipId: selectedClipId(), pending: conv.pending,
        sentence: wait.message, mine: project.mine,
      });
      await selectorTurn({ message: wait.message, project, intentCtx, live, spec, token: wait.token, compose: auth });
    } catch (err) {
      if (live()) { line('producer', `Something went wrong: ${err.message}`, 'is-error'); say(`Something went wrong: ${err.message}`); }
    } finally {
      if (live()) {
        conv.busy = false;
        conv.asking = false;
        sync();
        chat.finishTurn(conv.turnMeta);
        chat.noteScore(scoreUsedLine(conv.scoreUsed, conv.scoreSent ?? undefined, conv.scoreMeta ?? undefined));
      }
    }
  }

  /** The musician pressed Cancel: the wait ends at once and its fetch is aborted. */
  function cancelWait() {
    const wait = conv.wait;
    if (!wait || wait.state !== 'waiting') return false;
    wait.abort.abort();
    // The turn that began this wait is over; retire its authority so nothing resumes.
    conv.turn += 1;
    wait.auth.abort.abort();
    endWait(wait, 'CANCELLED', `Cancelled. I stopped waiting for ${wait.title}, and ${COMPOSE_NOTHING.toLowerCase()} The server may still finish analysing it and keep the result, so asking again may be quicker.`, 'is-local');
    return true;
  }

  /** A newer request, Open or New: the wait is over, but its fetch is left to finish and be cached. */
  function retireWait(why) {
    const wait = conv.wait;
    if (!wait || wait.state !== 'waiting') return;
    wait.state = 'retired';
    container.ownerDocument.defaultView.clearTimeout(wait.timer);
    conv.wait = null;
    wait.cancel.disabled = true;
    wait.note.textContent = 'Superseded.';
    // The fetch is not aborted: the server finishes and keeps the analysis. When
    // it returns (runAnalysis), nothing is placed and the reply says why.
    wait.finished = why;
  }

  // ---- the urgent commands (contract section 7): never through the model

  function onUrgent(kind) {
    followArrangement();
    if (kind === 'stop') {
      // Playback only. The idea and the turn carry on.
      session.stop();
      const text = 'Stopped playback. Your request and any idea carry on.';
      line('producer', text, 'is-local');
      say(text);
      return;
    }
    if (kind !== 'cancel' && kind !== 'stopEverything') return;
    const everything = kind === 'stopEverything';
    if (everything) session.stop();
    const waiting = Boolean(conv.wait && conv.wait.state === 'waiting');
    const dropped = everything ? dropPendingComposition('Stop everything.') : false;
    if (waiting) { cancelWait(); return; } // says its own words
    if (conv.busy) {
      conv.turn += 1;
      conv.epoch += 1;
      conv.turnAbort?.abort();
      conv.loadAbort?.abort();
      conv.busy = false;
      conv.asking = false;
      const text = everything ? 'Stopped everything. Playback is stopped and I have placed nothing more.' : 'Cancelled. I stopped preparing and have placed nothing.';
      line('producer', text, 'is-local');
      say(text);
      sync();
      return;
    }
    if (dropped) return;
    const text = everything ? 'Stopped. There was nothing else running.' : 'There is nothing I am preparing right now.';
    line('producer', text, 'is-local');
    say(text);
  }

  /** The chat calls this with the musician's message (never while busy, never an urgent phrase). */
  function submitText(text) {
    void converse(text).then(() => { if (input.isConnected) input.focus(); });
  }

  /**
   * Whether Send asks the Selector (the agent route). The model the musician
   * selected decides: a usable one goes to the agent unless the server says the
   * Selector is switched off (TWOBECOMEONE_PRODUCER_AGENT=0, `agentOff`). With
   * no model selected (the list is not loaded) the default's own `agent` flag
   * still applies, as before.
   */
  function agentRoute() {
    if (conv.model?.agentOff === true) return false;
    const pick = chat.selection();
    const entry = pick.model ? (chat.models() ?? []).find((m) => m.name === pick.model) : null;
    if (entry) return entry.usable !== false && entry.tools !== false;
    return conv.model?.agent === true;
  }

  /** The session as it is now: songs, the musician's moves and the summary the model reads. */
  function describeNow() {
    const groups = session.groups();
    noteHumanMoves();
    const spec = absorbHumanMoves(conv.spec ? structuredClone(conv.spec) : null);
    const project = projectSummary(session.state, {
      groups: Object.fromEntries(Object.entries(groups).map(([g, v]) => [g, { trackId: v.trackId, title: v.title, bpm: v.bpm }])),
      selectedClipId: selectedClipId(), spec, mine: mineGroup(),
    });
    return { groups, spec, project };
  }

  // Before the first Hear it, even an unrelated edit changes the mix
  // compared offline. Once applied, normal field ownership takes over.
  function retireStaleInterpretation() {
    if (conv.writing || !idea?.pendingInterpretation || idea.pendingInterpretation()) return false;
    idea = null;
    say('The comparison changed. Ask for a fresh pair.');
    return true;
  }

  function offerInterpretation(style) {
    const choice = eclipse.choice(style);
    if (!choice) return 'No current comparison. Ask for a fresh spacious and driving pair.';
    if (conv.mode === 'you-play') return 'You play is on. Jam together first to try this idea.';
    if (idea && idea.hearing !== 'kept') return 'Keep or reject your current idea first.';
    const built = controlIdeaFields(session, choice.commands);
    if (built.refusal || !offer({ fields: built.fields, rationale: choice.label }, 'Nothing to change.')) {
      return 'I could not offer that drum entrance. Your arrangement is unchanged.';
    }
    conv.spec = null;
    idea.generation = session.generation;
    idea.pendingInterpretation = () => eclipse.choice(style) === choice;
    return choice.label + ' Press Hear it to try it, then Keep it or Hear mine.';
  }

  async function converse(text, adviceTarget = null) {
    followArrangement();
    const urgent = adviceTarget ? null : chorusUtterance(text);
    if (['take-back', 'take-over', 'you-play'].includes(urgent?.kind)) {
      eclipse.retireChoice();
      retireStaleInterpretation();
    }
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
    expireConfirm();
    // A newer request ends an analysis wait: whatever returns later places nothing.
    youtube.reset();
    retireWait('you sent a newer request');
    const myTurn = ++conv.turn;
    // The project this message was sent in: claimed before the first await.
    // Both banks (and the tempo) as the summary below describes them: a model
    // answer is only good for the material it was asked about.
    const sendToken = session.claim(['A', 'B'], { tempo: true });
    const live = () => conv.turn === myTurn;
    const sameProject = () => live() && session.current(sendToken);
    const answer = (reply, kind = 'is-local') => {
      if (!live()) return;
      line('producer', reply, kind);
      say(reply);
    };
    conv.turnAbort = new AbortController();
    // ABRACADABRA-0: every lane, the tempo, the turn, the epoch and the project,
    // as they are at Send. A composition is only good for these.
    const compose = captureCompose(conv.turnAbort);
    conv.turnMeta = null;
    conv.scoreUsed = null;
    conv.scoreMeta = null;
    conv.scoreSent = null;
    conv.asking = true;
    const teamTurn = team.start(adviceTarget);
    const pickAtSend = chat.selection();
    const recipients = adviceTarget || developRequest(message)?.model ? teamTurn.recipients : ['junior'];
    conv.thinkingModel = recipients.map(r => r === 'astra' ? 'Astra' : pickAtSend.model || conv.model?.model || 'Junior').join(' + ');
    conv.busy = true;
    sync();
    if (!adviceTarget) line('you', message);
    try {
      // The session as it is now: songs, the musician's moves and the summary
      // the model reads. Read again for the Converse fallback.
      const describe = describeNow;
      let { groups, spec, project } = describe();
      const revision = session.edit.revision;
      const current = () => compose.alive() && sameProject() && session.edit.revision === revision;
      const audition = /^(?:make |render )?(?:a )?(?:private )?audition( with my sound)?[.!]?$/i.exec(message);
      if (!adviceTarget && audition) {
        conv.asking = false;
        const base = session.edit.snapshot();
        let commands = [];
        if (audition[1]) {
          const response = await fetcher('/api/auditions/memory');
          if (!response.ok) throw new Error('Could not read Musical memory.');
          commands = memoryCommands(base, (await response.json()).levels);
          if (!commands.length) return answer('No matching changes. Choose levels in Soundcheck → Musical memory.');
        }
        if (!current()) return;
        say('Rendering a private audition…');
        const name = (session.projectName || 'Arrangement').slice(0, 95) + (commands.length ? ' · My sound' : ' · Producer');
        const draft = await session.createAudition(name, { project: base, commands, alive: current });
        answer('Rendered “' + draft.name + '” in Soundcheck. ' + commands.length + ' clip levels changed in the draft only.');
        return;
      }
      const prepareScore = () => {
        const waiting = lyrics.readyForScore(compose.signal);
        if (!waiting) return;
        say('Loading saved word timings…');
        return waiting.then(() => {
          if (current()) return true;
          if (sameProject()) answer('The arrangement changed. Ask again.');
          return false;
        });
      };
      async function decisions(path, data) {
        return Promise.all(teamTurn.recipients.map(async recipient => {
          const astra = recipient === 'astra';
          const label = astra ? 'Astra' : 'Junior';
          try {
            const body = { ...data, ...(astra ? { astra } : pickAtSend) };
            if (teamTurn.brief) body.brief = teamTurn.brief;
            const result = await json('/api/producer/' + path, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body), signal: compose.signal,
            });
            return { label, result };
          } catch (error) { return { label, error }; }
        }));
      }
      if (adviceTarget) {
        const waiting = prepareScore();
        if (waiting && !await waiting) return;
        if (!current()) return;
        const score = producerScoreFor(session, { peaksFor, wordsFor, ...scoreDeps, includeWords: false });
        const replies = await decisions('advice', { direction: message, score });
        if (!current()) { if (sameProject()) team.show('The arrangement changed. Ask again.'); return; }
        for (const { label, result, error } of replies) {
          const author = label === 'Junior' ? 'Junior · ' + (result?.model || pickAtSend.model || 'Ollama') : 'Astra · Codex CLI';
          team.show(author + ' · ' + (error ? error.message :
            (result.scoreUsed ? 'Living Score estimates' : 'No score') + ' — ' + result.advice), label);
          if (replies.length === 1 && (error || result.secondOpinion)) {
            team.suggest(message, error ? label + ' could not answer.' : label + ' suggests a second opinion.',
              label === 'Junior' ? 'astra' : 'junior');
          }
        }
        say('Producer advice is in Creative Brief. No edits made.');
        return;
      }
      const request = developRequest(message);
      if (request) {
        conv.asking = false;
        const waiting = prepareScore();
        if (waiting && !await waiting) return;
        const moment = readMoment(session.state, request, { peaksFor, wordsFor, ...scoreDeps });
        if (request.inspect) { answer(moment.summary + ' Local reading.'); return; }
        if (conv.mode !== 'jam') { answer('Choose Jam together to develop a separate version.'); return; }
        const recipe = development(session.state, moment);
        const useModel = request.model && recipe.slots.length;
        const replies = useModel
          ? await decisions('develop', { direction: request.direction, plan: recipe.plan })
          : [{ result: { fills: recipe.local } }];
        if (!current()) { if (sameProject()) answer('The arrangement changed. Ask again.'); return; }
        const legacy = replies.length === 1 && replies[0].label === 'Junior' && replies[0].error?.status === 404;
        if (legacy) replies[0] = { result: { fills: recipe.local } };
        for (const { label, result, error } of replies) {
          if (error) {
            answer(label + ' · ' + error.message, 'is-error');
            if (replies.length === 1) team.suggest(request.direction, label + ' could not develop this variation.',
              label === 'Junior' ? 'astra' : 'junior');
            continue;
          }
          const fills = result?.fills;
          if (useModel && !legacy && replies.length === 1) conv.turnMeta = result;
          const via = legacy ? 'Local arrangement. Restart Studio to enable the model variation route.'
            : useModel ? (label === 'Junior' ? 'Junior · ' : '') + result.model + ' used numeric score choices and your direction.'
            : 'Local arrangement.';
          const suffix = replies.length > 1 ? ' · ' + label : '';
          try {
            const commands = variationCommands(session.edit, recipe, fills);
            const name = (recipe.title + (recipe.plan.solo ? ' · Dub ' : ' · Solo ') + moment.position).slice(0, 120 - suffix.length) + suffix;
            const count = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
            const text = moment.summary + ' ' + via + ' Keep “' + recipe.title + '” and the backing. '
              + (recipe.plan.solo ? 'Recut ' + count(fills.length, 'vocal response') + ' in a separate copy. Everything else stays.'
                : 'Omit ' + count(recipe.removed.length, 'other vocal clip') + ' and add ' + count(fills.length, 'return') + ' in a separate copy.')
              + fills.map(f => {
                const row = recipe.plan.slots[f.slot];
                const bar = 1 + Math.floor((row.start + (f.delay || 0)) / recipe.plan.bpb);
                const choice = row.choices[f.choice];
                const cut = recipe.plan.solo ? (choice.start > row.start ? 'ending' : 'opening') + ', '
                  + choice.beats + ' beats, ' + choice.pitch + ' semitones, ' : '';
                return ' Bar ' + bar + ' (' + cut + (f.delay || 0) + ' beat delay, '
                  + Math.max(-24, row.choices[f.choice].gain + f.db) + ' dB clip gain).';
              }).join('');
            const card = line('producer', text, 'is-local');
            const note = h('span', { role: 'status' });
            const save = h('button', { type: 'button', class: 'button', text: 'Save separate version' });
            if (suffix) save.setAttribute('aria-label', 'Save separate version' + suffix);
            save.addEventListener('click', async () => {
              save.disabled = true;
              if (!current()) { note.textContent = 'This proposal expired. Ask again.'; return; }
              try {
                const saved = await session.save(name, { newId: true, variation: commands, alive: current });
                note.textContent = 'Saved “' + saved.name + '”. Open it from Saved arrangements.';
              } catch (err) { note.textContent = err.message; save.disabled = !current(); }
            });
            const auditionBtn = h('button', { type: 'button', class: 'button', text: 'Audition variation' });
            auditionBtn.onclick = async () => {
              if (!current()) { note.textContent = 'This proposal expired. Ask again.'; return; }
              auditionBtn.disabled = true;
              note.textContent = 'Rendering privately…';
              try {
                await session.createAudition(name, { commands, alive: current });
                note.textContent = 'Ready in Soundcheck · ' + name;
              } catch (err) { note.textContent = err.message; }
              finally { auditionBtn.disabled = false; }
            };
            card.append(auditionBtn, save, note);
            say(text);
          } catch (err) { answer((label || 'Local') + ' · ' + err.message, 'is-error'); }
        }
        return;
      }
      const selection = /^offer (spacious|driving)[.!]?$/i.exec(message);
      if (selection) {
        conv.asking = false;
        answer(offerInterpretation(selection[1].toLowerCase()));
        return;
      }
      const preview = previewRequest(message);
      if (preview) {
        conv.asking = false;
        say('Preparing Eclipse…');
        answer(await eclipse.create(preview, sameProject));
        return;
      }
      // Call and response, by its words alone: no model, and the reply says so.
      const asked = callResponseDirection(message, { next: Boolean(idea?.callResponse && idea.hearing !== 'kept') });
      if (asked) {
        conv.asking = false;
        const result = await callAndResponse({ next: asked.kind === 'next' });
        answer(`${result.text} I read “${asked.words}” as ${asked.kind === 'next' ? 'a request for another answer' : 'a call and response request'} from the words alone; no model was used.`);
        return;
      }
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
        if (reply) answer(reply);
        return;
      }
      // A request that reaches the Producer's model replaces a composition that
      // was ready but not yet heard: it is dropped, and nothing was charged.
      dropPendingComposition('You sent a newer request.');
      const intentCtx = () => ({
        state: session.state, analyses: conv.analyses, groups, selectedClipId: selectedClipId(), pending: conv.pending,
        sentence: message, mine: project.mine,
      });
      if (compose.production || !Object.keys(groups).length) {
        const waiting = prepareScore();
        if (waiting && !await waiting) return;
      }
      if (compose.production) {
        conv.askedModel = true;
        if (!agentRoute() || !await selectorTurn({ message, project, intentCtx, live, spec, token: sendToken, compose })) {
          if (live()) answer('Full track production requires a tool-capable Producer.');
        }
        return;
      }
      if (!Object.keys(groups).length) {
        // Empty lanes are exactly when the Selector is useful: it can find a
        // song and bring it in. Without it, the old guidance stands.
        if (agentRoute() && conv.mode !== 'decks' && await selectorTurn({ message, project, intentCtx, live, spec, token: sendToken, compose })) return;
        answer('Bring a song onto the lanes first, then tell me what to do with it.');
        return;
      }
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
        const waiting = prepareScore();
        if (waiting && !await waiting) return;
        try {
          const authority = captureAuthority();
          conv.askedModel = true;
          const classified = await json('/api/producer/creative', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, project, ...scoreField() }),
          });
          conv.scoreUsed = classified?.scoreUsed ?? null;
          conv.scoreMeta = { privacy: classified?.privacy ?? null, model: typeof classified?.model === 'string' ? classified.model : (classified?.model?.name ?? '') };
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
      const waiting = prepareScore();
      if (waiting && !await waiting) return;
      say('Thinking…');
      conv.askedModel = true;
      if (agentRoute() && await selectorTurn({ message, project, intentCtx, live, spec, token: sendToken, compose })) return;
      if (!sameProject()) return;
      // The Selector was unavailable. Converse describes the project as it is NOW.
      ({ groups, spec, project } = describe());
      conv.asking = true;
      const pick = chat.selection();
      const modelAnswer = await json('/api/producer/converse', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message, project, history: chat.history.forModel(), think: pick.think, ...(pick.model ? { model: pick.model } : {}), ...scoreField() }),
        signal: conv.turnAbort?.signal,
      });
      conv.scoreUsed = modelAnswer?.scoreUsed ?? null;
      conv.scoreMeta = { privacy: modelAnswer?.privacy ?? null, model: typeof modelAnswer?.model === 'string' ? modelAnswer.model : (modelAnswer?.model?.name ?? '') };
      if (!sameProject()) return;
      await analysesFor(groups);
      if (!sameProject()) return;
      const { intent, resolved, model } = modelAnswer;
      const outcome = applyIntent(spec, intent, { ...intentCtx(), analyses: conv.analyses, resolved });
      await settle(outcome, { action: intent.action, reply: intent.reply, model });
      if (sameProject() && intent.action === 'unsupported') {
        team.suggest(message, 'This edit is unavailable. Astra can suggest alternatives under the same limits.');
      }
    } catch (err) {
      if (err instanceof TimingConflict) {
        answer('Timing check paused Develop. ' + err.message, 'is-error');
        return;
      }
      const text = err.status === 503
        ? `The Producer's model isn't answering (${err.message}). Every edit still works by hand.`
        : err.code === 'PRODUCER_MODEL_REFUSED' || err.code === 'PRODUCER_THINK_REFUSED'
          ? `That setting was refused, so I did nothing: ${String(err.message).replace(/[.\s]+$/, '')}. Choose another in the model list.`
          : `Something went wrong: ${err.message}`;
      answer(text, 'is-error');
      if (sameProject() && err.status === 503 && !adviceTarget) team.suggest(message, 'Junior could not answer.');
    } finally {
      if (live()) {
        conv.busy = false;
        conv.asking = false;
        sync();
        chat.finishTurn(conv.turnMeta);
        chat.noteScore(scoreUsedLine(conv.scoreUsed, conv.scoreSent ?? undefined, conv.scoreMeta ?? undefined));
        if (conv.askedModel) { conv.askedModel = false; void refreshModel(); }
      }
    }
  }

  /** Stop: the request is aborted and the turn writes nothing more. */
  function stopTurn() {
    if (!conv.busy) return;
    const waiting = conv.asking;
    conv.turn += 1;
    conv.epoch += 1;
    conv.turnAbort?.abort();
    conv.loadAbort?.abort();
    conv.busy = false;
    conv.asking = false;
    const text = waiting ? 'Stopped before the model answered. I have done nothing.' : 'Stopped. I will do nothing more.';
    line('producer', text, 'is-local');
    say(text);
    sync();
    if (input.isConnected) input.focus();
  }

  // The chat owns its form: it calls onSubmit (not busy, not an urgent phrase)
  // and onUrgent. This listener only serves a chat that does not handle submit
  // itself (an event the chat already handled is defaultPrevented).
  talk.addEventListener('submit', (ev) => {
    if (ev.defaultPrevented) return;
    ev.preventDefault();
    const text = input.value;
    input.value = '';
    submitText(text);
  });

  const refreshModel = () => json('/api/producer/model').then((m) => {
    conv.model = m;
    const where = m.local ? 'local' : 'external';
    modelLine.textContent = !m.available
      ? `Default model unavailable (${m.note}). You can still use the manual controls.`
      : `Ollama default is ${m.model} (${where})${m.agent ? ', and it can search your library and bring songs in' : ''}. Check each reply for the model used and lyric sharing.`;
  }).catch(() => { modelLine.textContent = 'The Producer’s model could not be reached. Every edit still works by hand.'; });
  void refreshModel();

  sync();
  lyrics.sync();
  let lastGroups = '';
  const timer = container.ownerDocument.defaultView.setInterval(() => {
    if (!container.isConnected) return;
    sync();
    lyrics.sync();
    const groups = session.groups();
    const sig = JSON.stringify(groups);
    if (sig !== lastGroups) { lastGroups = sig; void analysesFor(groups).catch(() => {}); }
  }, 500);
  return {
    dispose: () => {
      container.ownerDocument.defaultView.removeEventListener(EXCLUSIVE_PLAY_EVENT, onExclusivePlay);
      compare.clear();
      eclipse.clear();
      conv.epoch += 1;
      if (conv.wait) { conv.wait.abort.abort(); retireWait('the panel closed'); }
      idea?.compose?.stage.clear();
      clearOpening();
      container.ownerDocument.defaultView.clearInterval(timer);
      chat.dispose();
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
    get chat() { return chat; },
    get idea() { return idea; },
    get compare() { return compare; },
    get spec() { return conv.spec; },
  };
}
