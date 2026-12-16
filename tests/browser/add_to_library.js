// tests/browser/add_to_library.js — Add to Library, end to end in a real browser.
//
// Starts its OWN Studio on 127.0.0.1:8817 over a FRESH COPY of the QA data
// (never port 8765, never the owner's library). Brings Midnight Circuit into
// A, saves the arrangement, presses Add to Library, and checks that:
//   - the Library has a new "Arrangement" song named for the saved arrangement,
//     with an imported vocals/drums/bass/other set and no separation job;
//   - the vocals stem has sound and the stems all have the mix's length;
//   - the song is offered by Bring in stems at once and can be brought into B.
//
//   node tests/browser/add_to_library.js [SHOTS_DIR]
//   env A2L_DATA_SRC   the QA data to copy (default: the scratchpad's qa-data)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const WEB = join(ROOT, '.venv/bin/twobecomeone');
const PORT = 8817;
const BASE = `http://127.0.0.1:${PORT}`;
const SRC = process.env.A2L_DATA_SRC ?? '/tmp/claude-1000/s/209794709272/scratchpad/qa-data';
const work = mkdtempSync(join(tmpdir(), 'a2l-studio-'));
const DATA = join(work, 'data');
const SHOTS = resolve(process.argv[2] ?? join(tmpdir(), 'a2l-shots'));
mkdirSync(SHOTS, { recursive: true });
if (!existsSync(SRC)) throw new Error(`No QA data at ${SRC}`);

let server = null;
let browser = null;
const until = async (fn, label, ms = 60000) => {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (err) { last = err; }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ''}`);
};

const report = {};
try {
  cpSync(SRC, DATA, { recursive: true });
  server = spawn(WEB, ['web', '--host', '127.0.0.1', '--port', String(PORT), '--data-dir', DATA], {
    cwd: ROOT, env: { ...process.env, PYTHONPATH: join(ROOT, 'src') }, stdio: 'ignore',
  });
  await until(async () => (await fetch(`${BASE}/api/health`)).ok, 'the Studio to answer');
  const before = (await (await fetch(`${BASE}/api/tracks?limit=50`)).json()).items.length;

  browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--disable-audio-output', '--mute-audio'] });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${BASE}/#/studio/arrangement`);
  await page.click('.daw__import > summary');
  const trackSel = (g) => `.daw__import-row--${g} select[aria-label^="Track"]`;
  await page.waitForFunction((s) => document.querySelector(s).options.length > 1, trackSel('A'));
  const pick = async (group, title) => {
    const value = await page.$eval(trackSel(group), (sel, t) => [...sel.options].find((o) => o.text.includes(t))?.value, title);
    assert.ok(value, `${title} is offered for ${group}`);
    await page.selectOption(trackSel(group), value);
    await page.selectOption(`.daw__import-row--${group} select[aria-label^="Section length"]`, '30');
    await page.fill(`.daw__import-row--${group} input[type=number]`, '30');
    await page.click(`.daw__bring--${group}`);
    await page.waitForFunction((g) => !document.querySelector(`.daw__bring--${g}`).disabled, group, { timeout: 120000 });
  };
  await pick('A', 'Midnight Circuit');
  await page.fill('.daw__project input', 'Homeward Test Render');

  const add = page.locator('.daw__project button', { hasText: /^Add to Library$/ });
  assert.equal(await add.isDisabled(), false);
  const t0 = Date.now();
  await add.click();
  await page.waitForFunction(() => [...document.querySelectorAll('.daw__project button')].some((b) => b.textContent === 'Add to Library' && !b.disabled), null, { timeout: 240000 });
  report.addSeconds = (Date.now() - t0) / 1000;

  const tracks = (await (await fetch(`${BASE}/api/tracks?limit=50`)).json()).items;
  const song = tracks.find((t) => t.source?.kind === 'arrangement');
  assert.ok(song, `an Arrangement song was added (page errors: ${errors.join(' | ')})`);
  assert.equal(tracks.length, before + 1);
  assert.equal(song.name, 'Homeward Test Render');
  report.song = { name: song.name, duration: song.duration, bpm: song.bpm, source: song.source };

  const variants = (await (await fetch(`${BASE}/api/tracks/${song.id}/stems`)).json()).variants;
  const imported = variants.filter((v) => v.method === 'imported');
  assert.deepEqual(imported.map((v) => v.name).sort(), ['bass', 'drums', 'other', 'vocals']);
  const jobs = (await (await fetch(`${BASE}/api/jobs`)).json()).items ?? [];
  assert.ok(!jobs.some((j) => String(j.kind).includes('separ')), 'nothing was separated');

  // The stems decode and the vocals stem carries sound.
  report.stems = await page.evaluate(async (list) => {
    const ctx = new OfflineAudioContext(2, 48000, 48000);
    const out = {};
    for (const v of list) {
      const buf = await ctx.decodeAudioData(await (await fetch(v.audio_url)).arrayBuffer());
      let peak = 0;
      for (let c = 0; c < buf.numberOfChannels; c += 1) for (const x of buf.getChannelData(c)) peak = Math.max(peak, Math.abs(x));
      out[v.name] = { seconds: +buf.duration.toFixed(3), peakDb: peak > 0 ? +(20 * Math.log10(peak)).toFixed(1) : null };
    }
    return out;
  }, imported);
  const lengths = new Set(Object.values(report.stems).map((s) => s.seconds));
  assert.equal(lengths.size, 1, 'the four stems share one length');
  assert.ok(report.stems.vocals.peakDb !== null && report.stems.vocals.peakDb > -40, 'the vocals stem has sound');

  // Offered by Bring in at once, and it comes in on B.
  await pick('B', 'Homeward Test Render');
  const lanesB = await page.evaluate(() => window.__arrangement.session.state.clips.filter((c) => c.trackIndex >= 4).length);
  assert.equal(lanesB, 4, 'the new song fills lanes 5-8');
  await page.screenshot({ path: join(SHOTS, 'add-to-library.png'), fullPage: false });
  assert.deepEqual(errors, []);
  report.ok = true;
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser?.close().catch(() => {});
  if (server) { try { process.kill(server.pid, 'SIGTERM'); } catch { /* gone */ } }
  rmSync(work, { recursive: true, force: true });
}
