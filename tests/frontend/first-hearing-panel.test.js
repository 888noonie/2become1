// OPERATION FIRST HEARING: the Producer renders and measures a take before it
// writes it. Node has no OfflineAudioContext, so `referenceRender` below
// stands in for renderOffline: it mixes the SAME compiled plan (clip slices,
// rate-1 sources, clip gain, linear fades, track volume, lane gain curves)
// sample by sample. It proves the Producer's wiring — what it renders, what it
// chooses, what it writes, when it stops — not the Signalsmith bounce. The
// real bounce is measured in tests/browser/first_hearing_journey.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { setupDom, teardownDom } from './helpers/dom.js';
import { FakeContext } from './helpers/fake-audio.js';
import { mountArrangementPanel } from '../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { gainLinearAtBeat } from '../../src/twobecomeone/studio_static/js/arrangement/automation.js';
import { DawSession } from '../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const MAJOR = [1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0];
const CLUSTER = [1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const SR = 48000;
const SECONDS = 30;

// One generated signal per stem role and song: drums are decaying noise hits
// on every beat, the rest are steady tones. All bars are 2.4 s (100 BPM).
const SIGNALS = new Map();
function signalFor(url) {
  if (SIGNALS.has(url)) return SIGNALS.get(url);
  const role = /name=(\w+)/.exec(url)?.[1] ?? 'other';
  const song = /settB/.test(url) ? 'B' : 'A';
  const out = new Float32Array(SECONDS * SR);
  let x = song === 'A' ? 11 : 23;
  const hz = { vocals: song === 'A' ? 330 : 247, bass: 55, other: 440 }[role] ?? 0;
  for (let i = 0; i < out.length; i += 1) {
    if (role === 'drums') {
      x = (x * 1103515245 + 12345) % 2147483648;
      out[i] = 0.35 * ((x / 2147483648) * 2 - 1) * Math.exp(-((i % (0.6 * SR)) / SR) * 10);
    } else out[i] = (role === 'vocals' ? 0.12 : 0.05) * Math.sin((2 * Math.PI * hz * i) / SR);
  }
  SIGNALS.set(url, out);
  return out;
}

/** Stand-in for renderOffline over the same plan (see the file header). */
async function referenceRender(plan, buffers, { clipFilter = null } = {}) {
  const n = plan.output.totalFrames;
  const l = new Float32Array(n);
  const spb = 60 / plan.masterBpm;
  for (const clip of plan.clips) {
    if (clipFilter && !clipFilter(clip)) continue;
    const track = plan.tracks[clip.trackIndex];
    if (!track.audible) continue;
    const src = buffers[clip.bufferReference].channels[0];
    const len = clip.timelineDurationFrames;
    for (let k = 0; k < len; k += 1) {
      const f = clip.timelineStartFrame + k;
      if (f >= n) break;
      let g = clip.clipGainLinear;
      if (clip.fadeInFrames && k < clip.fadeInFrames) g *= k / clip.fadeInFrames;
      if (clip.fadeOutFrames && k >= len - clip.fadeOutFrames) g *= (len - k) / clip.fadeOutFrames;
      const lane = gainLinearAtBeat(track, f / SR / spb);
      l[f] += (src[clip.sourceStartFrame + Math.floor(k * clip.rate)] ?? 0) * g * lane * plan.master.gainLinear;
    }
  }
  return { audioBuffer: { getChannelData: () => l }, wallMs: 0 };
}

function section(id, name, label, startBar, chroma, vocal) {
  const start = (startBar - 1) * 2.4;
  return {
    id, name, label, startBar, bars: 4, startSec: start, endSec: start + 4 * 2.4,
    basis: 'estimated', confidence: 0.8, evidence: ['synthetic chroma'], vocalPresence: vocal,
    meanChroma: chroma, swingRatio: 0.5, lyrics: null,
  };
}
const analysis = (trackId, title, sections) => ({
  trackId, title, bpm: 100, barSec: 2.4, firstBarSec: 0, stemSetId: `set${trackId}`, stemSampleRate: SR,
  key: 'C major', lyrics: { available: false, note: 'synthetic' }, sections,
});
const ANALYSIS = {
  A: analysis('tA', 'Song A', [section('a-verse', 'verse 1', 'verse', 1, CLUSTER, 0.1), section('a-chorus', 'chorus 1', 'chorus', 5, MAJOR, 0.9)]),
  B: analysis('tB', 'Song B', [section('b-match', 'chorus 1', 'chorus', 1, MAJOR, 0.8), section('b-decoy', 'verse 1', 'verse', 5, CLUSTER, 0.9)]),
};

function rankFit(body) {
  const run = spawnSync('.venv/bin/python', ['-c', `
import json, sys
from twobecomeone.chorus_fit import rank_fit
body = json.loads(sys.stdin.read())
json.dump(rank_fit(body["target"], body["candidates"]), sys.stdout)
`], { input: JSON.stringify(body), cwd: ROOT, env: { ...process.env, PYTHONPATH: `${ROOT}/src` }, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr || 'rank_fit failed');
  return JSON.parse(run.stdout);
}

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

async function mounted({ render = referenceRender } = {}) {
  const calls = [];
  const reply = (status, body, url) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new TextEncoder().encode(url).buffer });
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    if (url === '/api/producer/model') return reply(200, { provider: 'ollama', model: 'unavailable', local: true, available: false });
    if (url === '/api/chorus-fit') return reply(200, rankFit(body));
    if (url === '/api/tracks/tA/listening') return reply(200, ANALYSIS.A);
    if (url === '/api/tracks/tB/listening') return reply(200, ANALYSIS.B);
    if (url === '/api/producer/converse') return reply(503, { error: { code: 'PRODUCER_MODEL_UNAVAILABLE', message: 'model not running' } });
    return reply(200, {}, url);
  };
  const decodeAudio = async (bytes) => {
    const data = signalFor(new TextDecoder().decode(bytes));
    return { sampleRate: SR, numberOfChannels: 1, length: data.length, getChannelData: () => data };
  };
  const renders = [];
  const s = new DawSession({
    fetchImpl, decodeAudio, createContext: () => { throw new Error('no live audio in this test'); },
    RealtimeEngine: class {}, StretchFactory: () => null, modules: {},
    renderOffline: async (plan, buffers, options) => {
      renders.push({ revision: s.edit.revision, clips: plan.clips.length, frames: plan.output.totalFrames });
      return render(plan, buffers, options);
    },
  });
  // These signal fixtures exercise measurement and edits without a live audio
  // device. Transport races use the real session Play in the panel controls.
  s.play = async () => true;
  const container = document.getElementById('main');
  const api = mountArrangementPanel({
    container, session: s, listTracks: async () => ({ items: [] }), listStems: async () => ({ variants: [] }), producer: mountArrangementProducer,
  });
  for (const song of ['A', 'B']) {
    const doc = ANALYSIS[song];
    await s.importGroup(song, {
      trackId: doc.trackId, title: doc.title, bpm: doc.bpm, section: { startSec: 0, seconds: SECONDS },
      stems: ['vocals', 'drums', 'bass', 'other'].map((role) => ({ role, url: `/api/stems/set${doc.trackId}/audio?name=${role}&start=0&duration=30`, stemSetId: `set${doc.trackId}` })),
    });
  }
  api.render();
  const prod = container.querySelector('.daw__producer');
  const btn = (text) => [...prod.querySelectorAll('button')].find((b) => b.textContent === text);
  const input = () => prod.querySelector('.daw__talk-input');
  const tell = async (text) => {
    input().value = text;
    prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 120 && ((input().form.getAttribute('aria-busy') === 'true') || prod.querySelectorAll('.daw__talk-log li').length % 2); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    return [...prod.querySelectorAll('.daw__talk-log li')].at(-1)?.textContent ?? '';
  };
  return { s, calls, renders, prod, btn, tell, input };
}

const aDrums = (s) => s.state.clips.find((clip) => clip.trackIndex === 1 && !String(clip.id).startsWith('idea-'));
const bDrums = (s) => s.state.clips.find((clip) => clip.trackIndex === 5 && String(clip.id).startsWith('idea-'));
const checksum = (s) => Object.values(s.buffers).map((rec) => rec.channels.map((ch) => {
  let h = 0;
  for (let i = 0; i < ch.length; i += 97) h = (h * 31 + Math.round(ch[i] * 1e6)) | 0;
  return h;
}).join(',')).join(';');

test('the take is rendered and measured before it is written, and the crossfade is chosen for a measured dropout', async () => {
  const { s, renders, tell } = await mounted();
  const startRevision = s.edit.revision;
  const said = await tell('Take the decks');
  // Every render happened before the first Producer write.
  assert.ok(renders.length >= 6, `${renders.length} renders`);
  assert.ok(renders.every((r) => r.revision === startRevision), 'nothing was written while measuring');
  const a = s.lastAudition;
  assert.equal(a?.ok, true, JSON.stringify(a));
  assert.equal(a.plan, 'lock');
  const [planned, xf] = a.candidates;
  assert.ok(planned.measures.problems.includes('DRUM_DROPOUT'), JSON.stringify(planned.measures.findings));
  assert.ok(!xf.measures.problems.includes('DRUM_DROPOUT'), JSON.stringify(xf.measures.findings));
  assert.equal(a.chosen, 'with a drum crossfade');
  assert.match(said, /measured the signal/);
  assert.match(said, /not listening/);
  assert.match(said, /I used the take with a drum crossfade/);
  assert.doesNotMatch(said, /beautiful|emotional|sounds great/i);
  // What landed is the crossfade: A's drums run on under B's entrance and fade.
  const handoff = bDrums(s).timelineStartBeat;
  const out = aDrums(s);
  assert.ok(out.timelineStartBeat + out.durationBeats > handoff + 1, `A drums end ${out.timelineStartBeat + out.durationBeats}, handoff ${handoff}`);
  assert.ok(out.fadeOutBeats >= 4, `fade ${out.fadeOutBeats}`);
});

// JUNIOR REPAIR 002 / BLOCKER 3. Timing evidence must be tied to the take
// that generated it. The audition report must carry the Producer's existing
// authoritative lifecycle markers (conv.turn / conv.epoch) so a browser
// journey can verify freshness instead of mistaking an old report for the
// current take.
test('the audition report carries take lifecycle markers for freshness evidence (BLOCKER 3)', async () => {
  const { s, tell } = await mounted();
  await tell('Take the decks');
  const a = s.lastAudition;
  assert.equal(a?.ok, true, JSON.stringify(a));
  assert.equal(a.status, 'completed');
  assert.ok(Number.isInteger(a.turn) && a.turn > 0, `report.turn is a positive integer take identity, got ${a.turn}`);
  assert.ok(Number.isInteger(a.epoch) && a.epoch >= 0, `report.epoch is an integer generation, got ${a.epoch}`);
  assert.ok(a.candidates.every((c) => Number.isFinite(c.measures.renderMs) && c.measures.renderMs >= 0), 'every measured candidate reports a renderMs');
});

test('a measured take whose Play fails never completes its report', async () => {
  const { s, tell } = await mounted();
  s.play = async () => false;
  assert.match(await tell('Take the decks'), /It's on the lanes/);
  assert.equal(s.lastAudition.status, 'cancelled');
  assert.equal(s.lastAudition.ok, false);
  assert.ok(s.lastAudition.candidates.length > 0, 'measurement finished before Play failed');
});

test('the measurement does not touch the sources, and Hear mine returns the drums to their length', async () => {
  const { s, btn, tell } = await mounted();
  const before = aDrums(s).durationBeats;
  const fade = aDrums(s).fadeOutBeats;
  const sums = checksum(s);
  const original = Object.keys(s.buffers).length;
  await tell('Take the decks');
  assert.ok(Object.keys(s.buffers).length > original, 'the passages were loaded for the render');
  const now = checksum(s).split(';').slice(0, original).join(';');
  assert.equal(now, sums, 'the imported sources are unchanged by rendering');
  assert.notEqual(aDrums(s).durationBeats, before);
  btn('Hear mine').click();
  assert.equal(aDrums(s).durationBeats, before);
  assert.equal(aDrums(s).fadeOutBeats, fade);
});

test('a break the plan chooses is named and not repaired', async () => {
  const { s, tell } = await mounted();
  await tell('Take the decks');
  await tell('Try another arrangement');
  const said = await tell('Try another arrangement');
  assert.equal(s.lastAudition.plan, 'breakdown', said);
  assert.equal(s.lastAudition.candidates.length, 1, 'no crossfade is offered for a chosen break');
  const m = s.lastAudition.candidates[0].measures;
  assert.ok(!m.problems.includes('DRUM_DROPOUT'), JSON.stringify(m.findings));
  assert.ok(m.findings.some((f) => f.code === 'CHOSEN_DRUM_BREAK'), JSON.stringify(m.findings));
  assert.match(said, /the break this plan chose/);
});

test('Take over during the render writes nothing and returns the input at once', async () => {
  let release;
  let held = 0;
  const render = (plan, buffers, options) => {
    held += 1;
    if (held === 1) return new Promise((resolve) => { release = () => resolve(referenceRender(plan, buffers, options)); });
    return referenceRender(plan, buffers, options);
  };
  const { s, prod, btn, input } = await mounted({ render });
  const before = JSON.stringify(s.state.clips);
  input().value = 'Take the decks';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 150 && !release; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.ok(release, 'the render is in flight');
  btn('Take over').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((input().form.getAttribute('aria-busy') === 'true'), false, 'the input is back while the render is still running');
  release();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(JSON.stringify(s.state.clips), before, 'no stale take landed');
  assert.ok(!s.state.clips.some((clip) => String(clip.id).startsWith('idea-')));
});

test('a hand edit during the render sets the measurement aside and keeps the hand value', async () => {
  let release;
  let held = 0;
  const render = (plan, buffers, options) => {
    held += 1;
    if (held === 1) return new Promise((resolve) => { release = () => resolve(referenceRender(plan, buffers, options)); });
    return referenceRender(plan, buffers, options);
  };
  const { s, prod, input } = await mounted({ render });
  input().value = 'Take the decks';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 150 && !release; i += 1) await new Promise((r) => setTimeout(r, 20));
  const drums = aDrums(s);
  assert.ok(s.apply({ name: 'setClipGain', args: { clipId: drums.id, gainDb: -7 } }).ok);
  // 50 -> 40 beats: a length the take (trim to the handoff) would overwrite.
  assert.ok(s.apply({ name: 'trimClip', args: { clipId: drums.id, edge: 'end', deltaBeats: -10 } }).ok);
  assert.equal(aDrums(s).durationBeats, 40);
  const hand = { gain: aDrums(s).clipGainDb, length: aDrums(s).durationBeats };
  release();
  for (let i = 0; i < 120 && ((input().form.getAttribute('aria-busy') === 'true') || prod.querySelectorAll('.daw__talk-log li').length % 2); i += 1) await new Promise((r) => setTimeout(r, 50));
  const said = [...prod.querySelectorAll('.daw__talk-log li')].at(-1).textContent;
  assert.match(said, /lanes changed while I measured|have not placed/, said);
  assert.equal(aDrums(s).clipGainDb, hand.gain);
  assert.equal(aDrums(s).durationBeats, hand.length, 'the hand trim is not overwritten by the take');
});

test('a render that fails says so and still places the take unheard', async () => {
  const { s, tell } = await mounted({ render: async () => { throw new Error('no OfflineAudioContext'); } });
  const said = await tell('Take the decks');
  assert.match(said, /could not render the take to measure it \(no OfflineAudioContext\), so I did not audition the audio/);
  assert.ok(bDrums(s));
  assert.equal(s.lastAudition.ok, false);
});

/** Hold every render until released, in order. */
function heldRenders() {
  const queue = [];
  const render = (plan, buffers, options) => new Promise((resolve) => { queue.push(() => resolve(referenceRender(plan, buffers, options))); });
  return { render, queue, releaseAll: () => { while (queue.length) queue.shift()(); } };
}
const settleTurns = async (prod, input) => {
  for (let i = 0; i < 160 && ((input().form.getAttribute('aria-busy') === 'true') || prod.querySelectorAll('.daw__talk-log li').length % 2); i += 1) await new Promise((r) => setTimeout(r, 50));
};

test('a retired take does not clear the newer take\'s hand-edit protection (Codex round 1)', async () => {
  const held = heldRenders();
  const { s, prod, btn, input } = await mounted({ render: held.render });
  const submit = (text) => { input().value = text; prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); };
  submit('Take the decks');
  for (let i = 0; i < 150 && !held.queue.length; i += 1) await new Promise((r) => setTimeout(r, 20));
  const firstBatch = held.queue.splice(0);
  btn('Take over').click();
  await new Promise((r) => setTimeout(r, 20));
  submit('Take the decks');
  for (let i = 0; i < 150 && !held.queue.length; i += 1) await new Promise((r) => setTimeout(r, 20));
  const drums = aDrums(s);
  assert.ok(s.apply({ name: 'trimClip', args: { clipId: drums.id, edge: 'end', deltaBeats: -10 } }).ok);
  assert.equal(aDrums(s).durationBeats, 40);
  for (const go of firstBatch) go();
  await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < 100; i += 1) { held.releaseAll(); await new Promise((r) => setTimeout(r, 20)); }
  await settleTurns(prod, input);
  assert.equal(aDrums(s).durationBeats, 40, 'the hand trim survives the second take');
});

test('Keep pressed during a measurement sets that measurement aside (Codex round 1)', async () => {
  const held = heldRenders();
  const { s, prod, btn, input, tell } = await mounted();
  await tell('Take the decks');
  s.deps.renderOffline = (plan, buffers, options) => held.render(plan, buffers, options);
  input().value = 'Try another arrangement';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 150 && !held.queue.length; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.ok(held.queue.length, 'the next take is rendering');
  btn('Keep it').click();
  for (let i = 0; i < 100; i += 1) { held.releaseAll(); await new Promise((r) => setTimeout(r, 20)); }
  await settleTurns(prod, input);
  const said = [...prod.querySelectorAll('.daw__talk-log li')].at(-1).textContent;
  assert.match(said, /changed while I measured|have not placed/, said);
  assert.notEqual(s.lastAudition?.ok, true, 'no measurement is reported for a write it did not measure');
});

test('You play during a held load returns the input and aborts the fetch (Codex round 1)', async () => {
  const { s, prod, btn, input } = await mounted();
  let signal = null;
  s.loadSource = (url, opts) => { signal = opts?.signal ?? null; return new Promise(() => {}); };
  input().value = 'Take the decks';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  for (let i = 0; i < 150 && !signal; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.ok(signal, 'a passage load is in flight');
  btn('You play').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((input().form.getAttribute('aria-busy') === 'true'), false);
  assert.equal(signal.aborted, true);
});

test('a drum bed the musician kept or lengthened is not trimmed by the next take (Codex round 2)', async () => {
  const kept = await mounted();
  await kept.tell('Take the decks');
  kept.btn('Keep it').click();
  const before = structuredClone(aDrums(kept.s));
  await kept.tell('Try another arrangement');
  await kept.tell('Try another arrangement');
  assert.deepEqual(aDrums(kept.s), before, 'Keep holds through the breakdown');
  teardownDom(dom);
  dom = setupDom();
  const hand = await mounted();
  await hand.tell('Take the decks');
  assert.ok(hand.s.apply({ name: 'trimClip', args: { clipId: aDrums(hand.s).id, edge: 'end', deltaBeats: 5 } }).ok);
  const mine = structuredClone(aDrums(hand.s));
  const said = await hand.tell('Take the decks');
  assert.deepEqual(aDrums(hand.s), mine, said);
});

const gate = () => {
  let release;
  let signal;
  const entered = new Promise((r) => { signal = r; });
  const held = new Promise((r) => { release = r; });
  return { release, entered, hold: async (value) => { signal(value); await held; } };
};
const waitUntil = async (ready) => {
  for (let i = 0; i < 400 && !ready(); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ready(), 'expected checkpoint reached');
};

test('Open during a measurement places and plays nothing from the old arrangement (Codex round 2)', async () => {
  const rendering = gate();
  const opening = gate();
  let captured = false;
  const { s, prod, input } = await mounted({ render: async (plan, buffers, opts) => {
    const result = await referenceRender(plan, buffers, opts);
    if (!opts.clipFilter && !captured) { captured = true; await rendering.hold(plan); }
    return result;
  } });
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  input().value = 'Take the decks';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await rendering.entered;
  const snapshot = s.edit.snapshot();
  const asset = Object.values(snapshot.assets).at(-1);
  const openOnly = asset.bufferReference.replace('settB', 'setopened');
  asset.bufferReference = openOnly;
  const original = s.deps.fetchImpl;
  s.deps.fetchImpl = async (url, opts) => {
    if (url === '/api/arrangements/slow-open') return { ok: true, json: async () => ({ id: 'slow-open', name: 'Opening', project: snapshot }) };
    if (url === openOnly) await opening.hold(url);
    return original(url, opts);
  };
  const task = s.open('slow-open');
  await opening.entered;
  rendering.release();
  try {
    await waitUntil(() => !(input().form.getAttribute('aria-busy') === 'true'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(plays, 0, 'the old take was not played while Open was pending');
  } finally {
    opening.release();
    await task;
  }
});

test('a failed bounce waits for the others before the unmeasured fallback writes (Codex round 2)', async () => {
  const rendering = gate();
  const { s, prod, input } = await mounted({ render: async (plan, buffers, opts) => {
    if (!opts.clipFilter) throw new Error('mix render refused');
    await rendering.hold(plan);
    return referenceRender(plan, buffers, opts);
  } });
  const before = s.edit.revision;
  input().value = 'Take the decks';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await rendering.entered;
  try {
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(s.edit.revision, before, 'nothing written while bounces still run');
  } finally {
    rendering.release();
    await waitUntil(() => !(input().form.getAttribute('aria-busy') === 'true'));
  }
});

test('New during a held passage decode leaves nothing in the cache (Codex round 2)', async () => {
  const { s, prod, input } = await mounted();
  const decoding = gate();
  const original = s.deps.decodeAudio;
  s.deps.decodeAudio = async (bytes) => { await decoding.hold(bytes); return original(bytes); };
  input().value = 'Take the decks';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  const url = new TextDecoder().decode(await decoding.entered);
  assert.ok(!s.buffers[url]);
  await s.newProject();
  const bytes = s.decodedBytes;
  decoding.release();
  await waitUntil(() => !(input().form.getAttribute('aria-busy') === 'true'));
  assert.equal(s.state.clips.length, 0);
  assert.equal(s.decodedBytes, bytes, `the retired decode cached ${url}`);
});

// Codex round 3 (773d089) -----------------------------------------------------

test('a ranked-match follow-up while holding the decks writes, replies and plays (Codex round 3)', async () => {
  const { s, tell } = await mounted();
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  assert.match(await tell('Take the decks'), /It's playing/);
  const revision = s.edit.revision;
  const said = await tell('Try the next best match instead');
  assert.ok(s.edit.revision > revision, said);
  assert.equal(plays, 2, said);
  assert.doesNotMatch(said, /is not defined/);
});

test('a take asked for while Open is pending never writes or plays the old project (Codex round 3)', async () => {
  const { s, tell } = await mounted();
  const opening = gate();
  const old = s.edit;
  const revision = old.revision;
  const snapshot = old.snapshot();
  const original = s.deps.fetchImpl;
  s.deps.fetchImpl = async (url, opts) => {
    if (url === '/api/arrangements/slow-open') {
      await opening.hold(url);
      return { ok: true, json: async () => ({ id: 'slow-open', name: 'Opening', project: snapshot }) };
    }
    return original(url, opts);
  };
  let plays = 0;
  s.play = async () => { plays += 1; return true; };
  const task = s.open('slow-open');
  await opening.entered;
  try {
    const said = await tell('Take the decks');
    assert.equal(s.edit, old);
    assert.deepEqual({ plays, revision: old.revision }, { plays: 0, revision }, said);
  } finally {
    opening.release();
    await task;
  }
});

test('a bed lengthened after the Producer trimmed it stays the musician\'s for two more takes (Codex round 3)', async () => {
  const { s, tell } = await mounted();
  await tell('Take the decks');
  assert.ok(s.apply({ name: 'trimClip', args: { clipId: aDrums(s).id, edge: 'end', deltaBeats: 5 } }).ok);
  const mine = structuredClone(aDrums(s));
  await tell('Take the decks');
  assert.deepEqual(aDrums(s), mine, 'the first later take keeps it');
  const said = await tell('Take the decks');
  assert.deepEqual(aDrums(s), mine, said);
  assert.match(said, /stays as you set it/);
});

test('New aborts a pending Producer passage fetch (Codex round 3)', async () => {
  const { s, prod, input } = await mounted();
  const fetching = gate();
  const original = s.deps.fetchImpl;
  s.deps.fetchImpl = async (url, opts) => {
    if (url.startsWith('/api/stems/') && opts?.signal) await fetching.hold(opts.signal);
    return original(url, opts);
  };
  input().value = 'Take the decks';
  prod.querySelector('.daw__talk').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  const signal = await fetching.entered;
  try {
    await s.newProject();
    assert.ok(signal.aborted, 'the retired passage request was aborted');
  } finally {
    fetching.release();
    await waitUntil(() => !(input().form.getAttribute('aria-busy') === 'true'));
  }
});

// OPERATION FIRST ENCORE: Compare by ear, wired into the measured take.
test('both measured takes are offered by ear; listening writes nothing and stays apart from the measurement', async () => {
  const { s, prod, tell } = await mounted();
  const ctxs = [];
  s.deps.createContext = () => { const c = new FakeContext(); ctxs.push(c); return c; };
  const strip = prod.querySelector('.daw__compare');
  assert.equal(strip.hidden, true, 'nothing to compare before a take');
  const said = await tell('Take the decks');
  assert.match(said, /Compare by ear/);
  assert.equal(strip.hidden, false);
  const labels = [...strip.querySelectorAll('.daw__compare-take')].map((b) => b.textContent);
  assert.deepEqual(labels, ['A: as planned', 'B: with a drum crossfade (the one I wrote)']);
  const audition = structuredClone({ ...s.lastAudition });
  const revision = s.edit.revision;
  const clips = JSON.stringify(s.state.clips);
  let stops = 0;
  const realStop = s.stop.bind(s);
  s.isPlaying = () => true;
  s.stop = () => { stops += 1; s.isPlaying = () => false; return realStop(); };
  [...strip.querySelectorAll('button')].find((b) => b.textContent === 'Play the handoff').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(stops, 1, 'the transport stopped before the comparison sounded');
  const ctx = ctxs[0];
  assert.equal(ctx.sources.length, 2);
  // The excerpts are the two candidates' own renders, and they differ.
  const [a, b] = ctx.sources.map((src) => src.buffer.data[0]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff = Math.max(diff, Math.abs(a[i] - b[i]));
  assert.ok(diff > 1e-3, `the two takes differ (${diff})`);
  strip.querySelectorAll('.daw__compare-take')[0].click();
  [...strip.querySelectorAll('button')].find((x) => /I prefer A/.test(x.textContent)).click();
  assert.equal(s.edit.revision, revision, 'listening wrote nothing');
  assert.equal(JSON.stringify(s.state.clips), clips);
  assert.equal(s.lastListening.preferred, 'as planned');
  assert.equal(s.lastListening.kind, 'listening');
  assert.equal(s.lastListening.requestId, s.lastAudition.requestId);
  assert.deepEqual(structuredClone({ ...s.lastAudition }), audition, 'the measurement report is unchanged by the ear');
  // Pressing the transport's Play silences the comparison.
  s.isPlaying = () => true;
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(ctx.closed, true, 'the transport and the comparison never sound together');
  s.isPlaying = () => false;
  // The next take retires this comparison.
  const again = await tell('Try another arrangement');
  assert.notEqual(s.lastAudition.requestId, audition.requestId, again);
  const offered = prod.querySelector('.daw__compare').hidden ? null : prod.querySelector('.daw__compare-take.is-on');
  // Whatever the next take offers, the old verdict is gone with the old takes.
  assert.equal(prod.querySelector('.daw__compare-result').textContent, '');
  if (s.lastAudition.candidates?.length !== 2) assert.equal(offered, null, 'a one-candidate take shows no stale comparison');
});

test('a take with one candidate offers no comparison, and the last one is not left behind', async () => {
  const { s, prod, tell } = await mounted();
  await tell('Take the decks');
  assert.equal(prod.querySelector('.daw__compare').hidden, false);
  await tell('Try another arrangement');
  const said = await tell('Try another arrangement');
  assert.equal(s.lastAudition.plan, 'breakdown', said);
  assert.equal(s.lastAudition.candidates.length, 1, 'a chosen break builds no alternative');
  assert.equal(prod.querySelector('.daw__compare').hidden, true);
  assert.doesNotMatch(said, /Compare by ear/);
});

test('New retires the comparison: its takes belong to the last arrangement', async () => {
  const { s, prod, tell } = await mounted();
  const ctxs = [];
  s.deps.createContext = () => { const c = new FakeContext(); ctxs.push(c); return c; };
  await tell('Take the decks');
  const strip = prod.querySelector('.daw__compare');
  assert.equal(strip.hidden, false);
  [...strip.querySelectorAll('button')].find((b) => b.textContent === 'Play the handoff').click();
  await new Promise((r) => setTimeout(r, 0));
  await s.newProject();
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(strip.hidden, true);
  assert.equal(ctxs[0].closed, true, 'the comparison stopped sounding');
});

// Golden Ear review (Codex, 2026-12-11) on 74f353d.
const heldContexts = () => {
  const ctxs = [];
  const releases = [];
  class Slow extends FakeContext {
    constructor() { super(); this.state = 'suspended'; }
    resume() { return new Promise((r) => { releases.push(() => { this.state = 'running'; r(); }); }); }
  }
  return { ctxs, release: () => releases.splice(0).forEach((f) => f()), make: () => { const c = new Slow(); ctxs.push(c); return c; } };
};
const playHandoff = (prod) => [...prod.querySelectorAll('.daw__compare button')].find((b) => b.textContent === 'Play the handoff').click();

test('#1 another instrument starting retires a comparison still waiting on the audio device', async () => {
  for (const owner of ['desk', 'preview', 'arrangement']) {
    const { s, prod, tell } = await mounted();
    const held = heldContexts();
    s.deps.createContext = held.make;
    await tell('Take the decks');
    assert.equal(prod.querySelector('.daw__compare').hidden, false);
    playHandoff(prod);
    await new Promise((r) => setTimeout(r, 0));
    window.dispatchEvent(new window.CustomEvent('twobecomeone:exclusive-play', { detail: { owner } }));
    held.release();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(held.ctxs[0].sources.length, 0, `${owner} started: the comparison scheduled nothing`);
    assert.equal(held.ctxs[0].closed, true);
    document.getElementById('main').replaceChildren();
  }
});

test('#1 the comparison announces itself, so the desk and previews stop when it starts', async () => {
  const { s, prod, tell } = await mounted();
  s.deps.createContext = () => new FakeContext();
  await tell('Take the decks');
  const owners = [];
  const seen = (ev) => owners.push(ev.detail?.owner);
  window.addEventListener('twobecomeone:exclusive-play', seen);
  try {
    playHandoff(prod);
    await new Promise((r) => setTimeout(r, 0));
  } finally { window.removeEventListener('twobecomeone:exclusive-play', seen); }
  assert.deepEqual(owners, ['compare']);
});

const holdOpen = (s) => {
  let release;
  const held = new Promise((r) => { release = r; });
  const snapshot = s.edit.snapshot();
  const original = s.deps.fetchImpl;
  s.deps.fetchImpl = async (url, opts) => {
    if (url === '/api/arrangements/held') { await held; return { ok: true, json: async () => ({ id: 'held', name: 'Held', project: snapshot }) }; }
    return original(url, opts);
  };
  return { task: s.open('held'), release };
};

test('#1 the comparison cannot start while another arrangement is opening', async () => {
  const { s, prod, tell } = await mounted();
  const ctxs = [];
  s.deps.createContext = () => { const c = new FakeContext(); ctxs.push(c); return c; };
  await tell('Take the decks');
  const strip = prod.querySelector('.daw__compare');
  const button = [...strip.querySelectorAll('button')].find((b) => b.textContent === 'Play the handoff');
  const { task, release } = holdOpen(s);
  try {
    button.click();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctxs.reduce((n, c) => n + c.sources.length, 0), 0, 'nothing from the outgoing arrangement sounds');
  } finally { release(); await task; }
});

test('#2 a Play refused while an arrangement is opening silences nothing else', async () => {
  const { s } = await mounted();
  const { task, release } = holdOpen(s);
  const owners = [];
  const seen = (ev) => owners.push(ev.detail?.owner);
  window.addEventListener('twobecomeone:exclusive-play', seen);
  try {
    document.querySelector('.daw__play').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(owners, [], 'no exclusive-play event for a Play that cannot start');
  } finally { window.removeEventListener('twobecomeone:exclusive-play', seen); release(); await task; }
});

test('#5 the Producer\'s Play reaches the session with its own transport reservation', async () => {
  const { s, tell } = await mounted();
  const calls = [];
  s.play = async (guard = {}) => { calls.push(guard); return true; };
  await tell('play');
  assert.ok(calls.length >= 1, 'the Producer asked the session to play');
  assert.equal(typeof calls.at(-1).transport, 'number', 'the reserved transport id is forwarded');
});

test('a creative offer expires on Take over or a hand edit before Hear it', async t => {
  const { s, tell, btn } = await mounted();
  for (const clip of [...s.state.clips]) {
    if (clip.trackIndex >= 4) s.apply({ name: 'deleteClip', args: { clipId: clip.id } });
  }
  s.setLoop(0, 8);
  const { fetch, Blob } = globalThis;
  t.after(() => Object.assign(globalThis, { fetch, Blob }));
  globalThis.Blob = (await import('node:buffer')).Blob;
  globalThis.fetch = async () => new Response('null /*DATA*/');
  const request = 'Give me a spacious version and a driving version of this chorus';
  for (const cancel of ['takeover', 'edit']) {
    const revision = s.edit.revision;
    const originalFade = aDrums(s).fadeInBeats;
    assert.match(await tell(request), /Eclipse is ready/);
    assert.match(await tell('Offer driving'), /Hear it/);
    assert.equal(s.edit.revision, revision);
    const hear = btn('Hear it');
    assert.ok(hear);
    if (cancel === 'takeover') await tell('I’ll take over');
    else s.apply({ name: 'setClipGain', args: { clipId: s.state.clips[0].id, gainDb: -2 } });
    const after = s.edit.revision;
    hear.click();
    assert.equal(s.edit.revision, after);
    assert.equal(aDrums(s).fadeInBeats, originalFade);
    assert.match(await tell('Offer spacious'), /fresh/);
  }
});
