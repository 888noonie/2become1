import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mounted } from './helpers/abracadabra.js';

let dom;
test.beforeEach(() => {
  dom = setupDom();
  dom.window.HTMLCanvasElement.prototype.getContext = () => null;
});
test.afterEach(() => teardownDom(dom));

test('a bank seeded after source retirement cannot reuse a retired handle', async () => {
  const m = await mounted({
    onAgent: () => ({ status: 200, body: {
      reply: 'No active sources.', actions: [], steps: [], sources: [], sourceHandleHighWater: 9999,
    } }),
  });
  await m.tell('Find the earlier recording.');
  const bank = () => m.s.importGroup('A', {
    trackId: 'trk-vocal', title: 'Recording X', bpm: 120, section: { startSec: 0, seconds: 30 },
    stems: ['vocals', 'drums', 'bass', 'other'].map((role) => ({
      role, stemSetId: 'set-vocal', url: `/api/stems/set-vocal/audio?name=${role}&start=0&duration=30`,
    })),
  });
  assert.equal((await bank()).ok, true);
  await m.tell('Use the banked recording.');
  const sent = m.agent().at(-1).body.project;
  assert.deepEqual(sent.sources.map((row) => row.handle), ['S10000']);
  assert.equal(sent.sourceHandleHighWater, 10000);

  await m.s.newProject();
  assert.equal((await bank()).ok, true);
  await m.tell('Use the banked recording in a new conversation.');
  assert.deepEqual(m.agent().at(-1).body.project.sources.map((row) => row.handle), ['S1']);
});
