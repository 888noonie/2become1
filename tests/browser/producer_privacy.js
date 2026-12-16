#!/usr/bin/env node
// tests/browser/producer_privacy.js — 2E-2: the "Lyrics to the model" control and the
// disclosure line, against what a model daemon actually receives.
//
// A scratch Studio (never port 8765) is started with TWOBECOMEONE_PRODUCER_URL pointing
// at a tiny fake Ollama daemon that THIS test runs on another loopback port. The daemon
// lists one local and one `*:cloud` model, answers /api/chat with one fixed valid intent
// and records every request body. For each setting x model the test sends a message and
// checks (a) the disclosure line wording, (b) that phrase text reached the daemon only
// where the server says it was sent, (c) that no audio, URL or path reached it, then
// checks the setting survives a reload (it is saved on the server) and works by keyboard.
//
// Usage:
//   node tests/browser/producer_privacy.js --data-dir <library with Midnight Circuit and Paper Lanterns quads> [--port 8814] [--out DIR]
//
// The data dir is COPIED; the copy is what the Studio serves. Everything started here
// (Studio, fake daemon, browser) is stopped by PID/handle at the end.

import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createNet } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const arg = (flag, fallback = null) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const dataDir = arg('--data-dir');
const studioPort = Number(arg('--port', '8814'));
const outDir = path.resolve(arg('--out', path.join(ROOT, 'tests', 'browser', 'artifacts', 'producer-privacy')));
if (!dataDir) { console.error('usage: node tests/browser/producer_privacy.js --data-dir <library> [--port 8814] [--out DIR]'); process.exit(2); }
if (studioPort === 8765) throw new Error('never port 8765');
mkdirSync(outDir, { recursive: true });

const LOCAL = 'fake-local:3b';
const CLOUD = 'fake-big:cloud';
const SEEDED = Array.from({ length: 40 }, (_, i) => ({ w: `Moon${i}`, start: 30 + i * 3, end: 31 + i * 3, p: 1 }));

// ---------------------------------------------------------------- the fake daemon
const received = []; // [{url, body}] for the turn being measured
const daemon = createHttp((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const send = (obj) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/tags') return send({ models: [{ name: LOCAL }, { name: CLOUD }] });
    if (req.url === '/api/show') return send({ capabilities: ['completion', 'tools'] });
    if (req.url === '/api/chat') {
      received.push({ url: req.url, raw });
      const intent = { asks: ['effect_or_other'], reply: 'Fixed test reply.', action: 'answer' };
      return send({ model: 'x', message: { role: 'assistant', content: JSON.stringify(intent) }, done: true });
    }
    res.statusCode = 404;
    return send({ error: 'unknown route' });
  });
});
const freePort = (from) => new Promise((resolve, reject) => {
  const tryPort = (p) => {
    if (p > 9100) { reject(new Error('no free port')); return; }
    const probe = createNet();
    probe.once('error', () => tryPort(p + 1));
    probe.listen(p, '127.0.0.1', () => probe.close(() => resolve(p)));
  };
  tryPort(from);
});
const daemonPort = await freePort(8901);
await new Promise((resolve) => daemon.listen(daemonPort, '127.0.0.1', resolve));

// ---------------------------------------------------------------- the scratch Studio
const scratch = mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'producer-privacy-'));
cpSync(dataDir, path.join(scratch, 'library'), { recursive: true });
const serverLog = [];
const studio = spawn(process.env.PYTHON || '.venv/bin/python',
  ['-m', 'twobecomeone.cli', 'web', '--host', '127.0.0.1', '--port', String(studioPort), '--data-dir', path.join(scratch, 'library')],
  {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PYTHONPATH: path.join(ROOT, 'src'),
      TWOBECOMEONE_PRODUCER_URL: `http://127.0.0.1:${daemonPort}`,
      HF_HUB_OFFLINE: '1',
      OLLAMA_API_KEY: '',
    },
  });
studio.stdout.on('data', (c) => serverLog.push(c.toString()));
studio.stderr.on('data', (c) => serverLog.push(c.toString()));
const base = `http://127.0.0.1:${studioPort}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
}

let browser = null;
async function cleanup() {
  try { await browser?.close(); } catch { /* already gone */ }
  try { studio.kill('SIGTERM'); } catch { /* gone */ }
  await new Promise((r) => { daemon.close(() => r()); daemon.closeAllConnections?.(); });
  await sleep(500);
  try { studio.kill('SIGKILL'); } catch { /* gone */ }
  rmSync(scratch, { recursive: true, force: true });
}

try {
  for (let i = 0; i < 120; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ }
    await sleep(250);
  }

  browser = await chromium.launch({ executablePath: resolveChromium(), headless: true, args: ['--disable-audio-output', '--mute-audio'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // Every Producer answer (what the server says it did) in arrival order.
  const answers = [];
  const producerBodies = []; // what the browser sent to the Studio
  page.on('request', (req) => {
    if (/\/api\/producer\/(agent|converse|creative)$/.test(new URL(req.url()).pathname)) producerBodies.push(req.postData() ?? '');
  });
  page.on('response', async (res) => {
    if (!/\/api\/producer\/(agent|converse|creative)$/.test(new URL(res.url()).pathname)) return;
    try { answers.push(await res.json()); } catch { answers.push(null); }
  });

  // ---- seed Lens words BEFORE any stem is brought in (the Studio reads them on arrival)
  await page.goto(`${base}/#/studio/arrangement`);
  await page.click('.daw__import > summary');
  await page.waitForFunction(() => document.querySelectorAll('.daw__import-row--A select[aria-label^="Track"] option').length > 1);
  await page.evaluate(async (list) => {
    const tracks = await (await fetch('/api/tracks')).json();
    const items = Array.isArray(tracks) ? tracks : tracks.items;
    for (const t of items) {
      const stems = await (await fetch(`/api/tracks/${encodeURIComponent(t.id)}/stems`)).json();
      const ids = new Set((stems.variants || []).filter((v) => v.name === 'vocals').map((v) => v.stem_set_id));
      for (const id of ids) {
        const res = await fetch(`/api/stem-sets/${encodeURIComponent(id)}/lyrics`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words: list }) });
        if (!res.ok) throw Error(`seed failed ${res.status}`);
      }
    }
  }, SEEDED);
  const pick = async (group, title, from) => {
    const value = await page.$eval(`.daw__import-row--${group} select[aria-label^="Track"]`, (sel, t) => [...sel.options].find((o) => o.text.includes(t))?.value, title);
    await page.selectOption(`.daw__import-row--${group} select[aria-label^="Track"]`, value);
    await page.selectOption(`.daw__import-row--${group} select[aria-label^="Section length"]`, '60');
    await page.fill(`.daw__import-row--${group} input[type=number]`, String(from));
    await page.click(`.daw__bring--${group}`);
    await page.waitForFunction((g) => !document.querySelector(`.daw__bring--${g}`).disabled, group, { timeout: 120000 });
  };
  await pick('A', 'Midnight Circuit', 30);
  await pick('B', 'Paper Lanterns', 30);

  const chat = page.locator('.daw__producer .daw__chat').first();
  const seg = (label) => chat.locator('.daw__chat-seg', { hasText: new RegExp(`^${label}$`) });
  await chat.locator('.daw__chat-privacy').waitFor();
  const pressedLabels = () => chat.locator('.daw__chat-seg[aria-pressed="true"]').allInnerTexts();
  const savedSetting = () => page.evaluate(async () => (await (await fetch('/api/producer/privacy')).json()).lyrics);
  await page.waitForFunction(() => document.querySelectorAll('.daw__producer select[aria-label="Producer model"] option').length >= 2);

  // ---- the control: labelled, three choices, default Timing only, one plain line
  check('the control is labelled "Lyrics to the model"', /Lyrics to the model/.test(await chat.locator('.daw__chat-privacy').innerText()));
  check('three choices, in order', JSON.stringify(await chat.locator('.daw__chat-seg').allInnerTexts()) === JSON.stringify(['Timing only', 'Local models only', 'Local and cloud']));
  check('default is Timing only (saved or default on the server)', JSON.stringify(await pressedLabels()) === '["Timing only"]', await pressedLabels());

  const LINES = {
    allowed: 'with lyrics',
    'setting-off': 'timing only',
    'cloud-not-allowed': 'timing only: lyrics stay with local models',
    'tool-route': 'timing only: the tool-using Producer never gets lyrics unless you allow cloud',
    'no-words': 'timing only (no lyrics included in the model score)',
  };
  const FORBIDDEN = /\/api\/stems|\/home\/|\/tmp\/|\.wav\b|\.flac\b|\.mp3\b|bufferReference|data:audio|sha256/;

  async function turn(setting, label, model) {
    await seg(label).click();
    await page.waitForFunction((l) => [...document.querySelectorAll('.daw__chat-seg')].some((b) => b.textContent === l && b.getAttribute('aria-pressed') === 'true' && !b.disabled), label);
    check(`${label}: saved on the server`, (await savedSetting()) === setting, await savedSetting());
    await page.selectOption('.daw__producer select[aria-label="Producer model"]', model);
    received.length = 0;
    answers.length = 0;
    producerBodies.length = 0;
    const before = await page.locator('.daw__chat-score').count();
    await page.fill('.daw__producer .daw__talk-input', `What is happening in bar 9? (${setting} on ${model})`);
    await page.press('.daw__producer .daw__talk-input', 'Enter');
    await page.waitForFunction((n) => document.querySelectorAll('.daw__chat-score').length > n, before, { timeout: 90000 });
    const lineText = await page.locator('.daw__chat-score').last().innerText();
    const answer = [...answers].reverse().find((a) => a && a.scoreUsed) ?? null;
    const used = answer?.scoreUsed ?? null;
    const privacy = answer?.privacy ?? null;
    const tag = `${label} / ${model.endsWith(':cloud') ? 'cloud' : 'local'} model`;

    // (a) the disclosure line is the server's wordsReason, word for word.
    const reason = used?.wordsReason;
    check(`${tag}: the server named a wordsReason`, Boolean(LINES[reason]), used);
    check(`${tag}: disclosure line`, lineText.startsWith('Read the Living Score:') && lineText.includes(`, ${LINES[reason]}`), `${lineText} / ${reason}`);
    // (b) what the daemon really received.
    const bodies = received.map((r) => r.raw);
    const hasWords = bodies.some((b) => /Moon\d+/.test(b));
    check(`${tag}: a model request reached the daemon`, bodies.length > 0, bodies.length);
    check(`${tag}: lyric text reached the daemon exactly when the server says wordsSent`, hasWords === (privacy?.wordsSent === true), { hasWords, privacy });
    check(`${tag}: the line says lyrics were sent exactly then`, /Lyrics were sent to the model/.test(lineText) === (privacy?.wordsSent === true), lineText);
    if (privacy?.wordsSent === true) check(`${tag}: the line names the model`, lineText.includes(model), lineText);
    // (c) the setting's rules.
    if (setting === 'off') check(`${tag}: Timing only sends no lyrics`, !hasWords && reason === 'setting-off', { reason, hasWords });
    if (setting === 'local' && model === CLOUD) check(`${tag}: a cloud model never gets lyrics under Local models only`, !hasWords && ['cloud-not-allowed', 'tool-route'].includes(reason), { reason, hasWords });
    if (setting === 'local-cloud') check(`${tag}: Local and cloud allows lyrics`, hasWords && reason === 'allowed', { reason, hasWords });
    // never audio, URLs or paths, whatever the setting.
    check(`${tag}: no audio, stem URL or path reached the daemon`, bodies.every((b) => !FORBIDDEN.test(b)), bodies.map((b) => (FORBIDDEN.exec(b) || [])[0]).filter(Boolean));
    // and the browser never carried the setting.
    check(`${tag}: the setting is not in the Producer request body`, producerBodies.every((b) => { const o = JSON.parse(b); return !('privacy' in o) && !('lyrics' in o) && !Object.values(o).some((v) => v === 'local-cloud' || v === 'local'); }), producerBodies.map((b) => b.slice(0, 80)));
    check(`${tag}: no audio in the browser request`, producerBodies.every((b) => !FORBIDDEN.test(b)));
  }

  for (const [setting, label] of [['off', 'Timing only'], ['local', 'Local models only'], ['local-cloud', 'Local and cloud']]) {
    for (const model of [LOCAL, CLOUD]) await turn(setting, label, model);
  }
  await page.screenshot({ path: path.join(outDir, 'privacy-control.png') });

  // ---- the explanation under Local and cloud
  check('the plain line under Local and cloud',
    (await chat.locator('.daw__chat-privacy-explain').innerText()) === 'Lyrics and timing may go to the model you choose, including cloud models. Audio never leaves this computer.');

  // ---- it survives a reload: it is saved on the server, not in the page
  await page.reload();
  await page.goto(`${base}/#/studio/arrangement`);
  await page.locator('.daw__producer .daw__chat-privacy').first().waitFor();
  await page.waitForFunction(() => document.querySelector('.daw__producer .daw__chat-privacy')?.dataset.loaded === 'true');
  const afterReload = await page.locator('.daw__producer .daw__chat-seg[aria-pressed="true"]').allInnerTexts();
  check('the setting survives a reload', JSON.stringify(afterReload) === '["Local and cloud"]', afterReload);

  // ---- keyboard: Tab to a segment, Space or Enter chooses it
  await page.locator('.daw__producer .daw__chat-seg').first().focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('.daw__producer .daw__chat-seg[aria-pressed="true"]')?.textContent === 'Local models only');
  check('Space on the focused segment chooses it', (await savedSetting()) === 'local', await savedSetting());
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.daw__producer .daw__chat-seg[aria-pressed="true"]')?.textContent === 'Timing only');
  check('Enter on the focused segment chooses it', (await savedSetting()) === 'off', await savedSetting());
  check('every segment is a native button with aria-pressed', await page.locator('.daw__producer .daw__chat-seg').evaluateAll((bs) => bs.length === 3 && bs.every((b) => b.tagName === 'BUTTON' && b.hasAttribute('aria-pressed'))));
  const sizes = await page.locator('.daw__producer .daw__chat-seg').evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().height)));
  check('each segment is at least 44 px high', sizes.every((h) => h >= 44), sizes);

  check('no page errors', pageErrors.length === 0, pageErrors);
} catch (err) {
  check('the journey ran to the end', false, String(err?.stack || err));
  console.log(serverLog.join('').split('\n').slice(-25).join('\n'));
} finally {
  await cleanup();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
