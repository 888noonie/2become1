// OPERATION FIRST HEARING: the excerpt measures on generated signals.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareCandidates, describeMeasures, envelopeDb, measureExcerpt, peakOf, runsWhere,
} from '../../../src/twobecomeone/studio_static/js/arrangement/audition.js';

const SR = 48000;
const BPM = 120; // 0.5 s per beat, 2 s per bar
const frame = (beat) => Math.round(beat * 0.5 * SR);

/** Drum-like noise hits on every beat over [fromBeat, toBeat), with a linear gain shape. */
function drums(total, fromBeat, toBeat, shape = () => 1, seed = 7) {
  const out = new Float32Array(total);
  let x = seed;
  for (let i = frame(fromBeat); i < Math.min(total, frame(toBeat)); i += 1) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const inBeat = (i % (SR / 2)) / SR; // seconds into the beat
    out[i] = 0.4 * ((x / 2147483648) * 2 - 1) * Math.exp(-inBeat * 12) * shape(i / SR / 0.5);
  }
  return out;
}

function tone(total, fromBeat, toBeat, amp = 0.2, hz = 220) {
  const out = new Float32Array(total);
  for (let i = frame(fromBeat); i < Math.min(total, frame(toBeat)); i += 1) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR);
  return out;
}

const sum = (...xs) => xs.reduce((acc, x) => acc.map((v, i) => v + x[i]), new Float32Array(xs[0].length));
const st = (x) => ({ l: x, r: x });
const fadeOut = (from, to) => (b) => (b < from ? 1 : b >= to ? 0 : (to - b) / (to - from));
const fadeIn = (from, to) => (b) => (b < from ? 0 : b >= to ? 1 : (b - from) / (to - from));

// The Maestro handoff, as it was written: A's drums fade out over the last 2
// beats before beat 16, B's drums fade in over the next 4.
function handoff({ overlap = false } = {}) {
  const total = frame(24);
  const a = overlap ? drums(total, 0, 20, fadeOut(16, 20)) : drums(total, 0, 16, fadeOut(14, 16));
  const b = drums(total, 16, 24, fadeIn(16, 20), 99);
  const vocalsA = tone(total, 0, 8, 0.15, 330);
  const vocalsB = tone(total, 8, 16, 0.15, 220);
  const drumBus = sum(a, b);
  return { mix: st(sum(drumBus, vocalsA, vocalsB)), buses: { drums: st(drumBus), vocalsA: st(vocalsA), vocalsB: st(vocalsB) } };
}

const base = { sampleRate: SR, bpm: BPM, beatsPerBar: 4, window: { startBeat: 4, endBeat: 24 } };

test('envelope, peak and runs measure what was generated', () => {
  const x = tone(SR, 0, 1, 0.5);
  const env = envelopeDb([x, x], SR, 0, SR);
  assert.equal(env.db.length, 20);
  assert.ok(Math.abs(env.db[3] - 20 * Math.log10(0.5 / Math.SQRT2)) < 0.1, `${env.db[3]}`); // sine RMS
  assert.ok(env.db[19] < -100, 'the second half-second is silent');
  const p = peakOf([new Float32Array([0.2, -1, 0.5]), new Float32Array([0, 0.9995, Number.NaN])]);
  assert.equal(p.overs, 2);
  assert.equal(p.nonFinite, 1);
  assert.deepEqual(runsWhere(6, (k) => k === 1 || k === 2 || k === 5), [{ from: 1, to: 3 }, { from: 5, to: 6 }]);
});

test('two fades that meet at zero are a measured drum dropout; a crossfade is not', () => {
  const marks = { handoffBeat: 16, entrances: [{ bus: 'drums', beat: 16, label: 'the B drums' }, { bus: 'vocalsB', beat: 8, label: 'the B vocals', alone: true }] };
  const gap = measureExcerpt({ ...handoff(), ...base, marks });
  assert.ok(gap.problems.includes('DRUM_DROPOUT'), JSON.stringify(gap.findings));
  assert.ok(gap.drums.gapSeconds >= 0.2, `gap ${gap.drums.gapSeconds}`);
  assert.ok(gap.drums.lowestBelowReferenceDb <= -20, `${gap.drums.lowestBelowReferenceDb}`);
  const xf = measureExcerpt({ ...handoff({ overlap: true }), ...base, marks });
  assert.ok(!xf.problems.includes('DRUM_DROPOUT'), JSON.stringify(xf.findings));
  assert.equal(xf.drums.gapSeconds, 0);
  assert.ok(xf.drums.lowestBelowReferenceDb > -12, `${xf.drums.lowestBelowReferenceDb}`);
  assert.equal(gap.vocalOverlapSeconds, 0);
  assert.equal(gap.samplesAtFullScale, 0);
  const b = gap.entrances.find((e) => e.label === 'the B vocals');
  assert.ok(Math.abs(b.delaySec) <= 0.1, `entrance ${b.delaySec}`);

  const verdict = compareCandidates([{ label: 'as planned', measures: gap }, { label: 'with a drum crossfade', measures: xf }]);
  assert.equal(verdict.choice.label, 'with a drum crossfade');
  assert.match(verdict.reason, /drum dropout/);
  assert.match(describeMeasures(gap), /drums \d+(\.\d)? dB down for/);
});

test('a break the plan chose is named, not penalised', () => {
  const marks = { handoffBeat: 16, breaks: [{ bus: 'drums', fromBeat: 14, toBeat: 18, reason: 'The drums drop out, then return' }] };
  const m = measureExcerpt({ ...handoff(), ...base, marks });
  assert.ok(!m.problems.includes('DRUM_DROPOUT'));
  assert.equal(m.drums.chosen, true);
  assert.ok(m.findings.some((f) => f.code === 'CHOSEN_DRUM_BREAK'));
  // The same gap outside the declared span is still a fault.
  const elsewhere = measureExcerpt({ ...handoff(), ...base, marks: { handoffBeat: 16, breaks: [{ bus: 'drums', fromBeat: 4, toBeat: 8 }] } });
  assert.ok(elsewhere.problems.includes('DRUM_DROPOUT'));
});

test('silence, overlap, clipping, a late entrance and a level jump are each measured', () => {
  const total = frame(24);
  const vocalsA = tone(total, 4, 16, 0.2, 330);
  const vocalsB = tone(total, 8, 16, 0.2, 220);
  const hot = tone(total, 16, 24, 1.2, 110);
  const mix = sum(vocalsA, vocalsB, hot); // beats 0-4 silent before the window? window starts at 4
  const m = measureExcerpt({
    mix: st(mix), buses: { vocalsA: st(vocalsA), vocalsB: st(vocalsB) }, ...base, window: { startBeat: 0, endBeat: 24 },
    marks: { handoffBeat: 16, entrances: [{ bus: 'vocalsB', beat: 7, label: 'the B vocals', alone: true }] },
  });
  assert.ok(m.problems.includes('SILENCE'), 'beats 0-4 are unplanned silence');
  assert.ok(m.problems.includes('VOCAL_OVERLAP'));
  assert.ok(Math.abs(m.vocalOverlapSeconds - 4) < 0.11, `${m.vocalOverlapSeconds}`);
  assert.ok(m.problems.includes('CLIPPING'));
  assert.ok(m.problems.includes('LEVEL_JUMP'), `${m.handoff.mixStepDb}`);
  const late = m.entrances[0];
  assert.ok(Math.abs(late.delaySec - 0.5) < 0.06, `B vocals placed at beat 7 sound at beat 8: ${late.delaySec}`);
  assert.ok(m.findings.some((f) => f.code === 'ENTRANCE_OFFSET'));
  // A deliberate silence is a note, not a problem.
  const chosen = measureExcerpt({
    mix: st(mix), buses: {}, ...base, window: { startBeat: 0, endBeat: 16 },
    marks: { breaks: [{ bus: 'mix', fromBeat: 0, toBeat: 4 }] },
  });
  assert.ok(!chosen.problems.includes('SILENCE'));
  assert.ok(chosen.findings.some((f) => f.code === 'CHOSEN_SILENCE'));
});

test('a tie keeps the requested candidate: a repair never wins for nothing', () => {
  const clean = { problems: [], findings: [] };
  const verdict = compareCandidates([{ label: 'as planned', measures: clean }, { label: 'with a drum crossfade', measures: clean }]);
  assert.equal(verdict.choice.label, 'as planned');
  const worse = compareCandidates([{ label: 'as planned', measures: { problems: ['DRUM_DROPOUT'] } }, { label: 'alt', measures: { problems: ['DRUM_DROPOUT', 'CLIPPING'] } }]);
  assert.equal(worse.choice.label, 'as planned');
});

test('Codex round 1: every gap is classified, silent drums are named, a shared-bus entrance is not timed', () => {
  // A declared break at 14-17 and an accidental gap at 18.5-19.5, both inside the handoff bars.
  const total = frame(24);
  const shape = (b) => ((b >= 14 && b < 17) || (b >= 18.5 && b < 19.5) ? 0 : 1);
  const d = drums(total, 0, 24, shape);
  const m = measureExcerpt({ mix: st(d), buses: { drums: st(d) }, ...base, marks: { handoffBeat: 16, breaks: [{ bus: 'drums', fromBeat: 14, toBeat: 17 }] } });
  assert.ok(m.findings.some((f) => f.code === 'CHOSEN_DRUM_BREAK'), JSON.stringify(m.findings));
  assert.ok(m.problems.includes('DRUM_DROPOUT'), 'the accidental gap beside the break is still a dropout');
  const silent = new Float32Array(total);
  const quiet = measureExcerpt({ mix: st(tone(total, 0, 24)), buses: { drums: st(silent) }, ...base, marks: { handoffBeat: 16 } });
  assert.ok(quiet.problems.includes('DRUMS_SILENT'), JSON.stringify(quiet.findings));
  // Outgoing drums until 13.5 on the same bus: B's entrance at 12 is not timed from A's hits.
  const out = drums(total, 0, 13.5);
  const shared = measureExcerpt({ mix: st(out), buses: { drums: st(out) }, ...base, marks: { handoffBeat: 16, entrances: [{ bus: 'drums', beat: 12, label: 'the B drums', alone: true }] } });
  assert.equal(shared.entrances[0].delaySec, null);
  assert.equal(shared.entrances[0].measured, false);
});

test('Codex round 1: a handoff without a bar either side is reported as not measured', () => {
  const x = handoff();
  const m = measureExcerpt({ ...x, ...base, window: { startBeat: 15.98, endBeat: 24 }, marks: { handoffBeat: 16 } });
  assert.equal(m.handoff.measured, false);
  assert.ok(!m.problems.includes('LEVEL_JUMP'));
  assert.ok(m.findings.some((f) => f.code === 'HANDOFF_NOT_COVERED'));
});

test('Codex round 1: a candidate that trades one problem for another does not win, and silence is worded as a threshold', () => {
  const v = compareCandidates([
    { label: 'as planned', measures: { problems: ['DRUM_DROPOUT', 'SILENCE'] } },
    { label: 'with a drum crossfade', measures: { problems: ['LEVEL_JUMP'] } },
  ]);
  assert.equal(v.choice.label, 'as planned');
  assert.match(v.reason, /added level jump/);
  const total = frame(24);
  // A steady -53.5 dBFS mix is a level reading, not a hole (Codex round 2).
  const low = tone(total, 0, 24, 0.003);
  const steady = measureExcerpt({ mix: st(low), buses: {}, ...base, marks: {} });
  assert.ok(!steady.problems.includes('SILENCE'), JSON.stringify(steady.findings));
  // A hole in a louder mix is, and it is worded as a threshold.
  const holed = sum(tone(total, 0, 10, 0.2), tone(total, 12, 24, 0.2));
  const m = measureExcerpt({ mix: st(holed), buses: {}, ...base, marks: {} });
  const f = m.findings.find((x) => x.code === 'SILENCE');
  assert.ok(f, JSON.stringify(m.findings));
  assert.match(f.text, /below -50 dBFS/);
  assert.doesNotMatch(f.text, /silent/);
});

test('Codex round 2: a gap that runs past a declared break is split, and the comparison counts per code', () => {
  const total = frame(24);
  // Declared break 14-16; the drums stay out until 17.5, 1.5 beats past it.
  const d = drums(total, 0, 24, (b) => (b >= 14 && b < 17.5 ? 0 : 1));
  const m = measureExcerpt({ mix: st(d), buses: { drums: st(d) }, ...base, marks: { handoffBeat: 16, breaks: [{ bus: 'drums', fromBeat: 14, toBeat: 16 }] } });
  assert.ok(m.findings.some((f) => f.code === 'CHOSEN_DRUM_BREAK'), JSON.stringify(m.findings));
  assert.ok(m.problems.includes('DRUM_DROPOUT'), 'the overrun past the break is a dropout of its own');
  const v = compareCandidates([
    { label: 'as planned', measures: { problems: ['DRUM_DROPOUT', 'DRUM_DROPOUT'] } },
    { label: 'with a drum crossfade', measures: { problems: ['DRUM_DROPOUT'] } },
  ]);
  assert.equal(v.choice.label, 'with a drum crossfade');
  assert.match(v.reason, /removed 1 of 2 drum dropouts and added none/);
});

test('Codex round 2: 135 BPM with exactly a bar either side is covered; one loud beat is not silent drums', () => {
  const sr = SR;
  const bpm = 135;
  const spb = 60 / bpm;
  const total = Math.round(8 * spb * sr);
  const x = new Float32Array(total).map((_, i) => 0.2 * Math.sin(i / 9));
  const m = measureExcerpt({ mix: st(x), buses: {}, sampleRate: sr, bpm, beatsPerBar: 4, window: { startBeat: 0, endBeat: 8 }, marks: { handoffBeat: 4 } });
  assert.equal(m.handoff.measured, true, JSON.stringify(m.handoff));
  const one = new Float32Array(frame(24));
  for (let i = frame(4); i < frame(5); i += 1) one[i] = 0.3 * Math.sin(i / 7);
  const sparse = measureExcerpt({ mix: st(one), buses: { drums: st(one) }, ...base, marks: { handoffBeat: 16 } });
  // Not "below the floor throughout": the drums did sound. Stopping after one
  // beat and staying out across the handoff is measured as a dropout.
  assert.ok(!sparse.problems.includes('DRUMS_SILENT'), JSON.stringify(sparse.findings));
  assert.ok(sparse.problems.includes('DRUM_DROPOUT'), JSON.stringify(sparse.findings));
});

test('Codex round 3: the handoff averages split at the exact sample; timing needs a lone clip; losing a measure is not a repair', () => {
  const bpm = 135;
  const spb = 60 / bpm;
  const at = Math.round(4 * spb * SR);
  const n = Math.round(8 * spb * SR);
  const step = new Float32Array(n).map((_, i) => (i < at ? 0.001 : 0.5));
  const m = measureExcerpt({ mix: st(step), buses: {}, sampleRate: SR, bpm, beatsPerBar: 4, window: { startBeat: 0, endBeat: 8 }, marks: { handoffBeat: 4 } });
  assert.ok(Math.abs(m.handoff.mixBeforeDb - -60) < 0.15, JSON.stringify(m.handoff));
  assert.ok(Math.abs(m.handoff.mixAfterDb - 20 * Math.log10(0.5)) < 0.15, JSON.stringify(m.handoff));
  // Without the caller saying the clip is alone on its lanes, no onset is claimed.
  const total = frame(24);
  const hit = drums(total, 12.7, 13.5);
  const shared = measureExcerpt({ mix: st(hit), buses: { drums: st(hit) }, ...base, marks: { handoffBeat: 16, entrances: [{ bus: 'drums', beat: 12, label: 'the B drums' }] } });
  assert.equal(shared.entrances[0].firstSoundBeat, null);
  // A quiet floor that turns a dropout into "unmeasurable" does not win.
  const stop = drums(total, 0, 24, (b) => (b < 14 ? 1 : 0));
  const floor = sum(stop, new Float32Array(total).fill(0.0003));
  const a = measureExcerpt({ mix: st(stop), buses: { drums: st(stop) }, ...base, marks: { handoffBeat: 16 } });
  const b = measureExcerpt({ mix: st(floor), buses: { drums: st(floor) }, ...base, marks: { handoffBeat: 16 } });
  assert.ok(a.problems.includes('DRUM_DROPOUT'), JSON.stringify(a.drums));
  assert.equal(compareCandidates([{ label: 'as planned', measures: a }, { label: 'with a drum crossfade', measures: b }]).choice.label, 'as planned');
});
