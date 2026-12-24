import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryCommands } from '../../src/twobecomeone/studio_static/js/arrangement/musical-memory.js';

test('memory proposes explicit offsets once, skipping mute and respecting gain bounds', () => {
  const project = {
    assets: { v: { source: { role: 'vocals' } }, d: { source: { role: 'percussion' } } },
    clips: [
      { id: 'lead', assetId: 'v', clipGainDb: 23.5 },
      { id: 'bed', assetId: 'd', clipGainDb: -4 },
      { id: 'cut', assetId: 'd', clipGainDb: 2, muted: true },
    ],
  };
  assert.deepEqual(memoryCommands(project, {}), []);
  assert.deepEqual(memoryCommands(project, { vocals: 1, drums: -1 }).map(c => c.args),
    [{ clipId: 'lead', gainDb: 24 }, { clipId: 'bed', gainDb: -5 }]);
  assert.equal(project.clips[1].clipGainDb, -4);
});
