// js/arrangement/vocal-map.js — where the sung words fall on the timeline, and
// phrase-aware vocal arranging suggestions built from that map.
//
// Pure: no DOM, no AudioContext, no model, no network. `wordsFor(stemSetId)`
// is a synchronous lookup of transcript words in ABSOLUTE source seconds of
// that stem file ({w, start, end, p}). Everything below only reads `state`.
// vocalPlan returns ordinary edit-API commands ({name, args}); it never
// applies them. The caller dry-runs them (EditEngine.propose) and applies
// them as one batch, so they stay reversible.

import {
  EPSILON,
  beatsToSourceSeconds,
  compareClips,
  secPerBeat,
  sourceAdvanceRate,
} from './time-math.js';
import { MAX_AUTOMATION_POINTS, MAX_CLIP_GAIN_DB, MIN_CLIP_GAIN_DB, TRACK_COUNT } from './project-state.js';

/** A silence this long (beats) ends a phrase. */
export const PHRASE_GAP_BEATS = 1;
/** Backing sits this far under the lead (dB), unless it already is. */
export const BACKING_DUCK_DB = 4;
/** Backing fades are at least this long (beats), capped at a quarter clip. */
export const BACKING_FADE_BEATS = 1;
/** Duet lanes are panned this far apart from centre. */
export const DUET_PAN = 0.35;

const r6 = (v) => Math.round(v * 1e6) / 1e6;
const num = (v) => typeof v === 'number' && Number.isFinite(v);

function isVocalClip(state, clip) {
  return state.assets?.[clip.assetId]?.source?.role === 'vocals';
}

function stemSetIdOf(state, clip) {
  return state.assets?.[clip.assetId]?.source?.stemSetId ?? null;
}

/**
 * Every vocal clip with the words that are actually heard in it.
 * A word is kept when any part of it lies inside the clip's source window
 * (in-point to in-point + span at the clip's rate); a cut word is clipped to
 * the clip edge. Slip, trim, split, rate and the section's own start are all
 * honoured because the window comes from sourceOffsetSec and the rate.
 * A clip whose rate is unknown (beat_sync without a measured tempo), or a
 * stem with no transcript, yields words: [] and a `note` saying why.
 * @returns {Array<{clipId, stemSetId, words: Array<{w,startBeat,endBeat,p}>, note?: string}>}
 */
export function vocalMap(state, wordsFor) {
  const out = [];
  const bpm = state.transport.masterBpm;
  const clips = [...state.clips].filter((c) => isVocalClip(state, c)).sort(compareClips);
  for (const clip of clips) {
    const asset = state.assets[clip.assetId];
    const stemSetId = stemSetIdOf(state, clip);
    const entry = { clipId: clip.id, stemSetId, words: [] };
    out.push(entry);
    let rate;
    try {
      rate = sourceAdvanceRate(clip, asset, bpm);
    } catch {
      entry.note = 'rate unknown: no measured tempo for this clip';
      continue;
    }
    if (!num(rate) || rate <= 0) {
      entry.note = 'rate unknown: no measured tempo for this clip';
      continue;
    }
    const raw = stemSetId == null ? null : wordsFor(stemSetId);
    if (!Array.isArray(raw) || !raw.length) {
      entry.note = 'no transcript for this stem';
      continue;
    }
    const lo = (asset.source.section?.startSec ?? 0) + clip.sourceOffsetSec;
    const hi = lo + beatsToSourceSeconds(clip.durationBeats, clip, asset, bpm);
    const toBeat = (t) => clip.timelineStartBeat + (t - lo) / (rate * secPerBeat(bpm));
    const end = clip.timelineStartBeat + clip.durationBeats;
    for (const word of raw) {
      if (!word || !num(word.start) || !num(word.end) || word.end <= word.start) continue;
      if (word.end <= lo + EPSILON || word.start >= hi - EPSILON) continue;
      const startBeat = Math.max(clip.timelineStartBeat, toBeat(word.start));
      const endBeat = Math.min(end, toBeat(word.end));
      if (endBeat - startBeat <= EPSILON) continue;
      entry.words.push({ w: String(word.w ?? ''), startBeat: r6(startBeat), endBeat: r6(endBeat), p: num(word.p) ? word.p : null });
    }
    entry.words.sort((a, b) => a.startBeat - b.startBeat);
  }
  return out;
}

function phrasesOf(words) {
  const phrases = [];
  for (const word of words) {
    const last = phrases[phrases.length - 1];
    if (last && word.startBeat - last.endBeat < PHRASE_GAP_BEATS) {
      last.words.push(word);
      last.endBeat = Math.max(last.endBeat, word.endBeat);
    } else {
      phrases.push({ startBeat: word.startBeat, endBeat: word.endBeat, words: [word] });
    }
  }
  for (const ph of phrases) {
    ph.text = ph.words.map((x) => x.w).join(' ').trim();
    const ps = ph.words.map((x) => x.p).filter(num);
    ph.confidence = ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null;
  }
  return phrases;
}

const bar = (state, beat) => Math.floor(beat / state.transport.timeSignature[0]) + 1;
const quote = (text) => (text.length > 40 ? `${text.slice(0, 37)}…` : text);
const fixed = (v) => (Math.round(v * 100) / 100).toString();
const overlapOf = (a, b) => Math.max(0, Math.min(a.endBeat, b.endBeat) - Math.max(a.startBeat, b.startBeat));

function laneHasAutomation(track, kind) {
  return Array.isArray(kind === 'pan' ? track.panPoints : track.gainPoints)
    && (kind === 'pan' ? track.panPoints : track.gainPoints).length > 0;
}

function emptyLane(state, avoid) {
  for (let i = 0; i < TRACK_COUNT; i++) {
    const t = state.tracks[i];
    if (avoid.has(i) || !t) continue;
    if (state.clips.some((c) => c.trackIndex === i)) continue;
    if (laneHasAutomation(t, 'gain') || laneHasAutomation(t, 'pan')) continue;
    if (t.pan !== 0 || t.mute || t.solo) continue;
    return i;
  }
  return -1;
}

function levelCommand(state, clip, targetDb, lines, label) {
  const target = Math.min(MAX_CLIP_GAIN_DB, Math.max(MIN_CLIP_GAIN_DB, Math.round(targetDb * 10) / 10));
  if (Math.abs(clip.clipGainDb - target) < 0.05) return null;
  lines.push(`${label}: clip gain ${fixed(clip.clipGainDb)} → ${fixed(target)} dB.`);
  return { name: 'setClipGain', args: { clipId: clip.id, gainDb: target } };
}

// Ride only an otherwise empty vocal lane. Never overwrite automation.
// Alternate the foreground on successive overlapping lead phrases in duet.
function ride(state, clip, spans, db, commands, lines) {
  const i = clip.trackIndex;
  if (!spans.length || state.tracks[i].gainPoints?.length ||
      state.clips.some(c => c.trackIndex === i && c.id !== clip.id)) return;
  const points = [];
  for (const { startBeat: start, endBeat: end } of spans) {
    const attack = Math.max(0, start - 0.125);
    if (points.length && attack <= points.at(-1).beat) return;
    if (attack < start) points.push({ beat: attack, db: 0 });
    points.push({ beat: start, db }, { beat: end, db }, { beat: end + 0.125, db: 0 });
  }
  if (points.length > MAX_AUTOMATION_POINTS) {
    lines.push(`Lane ${i + 1} has too many phrases for one level curve. Its automation stays unchanged.`);
    return;
  }
  commands.push({ name: 'setTrackGainEnvelope', args: { trackIndex: i, points } });
  lines.push(`Lane ${i + 1} dips by ${-db} dB for ${spans.length} overlapping phrase(s), then returns to its fader level.`);
}

export function vocalPlan(state, wordsFor, mode, leadClipId) {
  const lines = [];
  const commands = [];
  if (mode !== 'lead' && mode !== 'duet') {
    return { lines: [`Unknown mode “${mode}”. Use lead or duet.`], commands };
  }
  const map = vocalMap(state, wordsFor);
  if (!map.length) return { lines: ['There are no vocal clips on the lanes.'], commands };
  const byId = new Map(state.clips.map((c) => [c.id, c]));
  const phrases = new Map(map.map((m) => [m.clipId, phrasesOf(m.words)]));
  const wordCount = (id) => map.find((m) => m.clipId === id).words.length;

  let lead = leadClipId == null ? null : map.find((m) => m.clipId === leadClipId);
  if (leadClipId != null && !lead) {
    return { lines: [`Clip ${leadClipId} is not a vocal clip, so nothing is suggested.`], commands };
  }
  lead ??= [...map].sort((a, b) => b.words.length - a.words.length)[0];
  const leadClip = byId.get(lead.clipId);
  const others = map.filter(m => m.stemSetId && m.stemSetId !== lead.stemSetId).map((m) => byId.get(m.clipId));
  const leadPhrases = phrases.get(lead.clipId);

  if (lead.note) lines.push(`Lead clip ${lead.clipId}: ${lead.note}; phrases are not known, so only levels are considered.`);
  else {
    lines.push(`Lead ${lead.clipId} (lane ${leadClip.trackIndex + 1}) sings ${leadPhrases.length} phrase${leadPhrases.length === 1 ? '' : 's'}`
      + (leadPhrases.length ? `, first at bar ${bar(state, leadPhrases[0].startBeat)}: “${quote(leadPhrases[0].text)}”.` : '.'));
    const weak = leadPhrases.filter((p) => p.confidence != null && p.confidence < 0.6).length;
    if (weak) lines.push(`${weak} lead phrase${weak === 1 ? ' is' : 's are'} low-confidence in the transcript; the word positions are estimates.`);
  }

  if (!others.length) {
    lines.push(mode === 'duet'
      ? 'A duet needs two distinct vocal sources.'
      : 'Add a second vocal source to sing behind the lead.');
    return { lines, commands };
  }

  if (mode === 'lead') {
    for (const clip of others) {
      const name = `Backing ${clip.id} (lane ${clip.trackIndex + 1})`;
      const cmd = levelCommand(state, clip, Math.min(clip.clipGainDb, leadClip.clipGainDb - BACKING_DUCK_DB), lines, name);
      if (cmd) commands.push(cmd);
      const fade = Math.min(BACKING_FADE_BEATS, clip.durationBeats / 4);
      if (clip.fadeInBeats < fade - EPSILON || clip.fadeOutBeats < fade - EPSILON) {
        const fi = Math.max(clip.fadeInBeats, fade);
        const fo = Math.max(clip.fadeOutBeats, fade);
        commands.push({ name: 'setClipFades', args: { clipId: clip.id, fadeInBeats: r6(fi), fadeOutBeats: r6(fo) } });
        lines.push(`${name}: fades ${fixed(fi)} / ${fixed(fo)} beats so it blooms in and out behind the lead.`);
      }
      const bp = phrases.get(clip.id);
      const together = bp.reduce((s, p) => s + leadPhrases.reduce((t, q) => t + overlapOf(p, q), 0), 0);
      if (wordCount(clip.id) && together > 0) {
        const under = bp.filter(p => leadPhrases.some(q => overlapOf(p, q) > 0.25));
        if (under.length < bp.length) ride(state, clip, under, -3, commands, lines);
        const total = bp.reduce((s, p) => s + (p.endBeat - p.startBeat), 0);
        lines.push(`${name} is sung under the lead for ${fixed(together)} of its ${fixed(total)} sung beats, before allowing for fades or mutes.`);
      } else if (wordCount(clip.id)) {
        lines.push(`${name} never overlaps a lead phrase, so it answers rather than doubles; consider keeping it at its own level.`);
      }
    }
  } else {
    const partner = others[0];
    const name = `Partner ${partner.id} (lane ${partner.trackIndex + 1})`;
    let partnerLane = partner.trackIndex;
    if (partner.trackIndex === leadClip.trackIndex) {
      const free = emptyLane(state, new Set([leadClip.trackIndex]));
      if (free < 0) lines.push(`${name} shares the lead's lane and no empty lane is free, so the two cannot be panned apart.`);
      else {
        partnerLane = free;
        commands.push({ name: 'moveClip', args: { clipId: partner.id, newTrackIndex: free, newStartBeat: partner.timelineStartBeat } });
        lines.push(`${name} moves to empty lane ${free + 1} at the same beat (time is unchanged).`);
      }
    }
    const cmd = levelCommand(state, partner, leadClip.clipGainDb, lines, name);
    if (cmd) commands.push(cmd);
    if (partnerLane !== leadClip.trackIndex) {
      const panLane = (idx, pan, label) => {
        const t = state.tracks[idx];
        const movedIn = idx === partnerLane && partnerLane !== partner.trackIndex;
        const others2 = state.clips.some((c) => c.trackIndex === idx && c.id !== leadClip.id && c.id !== partner.id);
        if (laneHasAutomation(t, 'pan') || (t.pan !== 0 && !movedIn) || others2) {
          lines.push(`${label} lane ${idx + 1} keeps its pan (it has automation, a set pan or other clips).`);
          return;
        }
        if (Math.abs(t.pan - pan) < 1e-9) return;
        commands.push({ name: 'setTrackPan', args: { trackIndex: idx, pan } });
        lines.push(`${label} lane ${idx + 1} pans to ${pan < 0 ? 'left' : 'right'} ${fixed(Math.abs(pan))}.`);
      };
      panLane(leadClip.trackIndex, -DUET_PAN, 'Lead');
      panLane(partnerLane, DUET_PAN, 'Partner');
    }
    const pp = phrases.get(partner.id);
    const clashes = [];
    for (const a of leadPhrases) for (const b of pp) {
      const o = overlapOf(a, b);
      if (o > 0.25) clashes.push({ a, b, o });
    }
    if (!pp.length) lines.push(`${name} has no transcript, so trading phrases cannot be planned.`);
    else if (!clashes.length) {
      lines.push(`The two parts do not overlap: ${pp.length} partner phrase${pp.length === 1 ? '' : 's'} answer the lead in turn.`);
    } else {
      const shared = [...new Set(clashes.map(x => x.a))];
      if (shared.length > 1 && partner.trackIndex !== leadClip.trackIndex) {
        ride(state, partner, shared.filter((_, k) => k % 2 === 0), -9, commands, lines);
        ride(state, leadClip, shared.filter((_, k) => k % 2 === 1), -9, commands, lines);
      }
      for (const { a, b, o } of clashes.slice(0, 4)) {

        lines.push(`Bar ${bar(state, Math.max(a.startBeat, b.startBeat))}: “${quote(a.text)}” and “${quote(b.text)}” overlap for ${fixed(o)} beats.`);
      }
      if (clashes.length > 4) lines.push(`${clashes.length - 4} more overlaps are not listed.`);
    }
  }

  if (!commands.length) lines.push('No edit is needed: the current levels and lanes already fit this plan.');
  return { lines, commands };
}
