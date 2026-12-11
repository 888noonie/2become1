import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, teardownDom } from './helpers/dom.js';
import { composeAction, composeAnswer, mounted, SR } from './helpers/abracadabra.js';

let dom, m;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => { m?.producer().dispose(); teardownDom(dom); m = null; });

const ask = 'Put the second-chorus vocals of X over the drums from Y and the bass from Z, and make them fit.';
const vocalAt = (bar) => composeAction((a) => {
  a.parts = [{ ...a.parts[0], bar }];
  return a;
});
const banks = [['B', 'other-track', 'Existing vocal bed', 120]];

test('measurement counts PCM overlap with the existing opposite vocal', async () => {
  m = await mounted({ banks, onAgent: () => composeAnswer(vocalAt(1)) });
  const said = await m.tell(ask);
  assert.match(said, /both vocal stems active together [1-9][\d.]* s/);
  assert.match(m.prod.querySelector('.daw__compose-measure')?.textContent ?? '', /both vocal stems active together [1-9][\d.]* s/);
  assert.equal(m.renders.length, 3); // mix, incoming vocal and existing opposite vocal
});

test('the muted opposite vocal is not reported as overlap', async () => {
  m = await mounted({ banks, onAgent: () => composeAnswer(vocalAt(1)) });
  assert.equal(m.s.apply({ name: 'setTrackMute', args: { trackIndex: 4, mute: true } }).ok, true);
  const said = await m.tell(ask);
  assert.match(said, /That is measurement, not listening/);
  assert.doesNotMatch(said, /both vocal stems active together|vocal overlap/i);
  assert.equal(m.renders.length, 2); // mix and incoming vocal only
});

test('bar 999 is explicitly unmeasured without calling the renderer or blocking Hear it', async () => {
  m = await mounted({ onAgent: () => composeAnswer(vocalAt(999)), render: () => { throw new Error('unexpected render'); } });
  const said = await m.tell(ask);
  assert.deepEqual(m.renders.map((r) => r.frames), []);
  assert.match(said, /40-second render limit.*did not measure the audio/);
  assert.doesNotMatch(said, /That is measurement, not listening|I rendered/);
  assert.equal(m.prod.querySelector('.daw__compose-measure'), null);
  assert.equal(m.ideaClips().length, 0);
  m.btn('Hear it').click();
  assert.deepEqual(m.ideaClips().map((c) => c.timelineStartBeat), [(999 - 1) * 4]);
});

test('a supported offset uses real excerpt PCM and stays within the render budget', async () => {
  m = await mounted({ onAgent: () => composeAnswer(vocalAt(18)) });
  const said = await m.tell(ask);
  assert.match(said, /I rendered bar 17 to bar 20 \(6 s\).*That is measurement, not listening/);
  assert.match(said, /vocals first heard [+-][\d.]+ s from its beat/);
  assert.deepEqual(m.renders.map((r) => r.frames), [38 * SR, 38 * SR]);
});

test('the allocation limit also counts limiter lookahead', async () => {
  m = await mounted({ onAgent: () => composeAnswer(vocalAt(19)), render: () => { throw new Error('unexpected render'); } });
  const said = await m.tell(ask);
  // This excerpt ends at 40 s from frame zero before adding lookahead.
  assert.deepEqual(m.renders.map((r) => r.frames), []);
  assert.match(said, /40-second render limit/);
});
