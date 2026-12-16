// tests/frontend/add-to-library.test.js — Add to Library.
// A saved arrangement is rendered through the export bounce five times (the
// mix, and one render per stem role keeping only that role's clips), the five
// WAVs are staged, and the server is asked to store them as a Library song.

import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { DawSession, libraryRoleOf } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const SR = 48000;
const ROLES = ['vocals', 'drums', 'bass', 'other'];
const decodeAudio = async () => {
  const length = 4 * SR;
  const ch = [new Float32Array(length).fill(0.1), new Float32Array(length).fill(0.1)];
  return { sampleRate: SR, numberOfChannels: 2, length, getChannelData: (c) => ch[c] };
};

function harness({ libraryStatus = 201, failStageAt = 0, existing = false } = {}) {
  const calls = [];
  const renders = [];
  let staged = 0;
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body });
    if (url.startsWith('/api/arrangements/') && url.endsWith('/library')) {
      return libraryStatus < 400
        ? json(libraryStatus, { track: { id: 'track-new' }, existing })
        : json(libraryStatus, { error: { message: 'the four stems have different sample rates' } });
    }
    if (url.startsWith('/api/arrangements/')) return json(200, {});
    if (url === '/api/stems/stage') {
      staged += 1;
      if (failStageAt && staged === failStageAt) return json(507, { error: { message: 'disk full' } });
      return json(201, { staging_key: `key-${staged}.wav` });
    }
    if (url === '/api/stems/stage/discard') return json(200, { removed: 0 });
    return json(200, {});
  };
  const renderOffline = async (plan, buffers, opts) => {
    const kept = plan.clips.filter((c) => !opts.clipFilter || opts.clipFilter(c)).map((c) => c.clipId);
    renders.push({ filtered: !!opts.clipFilter, kept });
    const n = plan.output.totalFrames;
    const ch = [new Float32Array(n), new Float32Array(n)];
    return { audioBuffer: { getChannelData: (i) => ch[i] }, limiterStats: [] };
  };
  const session = new DawSession({
    fetchImpl, decodeAudio, renderOffline,
    createContext: () => { throw new Error('no audio in this test'); },
    RealtimeEngine: class {}, StretchFactory: () => null, modules: {},
  });
  return { session, calls, renders };
}

async function withSong(h) {
  await h.session.importGroup('A', {
    trackId: 't1', title: 'Hold this feeling', bpm: 120, section: { startSec: 0, seconds: 4 },
    stems: ROLES.map((role) => ({ role, stemSetId: 'set-a', url: `/api/stems/set-a/audio?name=${role}&start=0&duration=4` })),
  });
  h.session.projectName = 'Homeward · Yellow Brick Road';
}

test('a clip goes to the stem role it was cut from', () => {
  assert.equal(libraryRoleOf({ source: { role: 'bass' } }), 'bass');
  assert.equal(libraryRoleOf({ source: { role: 'percussion' } }), 'drums');
  assert.equal(libraryRoleOf({ bufferReference: '/api/stems/s/audio?name=vocals&start=0&duration=60' }), 'vocals');
  assert.equal(libraryRoleOf({ source: { role: 'center' } }), 'other');
  assert.equal(libraryRoleOf({}), 'other');
});

test('Add to Library saves, renders the mix and four role renders, stages five WAVs and adds them', async () => {
  const h = harness();
  await withSong(h);
  h.calls.length = 0; // the song's own stem decodes are not part of this
  const out = await h.session.addToLibrary();
  assert.deepEqual(out, { trackId: 'track-new', existing: false, name: 'Homeward · Yellow Brick Road' });

  assert.equal(h.renders.length, 5);
  assert.equal(h.renders[0].filtered, false, 'the first render is the full mix');
  const clips = h.session.state.clips;
  ROLES.forEach((role, i) => {
    const want = clips.filter((c) => h.session.state.assets[c.assetId].source.role === role).map((c) => c.id);
    assert.deepEqual(h.renders[i + 1].kept, want, `${role} render keeps only ${role} clips`);
  });

  const order = h.calls.map((c) => `${c.method} ${c.url}`);
  assert.match(order[0], /^PUT \/api\/arrangements\//, 'saved first');
  assert.equal(order.filter((o) => o === 'POST /api/stems/stage').length, 5);
  const add = h.calls.find((c) => c.url.endsWith('/library'));
  const body = JSON.parse(add.body);
  assert.equal(body.mix_staging_key, 'key-1.wav');
  assert.deepEqual(body.stems.map((s) => [s.role, s.staging_key]), ROLES.map((r, i) => [r, `key-${i + 2}.wav`]));
  assert.ok(!('name' in body), 'the name comes from the saved arrangement on the server');
  assert.ok(!h.calls.some((c) => c.url === '/api/stems/stage/discard'));
});

test('a failed staging discards what was already staged; a server refusal leaves cleanup to the server', async () => {
  const h = harness({ failStageAt: 3 });
  await withSong(h);
  await assert.rejects(h.session.addToLibrary(), /disk full/);
  const discard = h.calls.find((c) => c.url === '/api/stems/stage/discard');
  assert.deepEqual(JSON.parse(discard.body).staging_keys, ['key-1.wav', 'key-2.wav']);
  assert.ok(!h.calls.some((c) => c.url.endsWith('/library')));

  const r = harness({ libraryStatus: 400 });
  await withSong(r);
  await assert.rejects(r.session.addToLibrary(), /different sample rates/);
  assert.ok(!r.calls.some((c) => c.url === '/api/stems/stage/discard'));
});

test('the panel button is off on an empty arrangement, adds the song and refreshes Bring in', async () => {
  const h = harness();
  let listed = 0;
  const container = document.getElementById('main');
  const api = mountArrangementPanel({
    container, session: h.session,
    listTracks: async () => { listed += 1; return { items: listed > 0 ? [{ id: 'track-new', name: 'Homeward · Yellow Brick Road' }] : [] }; },
    listStems: async () => ({ variants: [] }),
  });
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Add to Library');
  assert.ok(btn, 'the button is beside Export WAV');
  assert.equal(btn.disabled, true, 'nothing to add yet');
  await withSong(h);
  api.render();
  assert.equal(btn.disabled, false);
  const before = listed;
  btn.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(listed > before, 'Bring in stems re-reads the Library');
  const opts = [...container.querySelectorAll('select[aria-label="Track for A"] option')].map((o) => o.textContent);
  assert.ok(opts.includes('Homeward · Yellow Brick Road'));
  assert.equal(btn.textContent, 'Add to Library');
  api.dispose?.();
});
