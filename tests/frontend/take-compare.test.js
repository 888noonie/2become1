// OPERATION FIRST ENCORE: Compare by ear. A fake AudioContext records what
// the strip schedules, so these tests prove lockstep playback, instant
// switching, blind labelling and that listening never writes the project.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { FakeContext } from './helpers/fake-audio.js';
import { blindOrder, compareSpan, mountTakeCompare } from '../../src/twobecomeone/studio_static/js/components/take-compare.js';


const SR = 1000;
const tone = (v, n = 20 * SR) => new Float32Array(n).fill(v);
function pair(over = {}) {
  const span = compareSpan({ handoffBeat: 24, windowStartBeat: 16, windowEndBeat: 32, bpm: 120, beatsPerBar: 4, sampleRate: SR, frames: 20 * SR });
  return {
    requestId: 7, projectGeneration: 0, sampleRate: SR, span, measuredChoice: 'with a drum crossfade', onLanes: 'with a drum crossfade',
    reason: 'it removed drum dropout and added none',
    takes: [
      { label: 'as planned', l: tone(0.1), r: tone(0.1), summary: 'drums 15 dB down for 0.5 s at the handoff' },
      { label: 'with a drum crossfade', l: tone(0.2), r: tone(0.2), summary: 'drums never more than 7 dB below their level at the handoff' },
    ],
    ...over,
  };
}

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

function strip(opts = {}) {
  const ctxs = [];
  const preferred = [];
  let stopped = 0;
  const c = mountTakeCompare({
    createContext: () => { const x = new FakeContext(); ctxs.push(x); return x; },
    beforePlay: () => { stopped += 1; },
    onPrefer: (v) => preferred.push(v),
    rand: () => 0, // fixed blind order: Y is the first take
    ...opts,
  });
  document.getElementById('main').append(c.el);
  const buttons = () => [...c.el.querySelectorAll('button')];
  const byText = (re) => buttons().find((b) => re.test(b.textContent));
  return { c, ctxs, preferred, stoppedTransport: () => stopped, byText, takeButtons: () => [...c.el.querySelectorAll('.daw__compare-take')] };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test('the span is two bars either side of the handoff, inside the measured window', () => {
  const s = compareSpan({ handoffBeat: 24, windowStartBeat: 16, windowEndBeat: 40, bpm: 120, beatsPerBar: 4, sampleRate: SR, frames: 20 * SR });
  assert.equal(s.startFrame, 8 * SR);   // beat 16 at 0.5 s a beat
  assert.equal(s.endFrame, 16 * SR);    // beat 32
  assert.equal(s.handoffSec, 4);
  const clipped = compareSpan({ handoffBeat: 24, windowStartBeat: 20, windowEndBeat: 26, bpm: 120, beatsPerBar: 4, sampleRate: SR, frames: 20 * SR });
  assert.equal(clipped.startFrame, 10 * SR);
  assert.equal(clipped.endFrame, 13 * SR);
  assert.equal(compareSpan({ handoffBeat: 24, windowStartBeat: 24, windowEndBeat: 24.5, bpm: 120, beatsPerBar: 4, sampleRate: SR, frames: 20 * SR }), null, 'too short to hear');
});

test('blind order is a permutation', () => {
  assert.deepEqual(blindOrder(2, () => 0), [1, 0]);
  assert.deepEqual(blindOrder(2, () => 0.99), [0, 1]);
});

test('the strip is hidden until it has two takes, and starts on the one the Producer wrote', () => {
  const { c, takeButtons } = strip();
  assert.equal(c.el.hidden, true);
  assert.equal(c.offer({ ...pair(), takes: pair().takes.slice(0, 1) }), false);
  assert.equal(c.el.hidden, true);
  assert.equal(c.offer(pair()), true);
  assert.equal(c.el.hidden, false);
  assert.equal(c.heard, 'with a drum crossfade');
  assert.match(takeButtons()[1].textContent, /B: with a drum crossfade \(the one I wrote\)/);
  assert.match(c.el.textContent, /Nothing here changes your lanes/);
  assert.match(c.el.textContent, /measured: drums 15 dB down/);
});

test('both takes start on the same sample and a switch moves only the gains', async () => {
  const { c, ctxs, byText, takeButtons, stoppedTransport } = strip();
  c.offer(pair());
  byText(/Play the handoff/).click();
  await flush();
  assert.equal(stoppedTransport(), 1, 'the session transport is stopped first');
  const [ctx] = ctxs;
  assert.equal(ctx.sources.length, 2);
  assert.equal(ctx.sources[0].startedAt, ctx.sources[1].startedAt, 'lockstep');
  assert.ok(ctx.sources.every((s) => s.loop));
  // Buffers are the span only: beat 16..32 of a 0.5 s beat.
  assert.equal(ctx.sources[0].buffer.length, 8 * SR);
  assert.equal(ctx.sources[0].buffer.data[0][0], Math.fround(0.1));
  assert.equal(ctx.sources[1].buffer.data[0][0], Math.fround(0.2));
  assert.deepEqual(ctx.gains.map((g) => g.gain.value), [0, 1], 'starts on the written take');
  takeButtons()[0].click();
  assert.deepEqual(ctx.gains.map((g) => g.gain.target), [1, 0]);
  assert.equal(ctx.sources.length, 2, 'no new source: the music does not restart');
  assert.ok(ctx.sources.every((s) => !s.stopped));
  c.el.dispatchEvent(new window.KeyboardEvent('keydown', { key: '2', bubbles: true }));
  assert.deepEqual(ctx.gains.map((g) => g.gain.target), [0, 1]);
  byText(/^Stop$/).click();
  assert.ok(ctx.sources.every((s) => s.stopped));
  assert.equal(ctx.closed, true);
  assert.equal(c.playing, false);
});

test('blind mode hides names and numbers, keeps the sound, and reveals after the choice', async () => {
  const { c, ctxs, byText, takeButtons, preferred } = strip();
  c.offer(pair());
  byText(/Play the handoff/).click();
  await flush();
  const box = c.el.querySelector('.daw__compare-blind');
  box.checked = true;
  box.dispatchEvent(new window.Event('change'));
  assert.deepEqual(takeButtons().map((b) => b.textContent), ['X', 'Y']);
  assert.doesNotMatch(c.el.textContent, /crossfade|as planned|dB/);
  assert.equal(c.heard, 'with a drum crossfade', 'the heard take did not change when the names moved');
  assert.equal(ctxs[0].sources.length, 2, 'no restart');
  // rand 0 puts the crossfade in slot X; choose Y, which is "as planned".
  takeButtons()[1].click();
  assert.equal(c.heard, 'as planned');
  byText(/I prefer Y/).click();
  assert.equal(preferred.length, 1);
  assert.deepEqual({ ...preferred[0], at: 0 }, {
    requestId: 7, preferred: 'as planned', blind: true, measuredChoice: 'with a drum crossfade', onLanes: 'with a drum crossfade', agrees: false, at: 0, kind: 'listening',
  });
  const said = c.el.querySelector('.daw__compare-result').textContent;
  assert.match(said, /You prefer the take as planned\. You chose Y blind/);
  assert.match(said, /Your ears outrank it/);
  assert.match(said, /has not changed your lanes/);
  assert.match(said, /kept apart from the numbers/);
  assert.match(takeButtons()[1].textContent, /as planned/, 'revealed');
  assert.equal(byText(/I prefer/).disabled, true, 'one verdict per comparison');
});

test('agreeing with the measurement is not called proof', () => {
  const { c, byText } = strip();
  c.offer(pair());
  byText(/I prefer B/).click();
  assert.match(c.el.textContent, /not the same thing as the measurement being right/);
  assert.match(c.el.textContent, /That is the take I wrote/);
});

test('a new offer or clear stops playback and forgets the verdict', async () => {
  const { c, ctxs, byText } = strip();
  c.offer(pair());
  byText(/Play the handoff/).click();
  await flush();
  byText(/I prefer/).click();
  c.offer(pair({ requestId: 8 }));
  assert.equal(ctxs[0].closed, true);
  assert.equal(c.verdict, null);
  assert.equal(c.offered.requestId, 8);
  c.clear();
  assert.equal(c.el.hidden, true);
  assert.equal(c.offered, null);
});

// Review 2026-12-11 (Hermes): Stop during a slow AudioContext.resume() used to
// find no audio, return, and let the late resume start both takes anyway.
test('Stop while the comparison is still starting starts nothing later', async () => {
  let release;
  class SlowContext extends FakeContext {
    constructor() { super(); this.state = 'suspended'; }
    resume() { return new Promise((r) => { release = () => { this.state = 'running'; r(); }; }); }
  }
  const { c, ctxs, byText } = strip({ createContext: () => { const x = new SlowContext(); ctxs.push(x); return x; } });
  c.offer(pair());
  byText(/Play the handoff/).click();
  await flush();
  assert.equal(ctxs.length, 1);
  assert.ok(byText(/^Stop$/), 'the button offers Stop while the takes are starting');
  byText(/^Stop$/).click();
  assert.ok(byText(/Play the handoff/), 'after Stop the button offers Play again');
  release();
  await flush();
  assert.equal(c.playing, false, 'the late resume must not start playback');
  assert.equal(ctxs[0].sources.length, 0, 'no source was created');
  assert.equal(ctxs[0].closed, true, 'the abandoned context is closed');
});

test('clear while the comparison is still starting starts nothing later', async () => {
  let release;
  class SlowContext extends FakeContext {
    constructor() { super(); this.state = 'suspended'; }
    resume() { return new Promise((r) => { release = () => { this.state = 'running'; r(); }; }); }
  }
  const { c, ctxs, byText } = strip({ createContext: () => { const x = new SlowContext(); ctxs.push(x); return x; } });
  c.offer(pair());
  byText(/Play the handoff/).click();
  await flush();
  c.offer(pair({ requestId: 8 })); // a newer take arrives while the first is starting
  release();
  await flush();
  assert.equal(c.playing, false);
  assert.equal(ctxs[0].sources.length, 0);
  assert.equal(ctxs[0].closed, true);
});
