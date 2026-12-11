// Golden Ear integration review (Hermes, 2026-12-11): Play must not start
// while an Open or New is pending, nor complete after one began.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';

const SR = 48000;
const SHARED = new Float32Array(30 * SR).map((_, i) => 0.3 * Math.sin(i / 20));
const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(8) });
const stems = ['vocals', 'drums', 'bass', 'other'].map((role) => ({
  role, url: `/api/stems/setA/audio?name=${role}&start=30&duration=30`, stemSetId: 'setA', trackId: 'tA',
}));

class Engine {
  static all = [];
  static hold = false;
  constructor() {
    this.phase = 'starting'; this.played = false; this.loop = null;
    this._prep = Engine.hold ? new Promise((r) => { this.releasePrep = r; }) : Promise.resolve();
    Engine.all.push(this);
  }
  state() { return { phase: this.phase, loop: this.loop }; }
  async prepare() { await this._prep; this.phase = 'stopped'; }
  replacePlan() { return { refused: false }; }
  setLoop(loop) { this.loop = loop; }
  play() { this.played = true; this.phase = 'playing'; }
  stop() { this.phase = 'stopped'; }
  outputDelaySec() { return 0; }
  playheadAt() { return 0; }
  dispose() { this.phase = 'stopped'; }
}
const fakeContext = () => ({
  state: 'running', currentTime: 0, destination: {},
  createGain: () => ({ gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} }),
  resume: async () => {}, close: async () => {},
});

async function session(heldUrl) {
  Engine.all = []; Engine.hold = false;
  let release;
  const held = new Promise((r) => { release = r; });
  let entered;
  const reached = new Promise((r) => { entered = r; });
  let snapshot = null;
  const s = new DawSession({
    fetchImpl: async (url) => {
      if (url === heldUrl) { entered(); await held; return reply(200, { id: 'slow', name: 'Slow', project: snapshot }); }
      return reply(200, {});
    },
    decodeAudio: async () => ({ sampleRate: SR, numberOfChannels: 2, length: SHARED.length, getChannelData: () => SHARED }),
    createContext: fakeContext, RealtimeEngine: Engine,
    renderOffline: async () => { throw new Error('not used'); }, StretchFactory: () => null, modules: {},
  });
  await s.importGroup('A', { trackId: 'tA', title: 'Song A', bpm: 120, section: { startSec: 0, seconds: 30 }, stems });
  snapshot = s.edit.snapshot();
  return { s, release, reached };
}

test('Play pressed while an Open is pending starts nothing', async () => {
  const { s, release, reached } = await session('/api/arrangements/slow');
  const opening = s.open('slow');
  await reached;
  const played = await s.play();
  assert.equal(played, false, 'Play is refused while another arrangement is opening');
  assert.ok(Engine.all.every((e) => !e.played), 'no engine started the old arrangement');
  release();
  await opening;
  assert.equal(s.isPlaying(), false);
  assert.equal(await s.play(), true, 'once the Open has finished, Play works again');
});

test('a Play still preparing when an Open begins does not start', async () => {
  const { s, release } = await session('/api/arrangements/slow');
  Engine.hold = true;
  const played = s.play();
  for (let i = 0; i < 80 && !Engine.all.length; i += 1) await wait();
  assert.ok(Engine.all.length, 'the engine is preparing');
  const opening = s.open('slow');
  Engine.all[0].releasePrep();
  release();
  assert.equal(await played, false, 'the arrangement changed while Play was waiting');
  assert.ok(Engine.all.every((e) => !e.played));
  await opening;
});

test('Play pressed while New is pending starts nothing', async () => {
  const { s } = await session(null);
  Engine.hold = false;
  const making = s.newProject();
  const played = await s.play();
  await making;
  assert.equal(played, false);
  assert.ok(Engine.all.every((e) => !e.played));
});

// Codex review of 74f353d.
test('#3 work claimed while an Open is pending owns nothing in the outgoing arrangement', async () => {
  const { s, release, reached } = await session('/api/arrangements/slow');
  const opening = s.open('slow');
  await reached;
  const token = s.claim(['A']);
  assert.equal(s.current(token), false, 'the outgoing project accepts no new work');
  assert.equal(s.owns(token), false);
  const stage = new Map([['/api/stems/setA/audio?name=vocals&start=0&duration=30', { bytes: 8, channels: [], sampleRate: SR, length: 0 }]]);
  assert.equal(s.commitStaged(stage, token), false, 'a staged passage is not published');
  release();
  await opening;
  assert.equal(s.owns(s.claim(['A'])), true, 'a claim after the Open owns the opened project');
});

test('#4 a superseded Open does not keep Play refused on the project that replaced it', async () => {
  const { s, release } = await session('/api/arrangements/slow');
  const snapshot = s.edit.snapshot();
  const fetchSlow = s.deps.fetchImpl;
  s.deps.fetchImpl = async (url, o) => (url === '/api/arrangements/fast'
    ? reply(200, { id: 'fast', name: 'Fast', project: snapshot }) : fetchSlow(url, o));
  const first = s.open('slow');
  await s.open('fast');
  assert.equal(s.projectId, 'fast');
  assert.equal(await s.play(), true, 'B is open and playable while A still waits');
  release();
  assert.equal(await first, null, 'the superseded Open installs nothing');
  assert.equal(s.projectId, 'fast');
});

test('#6 a Save As whose name lookup outlived a New writes nothing', async () => {
  const { s } = await session(null);
  let release;
  const held = new Promise((r) => { release = r; });
  const puts = [];
  const base = s.deps.fetchImpl;
  s.deps.fetchImpl = async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'PUT') { puts.push(url); return reply(200, {}); }
    if (url === '/api/arrangements') { await held; return reply(200, { items: [] }); }
    return base(url, init);
  };
  const saving = s.save('Copy of Recent', { newId: true });
  await wait();
  await s.newProject();
  release();
  await assert.rejects(saving, /no longer open/);
  assert.deepEqual(puts, [], 'nothing was written under the old name');
});
