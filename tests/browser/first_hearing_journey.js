#!/usr/bin/env node
import { checkEclipseRange } from './eclipse_range.js';
// OPERATION FIRST HEARING: the Producer renders and measures its take in the
// real Studio, in Chromium, through the real export path (compileRenderPlan,
// renderOffline, Signalsmith, limiter). Setup is the Maestro journey's: two
// short synthetic songs, stem-imported (no Demucs), analysed by the listening
// pipeline. No language model is called. These songs prove timing, levels
// and handoffs. They say nothing about taste, and no AI listened to them.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PYTHON = join(ROOT, '.venv/bin/python');
const WEB = join(ROOT, '.venv/bin/twobecomeone');

function port() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const found = typeof address === 'object' && address ? address.port : null;
      probe.close((error) => error ? reject(error) : resolvePort(found));
    });
  });
}

function measureWav(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (offset) => buf.subarray(offset, offset + 4).toString('latin1');
  let cursor = 12;
  let channels = 0;
  let rate = 0;
  let bits = 0;
  let dataOffset = 0;
  let dataSize = 0;
  while (cursor + 8 <= buf.length) {
    const id = tag(cursor);
    const size = dv.getUint32(cursor + 4, true);
    if (id === 'fmt ') {
      channels = dv.getUint16(cursor + 10, true);
      rate = dv.getUint32(cursor + 12, true);
      bits = dv.getUint16(cursor + 22, true);
    }
    if (id === 'data') {
      dataOffset = cursor + 8;
      dataSize = size;
      break;
    }
    cursor += 8 + size + (size % 2);
  }
  const frameBytes = channels * (bits / 8);
  const frames = frameBytes > 0 ? Math.floor(dataSize / frameBytes) : 0;
  let energy = 0;
  let count = 0;
  const step = Math.max(1, Math.floor(frames / 4000));
  for (let frame = 0; frame < frames; frame += step) {
    const point = dataOffset + frame * frameBytes;
    let sample = 0;
    if (bits === 16) sample = dv.getInt16(point, true) / 32768;
    else if (bits === 24) {
      let value = buf[point] | (buf[point + 1] << 8) | (buf[point + 2] << 16);
      if (value & 0x800000) value |= ~0xffffff;
      sample = value / 8388608;
    }
    energy += sample * sample;
    count += 1;
  }
  return { channels, rate, bits, seconds: rate ? frames / rate : 0, rms: count ? Math.sqrt(energy / count) : 0 };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runPython(code, args = []) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(PYTHON, ['-c', code, ...args], {
      cwd: ROOT,
      env: { ...process.env, PYTHONPATH: join(ROOT, 'src') },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (status) => (status === 0 ? resolveRun(out) : reject(new Error(err || out || `python ${status}`))));
  });
}

const WAV_WRITER = `
import sys, wave
from pathlib import Path
import numpy as np
path, kind = sys.argv[1], sys.argv[2]
sr, bpm, bars = 22050, 100.0, 12
bar = 60.0 / bpm * 4
beat = 60.0 / bpm
n = int(round(bars * bar * sr))
t = np.arange(n) / sr
audio = np.zeros(n)
click = np.hanning(max(8, int(0.02 * sr)))
for i in range(bars * 4):
    start = int(i * beat * sr)
    audio[start:start + len(click)] += 0.55 * click
bar_index = np.minimum((t / bar).astype(int), bars - 1)
if kind == "a":
    freqs = [(261.63, 1.0), (329.63, 0.8), (392.00, 0.7)]
    phase = [np.cumsum(2 * np.pi * freq / sr) for freq, _ in freqs]
    tone = sum(amp * np.sin(p) for p, (_, amp) in zip(phase, freqs))
else:
    tone = np.zeros(n)
    first = bar_index < 6
    second = ~first
    for freq, amp in ((261.63, 1.0), (329.63, 0.8), (392.00, 0.7)):
        tone[first] += amp * np.sin(2 * np.pi * freq * t[first])
    for freq, amp in ((261.63, 1.0), (277.18, 0.9), (293.66, 0.8)):
        tone[second] += amp * np.sin(2 * np.pi * freq * t[second])
audio += 0.22 * tone / 3
peak = np.max(np.abs(audio)) or 1
frames = (np.clip(audio / peak, -1, 1) * 32767).astype(np.int16)
with wave.open(path, "wb") as handle:
    handle.setnchannels(1)
    handle.setsampwidth(2)
    handle.setframerate(sr)
    handle.writeframes(frames.tobytes())
print(path)
`;

async function waitFor(fn, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(150);
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`);
}

const work = mkdtempSync(join(tmpdir(), 'first-hearing-'));
const dataDir = join(work, 'data');
const outDir = join(work, 'out');
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

let server;
let browser;
async function runJourney() {
  const songA = join(work, 'song-a.wav');
  const songB = join(work, 'song-b.wav');
  await runPython(WAV_WRITER, [songA, 'a']);
  await runPython(WAV_WRITER, [songB, 'b']);
  const chosen = await port();
  const base = `http://127.0.0.1:${chosen}`;
  server = spawn(WEB, ['web', '--host', '127.0.0.1', '--port', String(chosen), '--data-dir', dataDir], {
    cwd: ROOT,
    env: { ...process.env, PYTHONPATH: join(ROOT, 'src') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (chunk) => { log += chunk; });
  server.stderr.on('data', (chunk) => { log += chunk; });
  await waitFor(async () => {
    const res = await fetch(`${base}/api/health`);
    return res.ok ? res : null;
  }, 'studio health', 30000);

  async function upload(file, name) {
    const body = new FormData();
    const bytes = await import('node:fs').then((fs) => fs.readFileSync(file));
    body.append('file', new Blob([bytes], { type: 'audio/wav' }), name);
    const res = await fetch(`${base}/api/tracks`, { method: 'POST', body });
    if (!res.ok) throw new Error(`upload ${name}: ${res.status} ${await res.text()}`);
    return res.json();
  }
  async function stage(file, name) {
    const body = new FormData();
    const bytes = await import('node:fs').then((fs) => fs.readFileSync(file));
    body.append('file', new Blob([bytes], { type: 'audio/wav' }), name);
    const res = await fetch(`${base}/api/stems/stage`, { method: 'POST', body });
    if (!res.ok) throw new Error(`stage ${name}: ${res.status} ${await res.text()}`);
    return res.json();
  }
  async function attach(trackId, source) {
    const files = [];
    for (const role of ['vocals', 'drums', 'bass', 'other']) {
      const staged = await stage(source, `${role}.wav`);
      files.push({ role, staging_key: staged.staging_key, original_name: `${role}.wav` });
    }
    const res = await fetch(`${base}/api/tracks/${trackId}/stem-import`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ files }),
    });
    if (!res.ok) throw new Error(`stem import: ${res.status} ${await res.text()}`);
    return res.json();
  }
  async function listen(trackId) {
    const res = await fetch(`${base}/api/tracks/${trackId}/listening`, { method: 'POST' });
    if (!res.ok) throw new Error(`listening: ${res.status} ${await res.text()}`);
    return res.json();
  }

  const trackA = await upload(songA, 'song-a.wav');
  const trackB = await upload(songB, 'song-b.wav');
  await attach(trackA.id, songA);
  await attach(trackB.id, songB);
  let analysisA = await listen(trackA.id);
  const analysisB = await listen(trackB.id);
  writeFileSync(join(work, 'analysis-a.json'), JSON.stringify(analysisA, null, 2));
  writeFileSync(join(work, 'analysis-b.json'), JSON.stringify(analysisB, null, 2));
  if (!analysisA.sections.some((section) => section.label === 'chorus')) {
    const sections = analysisA.sections.map((section, index) => ({
      startSec: section.startSec, endSec: section.endSec, label: index === 0 ? 'chorus' : section.label,
    }));
    const renamed = await fetch(`${base}/api/tracks/${trackA.id}/listening/sections`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sections }),
    });
    if (!renamed.ok) throw new Error(`rename: ${renamed.status} ${await renamed.text()}`);
    analysisA = await renamed.json();
  }
  const chromaKept = analysisA.sections.some((section) => section.label === 'chorus' && Array.isArray(section.meanChroma));
  check('listening produced section chroma for the chorus', chromaKept, `${analysisA.sections.length} sections in A, ${analysisB.sections.length} in B`);
  check('song B has more than one section to compare', analysisB.sections.length >= 2, analysisB.sections.map((section) => section.label).join(', '));

  browser = await chromium.launch({
    executablePath: resolveChromium(),
    headless: true,
    args: ['--disable-audio-output', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  const pageErrors = [];
  const apiCalls = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith('/api/')) apiCalls.push(`${response.request().method()} ${url.pathname} ${response.status()}`);
  });
  await page.goto(`${base}/#/studio/arrangement`, { waitUntil: 'domcontentloaded' });
  await page.getByText('Bring in stems', { exact: true }).waitFor();
  await page.getByText('Bring in stems', { exact: true }).click();
  async function bring(group, trackId) {
    const before = await page.evaluate(() => window.__arrangement.session.state.clips.length);
    await page.getByLabel(`Track for ${group}`).selectOption(trackId);
    await page.getByLabel(`Section length for ${group}`).selectOption('full');
    await page.locator(`.daw__bring--${group}`).click();
    await waitFor(async () => {
      const count = await page.evaluate(() => window.__arrangement.session.state.clips.length);
      const label = await page.locator(`.daw__bring--${group}`).textContent();
      return count >= before + 4 && label === `Bring in ${group}`;
    }, `bring in ${group}`, 40000);
  }
  await bring('A', trackA.id);
  await bring('B', trackB.id);
  const imported = await page.evaluate(() => window.__arrangement.session.state.clips.length);
  check('both songs are on the eight lanes', imported === 8, `clips ${imported}`);

  async function tell(text, timeout = 20000) {
    const input = page.getByLabel('Tell the Producer');
    await input.fill(text);
    await input.press('Enter');
    await waitFor(async () => {
      const lines = await page.locator('.daw__talk-log li').allTextContents();
      return lines.at(-1) && lines.at(-1) !== text ? lines.at(-1) : null;
    }, `reply to ${text}`, timeout);
    return page.locator('.daw__talk-log li').last().textContent();
  }
  const creative = process.argv.includes('--creative-pair');
  if (creative || process.argv.includes('--eclipse-range')) {
    const run = creative ? (await import('./creative_check.js')).checkCreativePair : checkEclipseRange;
    await run({ page, browser, dataDir, tell, check });
    check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
    check('no Producer model call', !apiCalls.some(line => /producer\/(agent|converse|creative)/.test(line)));
    return;
  }
  const clips = () => page.evaluate(() => window.__arrangement.session.state.clips.map((clip) => ({
    id: clip.id,
    trackIndex: clip.trackIndex,
    start: clip.timelineStartBeat,
    offset: clip.sourceOffsetSec,
    pitch: clip.pitchSemitones,
    stretch: clip.stretchMode,
    fade: clip.fadeInBeats,
    asset: clip.assetId,
  })));
  const assets = () => page.evaluate(() => Object.fromEntries(Object.entries(window.__arrangement.session.state.assets).map(([id, asset]) => [id, {
    ref: asset.bufferReference, frame: asset.source?.section?.startFrame ?? null, passage: asset.source?.passage?.startSec ?? null,
  }])));


  // ----------------------------------------------------- the first hearing
  const EVIDENCE = process.env.FIRST_HEARING_EVIDENCE || null;
  const evidence = {};
  const nowState = () => page.evaluate(() => {
    const el = document.querySelector('.daw__producer-now');
    return el ? { state: el.dataset.state, text: el.textContent } : null;
  });
  async function settle(label, timeout = 90000) {
    return waitFor(async () => {
      const now = await nowState();
      return now && now.state !== 'creating' && !(await page.locator('.daw__talk-input').isDisabled()) ? now : null;
    }, label, timeout);
  }
  const lanes = () => page.evaluate(() => JSON.stringify(window.__arrangement.session.state.clips));

  await page.getByRole('button', { name: 'Jam together' }).click();
  const beforeTake = await lanes();
  const revisionBefore = await page.evaluate(() => window.__arrangement.session.edit.revision);
  // Count every write while the Producer measures: none may happen before the choice.
  await page.evaluate(() => {
    const s = window.__arrangement.session;
    window.__fh = { renders: [], started: 0, settled: 0 };
    const original = s.renderExcerpt.bind(s);
    s.renderExcerpt = async (state, opts) => {
      const rev = s.edit.revision;
      window.__fh.started += 1;
      const out = await original(state, opts).finally(() => { window.__fh.settled += 1; });
      window.__fh.renders.push({ endBeat: opts.endBeat, tracks: opts.tracks ?? null, ms: Math.round(out.wallMs), revBefore: rev, revAfter: s.edit.revision });
      return out;
    };
  });
  const t0 = Date.now();
  await page.getByRole('button', { name: 'Take the decks' }).click();
  await settle('first take');
  const takeMs = Date.now() - t0;
  const reply = await page.locator('.daw__talk-log li').last().textContent();
  const audition = await page.evaluate(() => window.__arrangement.session.lastAudition);
  const fh = await page.evaluate(() => window.__fh);
  evidence.take = { reply, audition, renders: fh.renders, takeMs };
  check('the take was rendered through the export path before it was written', audition?.ok === true && fh.renders.length >= 4
    && fh.renders.every((r) => r.revBefore === revisionBefore && r.revAfter === revisionBefore), `${fh.renders.length} renders, ${JSON.stringify(audition?.error ?? '')}`);
  const [planned, alt] = audition?.candidates ?? [];
  check('the take as planned measures a drum dropout at the handoff', planned?.measures?.problems?.includes('DRUM_DROPOUT'), JSON.stringify(planned?.measures?.drums));
  check('the crossfade alternative measures no drum dropout', alt && !alt.measures.problems.includes('DRUM_DROPOUT'), JSON.stringify(alt?.measures?.drums));
  check('the Producer chose the measurably stronger candidate', audition?.chosen === 'with a drum crossfade', `${audition?.chosen}: ${audition?.reason}`);
  check('neither candidate clips', [planned, alt].every((c) => c && c.measures.samplesAtFullScale === 0 && c.measures.peakDbfs <= -0.3 + 0.01),
    [planned, alt].map((c) => c?.measures?.peakDbfs).join(' / '));
  check('the reply reports measurement and does not claim listening or taste', /measured the signal/.test(reply) && /not listening/.test(reply)
    && !/beautiful|emotion|I (heard|listened|love)|sounds (great|good)/i.test(reply), reply.slice(0, 400));
  check('the take landed and is playing', /finished|playing/.test((await nowState())?.state ?? ''), (await nowState())?.text);

  // The measured excerpt is the export: render the committed lanes as Export
  // does, and compare the same span sample by sample.
  const identity = await page.evaluate(async (endBeat) => {
    const s = window.__arrangement.session;
    const { compileRenderPlan } = await import('/assets/js/arrangement/render-plan.js');
    const { renderOffline } = await import('/assets/js/arrangement/offline-render.js');
    const { measureExcerpt } = await import('/assets/js/arrangement/audition.js');
    const state = s.edit.snapshot();
    const plan = compileRenderPlan(state, { tailFrames: Math.round(0.5 * 48000) });
    const full = await renderOffline(plan, s.buffers, { ...s.deps.modules, StretchFactory: s.deps.StretchFactory });
    const excerpt = await s.renderExcerpt(state, { endBeat });
    const again = await renderOffline(plan, s.buffers, { ...s.deps.modules, StretchFactory: s.deps.StretchFactory });
    const L = full.audioBuffer.getChannelData(0);
    const L2 = again.audioBuffer.getChannelData(0);
    let maxDiff = 0;
    let at = -1;
    let over = 0;
    for (let i = 0; i < excerpt.l.length; i += 1) {
      const d = Math.abs(excerpt.l[i] - L[i]);
      if (d > maxDiff) { maxDiff = d; at = i; }
      if (d > 1e-7) over += 1;
    }
    // Determinism control: the same export rendered twice.
    let exportVsExport = 0;
    for (let i = 0; i < L.length; i += 1) exportVsExport = Math.max(exportVsExport, Math.abs(L[i] - L2[i]));
    let peak = 0;
    for (let c = 0; c < 2; c += 1) { const ch = full.audioBuffer.getChannelData(c); for (let i = 0; i < ch.length; i += 1) peak = Math.max(peak, Math.abs(ch[i])); }
    return { frames: excerpt.l.length, maxDiff, maxDiffDb: 20 * Math.log10(maxDiff || 1e-12), maxDiffAtSec: at / 48000, framesOver1e7: over, exportVsExport, exportPeakDbfs: 20 * Math.log10(peak), exportSec: L.length / 48000 };
  }, planned?.measures?.window?.endBeat ?? 32);
  evidence.identity = identity;
  // Not bit-identical: the float differences sit near -118 dBFS. The control
  // says whether two identical exports differ the same way.
  check('the measured excerpt matches the export over the same span to within -100 dBFS', identity.frames > 48000 && identity.maxDiff <= 1e-5, JSON.stringify(identity));
  check('the export of the chosen take stays under the ceiling', identity.exportPeakDbfs <= -0.3 + 0.01, `${identity.exportPeakDbfs.toFixed(2)} dBFS`);

  // Measure the COMMITTED lanes as exported: the handoff that landed has no dropout.
  const landed = await page.evaluate(async (where) => {
    const s = window.__arrangement.session;
    const { measureExcerpt } = await import('/assets/js/arrangement/audition.js');
    const state = s.edit.snapshot();
    const mix = await s.renderExcerpt(state, { endBeat: where.endBeat });
    const drums = await s.renderExcerpt(state, { endBeat: where.endBeat, tracks: [1, 5] });
    return measureExcerpt({ mix, buses: { drums }, sampleRate: 48000, bpm: state.transport.masterBpm, beatsPerBar: 4, window: where, marks: { handoffBeat: where.handoffBeat } });
  }, { startBeat: planned?.measures?.window?.startBeat ?? 0, endBeat: planned?.measures?.window?.endBeat ?? 32, handoffBeat: planned?.measures?.handoff?.beat ?? 16 });
  evidence.landed = landed;
  check('the handoff that is on the lanes was measured and has no drum dropout', landed.handoff?.measured === true && Boolean(landed.drums) && !landed.problems.includes('DRUM_DROPOUT'), JSON.stringify({ handoff: landed.handoff, drums: landed.drums }));
  check('the take as planned had its handoff measured', planned?.measures?.handoff?.measured === true, JSON.stringify(planned?.measures?.handoff));

  // OPERATION FIRST ENCORE: Compare by ear, in the real Studio. Record what the
  // strip hands the AudioContext, so the journey can prove that B is the take
  // on the lanes, that A and B start together, and that listening writes nothing.
  await page.evaluate(() => {
    window.__cmp = { sources: [] };
    const make = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createBufferSource = function patched() {
      const src = make.call(this);
      const start = src.start.bind(src);
      src.start = (when) => { window.__cmp.sources.push({ when, l: src.buffer.getChannelData(0).slice(), ctx: this }); return start(when); };
      return src;
    };
  });
  const strip = page.locator('.daw__compare');
  check('Compare by ear appears after a take with two measured candidates', await strip.isVisible());
  const stripLabels = await strip.locator('.daw__compare-take').allTextContents();
  check('the strip names both takes and the one that was written', stripLabels[0] === 'A: as planned' && /B: with a drum crossfade \(the one I wrote\)/.test(stripLabels[1] ?? ''), stripLabels.join(' | '));
  check('the reply points the musician to Compare by ear', /Compare by ear/.test(reply));
  const revBeforeEar = await page.evaluate(() => window.__arrangement.session.edit.revision);
  await strip.getByRole('button', { name: 'Play the handoff' }).click();
  await page.waitForFunction(() => window.__cmp.sources.length === 2, null, { timeout: 5000 });
  const ear = await page.evaluate(async (where) => {
    const s = window.__arrangement.session;
    const [a, b] = window.__cmp.sources;
    // The committed lanes, rendered as Export renders them, over the same span.
    const state = s.edit.snapshot();
    const span = (await import('/assets/js/components/take-compare.js')).compareSpan({
      handoffBeat: where.handoffBeat, windowStartBeat: where.startBeat, windowEndBeat: where.endBeat,
      bpm: state.transport.masterBpm, beatsPerBar: 4, sampleRate: 48000, frames: Infinity,
    });
    const lanes = await s.renderExcerpt(state, { endBeat: where.endBeat });
    let bVsLanes = 0;
    let aVsB = 0;
    for (let i = 0; i < b.l.length; i += 1) {
      bVsLanes = Math.max(bVsLanes, Math.abs(b.l[i] - lanes.l[span.startFrame + i]));
      aVsB = Math.max(aVsB, Math.abs(a.l[i] - b.l[i]));
    }
    return { sameStart: a.when === b.when, seconds: b.l.length / 48000, bVsLanes, aVsB, running: a.ctx.state, transportPlaying: s.isPlaying() };
  }, { startBeat: planned?.measures?.window?.startBeat ?? 0, endBeat: planned?.measures?.window?.endBeat ?? 32, handoffBeat: planned?.measures?.handoff?.beat ?? 16 });
  evidence.ear = ear;
  check('A and B start on the same sample, and the transport is stopped', ear.sameStart && !ear.transportPlaying, JSON.stringify(ear));
  check('what the musician hears as B is the take on the lanes (to within -100 dBFS)', ear.bVsLanes <= 1e-5, `${ear.bVsLanes}`);
  check('A is a different take from B', ear.aVsB > 1e-3, `${ear.aVsB}`);
  await strip.locator('.daw__compare-take').first().click();
  await page.screenshot({ path: process.env.ENCORE_SHOT ?? join(tmpdir(), 'first-encore-compare.png'), fullPage: false, clip: await strip.boundingBox().then((b) => b && { x: Math.max(0, b.x - 8), y: Math.max(0, b.y - 8), width: b.width + 16, height: b.height + 16 }) ?? undefined }).catch(() => {});
  await strip.getByRole('button', { name: /I prefer A/ }).click();
  const listening = await page.evaluate(() => ({ verdict: window.__arrangement.session.lastListening, revision: window.__arrangement.session.edit.revision, audition: window.__arrangement.session.lastAudition?.chosen }));
  evidence.listening = listening;
  check('a preference by ear is recorded as listening and writes nothing', listening.verdict?.kind === 'listening' && listening.verdict.preferred === 'as planned'
    && listening.revision === revBeforeEar && listening.audition === 'with a drum crossfade', JSON.stringify(listening));
  await strip.getByRole('button', { name: 'Stop' }).click();

  const pageReply = await tell('Make an HTML preview of the handoff');
  check('Producer creates an offline Eclipse page', /Eclipse is ready/.test(pageReply), pageReply);
  const download = page.waitForEvent('download', { timeout: 5000 });
  await page.getByRole('link', { name: /Download Eclipse HTML/ }).click();
  const file = join(dataDir, 'eclipse.html');
  await (await download).saveAs(file);
  const player = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await player.context().setOffline(true);
  await player.goto(new URL('file://' + file).href);
  await player.waitForSelector('#play:enabled', { timeout: 5000 });
  check('download opens blind offline on a phone', await player.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth && !document.body.innerText.includes('crossfade')
    && takes.length === 2 && takes.every(t => t.buffer.duration > 0)));
  await player.click('#play');
  await player.waitForTimeout(350);
  await player.keyboard.press('2');
  await player.waitForSelector('#choose:enabled', { timeout: 3000 });
  await player.click('#choose');
  check('both rendered takes are revealed without editing the project',
    /as planned/.test(await player.innerText('#note')) && /crossfade/.test(await player.innerText('#note'))
    && await page.evaluate(() => window.__arrangement.session.edit.revision) === revBeforeEar);
  await player.close();

  // Take over while the next take is being measured: nothing new lands, the input returns.
  const sourceHash = () => page.evaluate(() => {
    let h = 0;
    for (const [url, rec] of Object.entries(window.__arrangement.session.buffers).sort()) {
      for (const ch of rec.channels) for (let i = 0; i < ch.length; i += 31) h = (h * 31 + Math.round(ch[i] * 1e7)) | 0;
      h = (h * 31 + url.length) | 0;
    }
    return h;
  });
  const hashBefore = await sourceHash();
  const sourcesBefore = await page.evaluate(() => Object.keys(window.__arrangement.session.buffers).length);
  await page.evaluate(() => { window.__fh.renders = []; window.__fh.started = 0; window.__fh.settled = 0; });
  const lanesBefore = await lanes();
  await page.getByRole('button', { name: 'Try another' }).click();
  // Gate on a render actually in flight, not on the generic creating state.
  await waitFor(async () => (await page.evaluate(() => window.__fh.started - window.__fh.settled)) > 0, 'next take rendering', 30000);
  const tStop = Date.now();
  await page.getByRole('button', { name: 'Take over' }).click();
  await waitFor(async () => !(await page.locator('.daw__talk-input').isDisabled()), 'input returns', 5000);
  const inputBackMs = Date.now() - tStop;
  // Wait for the retired render to finish, then give a write every chance to land.
  await waitFor(async () => page.evaluate(() => window.__fh.started === window.__fh.settled), 'retired render settles', 60000);
  await sleep(1500);
  const lanesAfter = await lanes();
  check('Take over during measuring returns the input at once', inputBackMs < 1500, `${inputBackMs} ms`);
  check('no measured take lands after Take over', lanesAfter === lanesBefore, `${(await page.evaluate(() => window.__arrangement.session.state.clips.length))} clips`);
  const sourcesAfter = await page.evaluate(() => Object.keys(window.__arrangement.session.buffers).length);
  check('the decoded sources were not changed by measuring', sourcesAfter === sourcesBefore && (await sourceHash()) === hashBefore, `${sourcesBefore} sources, hash ${hashBefore}`);

  // Export, as the musician would.
  const exported = await page.evaluate(async () => {
    const out = await window.__arrangement.session.exportMix();
    return out.report;
  });
  evidence.export = exported;
  check('Export still works after measured takes', exported.peakDbfs <= -0.3 + 0.01 && exported.nonFiniteSamples === 0, `${exported.durationSec.toFixed(2)} s, peak ${exported.peakDbfs.toFixed(2)} dBFS`);
  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
  check('no model call was made', !apiCalls.some((line) => /producer\/(converse|creative)/.test(line)), apiCalls.filter((l) => /producer/.test(l)).join(', '));
  check('the lanes changed only by the take itself', beforeTake !== lanesBefore);
  if (EVIDENCE) writeFileSync(join(EVIDENCE, 'first-hearing-evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ reply, chosen: audition?.chosen, reason: audition?.reason, planned: planned?.measures, alternative: alt?.measures, renders: fh.renders, takeMs, identity, landedDrums: landed.drums, exported }, null, 2));
}

try {
  await runJourney();
} catch (error) {
  check('journey completed', false, error.stack || error.message);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) server.kill('SIGTERM');
  rmSync(work, { recursive: true, force: true });
  console.log('cleaned temporary songs and data directory');
}

const failed = checks.filter((item) => !item.ok);
console.log(JSON.stringify({ passed: checks.length - failed.length, failed: failed.length }, null, 2));
process.exit(failed.length ? 1 : 0);
