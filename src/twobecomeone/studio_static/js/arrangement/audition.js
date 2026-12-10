// js/arrangement/audition.js — measure a rendered candidate excerpt.
//
// OPERATION FIRST HEARING. The Producer renders a candidate arrangement through
// the export path (compileRenderPlan + renderOffline, see
// DawSession.renderExcerpt) and this module measures the PCM that came back.
// Nothing here renders, edits or decides taste. Every number is a signal
// measurement of the excerpt: levels in 50 ms frames, peaks, and where a lane
// group is silent. A chosen break is named by the plan and is not a fault.
//
// Inputs are plain Float32Arrays at the plan's sample rate, so the same
// functions run in Node tests on generated signals and in the browser on the
// real bounce.

export const FRAME_SEC = 0.05;
/** A 50 ms frame of the mix below this is silence. */
export const SILENCE_DBFS = -50;
/** A lane group this far below its own running level has dropped out. */
export const DROPOUT_DB = 12;
/** Shorter gaps are a transient or a drum hit's decay, not a dropout. */
export const MIN_GAP_SEC = 0.2;
/** The space between sparse hits is not silence; an edit's hole is longer. */
export const MIN_SILENCE_SEC = 0.5;
/** Both vocal groups within this of their own loud level count as singing together. */
export const VOCAL_ACTIVE_DB = 12;
export const VOCAL_FLOOR_DBFS = -45;
export const VOCAL_OVERLAP_SEC = 0.5;
/** Level step across a handoff that is reported as a jump. */
export const LEVEL_JUMP_DB = 6;
/** Sample magnitude counted as full scale. */
export const FULL_SCALE = 0.999;
export const ENTRANCE_TOLERANCE_SEC = 0.1;
const FLOOR_DB = -120;

const db = (power) => (power > 1e-12 ? 10 * Math.log10(power) : FLOOR_DB);
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : v);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);

/** RMS level (dBFS) of every 50 ms frame of [startFrame, endFrame) across channels. */
export function envelopeDb(channels, sampleRate, startFrame = 0, endFrame = null, frameSec = FRAME_SEC) {
  const end = endFrame ?? channels[0].length;
  const hop = Math.max(1, Math.round(frameSec * sampleRate));
  const count = Math.max(0, Math.floor((end - startFrame) / hop));
  const out = new Float64Array(count);
  for (let k = 0; k < count; k += 1) {
    let sum = 0;
    const a = startFrame + k * hop;
    for (const ch of channels) {
      for (let i = a; i < a + hop; i += 1) {
        const v = ch[i] ?? 0;
        sum += v * v;
      }
    }
    out[k] = db(sum / (hop * channels.length));
  }
  return { db: out, hop, startFrame, sampleRate, frameSec: hop / sampleRate };
}

/** Peak, samples at full scale and non-finite samples over [startFrame, endFrame). */
export function peakOf(channels, startFrame = 0, endFrame = null) {
  const end = endFrame ?? channels[0].length;
  let peak = 0;
  let overs = 0;
  let nonFinite = 0;
  for (const ch of channels) {
    for (let i = startFrame; i < end; i += 1) {
      const v = ch[i];
      if (!Number.isFinite(v)) { nonFinite += 1; continue; }
      const a = Math.abs(v);
      if (a > peak) peak = a;
      if (a >= FULL_SCALE) overs += 1;
    }
  }
  return { peak, peakDbfs: peak > 0 ? 20 * Math.log10(peak) : -Infinity, overs, nonFinite };
}

/** Contiguous runs of frames where `pred(k)` holds: [{from, to}) in frame indices. */
export function runsWhere(count, pred) {
  const out = [];
  let from = -1;
  for (let k = 0; k < count; k += 1) {
    if (pred(k)) { if (from < 0) from = k; } else if (from >= 0) { out.push({ from, to: k }); from = -1; }
  }
  if (from >= 0) out.push({ from, to: count });
  return out;
}

function percentile(values, p) {
  const v = [...values].filter((x) => x > FLOOR_DB).sort((a, b) => a - b);
  if (!v.length) return FLOOR_DB;
  return v[Math.min(v.length - 1, Math.max(0, Math.round(p * (v.length - 1))))];
}

/** Energy average over a centred span of `width` frames: drum hits decay
 *  between beats, so continuity is read over one beat, not one 50 ms frame. */
export function smoothDb(env, width) {
  const n = env.length;
  const half = Math.max(0, Math.floor(width / 2));
  const power = Array.from(env, (v) => 10 ** (v / 10));
  const prefix = new Float64Array(n + 1);
  for (let k = 0; k < n; k += 1) prefix[k + 1] = prefix[k] + power[k];
  const out = new Float64Array(n);
  for (let k = 0; k < n; k += 1) {
    const a = Math.max(0, k - half);
    const b = Math.min(n, k + half + 1);
    out[k] = db((prefix[b] - prefix[a]) / (b - a));
  }
  return out;
}

function meanDb(env, from, to) {
  let sum = 0;
  let n = 0;
  for (let k = Math.max(0, from); k < Math.min(env.length, to); k += 1) { sum += 10 ** (env[k] / 10); n += 1; }
  return n ? db(sum / n) : FLOOR_DB;
}

/**
 * Measure one rendered excerpt.
 *
 * @param {object} input
 * @param {{l: Float32Array, r: Float32Array}} input.mix  the full mix bounce
 * @param {Record<string, {l, r}>} input.buses  lane-group bounces (drums, vocalsA, vocalsB)
 * @param {number} input.sampleRate
 * @param {number} input.bpm
 * @param {number} input.beatsPerBar
 * @param {{startBeat: number, endBeat: number}} input.window  measured span
 * @param {{handoffBeat?: number|null, entrances?: Array<{bus, beat, label}>,
 *          breaks?: Array<{bus, fromBeat, toBeat, reason}>}} input.marks
 */
export function measureExcerpt({ mix, buses = {}, sampleRate, bpm, beatsPerBar = 4, window, marks = {} }) {
  const spb = 60 / bpm;
  const frameOf = (beat) => Math.round(beat * spb * sampleRate);
  const startFrame = frameOf(window.startBeat);
  const endFrame = Math.min(frameOf(window.endBeat), mix.l.length);
  const envMix = envelopeDb([mix.l, mix.r], sampleRate, startFrame, endFrame);
  const hopSec = envMix.frameSec;
  const beatAt = (k) => window.startBeat + (k * hopSec) / spb;
  const kAt = (beat) => Math.round(((beat - window.startBeat) * spb) / hopSec);
  const breaks = (marks.breaks ?? []).filter((b) => Number.isFinite(b.fromBeat) && Number.isFinite(b.toBeat));
  const inBreak = (bus, fromBeat, toBeat) => breaks.find((b) => (b.bus === bus || b.bus === 'mix')
    && fromBeat >= b.fromBeat - 0.5 && toBeat <= b.toBeat + 0.5);
  const bar = beatsPerBar;
  const findings = [];
  const out = {
    window: { startBeat: r2(window.startBeat), endBeat: r2(window.endBeat), seconds: r2((endFrame - startFrame) / sampleRate) },
    frameMs: Math.round(hopSec * 1000),
  };

  // Peak and clipping over the excerpt.
  const peak = peakOf([mix.l, mix.r], startFrame, endFrame);
  out.peakDbfs = r2(peak.peakDbfs);
  out.samplesAtFullScale = peak.overs;
  out.nonFiniteSamples = peak.nonFinite;
  if (peak.overs > 0 || peak.nonFinite > 0) {
    findings.push({ code: 'CLIPPING', kind: 'problem', text: `${peak.overs} samples reached full scale (peak ${r2(peak.peakDbfs)} dBFS)` });
  }

  // Silence in the mix: chosen when a plan break covers it.
  // Below the absolute floor AND well below the excerpt's own level: a
  // steady quiet passage is a level reading, not a hole.
  const mixRef = percentile(envMix.db, 0.75);
  const silent = runsWhere(envMix.db.length, (k) => envMix.db[k] < SILENCE_DBFS && envMix.db[k] < mixRef - DROPOUT_DB)
    .filter((run) => (run.to - run.from) * hopSec >= MIN_SILENCE_SEC);
  out.silences = silent.map((run) => {
    const fromBeat = beatAt(run.from);
    const toBeat = beatAt(run.to);
    const chosen = inBreak('mix', fromBeat, toBeat);
    const item = { fromBeat: r2(fromBeat), toBeat: r2(toBeat), seconds: r2((run.to - run.from) * hopSec), chosen: Boolean(chosen) };
    // An absolute threshold: "below -50 dBFS", not a claim that nothing plays.
    findings.push(chosen
      ? { code: 'CHOSEN_SILENCE', kind: 'note', text: `the mix stays below ${SILENCE_DBFS} dBFS for ${item.seconds} s from beat ${item.fromBeat}, inside the break the plan chose` }
      : { code: 'SILENCE', kind: 'problem', text: `the mix stays below ${SILENCE_DBFS} dBFS for ${item.seconds} s from beat ${item.fromBeat}` });
    return item;
  });

  // Loudness of the mix in bar-length bins counted from the excerpt start
  // (not the project's bar lines), and the biggest step between bins.
  const framesPerBar = Math.max(1, Math.round((bar * spb) / hopSec));
  const bars = [];
  for (let k = 0; k + framesPerBar <= envMix.db.length; k += framesPerBar) bars.push(r1(meanDb(envMix.db, k, k + framesPerBar)));
  out.barLoudnessDb = bars;
  let jump = 0;
  for (let i = 1; i < bars.length; i += 1) if (Math.abs(bars[i] - bars[i - 1]) > Math.abs(jump)) jump = bars[i] - bars[i - 1];
  out.largestBarStepDb = r1(jump);

  const busEnv = {};
  for (const [name, pcm] of Object.entries(buses)) busEnv[name] = envelopeDb([pcm.l, pcm.r], sampleRate, startFrame, endFrame).db;

  const handoff = Number.isFinite(marks.handoffBeat) ? marks.handoffBeat : null;
  if (handoff != null) {
    const k = kAt(handoff);
    // The comparison needs a whole bar of excerpt on each side of the handoff,
    // checked in sample frames (half an envelope frame of rounding allowed).
    const barSamples = bar * spb * sampleRate;
    const atSample = frameOf(handoff);
    // Exact: only the rounding of the bar length to whole samples is allowed.
    const covered = Math.round(atSample - barSamples) >= startFrame - 1 && Math.round(atSample + barSamples) <= endFrame + 1;
    if (!covered) {
      out.handoff = { beat: r2(handoff), measured: false };
      findings.push({ code: 'HANDOFF_NOT_COVERED', kind: 'note', text: `the excerpt does not hold a bar either side of the handoff at beat ${r2(handoff)}, so it was not measured` });
    } else {
      // Level balance across the transition: one bar either side, split at
      // the exact handoff sample (not at a rounded 50 ms frame).
      const rmsDb = (from, to) => {
        let sum = 0;
        let n = 0;
        for (const ch of [mix.l, mix.r]) for (let i = Math.max(0, Math.round(from)); i < Math.min(ch.length, Math.round(to)); i += 1) { sum += ch[i] * ch[i]; n += 1; }
        return n ? db(sum / n) : FLOOR_DB;
      };
      const before = rmsDb(Math.max(startFrame, atSample - barSamples), atSample);
      const after = rmsDb(atSample, Math.min(endFrame, atSample + barSamples));
      out.handoff = { beat: r2(handoff), measured: true, mixBeforeDb: r1(before), mixAfterDb: r1(after), mixStepDb: r1(after - before) };
      const breakHere = inBreak('drums', handoff - bar, handoff + bar) || inBreak('mix', handoff - bar, handoff + bar);
      if (Math.abs(after - before) > LEVEL_JUMP_DB && !breakHere) {
        findings.push({ code: 'LEVEL_JUMP', kind: 'problem', text: `the mix moves ${r1(after - before)} dB across the handoff at beat ${r2(handoff)}` });
      }

      // Drum continuity: the drum group's one-beat energy from one bar before
      // to one bar after the handoff, against its own loud level in the excerpt.
      const drums = busEnv.drums && marks.scoreDrums !== false ? smoothDb(busEnv.drums, Math.round(spb / hopSec)) : null;
      if (busEnv.drums && marks.scoreDrums === false) {
        findings.push({ code: 'DRUMS_NOT_SCORED', kind: 'note', text: 'the incoming drums are muted or not part of this take, so drum continuity was not scored' });
      }
      if (drums) {
        // Their own loud level: the upper quartile of the frames where the
        // drums actually sound, so a long stop does not drag the reference down.
        const ref = percentile(Array.from(drums).filter((v) => v > SILENCE_DBFS), 0.75);
        const a = Math.max(0, k - framesPerBar);
        const b = Math.min(drums.length, k + framesPerBar);
        let lowest = Infinity;
        for (let i = a; i < b; i += 1) lowest = Math.min(lowest, drums[i]);
        out.drums = { referenceDb: r1(ref), lowestDb: r1(lowest), lowestBelowReferenceDb: r1(lowest - ref), gapSeconds: 0, gapFromBeat: null, gaps: [] };
        let loudest = -Infinity;
        for (let i = 0; i < drums.length; i += 1) loudest = Math.max(loudest, drums[i]);
        if (loudest <= SILENCE_DBFS) {
          // Drums are on the lanes but the group stays below the floor throughout.
          const chosen = inBreak('drums', window.startBeat, window.endBeat);
          out.drums.silent = true;
          findings.push(chosen
            ? { code: 'CHOSEN_DRUM_BREAK', kind: 'note', text: 'the drums stay below the silence level across the excerpt, inside the break this plan chose' }
            : { code: 'DRUMS_SILENT', kind: 'problem', text: `the drums stay below ${SILENCE_DBFS} dBFS across the excerpt although drum clips are on the lanes` });
        } else {
          // Every qualifying gap is classified on its own: a chosen break
          // beside an accidental dropout does not hide the dropout.
          // A run is split at declared break edges: the part inside a break
          // is chosen, the part outside is judged on its own length.
          // Exact declared edges: a measured overrun past the break is not
          // credited to it.
          const declared = (k2) => breaks.some((br) => (br.bus === 'drums' || br.bus === 'mix') && beatAt(k2) >= br.fromBeat && beatAt(k2) < br.toBeat);
          const gaps = [];
          for (const run of runsWhere(b - a, (i) => drums[a + i] < ref - DROPOUT_DB)) {
            let from = a + run.from;
            for (let i = a + run.from + 1; i <= a + run.to; i += 1) {
              if (i < a + run.to && declared(i) === declared(from)) continue;
              const seconds = (i - from) * hopSec;
              if (seconds >= MIN_GAP_SEC) gaps.push({ fromBeat: r2(beatAt(from)), toBeat: r2(beatAt(i)), seconds: r2(seconds), chosen: declared(from) });
              from = i;
            }
          }
          out.drums.gaps = gaps;
          const accidental = gaps.filter((g) => !g.chosen);
          const longest = (list) => list.reduce((m, g) => (g.seconds > (m?.seconds ?? 0) ? g : m), null);
          const worst = longest(accidental) ?? longest(gaps);
          if (worst) {
            out.drums.gapSeconds = worst.seconds;
            out.drums.gapFromBeat = worst.fromBeat;
            out.drums.chosen = worst.chosen;
          }
          for (const g of gaps) {
            // a declared gap is only "chosen" if a break of the plan covers it
            findings.push(g.chosen
              ? { code: 'CHOSEN_DRUM_BREAK', kind: 'note', text: `the drums stop for ${g.seconds} s at beat ${g.fromBeat}: the break this plan chose` }
              : { code: 'DRUM_DROPOUT', kind: 'problem', text: `the drums fall more than ${DROPOUT_DB} dB below their level for ${g.seconds} s at the handoff (beat ${g.fromBeat}, lowest ${r1(ref - lowest)} dB down)` });
          }
        }
      }
    }
  }

  // Vocals singing together: both groups near their own loud level.
  if (busEnv.vocalsA && busEnv.vocalsB) {
    const ra = percentile(busEnv.vocalsA, 0.9);
    const rb = percentile(busEnv.vocalsB, 0.9);
    const active = (env, ref, k) => env[k] > VOCAL_FLOOR_DBFS && env[k] > ref - VOCAL_ACTIVE_DB;
    const n = Math.min(busEnv.vocalsA.length, busEnv.vocalsB.length);
    let both = 0;
    for (let k = 0; k < n; k += 1) if (active(busEnv.vocalsA, ra, k) && active(busEnv.vocalsB, rb, k)) both += 1;
    out.vocalOverlapSeconds = r2(both * hopSec);
    if (both * hopSec >= VOCAL_OVERLAP_SEC) {
      // Summed over the excerpt: bursts or stem bleed count, so this is
      // aggregate activity on both vocal stems, not one continuous duet.
      findings.push({ code: 'VOCAL_OVERLAP', kind: 'problem', text: `both songs' vocal stems are active together for ${r2(both * hopSec)} s in all` });
    }
  }

  // Did each planned entrance start where it was placed?
  out.entrances = [];
  for (const entry of marks.entrances ?? []) {
    const env = busEnv[entry.bus];
    if (!env || !(entry.beat >= window.startBeat && entry.beat < window.endBeat)) continue;
    const k0 = Math.max(0, kAt(entry.beat) - 2);
    // The whole beat before the entrance must be quiet on that bus, not one
    // 50 ms frame that may fall between two drum hits.
    const beatFrames = Math.max(1, Math.round(spb / hopSec));
    let loudest = -Infinity;
    for (let k = Math.max(0, kAt(entry.beat) - beatFrames); k < Math.max(0, kAt(entry.beat) - 1); k += 1) loudest = Math.max(loudest, env[k]);
    const quietBefore = kAt(entry.beat) - beatFrames < 0 ? loudest < SILENCE_DBFS || loudest === -Infinity : loudest < SILENCE_DBFS;
    const twoBeats = 2 * spb * sampleRate;
    const markSample = frameOf(entry.beat);
    const pcm = buses[entry.bus];
    const pcmEnd = Math.min(endFrame, pcm.l.length);
    // Search two beats after the mark, straight from the samples and
    // including a final partial window: a sound that starts later on this bus
    // is not credited to this entrance.
    let onset = null;
    const hop = envMix.hop;
    const scanFrom = Math.max(startFrame, markSample - 2 * hop);
    const scanTo = Math.min(pcmEnd, markSample + Math.round(twoBeats));
    for (let a = scanFrom; a < scanTo && onset == null; a += hop) {
      const b = Math.min(scanTo, a + hop);
      let sum = 0;
      for (const ch of [pcm.l, pcm.r]) for (let i = a; i < b; i += 1) sum += ch[i] * ch[i];
      if (db(sum / ((b - a) * 2)) >= SILENCE_DBFS) onset = (a - startFrame) / hop;
    }
    // On a bus that is already sounding (the outgoing drums share the drum
    // group), the first sound cannot be told apart from the clip before it.
    const coveredAfter = pcmEnd - markSample >= Math.round(twoBeats) - 1;
    // Timed only when the caller says the clip is alone on its lanes there.
    if (!quietBefore || entry.alone !== true || !coveredAfter) {
      out.entrances.push({ label: entry.label, plannedBeat: r2(entry.beat), firstSoundBeat: null, delaySec: null, quietBefore, measured: false,
        why: !coveredAfter ? 'the excerpt ends within two beats of it' : 'another clip shares its lanes there' });
      continue;
    }
    const delaySec = onset == null ? null : r2(((beatAt(onset) - entry.beat) * spb));
    out.entrances.push({ label: entry.label, plannedBeat: r2(entry.beat), firstSoundBeat: onset == null ? null : r2(beatAt(onset)), delaySec, quietBefore, measured: onset != null });
    if (onset == null) {
      findings.push({ code: 'ENTRANCE_NOT_HEARD', kind: 'note', text: `${entry.label} stays below ${SILENCE_DBFS} dBFS for two beats after beat ${r2(entry.beat)}` });
    } else if (Math.abs(delaySec) > ENTRANCE_TOLERANCE_SEC) {
      findings.push({ code: 'ENTRANCE_OFFSET', kind: 'note', text: `${entry.label} is first heard ${delaySec} s ${delaySec > 0 ? 'after' : 'before'} its planned beat` });
    }
  }

  out.findings = findings;
  out.problems = findings.filter((f) => f.kind === 'problem').map((f) => f.code);
  return out;
}

/**
 * Compare measured candidates. Fewer measured problems wins; on a tie the
 * first candidate (the one the musician or the plan asked for) stays, so a
 * repair never replaces a creative choice for nothing. This is a technical
 * comparison, not a taste score.
 */
function countCodes(codes) {
  const out = new Map();
  for (const code of codes) out.set(code, (out.get(code) ?? 0) + 1);
  return out;
}

/**
 * Compare measured candidates, code by code. An alternative wins only when it
 * has fewer measured problems AND no code occurs more often than in the first
 * candidate; otherwise the first (the take that was asked for) stays, so a
 * repair never trades one fault for another. Not a taste score.
 */
export function compareCandidates(candidates) {
  const scored = candidates.filter((c) => c && c.measures);
  if (!scored.length) return { choice: null, reason: 'nothing was measured' };
  const first = scored[0];
  const name = (code) => code.toLowerCase().replace(/_/g, ' ');
  const say = (list) => list.map(({ code, n, of }) => (of > 1 || n > 1 ? `${n} of ${of} ${name(code)}s` : name(code))).join(', ');
  const base = countCodes(first.measures.problems);
  let best = null;
  const notes = [];
  // A measure the first candidate had must still be there: an alternative
  // cannot win by making its drums unmeasurable.
  const available = (m) => ({ drums: Boolean(m.drums) && !m.drums.silent, handoff: m.handoff?.measured === true });
  for (const c of scored.slice(1)) {
    const had = available(first.measures);
    const has = available(c.measures);
    const lost = Object.keys(had).filter((key) => had[key] && !has[key]);
    if (lost.length) {
      notes.push(`${c.label} could not be measured the same way (${lost.join(', ')})`);
      continue;
    }
    const mine = countCodes(c.measures.problems);
    const removed = [];
    const added = [];
    for (const code of new Set([...base.keys(), ...mine.keys()])) {
      const was = base.get(code) ?? 0;
      const now = mine.get(code) ?? 0;
      if (now < was) removed.push({ code, n: was - now, of: was });
      if (now > was) added.push({ code, n: now - was, of: now });
    }
    if (added.length) {
      notes.push(`${c.label} removed ${removed.length ? say(removed) : 'nothing'} but added ${say(added)}`);
      continue;
    }
    if (removed.length && c.measures.problems.length < (best ?? { c: first }).c.measures.problems.length) best = { c, removed };
    else notes.push(`${c.label} did not measure fewer problems`);
  }
  if (best) return { choice: best.c, removed: best.removed.map((r) => r.code), added: [], reason: `it removed ${say(best.removed)} and added none` };
  return {
    choice: first,
    removed: [],
    added: [],
    reason: notes.length ? notes.join('; ') : first.measures.problems.length ? 'there was no alternative to compare' : 'it measured no problems',
  };
}

/** One plain sentence of the numbers that matter for a reply. */
export function describeMeasures(m) {
  const parts = [`peak ${m.peakDbfs} dBFS`, `${m.samplesAtFullScale} samples at full scale`];
  if (m.drums?.silent) parts.push(`drums below ${SILENCE_DBFS} dBFS throughout the excerpt`);
  else if (m.drums) {
    parts.push(m.drums.gapSeconds
      ? `drums ${-m.drums.lowestBelowReferenceDb} dB down for ${m.drums.gapSeconds} s at the handoff${m.drums.chosen ? ' (the chosen break)' : ''}`
      : `drums never more than ${-m.drums.lowestBelowReferenceDb} dB below their level at the handoff`);
  }
  if (m.handoff?.measured) parts.push(`mix ${m.handoff.mixStepDb >= 0 ? '+' : ''}${m.handoff.mixStepDb} dB across the handoff`);
  else if (m.handoff) parts.push('the excerpt did not hold a full bar on both sides of the handoff, so the handoff was not measured');
  if (Number.isFinite(m.vocalOverlapSeconds)) parts.push(`both vocal stems active together ${m.vocalOverlapSeconds} s in all`);
  const late = (m.entrances ?? []).filter((e) => e.delaySec != null);
  if (late.length) parts.push(late.map((e) => `${e.label} first heard ${e.delaySec >= 0 ? '+' : ''}${e.delaySec} s from its beat`).join(', '));
  const silent = (m.silences ?? []).filter((s) => !s.chosen);
  if (silent.length) parts.push(`${silent.length} unplanned span${silent.length === 1 ? '' : 's'} below ${SILENCE_DBFS} dBFS`);
  return parts.join(', ');
}
