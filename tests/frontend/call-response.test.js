// tests/frontend/call-response.test.js — Call & Response v1 (CR-1).
//
// Every test builds a real ProjectState with makeAsset/makeClip and synthetic
// browser peaks, then reads findCallResponse's result. The hand-written peaks
// are the same shape the canvas caches, so the score matrix reads them exactly
// as it would in the Studio. No DOM, no AudioContext, no model.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BREATH_MIN_BEATS,
  CALL_RESPONSE_VERSION,
  FADE_IN_BEATS,
  FADE_OUT_BEATS,
  FIT_BAND_HIGH,
  FIT_BAND_LOW,
  FIT_HARD_LOW,
  FULL_BREAK_PENALTY,
  MAX_PROPOSALS,
  MIN_OPENING_BEATS,
  MIN_SCORE,
  MIN_WORD_CONFIDENCE,
  PAD_AFTER_SEC,
  PAD_BEFORE_SEC,
  REJECTION_CODES,
  REUSE_PENALTY,
  TAIL_MIN_BEATS,
  answerPhrases,
  findCallResponse,
} from '../../src/twobecomeone/studio_static/js/arrangement/call-response.js';
import { buildScore } from '../../src/twobecomeone/studio_static/js/arrangement/score-matrix.js';
import { explainOpening } from '../../src/twobecomeone/studio_static/js/arrangement/score-reasons.js';
import { EditEngine } from '../../src/twobecomeone/studio_static/js/arrangement/edit-api.js';
import {
  createProject, makeAsset, makeClip,
} from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';

const SR = 48000;
const BUCKET = 256;
const BPM = 120; // 0.5 s per beat, 4 beats per bar: bar n starts at beat 4(n-1)

/** Synthetic browser peaks: `amp` inside each [from, to) span, zero elsewhere. */
function peaksIn(seconds, spans, { amp = 0.6, sr = SR, bucketFrames = BUCKET } = {}) {
  const n = Math.ceil((seconds * sr) / bucketFrames) + 1;
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = (i * bucketFrames) / sr;
    const a = spans.some(([from, to]) => t >= from && t < to) ? amp : 0;
    min[i] = -a;
    max[i] = a;
  }
  return { bucketFrames, sampleRate: sr, min, max };
}

function asset(id, {
  setId, role = 'vocals', durationSec = 60, nativeBpm = null, section = null, title = 'Song',
} = {}) {
  return {
    ...makeAsset({ id, name: id, durationSec, bufferReference: `/api/stems/${setId}/audio?name=${role}`, nativeBpm }),
    source: {
      stemSetId: setId, role, trackId: `t-${setId}`, title, ...(section ? { section } : {}),
    },
  };
}

function clip(id, assetId, trackIndex, over = {}) {
  return makeClip({
    id,
    trackIndex,
    assetId,
    timelineStartBeat: 0,
    durationBeats: 8,
    sourceOffsetSec: 0,
    stretchMode: 'manual',
    customStretchRatio: 1,
    ...over,
  });
}

function project({ assets = [], clips = [], groups = {} } = {}) {
  const state = createProject({ masterBpm: BPM });
  for (const a of assets) state.assets[a.id] = a;
  state.clips.push(...clips);
  for (const [index, group] of Object.entries(groups)) state.tracks[index].group = group;
  return state;
}

const W = (w, start, end, p = 0.9) => ({ w, start, end, p });
const words = (table) => (setId) => table[setId] ?? [];

// A: bars 1-2 sung, then silent to the end of its clip at bar 4; a second
// phrase on another clip at bar 7.
const A_PHRASE_1 = [
  W('I', 0.25, 0.6, 0.95), W('remember', 0.65, 1.5, 0.9),
  W('you', 1.6, 2.2, 0.9), W('now', 2.3, 3.75, 0.85),
];
const A_PHRASE_2 = [W('again', 12.25, 13.75, 0.9)];

// B sings one whole 6-beat phrase at bars 20-21.5 of its file.
const B_PHRASE = [
  W('carry', 38.25, 38.9, 0.9), W('me', 39.0, 39.4, 0.9), W('home', 39.5, 41.25, 0.85),
];

/**
 * The reference project:
 *   lane 0 (A)   clip 0..16 (bars 1-4): phrase 1 in bars 1-2, silent bars 3-4;
 *                clip at 24..32: phrase 2.
 *   lane 1       drums, lane 2 bass (both sounding through the opening).
 *   lane 3 (B)   one bed clip 0..96, silent under bars 3-4, phrase at bars 20+.
 * The opening after A's first phrase is beats 7.5..16 (8.5 beats, bars 3-4).
 */
function reference({
  aWords = A_PHRASE_1.concat(A_PHRASE_2),
  bWords = B_PHRASE,
  aPeaks = [[0, 3.75], [12, 13.75]],
  bPeaks = [[38.25, 41.25]],
  bAsset = null,
  bBedBeats = 96,
  aClipBeats = 16,
  drums = 'active',
  skipA2 = false,
  extraAssets = [],
  extraClips = [],
  skipB = false,
} = {}) {
  const aAsset = asset('a-a', { setId: 'S1', title: 'Take A' });
  const bAssetRecord = bAsset ?? asset('a-b', { setId: 'S2', title: 'Take B' });
  const drumAsset = asset('a-drum', { setId: 'I1', role: 'drums', title: 'Drums' });
  const bassAsset = asset('a-bass', { setId: 'I2', role: 'bass', title: 'Bass' });
  const allAssets = [aAsset, bAssetRecord, drumAsset, bassAsset, ...extraAssets];
  const clips = [
    clip('a1', 'a-a', 0, { durationBeats: aClipBeats }),
    ...(skipA2 ? [] : [clip('a2', 'a-a', 0, { timelineStartBeat: aClipBeats + 8, durationBeats: 8, sourceOffsetSec: 12 })]),
    clip('d1', 'a-drum', 1, { durationBeats: 96 }),
    clip('b1', 'a-bass', 2, { durationBeats: 96 }),
    ...(skipB ? [] : [clip('b-bed', bAssetRecord.id, 3, { durationBeats: bBedBeats })]),
    ...extraClips,
  ];
  const state = project({ assets: allAssets, clips, groups: { 0: 'A', 3: 'B' } });
  const table = new Map([
    [aAsset.bufferReference, peaksIn(60, aPeaks)],
    [drumAsset.bufferReference, drums === 'active' ? peaksIn(60, [[0, 48]], { amp: 0.7 }) : peaksIn(60, [])],
    [bassAsset.bufferReference, drums === 'active' ? peaksIn(60, [[0, 48]], { amp: 0.55 }) : peaksIn(60, [])],
  ]);
  if (!skipB) table.set(bAssetRecord.bufferReference, peaksIn(bAssetRecord.durationSec, bPeaks));
  for (const extra of extraAssets) table.set(extra.bufferReference, peaksIn(extra.durationSec, []));
  const lookup = words({ S1: aWords, S2: bWords });
  return {
    state,
    peaksFor: (ref) => table.get(ref) ?? null,
    wordsFor: lookup,
    bAsset: bAssetRecord,
  };
}

const run = (fixture, over = {}) => findCallResponse(fixture.state, {
  peaksFor: fixture.peaksFor,
  wordsFor: fixture.wordsFor,
  ...over,
});

// ---------------------------------------------------------------------------
// The happy path
// ---------------------------------------------------------------------------

test('happy path: one clip of B answers A inside bars 3-4, whole phrase, half-beat breath', () => {
  const fixture = reference();
  const result = run(fixture);

  assert.equal(result.version, CALL_RESPONSE_VERSION);
  assert.equal(result.declined, null);
  assert.deepEqual(result.call, { lane: 0, stemSetId: 'S1', title: 'Take A' });
  assert.deepEqual(result.answer, { lane: 3, stemSetId: 'S2', title: 'Take B' });
  assert.equal(result.proposals.length, 1);

  const [proposal] = result.proposals;
  // The opening runs from the call phrase end to the call clip end (bar 4).
  assert.deepEqual(proposal.opening, {
    lane: 0, startBeat: 7.5, endBeat: 16, fromBar: 1, toBar: 4,
  });
  assert.deepEqual(proposal.callPhrase, {
    lane: 0, startBeat: 0.5, endBeat: 7.5, text: 'I remember you now',
  });
  assert.equal(proposal.answerPhrase.stemSetId, 'S2');
  assert.equal(proposal.answerPhrase.text, 'carry me home');
  assert.equal(proposal.answerPhrase.meanConfidence, 0.883333);

  // Whole phrase with its measured padding: 38.25-0.08 to 41.25+0.15.
  assert.equal(proposal.answerPhrase.sourceStartSec, 38.17);
  assert.equal(proposal.answerPhrase.sourceEndSec, 41.4);

  // 3.23 s at 120 BPM, played at its own speed.
  assert.equal(proposal.place.stretch, 'natural');
  assert.equal(proposal.place.trackIndex, 3);
  assert.equal(proposal.place.assetId, fixture.bAsset.id);
  assert.equal(proposal.place.timelineStartBeat, 8);
  assert.equal(proposal.place.durationBeats, 6.46);
  assert.equal(proposal.place.sourceOffsetSec, 38.17);
  assert.equal(proposal.place.fadeInBeats, FADE_IN_BEATS);
  assert.equal(proposal.place.fadeOutBeats, FADE_OUT_BEATS);

  assert.deepEqual(proposal.fit, {
    answerBeats: 6.46, openingBeats: 8.5, ratio: 0.76, breathBeats: BREATH_MIN_BEATS, tailBeats: 1.54,
  });

  // The facts are explainOpening's own, over the WHOLE beat cells inside the
  // opening (rule 3, clarified): the partial cell at the call's edge holds that
  // phrase's last word, so it belongs to the phrase and is not checked. The
  // opening is 7.5..16, so the reading covers cells 8..16.
  const beat = buildScore(fixture.state, {
    mode: 'arrangement', resolution: 'beat', peaksFor: fixture.peaksFor, wordsFor: fixture.wordsFor,
  });
  const expected = explainOpening(beat, { lane: 0, fromBeat: 8, toBeat: 16 });
  assert.deepEqual(proposal.facts, expected.facts);
  assert.equal(proposal.facts.kind, 'vocal-opening');
  assert.equal(proposal.facts.measuredFree, true);
  assert.equal(proposal.facts.fromBeat, 8);
  assert.equal(proposal.facts.toBeat, 16);
  assert.equal(proposal.facts.freeBeats, 8);
  assert.equal(proposal.facts.freeBars, undefined, 'beat facts speak beats, not bars');

  // The sentence names both phrases and the breath, and is built from facts.
  // Positions are the Studio's own words, at bar and beat, over the checked
  // whole cells (bar 3 to bar 5).
  assert.match(proposal.sentence, /^Bar 3 to bar 5: room for another singer\./);
  assert.match(proposal.sentence, /"carry me home"/);
  assert.match(proposal.sentence, /"I remember you now"/);
  assert.match(proposal.sentence, /in the 8\.5-beat space after A's "I remember you now"/);
  assert.match(proposal.sentence, /with a half-beat breath/);
  assert.match(proposal.sentence, /then 1.54 beats of space before A's clip ends/);
  assert.match(proposal.sentence, /plays at its own speed/);
  assert.equal(proposal.score, 1);
  assert.match(proposal.id, /^cr-[0-9a-f]{8}$/);
});

test('answerPhrases groups by the matrix rule at the project tempo', () => {
  // 120 BPM: PHRASE_GAP_BEATS (1) is 0.5 s.
  const close = answerPhrases([W('a', 1.0, 1.2), W('b', 1.65, 1.9)], { bpm: BPM });
  assert.equal(close.length, 1);
  assert.equal(close[0].text, 'a b');
  assert.equal(close[0].startSec, 1.0);
  assert.equal(close[0].endSec, 1.9);

  const apart = answerPhrases([W('a', 1.0, 1.2), W('b', 1.7, 1.9)], { bpm: BPM });
  assert.equal(apart.length, 2);
  assert.equal(apart[1].text, 'b');

  assert.deepEqual(answerPhrases(null, { bpm: BPM }), []);
  assert.throws(() => answerPhrases([], { bpm: 0 }), RangeError);
});

test('the proposal sentence never invents text: no answer word appears outside the phrase', () => {
  const fixture = reference();
  const { proposals } = run(fixture);
  const quote = proposals[0].answerPhrase.text;
  assert.ok(proposalWords(proposals[0]).every((w) => quote.includes(w)));
});

function proposalWords(proposal) {
  return proposal.answerPhrase.text.split(' ');
}

// ---------------------------------------------------------------------------
// place validates in the real EditEngine
// ---------------------------------------------------------------------------

test('place fields are one accepted loadStemToTrack plus its fades, adding exactly one clip', () => {
  const fixture = reference();
  const { proposals } = run(fixture);
  const proposal = proposals[0];
  const engine = new EditEngine({ project: structuredClone(fixture.state) });
  const before = JSON.parse(JSON.stringify(engine.state.clips));
  const assetsBefore = Object.keys(engine.state.assets).sort();
  const source = engine.state.assets[proposal.place.assetId];

  const clipId = `idea-${proposal.id}`;
  engine.batch([
    {
      name: 'loadStemToTrack',
      args: {
        trackIndex: proposal.place.trackIndex,
        startBeat: proposal.place.timelineStartBeat,
        sourceOffsetSec: proposal.place.sourceOffsetSec,
        durationBeats: proposal.place.durationBeats,
        newClipId: clipId,
        reuseAsset: true,
        // A natural passage plays its own speed; a beat-synced one keeps its
        // measured tempo so the engine may lay it on the project beat.
        ...(proposal.place.stretch === 'natural' ? { naturalSpeed: true } : {}),
        audioFile: {
          name: source.name,
          durationSec: source.durationSec,
          bufferReference: source.bufferReference,
          nativeBpm: source.nativeBpm,
          source: source.source,
        },
      },
    },
    {
      name: 'setClipFades',
      args: {
        clipId,
        fadeInBeats: proposal.place.fadeInBeats,
        fadeOutBeats: proposal.place.fadeOutBeats,
      },
    },
  ]);

  const after = engine.state.clips;
  assert.equal(after.length, before.length + 1, 'exactly one clip was added');
  const added = after.find((c) => c.id === clipId);
  assert.ok(added, 'the proposal clip exists');
  assert.equal(added.trackIndex, 3);
  assert.equal(added.assetId, proposal.place.assetId);
  assert.equal(added.timelineStartBeat, 8);
  assert.equal(added.durationBeats, 6.46);
  assert.equal(added.sourceOffsetSec, 38.17);
  assert.equal(added.fadeInBeats, 0.05);
  assert.equal(added.fadeOutBeats, 0.25);
  assert.equal(added.stretchMode, 'manual');
  assert.equal(added.pitchSemitones, 0);

  // Every earlier clip is untouched, and the asset was reused, not copied.
  for (const clip of before) {
    assert.deepEqual(after.find((c) => c.id === clip.id), clip);
  }
  assert.deepEqual(Object.keys(engine.state.assets).sort(), assetsBefore);
});

test('beat_sync answers play at the asset tempo and still validate', () => {
  // B's asset and its existing clip are both beat-synced at 100 BPM.
  const bAsset = asset('a-b', { setId: 'S2', title: 'Take B', nativeBpm: 100 });
  const fixture = reference({ bAsset });
  // The bed clip on lane 3 must itself be beat_sync.
  const bed = fixture.state.clips.find((c) => c.id === 'b-bed');
  bed.stretchMode = 'beat_sync';
  bed.customStretchRatio = null;

  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  const proposal = result.proposals[0];
  assert.equal(proposal.place.stretch, 'beat_sync');
  assert.equal(proposal.place.durationBeats, 5.383333, '3.23 s at the 100 BPM native tempo');
  assert.doesNotMatch(proposal.sentence, /own speed/);

  const engine = new EditEngine({ project: structuredClone(fixture.state) });
  const source = engine.state.assets[proposal.place.assetId];
  engine.batch([{
    name: 'loadStemToTrack',
    args: {
      trackIndex: proposal.place.trackIndex,
      startBeat: proposal.place.timelineStartBeat,
      sourceOffsetSec: proposal.place.sourceOffsetSec,
      durationBeats: proposal.place.durationBeats,
      newClipId: `idea-${proposal.id}`,
      reuseAsset: true,
      audioFile: {
        name: source.name,
        durationSec: source.durationSec,
        bufferReference: source.bufferReference,
        nativeBpm: source.nativeBpm,
        source: source.source,
      },
    },
  }]);
  const added = engine.state.clips.find((c) => c.id === `idea-${proposal.id}`);
  assert.equal(added.stretchMode, 'beat_sync');
});

// ---------------------------------------------------------------------------
// Whole phrases, clamped padding, sections
// ---------------------------------------------------------------------------

test('whole phrases: padding is exact, and clamped to the asset span', () => {
  const fixture = reference();
  const proposal = run(fixture).proposals[0];
  assert.equal(proposal.answerPhrase.sourceStartSec, 38.25 - PAD_BEFORE_SEC);
  assert.equal(proposal.answerPhrase.sourceEndSec, 41.25 + PAD_AFTER_SEC);
  // No word falls outside the placed source span.
  for (const word of B_PHRASE) {
    assert.ok(word.start >= proposal.answerPhrase.sourceStartSec);
    assert.ok(word.end <= proposal.answerPhrase.sourceEndSec);
  }
});

test('a phrase at the very end of the asset clamps its tail instead of overrunning', () => {
  // B sings 56.8..59.95, so the 0.15 s tail would run past a 60 s file.
  const fixture = reference({
    bWords: [W('hold', 56.8, 58.0, 0.9), W('on', 58.05, 59.95, 0.9)],
    bPeaks: [[56.8, 59.95]],
    bBedBeats: 128,
  });
  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  const proposal = result.proposals[0];
  assert.equal(proposal.answerPhrase.sourceEndSec, 60);
  assert.equal(proposal.answerPhrase.sourceStartSec, 56.72);
});

test('a section asset indexes place.sourceOffsetSec into the cut, not the file', () => {
  // The decoded buffer is the 10 s section starting at 100 s of the file.
  const section = {
    startSec: 100, durationSec: 10, method: 'section', lengthSec: 10,
  };
  const bAsset = asset('a-b', { setId: 'S2', title: 'Take B', durationSec: 10, section });
  const fixture = reference({
    bAsset,
    bWords: [W('at', 100.05, 101.0, 0.9), W('the', 101.05, 102.55, 0.9)],
    bPeaks: [[0.05, 2.55]],
    bBedBeats: 20,
  });
  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  const proposal = result.proposals[0];
  // Absolute file seconds for the phrase, cut-relative index for the engine.
  assert.equal(proposal.answerPhrase.sourceStartSec, 100);
  assert.equal(proposal.answerPhrase.sourceEndSec, 102.7);
  assert.equal(proposal.place.sourceOffsetSec, 0);

  const engine = new EditEngine({ project: structuredClone(fixture.state) });
  const source = engine.state.assets[proposal.place.assetId];
  engine.batch([{
    name: 'loadStemToTrack',
    args: {
      trackIndex: proposal.place.trackIndex,
      startBeat: proposal.place.timelineStartBeat,
      sourceOffsetSec: proposal.place.sourceOffsetSec,
      durationBeats: proposal.place.durationBeats,
      newClipId: `idea-${proposal.id}`,
      reuseAsset: true,
      naturalSpeed: true,
      audioFile: {
        name: source.name,
        durationSec: source.durationSec,
        bufferReference: source.bufferReference,
        nativeBpm: source.nativeBpm,
        source: source.source,
      },
    },
  }]);
  assert.ok(engine.state.clips.some((c) => c.id === `idea-${proposal.id}`));
});

// ---------------------------------------------------------------------------
// Beat-level openings: the pocket inside one bar
// ---------------------------------------------------------------------------

test('a 3-beat pocket inside one bar gets a proposal, in bar and beat positions', () => {
  // A sings a phrase ending on beat 5 of bar 2 and its clip stops at beat 8, so
  // the opening is beats 5..8: three beats, entirely inside bar 2, and no whole
  // free bar anywhere. That is the classic call-and-response pocket.
  const fixture = reference({
    skipA2: true,
    aClipBeats: 8,
    aWords: [W('hold', 0.5, 2.5)],
    aPeaks: [[0.5, 2.4]], // the word's audio decays just before its own end
    bWords: [W('take', 38.25, 38.5), W('it', 38.55, 39.05)],
    bPeaks: [[38.25, 39.05]],
  });
  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  assert.equal(result.proposals.length, 1);
  const [proposal] = result.proposals;
  assert.deepEqual(proposal.opening, {
    lane: 0, startBeat: 5, endBeat: 8, fromBar: 1, toBar: 2,
  });
  assert.equal(proposal.facts.fromBeat, 5);
  assert.equal(proposal.facts.toBeat, 8);
  assert.equal(proposal.facts.freeBeats, 3);
  assert.equal(proposal.facts.measuredFree, true);
  assert.equal(proposal.facts.kind, 'vocal-opening');
  assert.equal(proposal.fit.openingBeats, 3);
  // Positions are musical: 1-based bar and beat, in the Studio's own wording.
  assert.match(proposal.sentence, /^Bar 2, beat 2 to bar 3: room for another singer\./);
  assert.match(proposal.sentence, /the phrase before ends at bar 2, beat 2/);
  assert.match(proposal.sentence, /in the 3-beat space after A's "hold"/);
  // A partial bar is no longer a refusal at all.
  assert.ok(!REJECTION_CODES.includes('partial_bar'));
});

test('a 3-beat answer in an 8-beat hole is accepted, leaving its space after it', () => {
  // A's next phrase starts on beat 13, so the opening is beats 5..13 (8 beats).
  // B's whole phrase is 3 beats: it starts right after the breath and the
  // silence it leaves is AFTER it, named plainly in the sentence.
  const fixture = reference({
    skipA2: true,
    aClipBeats: 16,
    aWords: [W('call', 0.5, 2.5), W('back', 6.5, 8.0)],
    aPeaks: [[0.5, 2.4], [6.5, 7.95]],
    bWords: [W('take', 38.25, 38.8), W('it', 38.85, 39.52)],
    bPeaks: [[38.25, 39.52]],
  });
  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  assert.equal(result.proposals.length, 1);
  const [proposal] = result.proposals;
  assert.deepEqual(proposal.opening, {
    lane: 0, startBeat: 5, endBeat: 13, fromBar: 1, toBar: 4,
  });
  assert.deepEqual(proposal.fit, {
    answerBeats: 3, openingBeats: 8, ratio: 0.375, breathBeats: BREATH_MIN_BEATS, tailBeats: 4.5,
  });
  // It starts right after the breath, so the remaining space is after it.
  assert.equal(proposal.place.timelineStartBeat, 5.5);
  assert.equal(proposal.place.durationBeats, 3);
  assert.match(proposal.sentence, /^Bar 2, beat 2 to bar 4, beat 2: room for another singer\./);
  assert.match(proposal.sentence, /with a half-beat breath, then 4\.5 beats of space before A returns\./);
});

test('a 1.5-beat opening is opening_too_short', () => {
  // The phrase ends on beat 6.5 and A's clip stops at beat 8: 1.5 beats is
  // under the 2-beat minimum, whatever the answer holds.
  const result = declinedWith(reference({
    skipA2: true,
    aClipBeats: 8,
    aWords: [W('half', 0.5, 3.25)],
    aPeaks: [[0.5, 3.2]],
    bWords: [W('take', 38.25, 38.6), W('it', 38.65, 39.0)],
    bPeaks: [[38.25, 39.0]],
  }));
  assert.equal(result.declined.code, 'NO_CONVINCING_ANSWER');
  assert.equal(result.declined.considered.openings, 1);
  assert.equal(result.declined.considered.rejected.opening_too_short, 1);
  assert.equal(result.declined.considered.rejected.too_short, undefined, 'the answer was never weighed');
  assert.match(result.declined.reason, /shorter than 2 beats/);
  assert.ok(MIN_OPENING_BEATS > 1.5);
});

// ---------------------------------------------------------------------------
// Real-audio edges: the partial beat cells belong to the bounding phrases
// ---------------------------------------------------------------------------

test('real-audio edges: a 2.6-beat opening whose edge cells hold the singers gets a proposal', () => {
  // The QA shape, at 120 BPM (0.5 s per beat). A's last word ends at 3.47 s =
  // beat 6.94 and its audio is loud right up to that end, so the first cell the
  // opening touches (cell 6) holds the call's own word. B's first word starts at
  // 4.77 s = beat 9.54, exactly where the opening ends, and is loud from its
  // onset, so the last cell the opening touches (cell 9) holds the next singer.
  // Both cells belong to those phrases: only the whole cells 7 and 8 are read.
  const fixture = reference({
    skipA2: true,
    aClipBeats: 16,
    aWords: [W('call', 0.5, 3.47)],
    aPeaks: [[0.5, 3.47]],
    bWords: [W('an', 4.77, 5.35)],
    bPeaks: [[4.77, 5.35]],
  });
  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  assert.equal(result.proposals.length, 1);
  const [proposal] = result.proposals;

  // The true transcript edges stay the opening: placement, breath and tail use
  // them, and the 2-beat rule is measured on them.
  assert.deepEqual(proposal.opening, {
    lane: 0, startBeat: 6.94, endBeat: 9.54, fromBar: 1, toBar: 3,
  });
  assert.equal(proposal.fit.openingBeats, 2.6);

  // The facts describe the whole-cell interior only.
  assert.equal(proposal.facts.fromBeat, 7);
  assert.equal(proposal.facts.toBeat, 9);
  assert.equal(proposal.facts.freeBeats, 2);
  assert.equal(proposal.facts.measuredFree, true);
  assert.equal(proposal.facts.kind, 'vocal-opening');

  // ...and so does the sentence, while the fit still counts the true 2.6 beats.
  assert.match(proposal.sentence, /^Bar 2, beat 4 to bar 3, beat 2: room for another singer\./);
  assert.match(proposal.sentence, /in the 2\.6-beat space after A's "call"/);

  // The edge cells really do sound: this is exactly what the old window read
  // and refused as `active`.
  const beat = buildScore(fixture.state, {
    mode: 'arrangement', resolution: 'beat', peaksFor: fixture.peaksFor, wordsFor: fixture.wordsFor,
  });
  const aCells = beat.lanes.find((l) => l.index === 0).cells;
  const bCells = beat.lanes.find((l) => l.index === 3).cells;
  assert.notEqual(aCells.level[6], 0, "cell 6 holds the call's last word");
  assert.notEqual(bCells.level[9], 0, "cell 9 holds the next singer's onset");
  for (const cell of [7, 8]) {
    assert.equal(aCells.level[cell], 0);
    assert.equal(aCells.density[cell], 0);
    assert.equal(bCells.level[cell], 0);
    assert.equal(bCells.density[cell], 0);
  }

  // Placement still ends at least TAIL_MIN_BEATS before the true opening end.
  assert.ok(proposal.place.timelineStartBeat + proposal.place.durationBeats
    <= proposal.opening.endBeat - TAIL_MIN_BEATS + 1e-9);
});

test('one whole free cell is enough: an opening whose edges are partial cells', () => {
  // 3.9..5.95 beats: 2.05 beats long, so the 2-beat rule passes, and
  // ceil(3.9) = 4 to floor(5.95) = 5 leaves exactly ONE whole cell ([4,5)).
  // The partial cell 3 holds A's last word (loud to 1.95 s = beat 3.9); the
  // partial cell 5 holds B's onset at 2.975 s = beat 5.95. (An opening of 2
  // beats or more always contains a whole cell, so "no whole cell" is a short
  // opening, never this one.)
  const fixture = reference({
    skipA2: true,
    aClipBeats: 16,
    aWords: [W('call', 0.5, 1.95)],
    aPeaks: [[0.5, 1.95]],
    bWords: [W('an', 2.975, 3.15), W('swer', 3.18, 3.25)],
    bPeaks: [[2.975, 3.25]],
  });
  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  const [proposal] = result.proposals;
  assert.deepEqual(proposal.opening, {
    lane: 0, startBeat: 3.9, endBeat: 5.95, fromBar: 0, toBar: 2,
  });
  assert.equal(proposal.facts.fromBeat, 4);
  assert.equal(proposal.facts.toBeat, 5);
  assert.equal(proposal.facts.freeBeats, 1);
  assert.equal(proposal.facts.measuredFree, true);
  // The answer starts inside that one checked cell, on the half-beat grid.
  assert.equal(proposal.place.timelineStartBeat, 4.5);
  assert.match(proposal.sentence, /^Bar 2 to bar 2, beat 2: room for another singer\./);
  assert.match(proposal.sentence, /in the 2\.05-beat space after A's "call"/);
  assert.ok(proposal.place.timelineStartBeat + proposal.place.durationBeats
    <= proposal.opening.endBeat - TAIL_MIN_BEATS + 1e-9);
});

test('the reported QA opening (49.8-51.43 s at 96.8 BPM) is a proposal', () => {
  // The real defect, with the real numbers: the two QA vocals (Midnight Circuit
  // and Paper Lanterns, 96.8 BPM) are measured silent together only at
  // 49.8-51.43 s, which is beat 80.344 to beat 82.9737. The old reading rounded
  // the end UP to cell 83, so cell 82 - where the answering singer comes in at
  // 82.9737 - was read and the opening refused as `active`. The whole cells
  // inside are cell 81 alone, and that one is free.
  const fixture = reference({
    skipA2: true,
    aClipBeats: 96,
    aWords: [W('hold', 46.0, 49.8)],
    aPeaks: [[46.0, 49.8]],
    bWords: [W('an', 51.43, 51.9)],
    bPeaks: [[51.43, 51.9]],
  });
  fixture.state.transport.masterBpm = 96.8;
  const result = run(fixture);
  assert.equal(result.declined, null, result.declined?.reason);
  const [proposal] = result.proposals;
  assert.ok(Math.abs(proposal.opening.startBeat - 80.344) < 1e-6);
  assert.ok(Math.abs(proposal.opening.endBeat - 82.973733) < 1e-5);
  assert.equal(proposal.facts.fromBeat, 81);
  assert.equal(proposal.facts.toBeat, 82);
  assert.equal(proposal.facts.freeBeats, 1);
  assert.equal(proposal.facts.measuredFree, true);
  // The half-beat snap puts the answer at beat 81, the one checked cell.
  assert.equal(proposal.place.timelineStartBeat, 81);
  assert.ok(proposal.place.timelineStartBeat + proposal.place.durationBeats
    <= proposal.opening.endBeat - TAIL_MIN_BEATS + 1e-9);
});

test('a truly active interior cell is still refused as active', () => {
  // Same opening, but A's vowel rings on to 4.2 s = beat 8.4, so whole cells 7
  // and 8 ([3.5,4.5) s) are genuinely sounding. They are INSIDE the opening, so
  // excluding the edge cells must not hide them.
  const result = declinedWith(reference({
    skipA2: true,
    aClipBeats: 16,
    aWords: [W('call', 0.5, 3.47)],
    aPeaks: [[0.5, 4.2]],
    bWords: [W('an', 4.77, 5.35)],
    bPeaks: [[4.77, 5.35]],
  }));
  assert.equal(result.declined.code, 'NO_CONVINCING_ANSWER');
  assert.equal(result.declined.considered.openings, 1);
  assert.equal(result.declined.considered.rejected.active, 1);
  assert.match(result.declined.reason, /still sounding/);
});

test('no whole beat cell inside gives opening_too_short, never a reading of nothing', () => {
  // A ends at beat 4.1, B starts at 5.95: the opening touches only the partial
  // cell 4 and the partial cell 5, so there is no whole cell to read. It is
  // also under the 2-beat rule; the whole-cell guard is what keeps an empty
  // window from ever being measured (explainOpening refuses one outright).
  const result = declinedWith(reference({
    skipA2: true,
    aClipBeats: 16,
    aWords: [W('call', 0.5, 2.05)],
    aPeaks: [[0.5, 2.05]],
    bWords: [W('an', 2.975, 3.15), W('swer', 3.18, 3.25)],
    bPeaks: [[2.975, 3.25]],
  }));
  assert.equal(result.declined.code, 'NO_CONVINCING_ANSWER');
  assert.equal(result.declined.considered.rejected.opening_too_short, 1);
  assert.equal(result.declined.considered.rejected.active, undefined);
  assert.equal(result.declined.considered.candidates, 0);
  assert.match(result.declined.reason, /shorter than 2 beats/);
});

test('the answer start is never in an unchecked cell (openings at x.1, x.5 and x.9)', () => {
  for (const startBeat of [6.1, 6.5, 6.9]) {
    const endBeat = startBeat + 2.6;
    const fixture = reference({
      skipA2: true,
      aClipBeats: 16,
      // A's word ends exactly at the opening start, loud right up to it.
      aWords: [W('call', 0.5, startBeat / 2)],
      aPeaks: [[0.5, startBeat / 2]],
      // B's first word starts exactly at the opening end, loud from its onset.
      bWords: [
        W('an', endBeat / 2, endBeat / 2 + 0.09),
        W('swer', endBeat / 2 + 0.1, endBeat / 2 + 0.2),
      ],
      bPeaks: [[endBeat / 2, endBeat / 2 + 0.2]],
    });
    const result = run(fixture);
    assert.equal(result.declined, null, `opening from ${startBeat}: ${result.declined?.reason}`);
    const [proposal] = result.proposals;
    const from = Math.ceil(startBeat - 1e-9);
    const to = Math.floor(endBeat + 1e-9);
    assert.equal(proposal.facts.fromBeat, from, `opening from ${startBeat}`);
    assert.equal(proposal.facts.toBeat, to, `opening from ${startBeat}`);
    assert.equal(proposal.facts.measuredFree, true);

    const answerStart = proposal.place.timelineStartBeat;
    // A half-beat snap always lands inside a checked whole cell or on its edge.
    assert.equal(Math.round(answerStart * 2), answerStart * 2, 'the start is on the half-beat grid');
    assert.ok(answerStart >= from - 1e-9, `start ${answerStart} is before the first checked cell ${from}`);
    assert.ok(answerStart <= to + 1e-9, `start ${answerStart} is past the last checked cell ${to}`);
    if (Math.abs(answerStart - Math.round(answerStart)) > 1e-9) {
      // Not on a boundary: the cell it actually sounds in must be checked.
      const cell = Math.floor(answerStart + 1e-9);
      assert.ok(cell >= from && cell < to,
        `cell ${cell} under start ${answerStart} is not in the checked window ${from}..${to}`);
    }
    // The edge cells that hold the two phrases are outside that window.
    assert.ok(from > Math.floor(startBeat), 'the call cell is not checked');
    assert.ok(to < Math.ceil(endBeat), 'the next singer cell is not checked');
  }
});

// ---------------------------------------------------------------------------
// One rejection code at a time
// ---------------------------------------------------------------------------

function declinedWith(fixture, over = {}) {
  const result = run(fixture, over);
  assert.equal(result.proposals.length, 0);
  assert.ok(result.declined, 'the engine declined');
  return result;
}

test('too_short: an answer phrase shorter than a quarter of the opening', () => {
  // 1.96 beats in the 8.5-beat opening after A's phrase (ratio 0.23, under the
  // 0.25 hard floor). One opening only, so the count is unambiguous.
  const result = declinedWith(reference({
    skipA2: true,
    aWords: [W('I', 0.25, 3.75)],
    aPeaks: [[0, 3.7]],
    bWords: [W('oh', 38.25, 38.6, 0.9), W('no', 38.65, 39.0, 0.9)],
  }));
  assert.equal(result.declined.code, 'NO_CONVINCING_ANSWER');
  assert.ok(result.declined.considered.rejected.too_short >= 1);
  assert.match(result.declined.reason, /shorter than the space allowed \(\d+\)/);
});

test('too_long: an answer phrase longer than the opening', () => {
  const result = declinedWith(reference({
    bWords: [W('long', 38.25, 43.25, 0.9)],
  }));
  assert.ok(result.declined.considered.rejected.too_long >= 1);
  assert.match(result.declined.reason, /longer than the space \(\d+\)/);
});

test('low_confidence: mean word confidence under the threshold', () => {
  const result = declinedWith(reference({
    bWords: [W('mumble', 38.25, 39.0, 0.4), W('mumble', 39.1, 41.25, 0.5)],
  }));
  assert.ok(result.declined.considered.rejected.low_confidence >= 1);
  assert.match(result.declined.reason, /low-confidence/);
  assert.ok(MIN_WORD_CONFIDENCE > 0.45);
});

test('fragment: one word lasting under 0.4 s', () => {
  const result = declinedWith(reference({
    bWords: [W('hey', 38.25, 38.55, 0.95)],
  }));
  assert.ok(result.declined.considered.rejected.fragment >= 1);
  assert.match(result.declined.reason, /fragments/);
});

test('unmeasured: NO_PEAKS is never space', () => {
  const fixture = reference();
  const noPeaks = (ref) => (ref === fixture.bAsset.bufferReference ? null : fixture.peaksFor(ref));
  const result = declinedWith(fixture, { peaksFor: noPeaks });
  assert.ok(result.declined.considered.rejected.unmeasured >= 1);
  assert.match(result.declined.reason, /not measured/);
});

test('unmeasured: an instrument lane with no peaks, or muted, is never space and never offered', () => {
  const fixture = reference();
  assert.ok(run(fixture).proposals.length >= 1, 'the reference fixture answers');
  const drumRef = fixture.state.assets['a-drum'].bufferReference;
  const noDrums = (ref) => (ref === drumRef ? null : fixture.peaksFor(ref));
  const missing = declinedWith(fixture, { peaksFor: noDrums });
  assert.ok(missing.declined.considered.rejected.unmeasured >= 1);
  const muted = reference();
  muted.state.tracks[1].mute = true;
  const result = declinedWith(muted);
  assert.ok(result.declined.considered.rejected.unmeasured >= 1);
  for (const r of [missing, result]) assert.doesNotMatch(JSON.stringify(r), /can't confirm this space/);
});

test('kept_clip: a Producer clip the musician kept is never landed on', () => {
  const fixture = reference();
  const result = declinedWith(fixture, { keptClipIds: ['b-bed'] });
  assert.ok(result.declined.considered.rejected.kept_clip >= 1);
  assert.match(result.declined.reason, /kept/);
});

test('occupied: a clip the musician placed by hand in that span', () => {
  const synth = asset('a-synth', { setId: 'S9', role: 'other', title: 'Pad' });
  const fixture = reference({
    extraAssets: [synth],
    extraClips: [clip('hand-placed', 'a-synth', 3, { timelineStartBeat: 8, durationBeats: 6 })],
  });
  const result = declinedWith(fixture);
  assert.ok(result.declined.considered.rejected.occupied >= 1);
  assert.match(result.declined.reason, /clip you placed/);
});

test('active: a vocal lane still sounding in the opening is not an opening', () => {
  const cAsset = asset('a-c', { setId: 'S3', title: 'Take C' });
  const fixture = reference({
    extraAssets: [cAsset],
    extraClips: [clip('c1', 'a-c', 4, { timelineStartBeat: 8, durationBeats: 8 })],
  });
  // C sounds in bars 3-4; its own peaks are real, and it has no transcript.
  const peaksFor = (ref) => (ref === cAsset.bufferReference
    ? peaksIn(60, [[0, 4]])
    : fixture.peaksFor(ref));
  const result = declinedWith(fixture, { peaksFor });
  assert.ok(result.declined.considered.rejected.active >= 1);
  assert.match(result.declined.reason, /still sounding/);
});

// ---------------------------------------------------------------------------
// Two voices, or a transcript, are prerequisites
// ---------------------------------------------------------------------------

test('ONE_VOICE: fewer than two distinct vocal sources', () => {
  const fixture = reference({ skipB: true });
  const result = run(fixture);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.declined.code, 'ONE_VOICE');
  assert.match(result.declined.reason, /two distinct vocal sources/);
  assert.deepEqual(result.declined.considered, { openings: 0, candidates: 0, rejected: {} });
});

test('NO_TRANSCRIPT: words missing for one source', () => {
  const fixture = reference({ bWords: [] });
  const result = run(fixture);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.declined.code, 'NO_TRANSCRIPT');
  assert.match(result.declined.reason, /B has no Lens words/);
});

test('NO_TRANSCRIPT: words missing for the call voice', () => {
  const fixture = reference({ aWords: [] });
  const result = run(fixture);
  assert.equal(result.declined.code, 'NO_TRANSCRIPT');
  assert.match(result.declined.reason, /A has no Lens words/);
});

test('an explicit call and answer lane are honoured', () => {
  const fixture = reference();
  const swapped = run(fixture, { call: 3, answer: 0 });
  // B becomes the call; A answers, so the opening is after a B phrase.
  assert.equal(swapped.call.lane, 3);
  assert.equal(swapped.answer.lane, 0);
  assert.equal(swapped.answer.stemSetId, 'S1');

  assert.throws(() => run(fixture, { call: 9 }), RangeError);
  assert.throws(() => run(fixture, { call: 1 }), RangeError, 'a drum lane is not a vocal lane');
  const sameSource = run(fixture, { call: 0, answer: 0 });
  assert.equal(sameSource.declined.code, 'ONE_VOICE');
});

// ---------------------------------------------------------------------------
// The right to decline
// ---------------------------------------------------------------------------

test('only 1-beat openings: declines with the counts in the reason', () => {
  // A sings five 1-beat-apart phrases across bars 1-4, so every opening after
  // a phrase is one beat long.
  const aWords = [
    W('one', 0.25, 3.75, 0.95),
    W('two', 4.25, 4.75, 0.95),
    W('three', 5.25, 5.75, 0.95),
    W('four', 6.25, 6.75, 0.95),
    W('five', 7.25, 7.75, 0.95),
  ];
  const result = run(reference({ aWords, aPeaks: [[0, 7.75]] }));
  assert.equal(result.proposals.length, 0);
  assert.equal(result.declined.code, 'NO_CONVINCING_ANSWER');
  assert.equal(result.declined.considered.openings, 5);
  assert.equal(result.declined.considered.rejected.opening_too_short, 5);
  assert.match(result.declined.reason, /I found 5 openings after A's phrases/);
  assert.match(result.declined.reason, /5 of them were shorter than 2 beats/);
  assert.match(result.declined.reason, /I'd rather not force one in/);
  assert.ok(MIN_OPENING_BEATS > 1);
});

test('decline wording: a short opening and a short answer each say their own sentence', () => {
  assert.ok(REJECTION_CODES.includes('opening_too_short'), 'the opening failure is its own code');
  assert.ok(REJECTION_CODES.includes('too_short'), 'the answer failure keeps its code');

  // Rule 3: the OPENINGS were too short. The sentence is about the openings,
  // never about B's phrases.
  const shortOpenings = run(reference({
    skipA2: true,
    aClipBeats: 8,
    aWords: [W('half', 0.5, 3.25)],
    aPeaks: [[0.5, 3.2]],
    bWords: [W('take', 38.25, 38.6), W('it', 38.65, 39.0)],
    bPeaks: [[38.25, 39.0]],
  }));
  assert.equal(shortOpenings.declined.code, 'NO_CONVINCING_ANSWER');
  assert.equal(shortOpenings.declined.considered.rejected.opening_too_short, 1);
  assert.match(shortOpenings.declined.reason, /^I found 1 opening after A's phrases, and it was shorter than 2 beats\./);
  assert.doesNotMatch(shortOpenings.declined.reason, /space allowed/);
  assert.doesNotMatch(shortOpenings.declined.reason, /B's phrases/);

  // Rule 5: the ANSWER was too short. Its own sentence, with its own count.
  const shortAnswer = run(reference({
    skipA2: true,
    aWords: [W('I', 0.25, 3.75)],
    aPeaks: [[0, 3.7]],
    bWords: [W('oh', 38.25, 38.6, 0.9), W('no', 38.65, 39.0, 0.9)],
  }));
  assert.equal(shortAnswer.declined.code, 'NO_CONVINCING_ANSWER');
  assert.ok(shortAnswer.declined.considered.rejected.too_short >= 1);
  assert.equal(shortAnswer.declined.considered.rejected.opening_too_short, undefined);
  assert.match(shortAnswer.declined.reason, /B's phrases were shorter than the space allowed \(\d+\)/);
  assert.doesNotMatch(shortAnswer.declined.reason, /shorter than 2 beats/);
});

test('decline wording: an opening failure and an answer failure read as two facts', () => {
  // A's first phrase ends at beat 6.9 and its second starts at beat 15.54, so the
  // first opening is 8.64 beats (long enough). The second opening has no room at
  // all, and B's only phrase is far too long for the first one.
  const fixture = reference({
    skipA2: true,
    aClipBeats: 16,
    aWords: [W('one', 0.5, 3.45), W('two', 7.77, 8.5)],
    aPeaks: [[0.5, 3.45], [7.77, 8.5]],
    bWords: [W('far', 38.25, 43.25, 0.9)],
    bPeaks: [[38.25, 43.25]],
  });
  const result = run(fixture);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.declined.code, 'NO_CONVINCING_ANSWER');
  assert.equal(result.declined.considered.openings, 2);
  assert.match(result.declined.reason, /1 of them was shorter than 2 beats/);
  assert.match(result.declined.reason, /B's phrases were longer than the space/);
});

test('nothing is applied by declining: the state is untouched', () => {
  const fixture = reference({ bWords: [W('hey', 38.25, 38.55, 0.95)] });
  const before = JSON.stringify(fixture.state);
  run(fixture);
  assert.equal(JSON.stringify(fixture.state), before);
});

// ---------------------------------------------------------------------------
// Ranking: penalties and preference, never a rule
// ---------------------------------------------------------------------------

test('a full break is penalised but still allowed', () => {
  const quiet = reference({ drums: 'quiet' });
  const result = run(quiet);
  assert.equal(result.declined, null);
  assert.equal(result.proposals.length, 1);
  const proposal = result.proposals[0];
  assert.equal(proposal.facts.kind, 'full-break');
  assert.equal(proposal.score, 1 - FULL_BREAK_PENALTY);
  assert.match(proposal.sentence, /the whole arrangement drops out/);
});

test('reusing the phrase the answer voice sings near the opening is penalised', () => {
  const near = reference({
    bWords: [W('carry', 0.25, 0.9, 0.9), W('me', 1.0, 1.4, 0.9), W('home', 1.5, 3.25, 0.85)],
    bPeaks: [[0.25, 3.25]],
  });
  const result = run(near);
  assert.equal(result.declined, null, result.declined?.reason);
  const proposal = result.proposals[0];
  assert.equal(proposal.score, 1 - REUSE_PENALTY);
  assert.equal(proposal.answerPhrase.sourceStartSec, 0.17);
});

test('the preferred fit band ranks higher, and max caps the list', () => {
  // Two whole B phrases inside the one 8.5-beat opening: a 6.46-beat in-band
  // fit and a 2.5-beat one (ratio 0.29) below the preferred band but over the
  // hard floor.
  const fixture = reference({
    skipA2: true,
    bWords: [
      ...B_PHRASE,
      W('far', 48.0, 48.4, 0.9), W('away', 48.45, 49.02, 0.9),
    ],
    bPeaks: [[38.25, 41.25], [48.0, 49.02]],
    bBedBeats: 128,
  });
  const all = run(fixture, { call: 0 });
  assert.equal(all.declined, null, all.declined?.reason);
  assert.equal(all.proposals.length, 2);
  const [best, second] = all.proposals;
  assert.equal(best.answerPhrase.text, 'carry me home');
  assert.ok(best.score > second.score);
  const ratio = second.fit.answerBeats / second.fit.openingBeats;
  assert.ok(ratio >= FIT_HARD_LOW && ratio < FIT_BAND_LOW, `second ratio ${ratio}`);
  assert.ok(best.fit.ratio >= FIT_BAND_LOW && best.fit.ratio <= FIT_BAND_HIGH);

  const capped = run(fixture, { call: 0, max: 1 });
  assert.equal(capped.proposals.length, 1);
  assert.equal(capped.proposals[0].id, best.id);
  assert.ok(capped.proposals.length <= MAX_PROPOSALS);

  // Tail is always at least the minimum before the opening ends.
  for (const proposal of all.proposals) {
    assert.ok(proposal.fit.tailBeats >= TAIL_MIN_BEATS - 1e-9);
  }
});

test('a score under the minimum declines, even though no rule failed', () => {
  // A short answer (ratio 0.30) after an off-grid phrase end (beat 6.9), in a
  // full break, reusing a phrase B sings in bar 1: the ranking drops it under
  // MIN_SCORE even though the fit, the space and the placement are all legal.
  const fixture = reference({
    skipA2: true,
    drums: 'quiet',
    aWords: [W('long', 0.5, 3.45)],
    aPeaks: [[0.5, 3.4]],
    bWords: [W('far', 0.25, 0.9, 0.9), W('away', 0.95, 1.385, 0.9)],
    bPeaks: [[0.25, 1.385]],
  });
  const result = run(fixture);
  assert.equal(result.proposals.length, 0);
  assert.equal(result.declined.code, 'NO_CONVINCING_ANSWER');
  assert.ok(result.declined.considered.rejected.score >= 1);
  assert.match(result.declined.reason, /did not fit convincingly/);
  assert.ok(MIN_SCORE > 0);
});

// ---------------------------------------------------------------------------
// Determinism and speed
// ---------------------------------------------------------------------------

test('the same input gives byte-identical output, ids included', () => {
  const fixture = reference();
  const first = run(fixture);
  const second = run(fixture);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.proposals[0].id, second.proposals[0].id);

  // A rebuilt project with the same content produces the same id.
  const rebuilt = reference();
  assert.equal(run(rebuilt).proposals[0].id, first.proposals[0].id);
});

test('a 90-bar, 8-lane project answers in under 50 ms (best of 5)', () => {
  const lanes = 8;
  const beats = 360; // 90 bars
  const assets = [];
  const clips = [];
  const table = new Map();
  for (let lane = 0; lane < lanes; lane += 1) {
    const role = lane === 0 || lane === 3 ? 'vocals' : lane === 1 ? 'drums' : lane === 2 ? 'bass' : 'other';
    const setId = `S${lane}`;
    const record = asset(`a-${lane}`, {
      setId, role, title: `Take ${lane}`, durationSec: 180,
    });
    assets.push(record);
    table.set(record.bufferReference, peaksIn(180, role === 'vocals'
      ? (lane === 0 ? [[0, 3.75], [12, 13.75]] : [[38.25, 41.25]])
      : [[0, 180]], { bucketFrames: 4800 }));
    if (lane === 0) {
      clips.push(clip('c-a1', record.id, 0, { durationBeats: 16 }));
      clips.push(clip('c-a2', record.id, 0, { timelineStartBeat: 24, durationBeats: 8, sourceOffsetSec: 12 }));
      // The rest of the 90 bars holds A's later material, so the song is long.
      clips.push(clip('c-a3', record.id, 0, {
        timelineStartBeat: 336, durationBeats: 24, sourceOffsetSec: 24,
      }));
    } else {
      clips.push(clip(`c-${lane}`, record.id, lane, { durationBeats: beats }));
    }
  }
  const state = project({ assets, clips, groups: { 0: 'A', 3: 'B' } });
  const peaksFor = (ref) => table.get(ref) ?? null;
  const wordsFor = words({
    S0: A_PHRASE_1.concat(A_PHRASE_2),
    S3: B_PHRASE,
  });
  let best = Infinity;
  let proposals = 0;
  for (let run = 0; run < 5; run += 1) {
    const started = performance.now();
    const result = findCallResponse(state, { peaksFor, wordsFor });
    best = Math.min(best, performance.now() - started);
    proposals = result.proposals.length;
  }
  assert.ok(proposals > 0, 'the speed fixture exercises a real proposal');
  assert.ok(best < 50, `best run was ${best.toFixed(1)} ms`);
});
