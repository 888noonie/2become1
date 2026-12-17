// Build choices from the same score as the canvas. Only numeric choices leave the browser.
import { buildScore, NO_CELL } from './score-matrix.js';
import { EXPORT_CLIP_LIMIT } from './daw-session.js';
import { sourceAdvanceRate } from './time-math.js';
import { trackAudible } from './render-plan.js';

export class TimingConflict extends Error {}

// Estimate accumulated tempo divergence over the actual overlap. This says
// nothing about downbeat phase. Leave intentional offsets and swing alone.
export function checkDevelopmentTiming(state, includeVocals = false) {
  const { masterBpm } = state.transport;
  const solo = state.tracks.some(t => t.solo);
  const parts = [];
  for (const clip of state.clips) {
    if (!trackAudible(state.tracks[clip.trackIndex], solo)) continue;
    const asset = state.assets[clip.assetId];
    const role = asset.source?.role;
    const rhythm = ['drums', 'percussion', 'bass'].includes(role);
    if (!rhythm && !(includeVocals && role === 'vocals')) continue;
    const bpm = asset.nativeBpm > 0 ? asset.nativeBpm * sourceAdvanceRate(clip, asset, masterBpm) : null;
    for (const other of parts) {
      if ((!rhythm && !other.rhythm) || !overlaps(clip, other.clip)) continue;
      const lanes = 'Lanes ' + (other.clip.trackIndex + 1) + ' and ' + (clip.trackIndex + 1);
      if (!bpm || !other.bpm) {
        throw new TimingConflict(lanes + ' overlap without enough tempo information. Check the source BPM before developing a take.');
      }
      const span = Math.min(end(clip), end(other.clip)) - Math.max(clip.timelineStartBeat, other.clip.timelineStartBeat);
      const drift = Math.abs(bpm - other.bpm) * span / masterBpm;
      if (drift >= 0.25) {
        throw new TimingConflict(lanes + ' run at ' + round(other.bpm) + ' and ' + round(bpm)
          + ' BPM. Estimated drift over the overlap is ' + drift.toFixed(2)
          + ' beats. Verify the tempos, then try Fit to project tempo or mute one lane.');
      }
    }
    parts.push({ clip, bpm, rhythm });
  }
}

const coordinate = /(\d+)\s*[·.:]\s*(\d+)\s*[·.:]\s*(\d+)/;
const end = c => c.timelineStartBeat + c.durationBeats;
const overlaps = (a, b) => a.timelineStartBeat < end(b) && b.timelineStartBeat < end(a);
const round = value => Math.round(value * 1e6) / 1e6;

export function developRequest(message) {
  const match = message.match(new RegExp('^(?:producer,?\\s+)?(develop|inspect)\\s+(?:from\\s+)?' +
    coordinate.source + '(?:\\s+with model(?:\\s+(.+))?)?[.!?]?$', 'i'));
  if (!match) return null;
  const [, verb, bar, beat, tick, direction] = match;
  return { inspect: verb.toLowerCase() === 'inspect', bar: +bar, beat: +beat, tick: +tick,
    model: /with model/i.test(message), direction: direction || 'Vary the lead and leave breathing room.' };
}

export function readMoment(state, request, deps) {
  const { bar, beat, tick } = request;
  const bpb = state.transport.timeSignature[0];
  const at = (bar - 1) * bpb + beat - 1 + tick / 960;
  if (bar < 1 || beat < 1 || beat > bpb || tick >= 960 || !Number.isSafeInteger(bar)) {
    throw Error('Use bar · beat · tick, counting bars and beats from one and ticks from 0 to 959.');
  }
  const score = buildScore(state, { ...deps, resolution: 'bar' });
  const lanes = new Map(score.lanes.map(l => [l.index, l]));
  const audible = state.clips.filter(c => lanes.get(c.trackIndex)?.track.audible);
  const here = audible.filter(c => c.timelineStartBeat <= at && at < end(c));
  const next = audible.filter(c => c.timelineStartBeat > at && c.timelineStartBeat <= at + 1);
  const source = c => state.assets[c.assetId].source;
  const label = c => {
    const row = lanes.get(c.trackIndex).clips.find(r => r.clipId === c.id);
    const seconds = row.sourceStartSec + Math.max(0, at - row.startBeat) * row.rate * 60 / score.gridBpm;
    const count = lanes.get(c.trackIndex).words.filter(w => w.clipId === c.id).length;
    const timing = source(c)?.role !== 'vocals' ? '' : count
      ? ' · ' + count + ' timed words in clip' : ' · no timed words in clip';
    return (source(c)?.title || state.assets[c.assetId].name) + ' ' + (source(c)?.role || 'clip')
      + ' on lane ' + (c.trackIndex + 1) + ' at source ' + seconds.toFixed(3) + ' s (×' + row.rate + ')' + timing;
  };
  const position = [bar, beat, tick].join(' · ');
  const summary = 'Living Score at ' + position + ' and ' + score.gridBpm + ' BPM. '
    + (here.length ? here.map(label).join(', ') + '.' : 'No unmuted clip here.')
    + next.map(c => ' In ' + round(c.timelineStartBeat - at) + ' beats, ' + label(c) + ' enters.').join('');
  return { score, lanes, here, audible, at, summary, position };
}

export function development(state, moment) {
  const { lanes, here, audible, at } = moment;
  const src = c => state.assets[c.assetId].source;
  const voice = c => src(c)?.role === 'vocals';
  const identity = c => src(c)?.stemSetId;
  const voices = here.filter(voice);
  const latest = Math.max(...voices.map(c => c.timelineStartBeat));
  const leads = voices.filter(c => c.timelineStartBeat === latest);
  if (!leads.length || !identity(leads[0]) || new Set(leads.map(identity)).size !== 1) {
    throw Error('Choose a position inside one unmuted vocal source.');
  }
  checkDevelopmentTiming(state);
  const lead = leads[0];
  const sameVoice = c => voice(c) && identity(c) === identity(lead);
  const removed = state.clips.filter(c => voice(c) && !sameVoice(c));
  const retained = state.clips.filter(c => !removed.includes(c));
  const solo = !removed.length;
  if (retained.length > EXPORT_CLIP_LIMIT) throw Error('The remaining clips exceed the export limit.');
  const motifs = audible.filter(sameVoice).sort((a, b) =>
    Number(b === lead) - Number(a === lead) || a.timelineStartBeat - b.timelineStartBeat);
  const slots = [];
  const windows = removed.filter(c => audible.includes(c)).sort((a,b) => a.timelineStartBeat - b.timelineStartBeat);
  for (const c of windows) {
    if (slots.length >= EXPORT_CLIP_LIMIT - retained.length) break;
    if (retained.some(r => voice(r) && overlaps(r, c)) || slots.some(s => overlaps(s.window, c))) continue;
    const choices = motifs.filter(m => m.durationBeats <= c.durationBeats + 1e-7
      && !retained.some(r => r.trackIndex === m.trackIndex && overlaps(r, c)));
    if (choices.length) slots.push({ window: c, choices: choices.slice(0, 4) });
  }
  if (solo) {
    // Recut only short responses or existing low echoes, in their own lanes.
    // Keep every clip crossing the marker and every longer lead intact.
    for (const window of motifs) {
      if (here.includes(window) || window.durationBeats < 1) continue;
      if (window.pitchSemitones !== -12 && window.durationBeats > 2 * state.transport.timeSignature[0]) continue;
      const middle = window.timelineStartBeat + window.durationBeats / 2;
      const words = lanes.get(window.trackIndex).words.filter(w => w.clipId === window.id);
      // Prefer a gap between words near the middle. Never cut inside a known word.
      const gaps = words.slice(1).flatMap((word, i) => {
        const left = words[i].endBeat;
        return left <= word.startBeat ? [(left + word.startBeat) / 2] : [];
      }).filter(t => Math.abs(t - middle) <= window.durationBeats / 4)
        .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
      const split = gaps[0] ?? middle;
      if (words.some(w => w.startBeat < split && w.endBeat > split)) continue;
      const first = split - window.timelineStartBeat;
      const pitches = window.pitchSemitones === 0 ? [0, -12] : [window.pitchSemitones];
      const choices = pitches.flatMap(pitchSemitones => [
        { ...window, pitchSemitones, durationBeats: first },
        { ...window, pitchSemitones, timelineStartBeat: split, durationBeats: end(window) - split },
      ]);
      slots.push({ window, choices });
    }
    if (!slots.length) throw Error('No other short vocal or octave echo is available to vary. The marked vocal stays intact.');
  }
  // Union of unmuted clip spans, so layered stems never double-count.
  // This describes arrangement coverage even when peaks aren't available.
  function coverage(window, role) {
    let cursor = window.timelineStartBeat;
    let beats = 0;
    const parts = audible.filter(c => src(c)?.role === role && overlaps(c, window))
      .sort((a, b) => a.timelineStartBeat - b.timelineStartBeat);
    for (const part of parts) {
      beats += Math.max(0, Math.min(end(window), end(part)) - Math.max(cursor, part.timelineStartBeat));
      cursor = Math.max(cursor, end(part));
    }
    return round(beats / window.durationBeats);
  }
  // Read whole score bars touching each span. A missing lane reading
  // invalidates that half, even when another lane has known activity.
  function density(window, parts) {
    const step = moment.score.beatsPerBar ?? state.transport.timeSignature[0];
    const first = Math.floor(window.timelineStartBeat / step);
    const stop = Math.ceil((end(window) - 1e-7) / step);
    function mean(from, to) {
      let total = 0;
      for (let bar = from; bar < to; bar++) {
        let busiest = 0;
        for (const part of parts) {
          if (part.timelineStartBeat >= (bar + 1) * step || end(part) <= bar * step) continue;
          const value = lanes.get(part.trackIndex).cells.density[bar];
          if (value == null || value === NO_CELL) return null;
          busiest = Math.max(busiest, value);
        }
        total += busiest;
      }
      return to > from ? Math.round(10 * total / (to - from)) / 10 : null;
    }
    const middle = (first + stop) / 2;
    return { early: mean(first, Math.ceil(middle)), late: mean(Math.floor(middle), stop) };
  }
  const backing = audible.filter(c => !voice(c));
  const rows = slots.map(({window, choices}) => ({
    start: round(window.timelineStartBeat), beats: round(window.durationBeats),
    density: density(window, backing.filter(c => overlaps(c, window))),
    drums: coverage(window, 'drums'), bass: coverage(window, 'bass'),
    choices: choices.map(m => ({
      start: round(m.timelineStartBeat), beats: round(m.durationBeats),
      density: density(m, [m]),
      phrases: lanes.get(m.trackIndex).phrases.filter(p => p.clipId === m.id && p.endBeat > m.timelineStartBeat && p.startBeat < end(m)).length,
      pitch: m.pitchSemitones, gain: m.clipGainDb,
    })),
  }));
  const plan = { solo, anchor: at, bpm: state.transport.masterBpm, bpb: state.transport.timeSignature[0], slots: rows };
  const local = [];
  let previous = null;
  for (const [slot, { choices }] of slots.entries()) {
    if (solo) {
      if (slot % 3 === 2) continue;
      const choice = slot % 2 ? choices.length - 1 : 0;
      const delay = slot % 2 && choices[0].durationBeats >= 0.5 ? 0.5 : 0;
      local.push({ slot, choice, delay, db: choices[choice].pitchSemitones === -12 ? -5 : -2 });
      continue;
    }
    // Prefer a complete phrase and alternate motifs. Keep every third opening free.
    if (slot % 3 === 2) continue;
    const best = choices.map((m, i) => ({ i, value: m.durationBeats
      + (rows[slot].choices[i].phrases ? 2 : 0) - (previous === m ? 1000 : 0) }))
      .sort((a,b) => b.value - a.value)[0];
    previous = choices[best.i];
    local.push({ slot, choice: best.i, db: -3 });
  }
  return { title: src(lead).title || 'Vocal', plan, slots, removed, local };
}

// Only the local catalogue can supply a clip, lane or source. A rejected edit
// cannot change the original project or publish a partially built copy.
export function variationCommands(edit, recipe, fills) {
  if (!Array.isArray(fills) || fills.length > recipe.slots.length) throw Error('Invalid number of fills.');
  if (recipe.plan.solo && !fills.length) throw Error('No vocal responses were selected. The arrangement is unchanged.');
  const commands = recipe.removed.map(c => ({ name: 'deleteClip', args: { clipId: c.id } }));
  const used = new Set();
  for (const fill of fills) {
    const { slot, choice, db, delay = 0 } = fill ?? {};
    const entry = recipe.slots[slot];
    const motif = entry?.choices?.[choice];
    if (!Number.isInteger(slot) || !Number.isInteger(choice) || !motif || used.has(slot)
      || ![0, 0.5, 1].includes(delay) || delay + motif.durationBeats > entry.window.durationBeats + 1e-7
      || !Number.isFinite(db) || db < -12 || db > 0 || Object.keys(fill).some(k => !['slot','choice','db','delay'].includes(k))) {
      throw Error('The proposed fill is outside the available choices.');
    }
    used.add(slot);
    const startBeat = entry.window.timelineStartBeat + delay;
    const clipId = recipe.plan.solo ? motif.id : 'return-' + slot + '-' + motif.id;
    if (recipe.plan.solo) {
      const tail = motif.timelineStartBeat > entry.window.timelineStartBeat;
      commands.push({ name: 'trimClip', args: { clipId, edge: tail ? 'start' : 'end',
        deltaBeats: tail ? motif.timelineStartBeat - entry.window.timelineStartBeat : motif.durationBeats - entry.window.durationBeats } });
      commands.push({ name: 'moveClip', args: { clipId, newTrackIndex: motif.trackIndex, newStartBeat: startBeat } });
      if (motif.pitchSemitones !== entry.window.pitchSemitones) {
        commands.push({ name: 'setClipPitch', args: { clipId, semitones: motif.pitchSemitones, preserveFormants: false } });
      }
    } else {
      commands.push({ name: 'duplicateClip', args: { clipId: motif.id, newClipId: clipId, startBeat } });
    }
    commands.push({ name: 'setClipGain', args: { clipId, gainDb: Math.max(-24, motif.clipGainDb + db) } });
  }
  const scratch = edit.scratch();
  for (let i = 0; i < commands.length; i += 64) scratch.run({ name: 'batch', args: { commands: commands.slice(i, i + 64) } });
  if (scratch.state.clips.length > EXPORT_CLIP_LIMIT) throw Error('The variation exceeds the export limit.');
  checkDevelopmentTiming(scratch.state, true);
  return commands;
}
