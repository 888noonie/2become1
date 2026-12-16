import test from 'node:test';
import assert from 'node:assert/strict';
import { importCandidate } from '../../src/twobecomeone/studio_static/js/components/producer-youtube.js';

const complete = { status: 'complete', result: { track_id: 't' } };
const active = { items: [{ status: 'running', id: 's', request: { track_id: 't' } }] };
const variants = ['drums', 'bass', 'vocals', 'other'].map(name =>
  ({ name, method: 'demucs', stem_set_id: 'set1', audio_url: '/audio' }));

function run(queue, current = () => true) {
  return importCandidate(async path => {
    assert.ok(queue.length, path);
    return queue.shift();
  }, 'url', new AbortController().signal, () => {}, current, async () => {});
}

test('follows existing separation and verifies one complete Demucs set', async () => {
  const result = await run([complete, active, complete, { variants }]);
  assert.deepEqual(result, { trackId: 't', stemSetId: 'set1' });
  await assert.rejects(run([complete, active, complete, { variants: variants.slice(1) }]), /unavailable/);
  await assert.rejects(run([complete, active, complete, {
    variants: variants.map(v => ({ ...v, stem_set_id: v.name })),
  }]), /unavailable/);
});

test('lost authority stops before further jobs or placement', async () => {
  let checks = 0;
  await assert.rejects(run([complete], () => ++checks === 1), /session changed/);
});
