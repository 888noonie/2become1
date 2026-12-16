// ABRACADABRA-0, the browser composition half: three independently sourced
// passages become ONE proposal (Hear it / Hear mine / Keep / Reject / Undo)
// that is ONE undo step. The real arrangement panel and Producer card over
// jsdom; only the model's answer is scripted. See docs/abracadabra-0-contract.md.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { buildIdea, composeClipIds, composeSpec, validateComposeAction } from '../../src/twobecomeone/studio_static/js/arrangement/producer-intent.js';
import { FIXTURE, SR, clone, composeAction, composeAnswer, mounted, recordings, wait, withoutAssets } from './helpers/abracadabra.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const ASK = 'Put the second-chorus vocals of X over the drums from Y and the bass from Z, and make them fit.';
const hear = (m) => m.btn('Hear it').click();
const enc = (n) => new TextEncoder().encode(n);
void enc;
const handClip = (s, trackIndex, startBeat, seconds = 10) => s.apply({
  name: 'loadStemToTrack',
  args: {
    trackIndex, startBeat, naturalSpeed: true,
    audioFile: {
      name: 'Hand', durationSec: seconds, bufferReference: `/api/stems/set-hand/audio?name=drums&k=${trackIndex}`, nativeBpm: null,
      source: { trackId: 't-hand', title: 'Hand', role: 'drums', stemSetId: 'set-hand', origin: 'library-stem' },
    },
  },
}).result.clipId;
const clipJson = (s, id) => JSON.stringify(s.state.clips.find((c) => c.id === id));

test('A1: three recordings become exactly three new clips on role-matching lanes, each from its own stem set', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  assert.ok(m.idea(), 'one idea is waiting');
  assert.equal(m.ideaClips().length, 0, 'nothing is on the lanes before Hear it');
  hear(m);
  const clips = m.ideaClips();
  assert.equal(clips.length, 3);
  const byLane = new Map(clips.map((c) => [c.trackIndex, c]));
  assert.deepEqual([...byLane.keys()].sort(), [0, 2, 5], 'A1 vocals, A3 bass, B2 drums');
  const seen = new Set();
  for (const [lane, role, trackId, set] of [[0, 'vocals', 'trk-vocal', 'set-vocal'], [5, 'drums', 'trk-drums', 'set-drums'], [2, 'bass', 'trk-bass', 'set-bass']]) {
    const asset = m.s.state.assets[byLane.get(lane).assetId];
    assert.equal(asset.source.trackId, trackId);
    assert.equal(asset.source.stemSetId, set);
    assert.equal(asset.source.role, role);
    assert.match(asset.source.title, /^Recording [XYZ]$/);
    assert.match(asset.bufferReference, new RegExp(`^/api/stems/${set}/audio\\?name=${role}&start=[0-9.]+&duration=(30|60|90)$`));
    seen.add(`${asset.source.trackId}|${asset.source.stemSetId}`);
  }
  assert.equal(seen.size, 3, 'three distinct (trackId, stemSetId)');
  assert.equal(JSON.stringify(m.s.edit.serialize()).includes('"handle"'), false, 'handles never enter ProjectState');
});

test('A2: the first heard sample is startFrame / sampleRate to 1e-9 s, and the rounding is reported', async () => {
  const docs = recordings();
  const action = composeAction((a) => { a.parts[0].startSec = 81.4123456; a.parts[0].endSec = 97.4123456; return a; });
  const m = await mounted({ onAgent: () => composeAnswer(action), docs, encode: true });
  const said = await m.tell(ASK);
  hear(m);
  const clip = m.s.state.clips.find((c) => c.trackIndex === 0);
  const asset = m.s.state.assets[clip.assetId];
  const url = new URL(asset.bufferReference, 'http://x');
  const cutStart = Number(url.searchParams.get('start'));
  const frame = Math.round(81.4123456 * SR);
  assert.ok(Math.abs(cutStart + clip.sourceOffsetSec - frame / SR) < 1e-9, `first heard ${cutStart + clip.sourceOffsetSec} vs ${frame / SR}`);
  assert.ok(clip.sourceOffsetSec > 1.9, 'one source bar early: the in-point inside the cut is nonzero');
  // The PCM itself: the sample at the in-point carries the index of that sample in the stem file.
  const pcm = m.s.buffers[asset.bufferReference].channels[0];
  assert.equal(pcm[Math.round(clip.sourceOffsetSec * SR)], frame, 'the first heard sample is the passage start sample');
  // Against the analysis seconds the error is only the rounding, and it is bounded and said.
  const rounding = Math.abs(frame / SR - 81.4123456);
  assert.ok(rounding > 0 && rounding <= 0.5 / SR);
  assert.match(said, /starts on a whole sample of its own stem/);
  assert.match(said, /largest rounding is \d+\.\d µs \(at most 10\.4 µs/);
});

test('A2: the stem keeps its OWN rate (44.1 kHz): the first heard sample is round(start x 44100) / 44100', async () => {
  const docs = recordings();
  docs['trk-bass'].stemSampleRate = null; // full-mix analysis has no vocal stem
  const action = composeAction();
  for (const part of action.parts) part.stemSampleRate = 44100;
  const m = await mounted({ onAgent: () => composeAnswer(action), docs });
  const said = await m.tell(ASK);
  hear(m);
  for (const [lane, startSec] of [[0, 81.412], [5, 40], [2, 32.5]]) {
    const clip = m.s.state.clips.find((c) => c.trackIndex === lane);
    const url = new URL(m.s.state.assets[clip.assetId].bufferReference, 'http://x');
    const cut = Number(url.searchParams.get('start'));
    assert.ok(Math.abs(cut * 44100 - Math.round(cut * 44100)) < 1e-6, 'the cut starts on a sample of the 44.1 kHz file');
    assert.ok(Math.abs(cut + clip.sourceOffsetSec - Math.round(startSec * 44100) / 44100) < 1e-9, `lane ${lane}`);
    assert.ok(Math.abs(Math.round(startSec * 44100) / 44100 - startSec) <= 0.5 / 44100);
  }
  assert.match(said, /at most 11\.3 µs/);
});

test('the dry run comes before the commit: staged PCM is neither published nor charged until Hear it', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  assert.equal(m.s.decodedBytes, 0);
  assert.deepEqual(Object.keys(m.s.buffers), []);
  assert.ok(m.renders.length >= 2, 'the scratch project was rendered to measure it');
  assert.ok(m.renders.every((r) => r.revision === m.s.edit.revision), 'nothing was written while measuring');
  assert.equal(m.renders[0].keys.filter((k) => k.startsWith('/api/stems/')).length, 3, 'the render saw the staged passages');
  hear(m);
  assert.equal(Object.keys(m.s.buffers).length, 3);
  assert.equal(m.s.decodedBytes, 3 * 30 * SR * 4, 'each section charged once');
});

test('A4: Hear it is exactly ONE batch; with no edit in between Undo is byte-equal and no asset is removed', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  const before = withoutAssets(JSON.parse(m.s.edit.serialize()));
  const assetsBefore = Object.keys(m.s.state.assets);
  const rev = m.s.edit.revision;
  hear(m);
  assert.equal(m.s.edit.revision, rev + 1, 'one batch, one revision');
  m.btn('Keep it').click();
  assert.equal(m.s.edit.revision, rev + 1, 'Keep writes nothing');
  assert.equal(m.btn('Undo') !== undefined, true);
  m.btn('Undo').click();
  assert.equal(JSON.stringify(withoutAssets(JSON.parse(m.s.edit.serialize()))), JSON.stringify(before), 'ProjectState is byte-equal');
  assert.equal(m.s.edit.revision, rev + 2, 'Undo is one batch too');
  const assetsAfter = Object.keys(m.s.state.assets);
  assert.ok(assetsBefore.every((id) => assetsAfter.includes(id)), 'no asset was removed');
  assert.equal(assetsAfter.length, assetsBefore.length + 3, 'the three sources stay, as sources always do');
  assert.equal(Object.keys(m.s.buffers).length, 3, 'and no buffer');
});

test('A4: with a musician edit after Keep, Undo keeps that edit and restores only what the idea wrote', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  hear(m);
  m.btn('Keep it').click();
  const drums = m.s.state.clips.find((c) => c.trackIndex === 5);
  m.s.apply({ name: 'setClipGain', args: { clipId: drums.id, gainDb: -6 } }); // theirs, on one of the idea's clips
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 7, volumeDb: -9 } }); // theirs, on a lane the idea never wrote
  await wait(520); // the card notices the hand move
  m.btn('Undo').click();
  const left = m.ideaClips();
  assert.deepEqual(left.map((c) => c.id), [drums.id], 'only the clip the musician edited stays');
  assert.equal(left[0].clipGainDb, -6, 'with their edit');
  assert.equal(m.s.state.tracks[7].volumeDb, -9, 'and the other lane edit is untouched');
  assert.equal(m.s.state.clips.length, 1);
});

test('Hear mine and Hear it again: no second charge and no second asset (N6 target: reuseAsset)', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  hear(m);
  const charged = m.s.decodedBytes;
  const assets = Object.keys(m.s.state.assets).length;
  assert.equal(assets, 3);
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
  hear(m);
  assert.equal(m.ideaClips().length, 3);
  assert.equal(m.s.decodedBytes, charged, 'charged once');
  assert.equal(Object.keys(m.s.state.assets).length, assets, 'the same three sources are reused, not copied');
});

test('a second composition from the same stems reuses the sources and charges nothing more (N6 target: reuseAsset)', async () => {
  let n = 0;
  const m = await mounted({ onAgent: () => composeAnswer(composeAction((a) => { n += 1; return a; })) });
  await m.tell(ASK);
  hear(m);
  m.btn('Keep it').click();
  const charged = m.s.decodedBytes;
  assert.equal(Object.keys(m.s.state.assets).length, 3);
  await m.tell('again, the same three');
  assert.ok(m.idea(), 'a second composition is offered');
  hear(m);
  assert.equal(m.ideaClips().length, 6);
  assert.equal(m.s.decodedBytes, charged, 'the stems were already decoded: nothing is charged twice');
  assert.equal(Object.keys(m.s.state.assets).length, 3, 'six clips, three assets');
  assert.equal(n, 2);
});

test('A4b: a composition refused at the dry run leaves session.buffers and decodedBytes unchanged (N8 target)', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  const realPropose = m.s.edit.propose.bind(m.s.edit);
  m.s.edit.propose = (cmd) => (cmd?.name === 'batch' && cmd.args.commands.some((c) => c.name === 'loadStemToTrack')
    ? { status: 'refused', errors: [{ message: 'refused for the test' }] } : realPropose(cmd));
  const bytes = m.s.decodedBytes;
  const keys = Object.keys(m.s.buffers);
  const said = await m.tell(ASK);
  assert.match(said, /refused/);
  assert.match(said, /I have placed nothing/);
  assert.equal(m.idea(), null);
  assert.equal(m.s.decodedBytes, bytes);
  assert.deepEqual(Object.keys(m.s.buffers), keys);
  assert.equal(m.ideaClips().length, 0);
  assert.ok(m.calls.some((c) => c.url.startsWith('/api/stems/')), 'the sections WERE decoded (staged) before the refusal');
});

test('BUDGET_EXCEEDED: the sum is checked against what is committed; the stage is dropped, uncharged, and the part is named', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  m.prod.querySelector('.daw__unlimited').click();
  assert.equal(m.s.unlimitedArrangementAudio, false);
  m.s.decodedBytes = 320 * 1024 * 1024 - 8_000_000; // room for one 30 s section (5.76 MB), not two
  const said = await m.tell(ASK);
  assert.match(said, /BUDGET_EXCEEDED/);
  assert.match(said, /drums from “Recording Y”/, 'the part that did not fit is named');
  assert.match(said, /I have placed nothing/);
  assert.equal(m.s.decodedBytes, 320 * 1024 * 1024 - 8_000_000, 'not charged');
  assert.deepEqual(Object.keys(m.s.buffers), []);
  assert.equal(m.idea(), null);
});

test('A6: a fit uses only beat_sync fields and states the ratio, measured or entered, and "not beat matched"', async () => {
  const action = composeAction((a) => { a.parts[2].speed = 'fit'; return a; }); // Z's tempo is ENTERED
  const m = await mounted({ onAgent: () => composeAnswer(action) });
  const said = await m.tell(ASK);
  assert.match(said, /not beat matched/);
  assert.match(said, /ratio 0\.968 \(measured tempo 124 to 120 BPM; not beat matched\)/, 'Y: measured');
  assert.match(said, /ratio 1\.017 \(entered tempo 118 to 120 BPM; not beat matched\)/, 'Z: entered');
  assert.match(said, /ratio 1 \(measured tempo 120 to 120 BPM/, 'X: measured, unchanged');
  hear(m);
  for (const clip of m.ideaClips()) {
    assert.equal(clip.stretchMode, 'beat_sync');
    assert.equal(clip.customStretchRatio, null, 'no manual ratio, no playbackRate: only the clip tempo fit');
    assert.equal(Object.hasOwn(clip, 'playbackRate'), false);
    assert.equal(clip.pitchSemitones, 0);
  }
  const bass = m.s.state.clips.find((c) => c.trackIndex === 2);
  assert.equal(m.s.state.assets[bass.assetId].nativeBpmSource, 'owner', 'entered stays entered');
  assert.equal(m.s.state.assets[m.s.state.clips.find((c) => c.trackIndex === 5).assetId].nativeBpmSource, 'analysis');
});

test('A6: a natural part plays at ratio 1 with no fit claimed', async () => {
  const action = composeAction((a) => { for (const p of a.parts) p.speed = 'natural'; return a; });
  const m = await mounted({ onAgent: () => composeAnswer(action) });
  const said = await m.tell(ASK);
  assert.doesNotMatch(said, /beat matched/);
  hear(m);
  for (const clip of m.ideaClips()) { assert.equal(clip.stretchMode, 'manual'); assert.equal(clip.customStretchRatio, 1); }
});

test('A7: a hand edit on a claimed lane between Send and the answer places nothing, with zero commands (N2 target)', async () => {
  let rev = null;
  let m;
  m = await mounted({
    onAgent: () => {
      m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 5, volumeDb: -3 } }); // B2 drums: a lane the answer writes
      rev = m.s.edit.revision;
      return composeAnswer();
    },
  });
  const said = await m.tell(ASK);
  assert.match(said, /AUTHORITY_LOST/);
  assert.match(said, /changed after you sent that/);
  assert.match(said, /I have placed nothing/);
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.edit.revision, rev, 'zero commands after the hand edit');
  assert.equal(m.calls.filter((c) => c.url.startsWith('/api/stems/')).length, 0, 'not even a section was fetched');
  assert.equal(m.s.state.tracks[5].volumeDb, -3, "the musician's edit stands");
});

test('A7: a clip the musician places on a claimed lane between Send and the answer is never answered over (N2 target)', async () => {
  let m;
  let hand;
  m = await mounted({
    onAgent: () => { hand = handClip(m.s, 0, 32, 10); return composeAnswer(); }, // A1 vocals, exactly where the vocal would go
  });
  const said = await m.tell(ASK);
  const mine = clipJson(m.s, hand);
  assert.match(said, /AUTHORITY_LOST/);
  assert.equal(m.idea(), null);
  assert.deepEqual(m.s.state.clips.map((c) => c.id), [hand], 'only the musician\'s clip is on the lanes');
  assert.equal(clipJson(m.s, hand), mine);
  assert.equal(m.btn('Hear it').disabled, true, 'there is nothing to hear');
});

test('A7: an edit on a lane the answer does not write is free', async () => {
  let m;
  m = await mounted({
    onAgent: () => { m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 7, volumeDb: -3 } }); return composeAnswer(); },
  });
  await m.tell(ASK);
  assert.ok(m.idea(), 'the composition is offered');
  hear(m);
  assert.equal(m.ideaClips().length, 3);
  assert.equal(m.s.state.tracks[7].volumeDb, -3);
});

test('a tempo move between Send and the answer refuses a fit, and does not touch a natural-speed composition', async () => {
  let m;
  const answers = [composeAnswer(), composeAnswer(composeAction((a) => { for (const p of a.parts) p.speed = 'natural'; return a; }))];
  m = await mounted({
    onAgent: () => { m.s.apply({ name: 'setMasterBpm', args: { masterBpm: 100 } }); return answers.shift(); },
  });
  const fit = await m.tell(ASK);
  assert.match(fit, /AUTHORITY_LOST: The project tempo changed/);
  assert.equal(m.idea(), null);
  const natural = await m.tell('and again, at their own speed');
  assert.doesNotMatch(natural, /AUTHORITY_LOST/);
  assert.ok(m.idea());
});

test('Hear it re-checks the authority: a hand edit on a target lane after the offer drops the stage, uncharged', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 0, volumeDb: -2 } });
  hear(m);
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.decodedBytes, 0);
  assert.deepEqual(Object.keys(m.s.buffers), []);
  assert.equal(m.idea(), null);
  assert.match(m.lastLine(), /AUTHORITY_LOST/);
});

test('Reject, and a newer request, drop the stage uncharged', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  m.btn('Reject').click();
  assert.equal(m.idea(), null);
  assert.equal(m.s.decodedBytes, 0);
  assert.deepEqual(Object.keys(m.s.buffers), []);
  await m.tell(ASK);
  assert.ok(m.idea());
  let n = 0;
  m.calls.length = 0;
  const original = m.producer();
  void original;
  await m.tell('something else entirely');
  assert.ok(n === 0);
  assert.equal(m.s.decodedBytes, 0, 'a newer request left nothing charged');
  assert.match(m.lines().map((l) => l.textContent).join('\n'), /composition I had ready was dropped/);
  assert.equal(m.ideaClips().length, 0);
});

test('A8: a hand clip on a target lane is never moved, trimmed or deleted; the part comes in after it', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  const hand = handClip(m.s, 5, 28, 10); // beats 28..48 on B2 drums, across bar 9 (beat 32)
  const before = clipJson(m.s, hand);
  const said = await m.tell(ASK);
  assert.match(said, /comes in after it instead/);
  hear(m);
  assert.equal(clipJson(m.s, hand), before, 'the hand clip is byte-identical');
  const drums = m.ideaClips().find((c) => c.trackIndex === 5);
  assert.equal(drums.timelineStartBeat, 48, 'the drums start where the hand clip ends');
  m.btn('Keep it').click();
  m.btn('Undo').click();
  assert.equal(clipJson(m.s, hand), before, 'and still after Undo');
});

test('A8: a clip the musician kept is never moved, trimmed or deleted by the next composition', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  await m.tell(ASK);
  hear(m);
  m.btn('Keep it').click();
  const kept = m.ideaClips().map((c) => [c.id, JSON.stringify(c)]);
  await m.tell('once more');
  hear(m);
  assert.equal(m.ideaClips().length, 6);
  for (const [id, json] of kept) assert.equal(clipJson(m.s, id), json, `${id} untouched`);
  const second = m.ideaClips().filter((c) => !kept.some(([id]) => id === c.id));
  for (const c of second) {
    const lane = kept.map(([id]) => m.s.state.clips.find((x) => x.id === id)).find((k) => k.trackIndex === c.trackIndex);
    assert.ok(c.timelineStartBeat >= lane.timelineStartBeat + lane.durationBeats - 1e-9, 'the new part starts after the kept clip on its lane');
  }
});

test('A8: a bed clip the musician changed by hand is theirs: nothing trims it', async () => {
  const m = await mounted({ onAgent: () => composeAnswer(), banks: [['A', 'trk-bed', 'Bed song', 120]] });
  await wait(520); // the card has seen the bed as it came in
  const vocalsBed = m.s.state.clips.find((c) => c.trackIndex === 0);
  m.s.apply({ name: 'setClipGain', args: { clipId: vocalsBed.id, gainDb: -4 } });
  const before = clipJson(m.s, vocalsBed.id);
  await m.tell(ASK);
  hear(m);
  assert.equal(clipJson(m.s, vocalsBed.id), before);
  const vocal = m.ideaClips().find((c) => c.trackIndex === 0);
  assert.ok(vocal.timelineStartBeat >= vocalsBed.timelineStartBeat + vocalsBed.durationBeats - 1e-9, 'the vocal waits for the bed');
});

test('A10: measurement facts appear on the card, and say they are measurement, not listening', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  const said = await m.tell(ASK);
  assert.match(said, /That is measurement, not listening\./);
  assert.match(said, /peak -?\d+(\.\d+)? dBFS/);
  assert.match(said, /samples at full scale/);
  assert.match(said, /Recording X vocals first heard/);
  assert.match(said, /Recording Y drums first heard/);
  const card = m.prod.querySelector('.daw__compose');
  assert.ok(card);
  assert.match(card.querySelector('.daw__compose-measure').textContent, /Measured: peak/);
  assert.match(card.querySelector('.daw__compose-measure').textContent, /measurement, not listening/);
  assert.equal(card.querySelectorAll('.daw__compose-parts li').length, 3);
  assert.doesNotMatch(said, /sounds (great|good)|beautiful|I liked|I heard/i);
});

test('A10: a measure failure does not block Hear it', async () => {
  const m = await mounted({ onAgent: () => composeAnswer(), render: async () => { throw new Error('the render broke'); } });
  const said = await m.tell(ASK);
  assert.match(said, /could not render it to measure it \(the render broke\)/);
  assert.match(said, /Hear it still works/);
  assert.equal(m.btn('Hear it').disabled, false);
  hear(m);
  assert.equal(m.ideaClips().length, 3);
});

test('N1: the three-recording request refuses on the old letter-only path and is placed through source records', async () => {
  const docs = recordings();
  const parts = validateComposeAction(FIXTURE.composeAction).parts;
  const state = (await mounted()).s.state;
  const spec = composeSpec(parts, { bpb: 4, clipIds: composeClipIds(state, 3), hand: [] });
  const everything = new Proxy({}, { get: () => ({ durationSec: 30 }) });
  // Letters: A, B and a third that has no bank. The old buildIdea reads groups[song].
  const letters = { parts: spec.parts.map((p, i) => ({ ...p, source: undefined, song: ['A', 'B', 'C'][i] })), kept: [], protect: [] };
  const old = buildIdea(state, letters, {
    analyses: { A: docs['trk-vocal'], B: docs['trk-drums'] },
    groups: { A: { trackId: 'trk-vocal', title: 'Recording X', stemSetId: 'set-vocal', bpm: 120 }, B: { trackId: 'trk-drums', title: 'Recording Y', stemSetId: 'set-drums', bpm: 124 } },
    records: everything,
  });
  assert.match(old.refusal, /Song C is no longer on the lanes/);
  assert.equal(old.fields.length, 0);
  // Source records: the same three passages, three recordings, no banks needed.
  const fresh = buildIdea(state, spec, { analyses: docs, groups: {}, records: everything });
  assert.equal(fresh.refusal, undefined, fresh.refusal);
  assert.equal(fresh.fields.length, 3);
  assert.deepEqual(fresh.composed.map((c) => c.trackId), ['trk-vocal', 'trk-drums', 'trk-bass']);
  // An existing letter-based idea is unchanged: its passage still reads groups[song].
  const letterOnly = { main: { ...spec.parts[0], source: undefined, song: 'A', startBeat: 32 }, parts: [] };
  const oldOk = buildIdea(state, letterOnly, {
    analyses: { A: docs['trk-vocal'] }, groups: { A: { trackId: 'trk-vocal', title: 'Recording X', stemSetId: 'set-vocal', bpm: 120 } }, records: everything,
  });
  assert.equal(oldOk.refusal, undefined);
  assert.equal(oldOk.fields.length, 1);
});

test('the handle table: seeded from the banks, sent every turn, replaced by the server, rebuilt on New', async () => {
  const bodies = [];
  const server = [{ handle: 'S1', trackId: 'trk-a', stemSetId: 'set-trk-a', title: 'Song A', bpm: 120, bpmSource: 'measured', key: 'A minor', roles: { vocals: true, drums: true, bass: true, other: false }, method: 'demucs', bank: 'A' },
    { handle: 'S4', trackId: 'trk-new', stemSetId: 'set-new', title: 'Recording W', bpm: 124, bpmSource: 'measured', key: null, roles: { vocals: true, drums: true, bass: true, other: true }, method: 'demucs', bank: null }];
  const answers = [{ status: 200, body: { reply: 'Looked.', steps: [], actions: [], sources: server } }, { status: 200, body: { reply: 'Again.', steps: [], actions: [] } }];
  const m = await mounted({ banks: [['A', 'trk-a', 'Song A', 120], ['B', 'trk-b', 'Song B', 124]], onAgent: (body) => { bodies.push(body); return answers.shift(); } });
  await m.tell('look for something');
  const first = bodies[0].project.sources;
  assert.deepEqual(first.map((r) => [r.handle, r.trackId, r.stemSetId, r.title, r.bank]), [['S1', 'trk-a', 'set-trk-a', 'Song A', 'A'], ['S2', 'trk-b', 'set-trk-b', 'Song B', 'B']]);
  assert.deepEqual(first[0].roles, { vocals: true, drums: true, bass: true, other: true });
  assert.equal(first[0].bpm, 120);
  assert.equal(first[0].bpmSource, 'measured');
  assert.equal(first[0].method, 'demucs');
  for (const r of first) assert.deepEqual(Object.keys(r).sort(), Object.keys(FIXTURE.request.sources[0]).sort(), 'the record shape is the fixture\'s');
  await m.tell('and again');
  const second = bodies[1].project.sources;
  assert.deepEqual(second.map((r) => [r.handle, r.title, r.bank]), [['S1', 'Song A', 'A'], ['S4', 'Recording W', null], ['S5', 'Song B', 'B']],
    "the server's table replaced ours; a banked recording it did not list gets the next free handle, and the bank field follows the lanes");
  assert.equal(second[0].key, 'A minor');
  await m.s.newProject();
  await wait(520);
  await m.tell('a fresh start');
  assert.deepEqual(bodies[2].project.sources, [], 'a new project starts a new table');
});

test('You play is on: a composition is not placed', async () => {
  const m = await mounted({ onAgent: () => composeAnswer() });
  m.btn('You play').click();
  await m.tell(ASK);
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.decodedBytes, 0);
});

test('fixture: every part of the offered idea is the validated one (no field the answer did not carry)', async () => {
  const action = composeAction((a) => { a.parts[0].gainDb = 3; a.parts[0].fadeIn = 1; a.parts[0].fadeOut = 2; return a; });
  const m = await mounted({ onAgent: () => composeAnswer(action) });
  await m.tell(ASK);
  hear(m);
  const vocal = m.s.state.clips.find((c) => c.trackIndex === 0);
  assert.equal(vocal.clipGainDb, 3);
  assert.equal(vocal.fadeInBeats, 1);
  assert.equal(vocal.fadeOutBeats, 2);
  assert.equal(vocal.timelineStartBeat, 32, 'bar 9 at 4 beats per bar');
  assert.equal(clone(FIXTURE.composeAction).parts[0].bar, 9);
});

test('Arrangement allows a composition above 1 GiB by default and Hear mine restores the original', async () => {
  const m = await mounted({ onAgent: () => composeAnswer(undefined, {
    think: 'on', steps: [{summary: 'Checked the passages'}],
  }) });
  m.s.decodedBytes = 1024 ** 3;
  assert.equal(m.prod.querySelector('.daw__unlimited').checked, true);
  m.prod.querySelector('.daw__automatic').click();
  const said = await m.tell(ASK);
  assert.match(said, /Applied automatically/);
  assert.ok(m.prod.querySelector('.daw__checked').open);
  assert.equal(m.ideaClips().length, 3);
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
});

function fullTrack() {
  const action = composeAction();
  const drums = action.parts.find(p => p.role === 'drums');
  return { ...action, song: true, parts: [1, 5, 9, 17, 21, 25, 29].map(bar => ({
    ...drums, bar, lengthBars: 4, speed: 'natural', fadeIn: 0, fadeOut: 0, gainDb: -6,
  })) };
}

test('full track reuses one decode across a breakdown and returns in a single reversible batch', async () => {
  const m = await mounted({ onAgent: () => composeAnswer(fullTrack()) });
  m.prod.querySelector('.daw__production').click();
  m.prod.querySelector('.daw__automatic').click();
  const said = await m.tell('Arrange this as deep house');
  assert.equal(m.agent()[0].body.project.production, true);
  assert.equal(m.ideaClips().length, 7, said);
  assert.deepEqual(m.ideaClips().map(c => c.timelineStartBeat), [0,16,32,64,80,96,112]);
  assert.ok(m.ideaClips().every(c => c.durationBeats === 16));
  assert.equal(m.calls.filter(c => c.url.startsWith('/api/stems/')).length, 1);
  assert.match(said, /through bar 32/);
  assert.match(said, /measured the opening only/);
  assert.equal(m.s.edit.revision, 1);
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
  m.btn('Hear it').click();
  assert.equal(m.ideaClips().length, 7);
});

test('full track refuses conflicting spans and stays unavailable outside its mode', async () => {
  const action = fullTrack();
  action.parts[1].bar = 4;
  assert.equal(validateComposeAction(action).code, 'LANE_DUPLICATE');
  const m = await mounted({ onAgent: () => composeAnswer(fullTrack()) });
  assert.match(await m.tell(ASK), /production mode/);
  assert.equal(m.idea(), null);
});

test('full track leaves an occupied lane and all PCM alone', async () => {
  const m = await mounted({ onAgent: () => composeAnswer(fullTrack()) });
  const id = handClip(m.s, 5, 0);
  const before = clipJson(m.s, id);
  m.prod.querySelector('.daw__production').click();
  assert.match(await m.tell(ASK), /occupies/);
  assert.equal(clipJson(m.s, id), before);
  assert.equal(m.idea(), null);
  assert.equal(m.s.decodedBytes, 0);
});

test('full track compares hot openings and commits only the quieter new clips', async () => {
  const m = await mounted({
    onAgent: () => composeAnswer(fullTrack()),
    render: async (plan) => {
      const pcm = new Float32Array(plan.output.totalFrames);
      pcm.fill(plan.clips[0].clipGainLinear > 0.45 ? 0.98 : 0.69);
      return { audioBuffer: { getChannelData: () => pcm }, wallMs: 0 };
    },
  });
  m.prod.querySelector('.daw__production').click();
  m.prod.querySelector('.daw__automatic').click();
  const said = await m.tell(ASK);
  assert.match(said, /lowered the peak/);
  assert.equal(m.s.edit.revision, 1);
  assert.ok(m.ideaClips().every(c => c.clipGainDb === -9));
});

test('reviewed tempo travels with the clips through Hear, Keep and Undo', async () => {
  const m = await mounted({ onAgent: () => composeAnswer({ ...fullTrack(), bpm: 123 }) });
  m.prod.querySelector('.daw__production').click();
  const said = await m.tell('Produce at 123 BPM');
  assert.match(said, /123 BPM/);
  const bpm = () => m.s.state.transport.masterBpm;
  assert.equal(bpm(), 120);
  hear(m);
  assert.equal(bpm(), 123);
  assert.equal(m.s.edit.revision, 1);
  m.btn('Hear mine').click();
  assert.equal(bpm(), 120);
  hear(m);
  m.btn('Keep it').click();
  assert.equal(bpm(), 123);
  m.btn('Undo').click();
  assert.equal(bpm(), 120);
  assert.equal(m.ideaClips().length, 0);
});

test('the musician owns a manual tempo change during a reviewed song', async () => {
  const m = await mounted({ onAgent: () => composeAnswer({ ...fullTrack(), bpm: 123 }) });
  m.prod.querySelector('.daw__production').click();
  await m.tell('Produce at 123 BPM');
  hear(m);
  m.s.apply({ name: 'setMasterBpm', args: { masterBpm: 125 } });
  m.btn('Hear mine').click();
  assert.equal(m.s.state.transport.masterBpm, 125);
  assert.equal(m.ideaClips().length, 0);
  hear(m);
  assert.equal(m.ideaClips().length, 0);
});
