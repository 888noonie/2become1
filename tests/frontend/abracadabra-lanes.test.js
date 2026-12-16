// ABRACADABRA-0, contract section 5 (lane claims) and the session facts the
// composition rests on: per-lane revisions, claim/owns, mixed banks,
// BUDGET_EXCEEDED, and taking back a published passage.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DawSession, GROUP_BASE } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';
import { SR } from './helpers/abracadabra.js';

function makeSession({ seconds = 30 } = {}) {
  const decodeAudio = async (bytes) => {
    const n = seconds * SR;
    return { sampleRate: SR, numberOfChannels: 1, length: n, getChannelData: () => new Float32Array(n) };
  };
  return new DawSession({
    fetchImpl: async (url) => ({ ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new TextEncoder().encode(url).buffer }),
    decodeAudio, createContext: () => { throw new Error('no audio'); }, RealtimeEngine: class {}, renderOffline: async () => { throw new Error('unused'); },
    StretchFactory: () => null, modules: {},
  });
}
const stems = (id) => ['vocals', 'drums', 'bass', 'other'].map((role) => ({ role, url: `/api/stems/set-${id}/audio?name=${role}&start=0&duration=30`, stemSetId: `set-${id}` }));
const importBank = (s, bank, id, title = id) => s.importGroup(bank, { trackId: id, title, bpm: 120, section: { startSec: 0, seconds: 30 }, stems: stems(id) });

test('laneRevision is bumped per lane touched, where bankRevision is', async () => {
  const s = makeSession();
  await importBank(s, 'A', 'tx');
  const before = [...s.laneRevision];
  const bankBefore = s.bankRevision.A;
  const out = s.apply({ name: 'setTrackVolume', args: { trackIndex: 2, volumeDb: -6 } });
  assert.equal(out.ok, true);
  s.claim([]); // a claim refreshes the digests
  assert.equal(s.laneRevision[2], before[2] + 1, 'the lane that was edited moved');
  for (const i of [0, 1, 3, 4, 5, 6, 7]) assert.equal(s.laneRevision[i], before[i], `lane ${i} did not move`);
  assert.equal(s.bankRevision.A, bankBefore + 1, 'and so did its bank, as before');
});

test('a clip edit moves only the lane the clip is on', async () => {
  const s = makeSession();
  await importBank(s, 'A', 'tx');
  const clip = s.state.clips.find((c) => c.trackIndex === 1);
  const before = [...s.laneRevision];
  s.apply({ name: 'setClipGain', args: { clipId: clip.id, gainDb: -3 } });
  s.claim([]);
  assert.deepEqual(s.laneRevision.map((v, i) => v - before[i]), [0, 1, 0, 0, 0, 0, 0, 0]);
});

test("claim(..., {lanes: 'all'}) records all eight lanes; owns(token, {onlyLanes}) asks only about the lanes it writes", async () => {
  const s = makeSession();
  await importBank(s, 'A', 'tx');
  const token = s.claim([], { lanes: 'all' });
  assert.equal(token.lanes.length, 8);
  assert.deepEqual(token.lanes, s.laneRevision);
  s.apply({ name: 'setTrackVolume', args: { trackIndex: 6, volumeDb: -4 } }); // an edit on a lane the composition will not write
  assert.equal(s.owns(token, { onlyLanes: [0, 2, 5] }), true, 'an edit on another lane is free');
  s.apply({ name: 'setTrackVolume', args: { trackIndex: 5, volumeDb: -4 } }); // an edit on a target lane
  assert.equal(s.owns(token, { onlyLanes: [0, 2, 5] }), false, 'an edit on a target lane is not');
  assert.equal(s.owns(token, { onlyLanes: [0, 2] }), true, 'while lanes it does not write are still free');
  assert.equal(s.owns(token), true, 'the old question (no onlyLanes) is the bank question, unchanged');
});

test('existing claim and owns behave exactly as before; a token with no lanes owns none', async () => {
  const s = makeSession();
  await importBank(s, 'A', 'tx');
  const token = s.claim(['A'], { tempo: true });
  assert.equal(token.lanes, undefined);
  assert.equal(s.owns(token), true);
  assert.equal(s.owns(token, { onlyLanes: [0] }), false, 'a lane claim was never taken');
  s.apply({ name: 'setTrackVolume', args: { trackIndex: 0, volumeDb: -2 } });
  assert.equal(s.owns(token), false, 'the bank claim still breaks on a bank edit');
  assert.equal(s.current(token), true);
  // reclaim keeps a lane claim a lane claim
  const lanes = s.claim(['A'], { lanes: 'all' });
  assert.deepEqual(s.reclaim(lanes).lanes, s.laneRevision);
  assert.throws(() => s.claim([], { lanes: [1] }), RangeError);
});

test('New and Open bump every lane, so a claim taken before owns nothing after', async () => {
  const s = makeSession();
  await importBank(s, 'A', 'tx');
  const token = s.claim([], { lanes: 'all' });
  const before = [...s.laneRevision];
  await s.newProject();
  assert.ok(s.laneRevision.every((v, i) => v > before[i]), JSON.stringify(s.laneRevision));
  assert.equal(s.owns(token, { onlyLanes: [7] }), false);
});

test('groups() reports a bank that holds more than one recording as {mixed, sources}', async () => {
  const s = makeSession();
  await importBank(s, 'A', 'tx', 'X');
  assert.equal(s.groups().A.mixed, undefined, 'one recording: unchanged shape');
  assert.deepEqual(Object.keys(s.groups().A).sort(), ['bpm', 'stemSetId', 'title', 'trackId']);
  // A second recording's clip lands on a lane of bank A (a composition does this).
  s.apply({
    name: 'loadStemToTrack',
    args: { trackIndex: GROUP_BASE.A + 2, startBeat: 64, naturalSpeed: true, audioFile: {
      name: 'Y bass', durationSec: 30, bufferReference: '/api/stems/set-ty/audio?name=bass&start=0&duration=30', nativeBpm: 120,
      source: { trackId: 'ty', title: 'Y', role: 'bass', stemSetId: 'set-ty' },
    } },
  });
  const a = s.groups().A;
  assert.equal(a.mixed, true);
  assert.equal(a.trackId, 'tx', 'the first recording still names the bank, as before');
  assert.deepEqual(a.sources.map((x) => [x.trackId, x.title, x.stemSetId]).sort(), [['tx', 'X', 'set-tx'], ['ty', 'Y', 'set-ty']]);
  assert.equal(a.sources.find((x) => x.trackId === 'tx').clipIds.length, 4);
});

test('a staged decode over the budget is BUDGET_EXCEEDED and charges nothing', async () => {
  const s = makeSession();
  const stage = new Map();
  s.unlimitedArrangementAudio = false;
  s.decodedBytes = 320 * 1024 * 1024 - 1000; // what is already committed
  await assert.rejects(
    s.loadSource('/api/stems/set-a/audio?name=vocals&start=0&duration=30', { stage }),
    (err) => err.code === 'BUDGET_EXCEEDED' && /MiB/.test(err.message),
  );
  assert.equal(stage.size, 0);
  assert.deepEqual(Object.keys(s.buffers), []);
  assert.equal(s.decodedBytes, 320 * 1024 * 1024 - 1000);
});

test('unpublish takes back only what a commit published', async () => {
  const s = makeSession();
  const stage = new Map();
  const url = '/api/stems/set-a/audio?name=vocals&start=0&duration=30';
  await s.loadSource(url, { stage });
  assert.equal(s.decodedBytes, 0, 'staged is not charged');
  const fresh = [...stage.keys()].filter((u) => !s.buffers[u]);
  assert.equal(s.commitStaged(stage), true);
  assert.ok(s.decodedBytes > 0 && s.buffers[url]);
  s.unpublish(fresh);
  assert.equal(s.decodedBytes, 0);
  assert.equal(s.buffers[url], undefined);
});
