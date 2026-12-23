import test from 'node:test';
import assert from 'node:assert/strict';
import { jobMessage } from '../../src/twobecomeone/studio_static/js/studio-signal.js';

test('the header names the YouTube job without exposing a URL', () => {
  const job = {
    kind: 'import', status: 'running', progress: 34.8,
    request: { source_kind: 'youtube', display_name: 'Paper Lanterns', canonical_url: 'private' },
  };
  assert.equal(jobMessage(job, []), 'Downloading “Paper Lanterns” from YouTube · 35%');
  assert.equal(jobMessage({ ...job, status: 'queued', progress: 0 }, []), 'Queued “Paper Lanterns” from YouTube');
});

test('separation uses the import result until the Library has the current label', () => {
  const job = { kind: 'separate', status: 'running', request: { track_id: 'a' } };
  assert.equal(jobMessage(job, [], 'Original'), 'Processing stems “Original”');
  assert.equal(jobMessage(job, [{ id: 'a', name: 'Renamed' }], 'Original'), 'Processing stems “Renamed”');
});
