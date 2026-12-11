import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, teardownDom } from './helpers/dom.js';
import { composeAction, composeAnswer, mounted } from './helpers/abracadabra.js';

let dom, m;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => {
  m?.producer().dispose();
  m = null;
  teardownDom(dom);
});

const ASK = 'Put the second-chorus vocals of X over the drums from Y and the bass from Z, and make them fit.';
const REPLACE = { status: 200, body: { reply: 'Replacing.', steps: [], actions: [
  { type: 'bring_in', group: 'A', track_id: 'new', title: 'New', bpm: 120, start_sec: 0, seconds: 30, replace: true, why: 'requested' },
] } };

async function hear(onAgent = () => composeAnswer(), options = {}) {
  m = await mounted({ onAgent, ...options });
  await m.tell(ASK);
  m.btn('Hear it').click();
  assert.equal(m.ideaClips().length, 3);
}

test('a tempo edit during a fit audition prevents Keep', async () => {
  await hear();
  assert.equal(m.s.apply({ name: 'setMasterBpm', args: { masterBpm: 100 } }).ok, true);
  m.btn('Keep it').click();
  assert.notEqual(m.idea()?.hearing, 'kept');
  assert.match(m.lastLine(), /AUTHORITY_LOST/);
  assert.equal(m.s.state.transport.masterBpm, 100);
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.state.transport.masterBpm, 100);
});

test('typed Keep reports a fit refusal, not a success', async () => {
  await hear();
  assert.equal(m.s.apply({ name: 'setMasterBpm', args: { masterBpm: 100 } }).ok, true);
  assert.match(await m.tell('Keep it'), /AUTHORITY_LOST/);
  assert.notEqual(m.idea()?.hearing, 'kept');
});

test('a natural-speed composition can be kept after a tempo edit', async () => {
  const natural = composeAction((a) => {
    for (const part of a.parts) part.speed = 'natural';
    return a;
  });
  await hear(() => composeAnswer(natural));
  assert.equal(m.s.apply({ name: 'setMasterBpm', args: { masterBpm: 100 } }).ok, true);
  m.btn('Keep it').click();
  assert.equal(m.idea()?.hearing, 'kept');
  assert.equal(m.s.state.transport.masterBpm, 100);
});

test('a target-lane edit while hearing mine prevents re-Hear', async () => {
  await hear();
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 0, volumeDb: -9 } }).ok, true);
  const before = m.s.edit.serialize();
  m.btn('Hear it').click();
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.edit.serialize(), before);
  assert.match(m.lastLine(), /AUTHORITY_LOST/);
});

test('a target-lane edit during audition survives Hear mine and prevents re-Hear', async () => {
  await hear();
  assert.equal(m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 0, volumeDb: -9 } }).ok, true);
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
  const before = m.s.edit.serialize();
  m.btn('Hear it').click();
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.edit.serialize(), before);
  assert.match(m.lastLine(), /AUTHORITY_LOST/);
});

test('a refused re-Hear does not evict audio from a hand-edited surviving clip', async () => {
  await hear();
  const clip = m.ideaClips().find((c) => c.trackIndex === 0);
  const ref = m.s.state.assets[clip.assetId].bufferReference;
  assert.equal(m.s.apply({ name: 'setClipGain', args: { clipId: clip.id, gainDb: -6 } }).ok, true);
  m.btn('Hear mine').click();
  assert.deepEqual(m.ideaClips().map((c) => [c.id, c.clipGainDb]), [[clip.id, -6]]);
  const bytes = m.s.decodedBytes;
  const buffer = m.s.buffers[ref];
  assert.ok(buffer);
  m.btn('Hear it').click();
  assert.match(m.lastLine(), /AUTHORITY_LOST/);
  assert.deepEqual(m.ideaClips().map((c) => [c.id, c.clipGainDb]), [[clip.id, -6]]);
  assert.equal(m.s.buffers[ref], buffer);
  assert.equal(m.s.decodedBytes, bytes);
});

test('a hand-edited but unkept composition clip blocks mixed-bank Replace', async () => {
  const answers = [composeAnswer(), REPLACE];
  let imports = 0;
  await hear(() => answers.shift(), { bringIn: async () => { imports += 1; return { ok: true }; } });
  const clip = m.ideaClips().find((c) => c.trackIndex === 0);
  assert.equal(m.s.apply({ name: 'setClipGain', args: { clipId: clip.id, gainDb: -6 } }).ok, true);
  const before = m.s.edit.serialize();
  await m.tell('Replace song A');
  assert.equal(m.prod.querySelector('.daw__confirm'), null);
  assert.match(m.lastLine(), /REPLACE_HAND_OWNED/);
  assert.equal(imports, 0);
  assert.equal(m.s.edit.serialize(), before);
});

test('Producer flips do not prevent re-Hear or Keep; unrelated lane edits remain free', async () => {
  await hear();
  m.btn('Hear mine').click();
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 1, volumeDb: -9 } }).ok, true);
  m.btn('Hear it').click();
  assert.equal(m.ideaClips().length, 3);
  m.btn('Keep it').click();
  assert.equal(m.idea()?.hearing, 'kept');
});

test('confirmed Replace still imports into an unedited mixed bank', async () => {
  const answers = [composeAnswer(), REPLACE];
  let imported;
  await hear(() => answers.shift(), { bringIn: (bank, args, authority) => {
    imported = m.s.importGroup(bank, {
      trackId: args.trackId, title: 'New', bpm: 120,
      section: { startSec: args.startSec, seconds: args.seconds },
      stems: ['vocals', 'drums', 'bass', 'other'].map((role) => ({
        role, url: `/api/stems/set-new/audio?name=${role}&start=0&duration=30`, stemSetId: 'set-new',
      })),
    }, authority);
    return imported;
  } });
  await m.tell('Replace song A');
  const replace = [...m.prod.querySelectorAll('.daw__confirm button')].find((b) => b.textContent.startsWith('Replace A'));
  assert.ok(replace);
  replace.click();
  assert.equal((await imported)?.ok, true);
  assert.equal(m.s.groups().A.trackId, 'new');
  assert.deepEqual(m.ideaClips().map((c) => c.trackIndex), [5]);
});
