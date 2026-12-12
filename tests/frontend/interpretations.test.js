// Phase 2 interpretations: two deliberate readings of one selected chorus.
//
// The tests use real ProjectState records so the scratch EditEngine runs the
// same setClipFades validation as the Studio. renderExcerpt is a stand-in: it
// proves which candidate state was rendered, and that the live project was
// never touched.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createProject, makeAsset, makeClip } from '../../src/twobecomeone/studio_static/js/arrangement/project-state.js';
import { interpretations } from '../../src/twobecomeone/studio_static/js/arrangement/interpretations.js';

const SR = 1000;
const FULL_MIX = [0, 1, 2, 3, 4, 5, 6, 7];
const REGION = { startBeat: 8, endBeat: 24, trackIndices: FULL_MIX };

function asset(id, name, role) {
  const record = makeAsset({
    id,
    name,
    durationSec: 40,
    bufferReference: `/api/stems/set/audio?name=${role}`,
  });
  record.source = { role };
  return record;
}

function project({
  vocalStart = 8,
  drumsStart = 8,
  drumsFadeIn = 0.015,
  drumsDuration = 8,
  withVocal = true,
  withDrums = true,
} = {}) {
  const state = createProject({ masterBpm: 120, sampleRate: SR });
  state.assets = {
    'vocal-asset': asset('vocal-asset', 'Chorus — Vocals', 'vocals'),
    'drum-asset': asset('drum-asset', 'Chorus — Drums', 'drums'),
  };
  const clips = [];
  if (withVocal) {
    clips.push(makeClip({
      id: 'vocal-clip',
      trackIndex: 0,
      assetId: 'vocal-asset',
      timelineStartBeat: vocalStart,
      durationBeats: 8,
      sourceOffsetSec: 0,
      stretchMode: 'manual',
      customStretchRatio: 1,
      fadeInBeats: 0.015,
      fadeOutBeats: 0.015,
    }));
  }
  if (withDrums) {
    clips.push(makeClip({
      id: 'drum-clip',
      trackIndex: 1,
      assetId: 'drum-asset',
      timelineStartBeat: drumsStart,
      durationBeats: drumsDuration,
      sourceOffsetSec: 0,
      stretchMode: 'manual',
      customStretchRatio: 1,
      fadeInBeats: drumsFadeIn,
      fadeOutBeats: 0.015,
    }));
  }
  state.clips = clips;
  return state;
}

function renderByFade(candidate, options) {
  const drums = candidate.clips.find((clip) => clip.id === 'drum-clip');
  const frames = Math.max(1, Math.round(((options.endBeat - options.startBeat) * 60 / 120) * SR));
  const level = 0.1 + (drums?.fadeInBeats ?? 0) / 100;
  return {
    l: new Float32Array(frames).fill(level),
    r: new Float32Array(frames).fill(level),
    sampleRate: SR,
  };
}

function fakeSession(state, render = renderByFade) {
  const calls = [];
  const session = {
    edit: { revision: 4, snapshot: () => structuredClone(state) },
    transitions: 2,
    pendingTransitions: 0,
    async renderExcerpt(candidate, options) {
      calls.push({ candidate, options });
      return render(candidate, options, calls.length);
    },
  };
  return { session, calls };
}

test('two versions share the mix and change only the starting drums fade', async () => {
  const state = project();
  const { session, calls } = fakeSession(state);

  const versions = await interpretations(session, REGION, () => true);

  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map((version) => version.style), ['spacious', 'driving']);
  const fades = versions.map((version) => version.commands[0]);
  assert.ok(fades.every((command) => command.name === 'setClipFades'));
  assert.deepEqual(fades.map((command) => command.args.clipId), ['drum-clip', 'drum-clip']);
  assert.equal(fades[0].args.fadeInBeats, 4, 'one bar of 4/4');
  assert.equal(fades[1].args.fadeInBeats, 0.25, 'a quarter beat');
  assert.ok(fades.every((command) => command.args.fadeOutBeats === 0.015), 'the fade-out is untouched');

  assert.match(versions[0].label, /spacious/i);
  assert.match(versions[0].label, /one bar/i);
  assert.match(versions[1].label, /driving/i);
  assert.match(versions[1].label, /quarter beat/i);

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].options, { startBeat: 8, endBeat: 24, maxRenderSeconds: 90 });
  assert.deepEqual(calls[1].options, { startBeat: 8, endBeat: 24, maxRenderSeconds: 90 });
  assert.equal(calls[0].candidate.clips.find((clip) => clip.id === 'drum-clip').fadeInBeats, 4);
  assert.equal(calls[1].candidate.clips.find((clip) => clip.id === 'drum-clip').fadeInBeats, 0.25);
  assert.equal(state.clips.find((clip) => clip.id === 'drum-clip').fadeInBeats, 0.015,
    'the live project is untouched');
  assert.ok(versions.every((version) => version.sampleRate === SR
    && version.l instanceof Float32Array && version.r instanceof Float32Array
    && version.l.length === version.r.length && version.l.length > 0));
});

test('both versions share one vocal and one time window', async () => {
  const state = project({ vocalStart: 6, drumsStart: 8 });
  const { session, calls } = fakeSession(state);
  await interpretations(session, REGION, () => true);

  assert.deepEqual(calls[0].options, calls[1].options);
  for (const call of calls) {
    assert.deepEqual(call.candidate.clips.find((clip) => clip.id === 'vocal-clip'),
      state.clips.find((clip) => clip.id === 'vocal-clip'));
  }
});

test('refuses a missing, lane-only or overlong selection', async () => {
  const { session, calls } = fakeSession(project());
  await assert.rejects(interpretations(session, null, () => true), /ruler/i);
  await assert.rejects(interpretations(session, { ...REGION, trackIndices: [2] }, () => true), /full-mix|full mix/i);
  await assert.rejects(interpretations(session, { ...REGION, endBeat: 70 }, () => true), /30 seconds/i);
  assert.equal(calls.length, 0, 'nothing was rendered');
});

test('refuses a selection without a common vocal or a drums clip at its first beat', async () => {
  const noVocal = fakeSession(project({ withVocal: false }));
  await assert.rejects(interpretations(noVocal.session, REGION, () => true), /vocal clip/i);
  assert.equal(noVocal.calls.length, 0);

  const lateVocal = fakeSession(project({ vocalStart: 24 }));
  await assert.rejects(interpretations(lateVocal.session, REGION, () => true), /vocal clip/i);
  assert.equal(lateVocal.calls.length, 0);

  const noDrums = fakeSession(project({ drumsStart: 9 }));
  await assert.rejects(interpretations(noDrums.session, REGION, () => true), /drums clip starting at its first beat/i);
  assert.equal(noDrums.calls.length, 0);
});

test('refuses an unchanged fade or a drums clip too short for the fade', async () => {
  const alreadySpacious = fakeSession(project({ drumsFadeIn: 4 }));
  await assert.rejects(interpretations(alreadySpacious.session, REGION, () => true), /spacious fade.*unchanged/i);
  assert.equal(alreadySpacious.calls.length, 0);

  const alreadyDriving = fakeSession(project({ drumsFadeIn: 0.25 }));
  await assert.rejects(interpretations(alreadyDriving.session, REGION, () => true), /driving fade.*unchanged/i);
  assert.equal(alreadyDriving.calls.length, 0);

  const short = fakeSession(project({ drumsDuration: 1 }));
  await assert.rejects(interpretations(short.session, REGION, () => true), /too short for a spacious fade/i);
  assert.equal(short.calls.length, 0);
});

test('refuses silence, identical renders and a stale selection', async () => {
  const silent = fakeSession(project(), () => ({
    l: new Float32Array(4),
    r: new Float32Array(4),
    sampleRate: SR,
  }));
  await assert.rejects(interpretations(silent.session, REGION, () => true), /silent/i);

  const identical = fakeSession(project(), () => ({
    l: new Float32Array(4).fill(0.2),
    r: new Float32Array(4).fill(0.2),
    sampleRate: SR,
  }));
  await assert.rejects(interpretations(identical.session, REGION, () => true), /identically/i);

  const state = project();
  let revision = 4;
  const stale = {
    edit: {
      get revision() { return revision; },
      snapshot: () => structuredClone(state),
    },
    transitions: 2,
    pendingTransitions: 0,
    async renderExcerpt(candidate, options) {
      const mix = renderByFade(candidate, options);
      revision += 1;
      return mix;
    },
  };
  await assert.rejects(interpretations(stale, REGION, () => true), /changed/i);
});

test('a valid callback that turns false after an await stops the offer', async () => {
  const state = project();
  let live = true;
  const session = {
    edit: { revision: 4, snapshot: () => structuredClone(state) },
    transitions: 2,
    pendingTransitions: 0,
    async renderExcerpt(candidate, options) {
      live = false;
      return renderByFade(candidate, options);
    },
  };
  await assert.rejects(interpretations(session, REGION, () => live), /changed/i);
});

test('a muted vocal or a role guessed from a label cannot qualify a comparison', async () => {
  const state = project();
  state.tracks[0].mute = true;
  await assert.rejects(interpretations(fakeSession(state).session, REGION, () => true), /vocal clip/);
  state.tracks[0].mute = false;
  state.assets['drum-asset'].source.role = 'sides';
  await assert.rejects(interpretations(fakeSession(state).session, REGION, () => true), /drums clip/);
});
