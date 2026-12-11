// tests/frontend/helpers/abracadabra.js — the shared harness for the Abracadabra-0
// browser tests. The REAL arrangement panel and Producer card over jsdom, a
// scripted /api/producer/agent, a Library of three recordings whose stems are
// generated signals, and a fake offline renderer that mixes the SAME compiled
// plan sample by sample (as first-hearing-panel.test.js does). It proves the
// Producer's wiring, not the Signalsmith bounce.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { mountArrangementPanel } from '../../../src/twobecomeone/studio_static/js/components/arrangement-panel.js';
import { mountArrangementProducer } from '../../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { mountProducerChat } from '../../../src/twobecomeone/studio_static/js/components/producer-chat.js';
import { DawSession } from '../../../src/twobecomeone/studio_static/js/arrangement/daw-session.js';
import { gainLinearAtBeat } from '../../../src/twobecomeone/studio_static/js/arrangement/automation.js';

export const FIXTURE = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../fixtures/abracadabra-0/contract.json', import.meta.url)), 'utf8'));
export const SR = 48000;
export const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
export const clone = (x) => structuredClone(x);

/** The fixture's valid composition, with optional edits. */
export function composeAction(edit = (a) => a) {
  return edit(clone(FIXTURE.composeAction));
}

/** Apply one fixture `composeInvalid` patch to a copy of the valid action. */
export function invalidAction(entry) {
  const a = clone(FIXTURE.composeAction);
  for (const [path, value] of Object.entries(entry.patch)) {
    const keys = path.split('.');
    const last = keys.pop();
    let node = a;
    for (const k of keys) node = node[k];
    if (typeof value === 'string' && value.startsWith('copy of parts.0 with lane ')) {
      node[last] = { ...clone(a.parts[0]), lane: value.slice(value.lastIndexOf(' ') + 1) };
    } else node[last] = value;
  }
  return a;
}

const bar = (bpm) => (4 * 60) / bpm;
function section(id, name, startSec, endSec, bars) {
  return { id, name, label: 'chorus', startBar: 1, bars, startSec, endSec, basis: 'estimated', confidence: 0.7, evidence: [], vocalPresence: 0.5, lyrics: null };
}

/** The Library: three recordings with complete stem sets (placeholder ids from the fixture). */
export function recordings({ rate = SR } = {}) {
  const make = (trackId, stemSetId, title, bpm, sections) => ({
    trackId, stemSetId, title, bpm, barSec: Math.round(bar(bpm) * 1e6) / 1e6, firstBarSec: 0, stemSampleRate: rate, key: null,
    lyrics: { available: false, note: 'none' }, sections,
  });
  return {
    'trk-vocal': make('trk-vocal', 'set-vocal', 'Recording X', 120, [section('s7', 'Chorus 2', 81.412, 103.981, 8)]),
    'trk-drums': make('trk-drums', 'set-drums', 'Recording Y', 124, [section('s3', 'Verse 2', 40, 55.484, 8)]),
    'trk-bass': make('trk-bass', 'set-bass', 'Recording Z', 118, [section('s2', 'Chorus 1', 32.5, 48.771, 8)]),
  };
}

/** A stem decoded from its URL: an encoded ramp (A2) or a steady signal for the mixer. */
function signalFor(url, { encode }) {
  const q = new URL(url, 'http://x');
  const role = q.searchParams.get('name');
  const seconds = Number(q.searchParams.get('duration'));
  const start = Number(q.searchParams.get('start'));
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  if (encode) {
    // Every sample carries its own index in the stem FILE (at 48 kHz): the first
    // heard sample is readable from the PCM, not just from the arithmetic.
    const cut = Math.round(start * SR);
    for (let i = 0; i < n; i += 1) out[i] = cut + i;
    return out;
  }
  const hz = { vocals: 330, bass: 55, other: 440 }[role] ?? 0;
  let x = 7;
  for (let i = 0; i < n; i += 1) {
    if (role === 'drums') {
      x = (x * 1103515245 + 12345) % 2147483648;
      out[i] = 0.3 * ((x / 2147483648) * 2 - 1) * Math.exp(-((i % (0.5 * SR)) / SR) * 10);
    } else out[i] = (role === 'vocals' ? 0.12 : 0.06) * Math.sin((2 * Math.PI * hz * i) / SR);
  }
  return out;
}

/** Stand-in for renderOffline over the same compiled plan. */
export async function referenceRender(plan, buffers, { clipFilter = null } = {}) {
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

/** A promise that rejects when `signal` aborts, like a real fetch. */
export function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    promise.then(resolve, reject);
  });
}

/**
 * Mount the panel + Producer.
 *
 * @param {object} o
 * @param {(body, calls) => any} o.onAgent  the scripted /api/producer/agent answer: {status, body} (may be async)
 * @param {object} [o.docs]       listening documents by track id (default: recordings())
 * @param {Set<string>} [o.unanalysed]  track ids whose GET listening is 404 until a POST succeeds
 * @param {(trackId, signal) => Promise<object>} [o.onAnalyse]  POST /listening
 * @param {boolean} [o.encode]    stems carry their own frame index (A2)
 * @param {Function} [o.render]   renderOffline
 * @param {number} [o.analysisWaitSec]
 * @param {Array} [o.banks]       banks to import first: [['A', trackId, title, bpm]]
 */
export async function mounted({
  onAgent = () => ({ status: 200, body: { reply: '', steps: [], actions: [] } }),
  docs = recordings(), unanalysed = new Set(), onAnalyse = null, encode = false, render = referenceRender,
  analysisWaitSec = undefined, banks = [], decodeHold = null, fetchHook = null, bringIn = undefined,
} = {}) {
  const calls = [];
  const reply = (status, body, url) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new TextEncoder().encode(url ?? '').buffer });
  const cached = new Set([...Object.keys(docs)].filter((id) => !unanalysed.has(id)));
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method ?? 'GET', body, signal: init.signal });
    if (fetchHook) {
      const hooked = await fetchHook(url, init, calls);
      if (hooked) return hooked;
    }
    if (url === '/api/producer/model') return reply(200, { provider: 'ollama', model: 'm', local: true, available: true, agent: true, note: 'ok' });
    if (url === '/api/producer/agent') {
      const out = await abortable(Promise.resolve(onAgent(body, calls)), init.signal);
      return reply(out.status, out.body);
    }
    const listening = /^\/api\/tracks\/([^/]+)\/listening$/.exec(url)?.[1];
    if (listening) {
      if (init.method === 'POST') {
        const doc = await abortable(Promise.resolve(onAnalyse ? onAnalyse(listening, init.signal) : docs[listening]), init.signal);
        if (doc?.__fail) return reply(500, { error: { code: 'ANALYSIS_BROKE', message: doc.__fail } });
        cached.add(listening);
        return reply(200, doc);
      }
      if (!cached.has(listening) || !docs[listening]) return reply(404, { error: { code: 'NOT_ANALYSED', message: 'not analysed' } });
      return reply(200, docs[listening]);
    }
    if (url.startsWith('/api/stems/')) {
      if (decodeHold) await abortable(Promise.resolve(decodeHold(url)), init.signal);
      return reply(200, {}, url);
    }
    return reply(200, {}, url);
  };
  const decodeAudio = async (bytes) => {
    const data = signalFor(new TextDecoder().decode(bytes), { encode });
    return { sampleRate: SR, numberOfChannels: 1, length: data.length, getChannelData: () => data };
  };
  const renders = [];
  const s = new DawSession({
    fetchImpl, decodeAudio, createContext: () => { throw new Error('no live audio in this test'); },
    RealtimeEngine: class {}, StretchFactory: () => null, modules: {},
    renderOffline: async (plan, buffers, options) => {
      renders.push({ revision: s.edit.revision, clips: plan.clips.length, frames: plan.output.totalFrames, keys: Object.keys(buffers) });
      return render(plan, buffers, options);
    },
  });
  s.play = async () => true;
  const container = document.getElementById('main');
  const chatOptions = {};
  let handle = null;
  const api = mountArrangementPanel({
    container, session: s, listTracks: async () => ({ items: [] }), listStems: async () => ({ variants: [] }),
    producer: (o) => {
      handle = mountArrangementProducer({
        ...o, analysisWaitSec, ...(bringIn ? { bringIn } : {}),
        mountChat: (opts) => { Object.assign(chatOptions, opts); return mountProducerChat(opts); },
      });
      return handle;
    },
  });
  for (const [bank, trackId, title, bpm] of banks) {
    await s.importGroup(bank, {
      trackId, title, bpm, section: { startSec: 0, seconds: 30 },
      stems: ['vocals', 'drums', 'bass', 'other'].map((role) => ({ role, url: `/api/stems/set-${trackId}/audio?name=${role}&start=0&duration=30`, stemSetId: `set-${trackId}` })),
    });
  }
  api.render();
  await wait(10);
  const prod = container.querySelector('.daw__producer');
  const btn = (text) => [...prod.querySelectorAll('button')].find((b) => b.textContent === text);
  const lines = () => [...prod.querySelectorAll('.daw__talk-log > li')];
  const lastLine = () => lines().at(-1)?.textContent ?? '';
  const agent = () => calls.filter((c) => c.url === '/api/producer/agent');
  return {
    s, api, calls, renders, prod, btn, lines, lastLine, agent, docs, container, chatOptions,
    producer: () => handle,
    tell: async (text) => { await handle.converse(text); await wait(); return lastLine(); },
    idea: () => handle.idea,
    ideaClips: () => s.state.clips.filter((c) => String(c.id).startsWith('idea-')),
  };
}

/** The agent's scripted answer for a composition. */
export function composeAnswer(action = composeAction(), extra = {}) {
  return { status: 200, body: { reply: 'Here it is.', steps: [], actions: [action], model: { name: 'm', local: true, elapsedMs: 5 }, ...extra } };
}

/** Everything in ProjectState except the asset records (a clip's asset stays by design). */
export function withoutAssets(state) {
  const copy = JSON.parse(JSON.stringify(state));
  delete copy.assets;
  return copy;
}
