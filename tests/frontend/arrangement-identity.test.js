// tests/frontend/arrangement-identity.test.js — Phase 3A items 4 and 5.
// Every Arrangement clip names its recording and its live stem role; every
// lane header names the role in the material on that lane (glyph, capital
// letter and written role) while the bank stays a separate badge. Percussion
// is its own display role, never a relabelled drums.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';
import { roleChip, roleGlyph, roleToken } from '../../src/twobecomeone/studio_static/js/stem-roles.js';
import { publishStemCard } from '../../src/twobecomeone/studio_static/js/stem-sleeve.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const SR = 48000;
const decodeAudio = async () => {
  const length = 10 * SR;
  const ch = [new Float32Array(length).fill(0.1), new Float32Array(length).fill(0.1)];
  return { sampleRate: SR, numberOfChannels: 2, length, getChannelData: (c) => ch[c] };
};

let setCount = 0;
const nextSets = () => {
  setCount += 1;
  return { a: `ident-a-${setCount}`, b: `ident-b-${setCount}` };
};

function makeSession() {
  return new DawSession({
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }),
    decodeAudio,
    createContext: () => { throw new Error('no audio in this test'); },
    RealtimeEngine: class {},
    renderOffline: async () => { throw new Error('not used'); },
    StretchFactory: () => null,
    modules: {},
  });
}

function mount(session) {
  const container = document.getElementById('main');
  const api = mountArrangementPanel({
    container, session,
    listTracks: async () => ({ items: [] }),
    listStems: async () => ({ variants: [] }),
    producer: mountArrangementProducer,
  });
  return { api, container };
}

async function imported({ titleA = 'Midnight Circuit', titleB = 'Paper Lanterns' } = {}) {
  const sets = nextSets();
  const s = makeSession();
  const { api, container } = mount(s);
  await s.importGroup('A', {
    trackId: 't1', title: titleA, bpm: 96.8, section: { startSec: 0, seconds: 30 },
    stems: ['vocals', 'drums', 'bass', 'other'].map((role) => ({ role, stemSetId: sets.a, url: `/api/stems/${sets.a}/audio?name=${role}&start=0&duration=30` })),
  });
  await s.importGroup('B', {
    trackId: 't2', title: titleB, bpm: 84.3, section: { startSec: 0, seconds: 30 },
    stems: ['vocals', 'drums', 'bass', 'other'].map((role) => ({ role, stemSetId: sets.b, url: `/api/stems/${sets.b}/audio?name=${role}&start=0&duration=30` })),
  });
  api.render();
  return { api, container, s, sets };
}

const head = (container, i) => container.querySelector(`.daw__head[data-track="${i}"]`);
const headTitle = (container, i) => head(container, i).querySelector('.daw__head-title').textContent;

test('percussion is its own display role, glyph and written word', () => {
  assert.equal(roleToken('percussion').label, 'Percussion');
  assert.equal(roleToken('percussion').token, 'percussion');
  const glyph = roleGlyph('percussion');
  assert.match(glyph.getAttribute('class'), /role-glyph--hand-drum/);
  assert.match(roleChip('percussion').textContent, /Percussion/);
});

test('a default Track name becomes the role glyph, capital letter and written role', async () => {
  const s = makeSession();
  const { api, container } = mount(s);
  api.render();
  const row = head(container, 0);
  assert.equal(row.querySelector('.daw__head-bank').textContent, 'Bank A', 'bank is its own badge');
  assert.equal(row.querySelector('.daw__head-lane').textContent, 'Lane 1');
  assert.equal(row.querySelector('.daw__head-title').textContent, 'Empty lane');
  assert.equal(row.querySelector('.daw__head-role').dataset.roleToken, 'unknown');
  assert.ok(row.querySelector('.daw__head-role').classList.contains('is-neutral'));
  assert.equal(row.querySelector('.daw__head-role-letter'), null, 'a neutral lane invents no letter');
  assert.equal(container.querySelector('button[aria-label="Mute Lane 1"]') !== null, true);
  api.dispose();
});

test('one role on a lane is named; a musician custom name is kept beside it', async () => {
  const { api, container, s } = await imported();
  // Import names the lane "A Vocals"; that is the musician's/source label.
  assert.equal(headTitle(container, 0), 'A Vocals');
  assert.equal(head(container, 0).querySelector('.daw__head-role-letter').textContent, 'V');
  assert.equal(head(container, 0).querySelector('.daw__head-role').dataset.roleToken, 'vocals');
  assert.match(head(container, 0).querySelector('.role-glyph').getAttribute('class'), /role-glyph--diamond/);
  assert.match(head(container, 0).querySelector('.daw__head-name').getAttribute('aria-label'), /Lane 1, bank A, name A Vocals, role Vocals/);

  // Reset one lane to the repeated default; the written role replaces it.
  s.apply({ name: 'setTrackName', args: { trackIndex: 1, name: 'Track 2' } });
  api.render();
  assert.equal(headTitle(container, 1), 'Drums');
  assert.equal(head(container, 1).querySelector('.daw__head-role-letter').textContent, 'D');
  assert.equal(head(container, 1).querySelector('.daw__head-role').dataset.roleToken, 'drums');
  api.dispose();
});

test('clips on one lane name their own recordings and stems; a split keeps both', async () => {
  const { api, container, s } = await imported();
  const bVocals = s.state.clips.find((c) => c.trackIndex === 4);
  assert.equal(s.apply({ name: 'moveClip', args: { clipId: bVocals.id, newTrackIndex: 1, newStartBeat: 100 } }).ok, true);
  api.render();

  const labels = () => [...container.querySelectorAll('.daw__lane[data-track="1"] .daw__clip-label')].map((el) => el.textContent);
  assert.deepEqual(labels().sort(), ['Midnight Circuit · Drums', 'Paper Lanterns · Vocals']);

  const drums = s.state.clips.find((c) => c.trackIndex === 1 && s.state.assets[c.assetId].source.title === 'Midnight Circuit');
  assert.equal(s.apply({ name: 'splitClipAtBeat', args: { clipId: drums.id, splitBeat: 8 } }).ok, true);
  api.render();
  const split = [...container.querySelectorAll('.daw__lane[data-track="1"] .daw__clip-label')]
    .filter((el) => el.textContent.startsWith('Midnight Circuit'));
  assert.equal(split.length, 2, 'both pieces still name the recording and stem');
  assert.ok(split.every((el) => /Midnight Circuit · Drums/.test(el.textContent)));
  api.dispose();
});

test('a mixed lane is neutral, and a long title stays whole on the clip', async () => {
  const { api, container, s } = await imported();
  const bVocals = s.state.clips.find((c) => c.trackIndex === 4);
  s.apply({ name: 'moveClip', args: { clipId: bVocals.id, newTrackIndex: 1, newStartBeat: 100 } });
  s.apply({ name: 'setTrackName', args: { trackIndex: 1, name: 'Track 2' } });
  api.render();
  assert.equal(headTitle(container, 1), 'Mixed stems');
  assert.ok(head(container, 1).querySelector('.daw__head-role').classList.contains('is-neutral'));
  assert.equal(head(container, 1).querySelector('.daw__head-role-letter'), null);

  const long = 'The Very Long Recording Title That Keeps Going – Live at the Roundhouse, 1974';
  const drums = s.state.clips.find((c) => c.trackIndex === 1 && s.state.assets[c.assetId].source.title === 'Midnight Circuit');
  s.state.assets[drums.assetId].source.title = long;
  api.render();
  const el = container.querySelector(`.daw__clip[data-clip-id="${drums.id}"]`);
  assert.match(el.querySelector('.daw__clip-label').textContent, new RegExp(long.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(el.getAttribute('title'), /The Very Long Recording Title/, 'the full name is on hover');
  assert.match(el.getAttribute('aria-label'), /The Very Long Recording Title/, 'and on focus for a screen reader');
  assert.equal(el.dataset.fullLabel.includes(long), true, 'and on the shared hint line for touch');
  api.dispose();
});

test('a missing recording title never falls back to a filename; percussion is written', async () => {
  const s = makeSession();
  const { api, container } = mount(s);
  const placed = s.apply({
    name: 'loadStemToTrack',
    args: {
      trackIndex: 0, startBeat: 0, naturalSpeed: true,
      audioFile: {
        name: 'hands_take_01.wav', durationSec: 10,
        bufferReference: '/api/stems/ident-p/audio?name=percussion',
        source: { stemSetId: 'ident-p', role: 'percussion', method: 'imported' },
      },
    },
  });
  assert.equal(placed.ok, true);
  api.render();
  assert.equal(headTitle(container, 0), 'Percussion');
  assert.equal(head(container, 0).querySelector('.daw__head-role-letter').textContent, 'P');
  assert.equal(head(container, 0).querySelector('.daw__head-role').dataset.roleToken, 'percussion');
  assert.match(head(container, 0).querySelector('.role-glyph').getAttribute('class'), /role-glyph--hand-drum/);
  const label = container.querySelector('.daw__clip-label').textContent;
  assert.equal(label, 'Untitled source · Percussion');
  assert.equal(label.includes('hands_take_01.wav'), false, 'a filename is not an identity');
  api.dispose();
});

test('a live stem rename updates the clip label without editing the project', async () => {
  const { api, container, s, sets } = await imported();
  const before = JSON.stringify(s.state);
  publishStemCard({
    stem_set_id: sets.a,
    stems: [{ name: 'drums', display_name: 'Snare Bus', custom_name: true }],
  });
  const drums = s.state.clips.find((c) => c.trackIndex === 1);
  const el = container.querySelector(`.daw__clip[data-clip-id="${drums.id}"]`);
  assert.match(el.querySelector('.daw__clip-label').textContent, /Midnight Circuit · Snare Bus/);
  assert.equal(JSON.stringify(s.state), before, 'the rename is display only');
  api.dispose();
});
