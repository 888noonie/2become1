// Eclipse selected-range rendering: renderExcerpt keeps its frame-zero prefix
// contract, accepts the ruler selection shape (`startBeat`, `endBeat`,
// `tracks`), slices the asked-for span to a zero origin, bounds the
// prefix at maxRenderSeconds, and leaves the global solo law alone.
import test from 'node:test';
import assert from 'node:assert/strict';

import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';
import {
  createProject, makeAsset, makeClip,
} from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';

const SR = 48000;
const BPM = 120; // 0.5 s per beat, so bar 33 starts at 64 s and bar 41 at 80 s.

/** A candidate ProjectState with clips on lanes 0 and 1. */
function candidate() {
  const state = createProject({ masterBpm: BPM, sampleRate: SR });
  state.assets.a1 = makeAsset({
    id: 'a1', name: 'take.wav', durationSec: 120, bufferReference: '/api/stems/a1/audio?name=vocals',
  });
  const clip = (id, trackIndex) => makeClip({
    id, trackIndex, assetId: 'a1', timelineStartBeat: 0, durationBeats: 160,
    sourceOffsetSec: 0, stretchMode: 'manual', customStretchRatio: 1,
  });
  state.clips.push(clip('c0', 0), clip('c1', 1));
  return state;
}

/**
 * Stand-in for renderOffline: it records the compiled plan and fills each
 * frame with its own index so slicing is observable. A lane that the plan
 * marks inaudible (the global solo law) stays silent.
 */
function makeSession() {
  const renders = [];
  const session = new DawSession({
    fetchImpl: async () => { throw new Error('no fetch in this test'); },
    createContext: () => { throw new Error('no live audio in this test'); },
    RealtimeEngine: class {},
    renderOffline: async (plan, buffers, options) => {
      const frames = plan.output.totalFrames;
      const audible = (clip) => plan.tracks[clip.trackIndex].audible;
      const channels = [new Float32Array(frames), new Float32Array(frames)];
      for (const clip of plan.clips) {
        if (options.clipFilter && !options.clipFilter(clip)) continue;
        if (!audible(clip)) continue;
        for (let f = clip.timelineStartFrame; f < clip.timelineEndFrame && f < frames; f += 1) {
          channels[0][f] = (f % 512) / 512;
          channels[1][f] = (f % 509) / 509;
        }
      }
      renders.push({ plan, options, channels });
      return { audioBuffer: { getChannelData: (c) => channels[c] }, limiterStats: [], wallMs: 1 };
    },
    StretchFactory: () => null,
    modules: {},
  });
  return { session, renders };
}

const opts = (extra = {}) => ({ endBeat: 160, maxRenderSeconds: 90, ...extra });

test('a ruler selection renders a bounded prefix and returns its span at a zero origin', async () => {
  const { session, renders } = makeSession();
  const state = candidate();
  const region = { startBeat: 128, endBeat: 160, tracks: [0, 1, 2, 3, 4, 5, 6, 7] };
  const mix = await session.renderExcerpt(state, opts(region));

  const startFrame = 64 * SR; // bar 33 at 120 BPM / 4/4
  const endFrame = 80 * SR; // bar 41
  assert.equal(mix.startFrame, startFrame);
  assert.equal(mix.endFrame, endFrame);
  assert.equal(mix.l.length, 16 * SR);
  assert.equal(mix.r.length, 16 * SR);
  const sample = (channel, frame) => Math.fround((frame % channel) / channel);
  assert.equal(mix.l[0], sample(512, startFrame), 'returned sample 0 is the selection start, not arrangement frame 0');
  assert.equal(mix.r[1], sample(509, startFrame + 1));
  assert.equal(mix.l[mix.l.length - 1], sample(512, endFrame - 1));

  assert.equal(renders.length, 1);
  assert.equal(renders[0].plan.output.totalFrames, endFrame, 'the bounce is a prefix from frame 0 through the selection end');
  assert.ok(renders[0].plan.clips.every(renders[0].options.clipFilter), 'all eight lanes keeps every clip');
});

test('lane scope filters clips only; the global solo law still silences other lanes', async () => {
  const { session, renders } = makeSession();
  const state = candidate();
  state.tracks[1].solo = true; // solo lives on lane 1, outside the requested lane 0
  const mix = await session.renderExcerpt(state, opts({ startBeat: 128, endBeat: 160, tracks: [0] }));

  assert.equal(renders[0].plan.anySolo, true, 'the plan still carries the arrangement-wide solo');
  assert.equal(renders[0].plan.tracks.length, 8, 'lane scope never shrinks the plan tracks');
  assert.equal(renders[0].plan.tracks[1].solo, true);
  assert.equal(renders[0].plan.tracks[0].audible, false, 'a non-soloed lane stays muted by the global solo');
  const kept = renders[0].plan.clips.filter(renders[0].options.clipFilter);
  assert.deepEqual(kept.map((c) => c.trackIndex), [0], 'only the selected lane reached the bounce');
  assert.ok(mix.l.every((v) => v === 0), 'the filtered group is silent under the global solo');
});

test('maxRenderSeconds bounds the frame-zero prefix, not just the slice', async () => {
  const { session } = makeSession();
  const state = candidate();

  // 64 s to 80 s fits inside a 90-second prefix render.
  const mix = await session.renderExcerpt(state, opts({ startBeat: 128, endBeat: 160 }));
  assert.equal(mix.l.length, 16 * SR);

  // 64 s to 100 s would need a 100-second prefix render, so it is refused.
  await assert.rejects(
    session.renderExcerpt(state, opts({ startBeat: 128, endBeat: 200 })),
    /100-second|90-second render limit/,
  );
});

test('the legacy tracks option still renders one lane group', async () => {
  const { session, renders } = makeSession();
  const mix = await session.renderExcerpt(candidate(), { endBeat: 160, tracks: [1], maxRenderSeconds: 90 });
  assert.equal(mix.l.length, 80 * SR);
  assert.equal(mix.startFrame, 0);
  const kept = renders[0].plan.clips.filter(renders[0].options.clipFilter);
  assert.deepEqual(kept.map((c) => c.trackIndex), [1]);
});

test('an empty or inverted selection is refused', async () => {
  const { session } = makeSession();
  const state = candidate();
  await assert.rejects(session.renderExcerpt(state, opts({ startBeat: 128, endBeat: 128 })), /endBeat/);
  await assert.rejects(session.renderExcerpt(state, opts({ startBeat: -1, endBeat: 160 })), /startBeat/);
  await assert.rejects(session.renderExcerpt(state, opts({ startBeat: 100, endBeat: 90 })), /endBeat/);
});
