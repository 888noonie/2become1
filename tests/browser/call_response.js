#!/usr/bin/env node
// OPERATION THE LIVING SCORE, step 3: CALL & RESPONSE in the real Studio.
//
//   node tests/browser/call_response.js [<screenshot dir>]
//
// Starts its OWN Studio on 127.0.0.1:8815 over a FRESH COPY of the QA data (never
// port 8765, never ~/.local/share/2become1), drives Chromium with audio output
// disabled and muted, and stops the server by PID. Needs the pure engine
// (js/arrangement/call-response.js) on the branch.
//
//   env CR_DATA_SRC   the QA data to copy (default: the scratchpad's qa-data)
//   env CR_KEEP=1     keep the data copy and the server log
//   env CR_MODEL=<name>  ALSO run journey 4 with a REAL Producer model on the
//                        agent route (e.g. deepseek-v4.1-flash:1214-cloud through
//                        the loopback daemon). Opt-in: a model's choice is not
//                        deterministic, so the journey reports what it did.
//
// Journey 1: seed Lens words for BOTH tracks' vocals (phrases with real gaps)
//   BEFORE bring-in; bring in two tracks; Call & Response; Hear it; Hear mine;
//   Hear it; Keep; Undo. Each step compares the project with what it must be.
// Journey 2: press the sentence: the Living Score opens, the opening is lit on
//   the call and answer columns, the call phrase is marked, the instrument
//   columns dim; Escape clears. Popped out and docked. Screenshots.
// Journey 3: the declined case: one voice only. The reply is honest, nothing placed.
//
// No model is called. Headless runs prove structure, not taste.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const WEB = join(ROOT, '.venv/bin/twobecomeone');
const PORT = 8815;
const BASE = `http://127.0.0.1:${PORT}`;
const SRC = process.env.CR_DATA_SRC ?? '/tmp/claude-1000/s/653797215754/scratchpad/qa-data';
const work = mkdtempSync(join(tmpdir(), 'cr-studio-'));
const DATA = join(work, 'data');
const SHOTS = resolve(process.argv[2] ?? process.env.CR_SHOTS ?? join(tmpdir(), 'cr-studio-shots'));
mkdirSync(SHOTS, { recursive: true });
if (!existsSync(SRC)) throw new Error(`No QA data at ${SRC}`);
if (PORT === 8765) throw new Error('Never port 8765.');

// ---- phrases in ABSOLUTE stem seconds, matched to where the QA vocals REALLY sound ----
// Measured with ffmpeg silencedetect (-48 dB, 0.5 s) over 30-90 s of each vocal stem:
//   Midnight Circuit sings 35.0-39.8, 45.0-49.8 and 55.0-90 continuously.
//   Paper Lanterns sings 30.0-34.56, 40.0-46.0 and 51.43-90 continuously.
// Midnight Circuit has more phrases, so it is the call voice by the engine's default.
// The two voices interlock, so the only stretch where both are measured silent is 49.8-51.43 s,
// right after the call's "we were never lost" phrase. The engine must find that opening, and
// the one answer short enough to fit it is a two-word phrase sung by Paper Lanterns at 75 s, far
// from the opening (so it is not a repeat). A transcript that disagreed with the audio would
// make the engine decline honestly ("another voice was still sounding"), as it did before.
const span = (start, end, text) => {
  const ws = text.split(' ');
  const step = (end - start) / ws.length;
  return ws.map((w, i) => ({ w, start: +(start + i * step).toFixed(2), end: +(start + (i + 1) * step - 0.04).toFixed(2), p: 0.92 }));
};
const CALL_WORDS = [
  ...span(35.0, 39.8, 'I remember how the light came in'),
  ...span(45.0, 49.8, 'we were never lost in the dark'),
  ...span(55.0, 60.0, 'hold the line now until the end'),
  ...span(60.7, 66.0, 'of every road we know'),
  ...span(66.7, 72.0, 'and the city lights keep turning'),
  ...span(72.7, 78.0, 'over and over in the rain'),
  ...span(78.7, 84.0, 'so we drive until the morning'),
  ...span(84.7, 90.0, 'comes to find us here'),
];
const ANSWER_WORDS = [
  ...span(30.0, 34.56, 'paper lanterns in the sky'),
  ...span(40.0, 46.0, 'we were young and we were free'),
  ...span(51.43, 74.0, 'every night we lit a light and let it go above the water where the river bends'),
  ...span(75.0, 75.7, 'hold on'),
  ...span(76.8, 90.0, 'we will follow where the lanterns go tonight'),
];

let server = null;
let serverLog = '';
const browsers = [];
async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const pid = server.pid;
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  for (let i = 0; i < 50 && server.exitCode === null; i += 1) await new Promise((r) => setTimeout(r, 100));
  if (server.exitCode === null) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

async function until(fn, label, ms = 30000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (err) { last = err; }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ''}`);
}

async function openStudio(context, { bring = ['A', 'B'] } = {}) {
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${BASE}/#/studio/arrangement`);
  await page.click('.daw__import > summary');
  await page.waitForFunction(() => document.querySelectorAll('.daw__import-row--A select[aria-label^="Track"] option').length > 1);
  // Lens words go in through the real API BEFORE any stem is brought in: the Studio reads a
  // vocal's words once when it arrives (as tests/browser/living_score.js does).
  await page.evaluate(async ({ call, answer }) => {
    const tracks = await (await fetch('/api/tracks')).json();
    for (const t of Array.isArray(tracks) ? tracks : tracks.items) {
      const name = String(t.name ?? t.display_name ?? t.title ?? '');
      const words = name.includes('Midnight Circuit') ? call : name.includes('Paper Lanterns') ? answer : null;
      if (!words) continue;
      const stems = await (await fetch(`/api/tracks/${encodeURIComponent(t.id)}/stems`)).json();
      const ids = new Set((stems.variants || []).filter((v) => v.name === 'vocals').map((v) => v.stem_set_id));
      for (const id of ids) {
        const res = await fetch(`/api/stem-sets/${encodeURIComponent(id)}/lyrics`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words }) });
        if (!res.ok) throw new Error(`seeding words failed: ${res.status}`);
      }
    }
  }, { call: CALL_WORDS, answer: ANSWER_WORDS });
  const pick = async (group, title) => {
    const value = await page.$eval(`.daw__import-row--${group} select[aria-label^="Track"]`, (sel, t) => [...sel.options].find((o) => o.text.includes(t))?.value, title);
    assert.ok(value, `track ${title} is in the QA data`);
    await page.selectOption(`.daw__import-row--${group} select[aria-label^="Track"]`, value);
    await page.selectOption(`.daw__import-row--${group} select[aria-label^="Section length"]`, '60');
    await page.fill(`.daw__import-row--${group} input[type=number]`, '30');
    await page.click(`.daw__bring--${group}`);
    await page.waitForFunction((g) => !document.querySelector(`.daw__bring--${g}`).disabled, group, { timeout: 120000 });
  };
  if (bring.includes('A')) await pick('A', 'Midnight Circuit');
  if (bring.includes('B')) await pick('B', 'Paper Lanterns');
  // The Studio reads a vocal's words when the Lyric Lens asks for them: open it, and look at each
  // vocal once so both transcripts are loaded before the engine reads them.
  await page.click('.daw__lyric-controls > summary');
  const voices = bring.length;
  await page.waitForFunction((n) => document.querySelectorAll('.daw__lyric-controls option').length === n, voices);
  for (let i = 0; i < voices; i += 1) {
    await page.selectOption('.daw__lyric-controls select', { index: i });
    await page.waitForFunction(() => document.querySelector('.daw__lyric-controls textarea').value.length > 20, null, { timeout: 15000 });
  }
  // The button follows the lanes on the Producer's own poll.
  await page.waitForFunction(() => { const b = [...document.querySelectorAll('.daw__producer button')].find((x) => x.textContent === 'Call & Response'); return b && !b.disabled; }, null, { timeout: 15000 });
  return { page, errors };
}

const idea = (page) => page.evaluate(() => [...window.__arrangement.session.state.clips].filter((c) => String(c.id).startsWith('idea-cr-')).map((c) => ({ id: c.id, lane: c.trackIndex, start: c.timelineStartBeat, duration: c.durationBeats })));
const project = (page) => page.evaluate(() => JSON.stringify({ clips: window.__arrangement.session.state.clips, assets: window.__arrangement.session.state.assets, tracks: window.__arrangement.session.state.tracks }));
const lastLine = (page) => page.evaluate(() => { const li = [...document.querySelectorAll('.daw__talk-log > li')].at(-1); return li?.firstChild?.textContent ?? ''; });
const button = (page, name) => page.locator('.daw__producer button', { hasText: new RegExp(`^${name.replace(/[&]/g, '\\&')}$`) }).first();

try {
  cpSync(SRC, DATA, { recursive: true });
  server = spawn(WEB, ['web', '--host', '127.0.0.1', '--port', String(PORT), '--data-dir', DATA], {
    cwd: ROOT,
    env: { ...process.env, PYTHONPATH: join(ROOT, 'src'), ...(process.env.CR_MODEL ? { TWOBECOMEONE_PRODUCER_MODEL: process.env.CR_MODEL, TWOBECOMEONE_PRODUCER_AGENT: '1' } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (c) => { serverLog += c; });
  server.stderr.on('data', (c) => { serverLog += c; });
  await until(async () => (await fetch(`${BASE}/api/health`)).ok, 'the Studio to answer', 45000);

  const browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--disable-audio-output', '--mute-audio'] });
  browsers.push(browser);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  // ================================================================ journey 1: Hear it ... Undo
  const { page, errors } = await openStudio(context);
  const original = await project(page);
  await button(page, 'Call & Response').click();
  await until(async () => (await page.locator('.daw__cr-card:not([hidden])').count()) > 0
    || /placed nothing/.test(await lastLine(page)), 'an answer or an honest decline', 60000);
  if (await page.locator('.daw__cr-card[hidden]').count()) {
    throw new Error(`The engine declined on the seeded QA songs: "${await lastLine(page)}". Seed more room (phrase gaps) or check the engine.`);
  }
  const sentence = (await page.locator('.daw__cr-sentence').innerText()).trim();
  assert.ok(sentence.length > 20, 'the card shows a sentence');
  assert.match(sentence, /answer/i, 'the sentence names the answer');
  assert.equal(await project(page), original, 'nothing changes before Hear it');
  assert.deepEqual(await idea(page), [], 'nothing placed before Hear it');
  await page.screenshot({ path: join(SHOTS, '1-offered.png') });

  await button(page, 'Hear it').click();
  await until(async () => (await idea(page)).length === 1, 'Hear it to add exactly one clip');
  const placed = (await idea(page))[0];
  assert.match(placed.id, /^idea-cr-/);
  assert.equal((await page.evaluate(() => window.__arrangement.session.state.clips.length)), JSON.parse(original).clips.length + 1, 'exactly one clip was added');
  await button(page, 'Hear mine').click();
  await until(async () => (await project(page)) === original, 'Hear mine to restore the arrangement exactly');
  await button(page, 'Hear it').click();
  await until(async () => (await idea(page)).length === 1, 'Hear it again');
  await button(page, 'Keep it').click();
  await until(async () => (await button(page, 'Undo').count()) > 0, 'Keep');
  assert.equal((await idea(page)).length, 1, 'Keep keeps the clip');
  await button(page, 'Undo').click();
  await until(async () => (await project(page)) === original, 'Undo to restore the arrangement exactly');
  assert.equal(await page.evaluate(() => window.__arrangement.session.ctx ?? null), null, 'no AudioContext was made');

  // ================================================================ journey 2: the sentence lights the opening
  await button(page, 'Call & Response').click();
  await page.waitForSelector('.daw__cr-card:not([hidden]) .daw__cr-sentence');
  const [popup] = await Promise.all([context.waitForEvent('page'), page.locator('.daw__cr-sentence').click()]);
  await popup.waitForSelector('.score__opening');
  const lit = await page.evaluate(() => window.__arrangement.session.livingScore.content().highlighted());
  assert.equal(lit.lanes.length, 2, 'the call and the answer lanes');
  assert.notEqual(lit.callLane, lit.answerLane);
  assert.ok(lit.toBeat > lit.fromBeat);
  for (const lane of lit.lanes) assert.ok(await popup.locator(`.score__cell[data-column="L${lane}"] .score__opening`).count() >= 1, `opening lit on lane ${lane}`);
  assert.ok(await popup.locator(`.score__cell[data-column="L${lit.callLane}"] .score__callphrase`).count() >= 1, 'the call phrase is marked');
  assert.equal(await popup.locator(`.score__cell[data-column="L${lit.answerLane}"] .score__callphrase`).count(), 0, 'only on the call column');
  const dimmed = await popup.locator('.score__head.is-hl-dim').count();
  assert.equal(dimmed, 8 - 2, 'every other column is dimmed');
  assert.match(await popup.locator('.score__highlight-note').innerText(), /^Lit: the opening in bar/);
  const row = await popup.evaluate((beat) => {
    const bar = Math.floor(beat / 4) + 1;
    const cell = document.querySelector(`.score__cell[data-bar="${bar}"]`);
    const body = document.querySelector('.score__body');
    const c = cell.getBoundingClientRect(); const b = body.getBoundingClientRect();
    return { inView: c.bottom > b.top && c.top < b.bottom, bar, c: [c.top, c.bottom], b: [b.top, b.bottom], st: body.scrollTop, sh: body.scrollHeight, ch: body.clientHeight, cells: document.querySelectorAll('.score__cell').length };
  }, lit.fromBeat);
  assert.ok(row.inView, `the score scrolled to bar ${row.bar}: ${JSON.stringify(row)}`);
  await popup.bringToFront();
  await popup.screenshot({ path: join(SHOTS, '2-highlight-popped.png') });
  await popup.keyboard.press('Escape');
  await until(async () => (await popup.locator('.score__opening').count()) === 0, 'Escape to clear the popped highlight');
  assert.equal(await popup.locator('.is-hl-dim').count(), 0);

  // The sentence is a button: reachable and pressed from the keyboard. Docked this time.
  await popup.getByRole('button', { name: 'Dock', exact: true }).click();
  await page.waitForSelector('.score-dock .score__grid');
  await page.locator('.daw__cr-sentence').focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('.score-dock .score__opening');
  assert.ok(await page.locator('.score-dock .score__callphrase').count() >= 1);
  await page.locator('.score-dock').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(SHOTS, '3-highlight-docked.png') });
  await page.keyboard.press('Escape');
  await until(async () => (await page.locator('.score-dock .score__opening').count()) === 0, 'Escape to clear the docked highlight');
  await page.waitForTimeout(100);
  // Try another walks to the next answer or says there is none; either way nothing is forced.
  await page.locator('.daw__cr-card .button').click();
  await until(async () => /last answer I would stand behind|Idea:|Hearing the next/.test(await lastLine(page)) || (await page.locator('.daw__cr-sentence').innerText()) !== sentence, 'Try another to answer');
  await button(page, 'Reject').click();
  await until(async () => (await project(page)) === original, 'Reject leaves the project as it was');
  assert.deepEqual(errors, [], `page errors: ${errors.join(' | ')}`);

  // ================================================================ journey 3: the declined case
  const second = await openStudio(context, { bring: ['A'] });
  const before = await project(second.page);
  await button(second.page, 'Call & Response').click();
  await until(async () => /placed nothing/.test(await lastLine(second.page)), 'an honest decline', 30000);
  assert.equal(await project(second.page), before, 'nothing was placed');
  assert.equal(await second.page.locator('.daw__cr-card:not([hidden])').count(), 0, 'no idea card');
  assert.equal(await second.page.locator('.daw__producer button', { hasText: /^Hear it$/ }).first().isDisabled(), true);
  const reason = await lastLine(second.page);
  assert.ok(reason.length > 20, `the decline gives a reason: ${reason}`);
  await second.page.screenshot({ path: join(SHOTS, '4-declined.png') });
  assert.deepEqual(second.errors, [], `page errors: ${second.errors.join(' | ')}`);

  // ================================================================ journey 4 (opt-in): a real model
  // Words that are NOT the typed Call & Response keywords, so only the model can choose the tool.
  let model = null;
  if (process.env.CR_MODEL) {
    const third = await openStudio(context);
    const start = await project(third.page);
    const agentCalls = [];
    third.page.on('request', (r) => { if (r.url().endsWith('/api/producer/agent')) agentCalls.push(JSON.parse(r.postData() || '{}')); });
    const linesBefore = await third.page.locator('.daw__talk-log > li').count();
    await third.page.fill('.daw__talk-input', 'Find a gap where the singer on B can reply to a line the singer on A just sang. Do not play anything.');
    await third.page.locator('.daw__talk button[type=submit]').click();
    await until(async () => (await third.page.locator('.daw__talk-log > li').count()) >= linesBefore + 2
      && !(await third.page.locator('.daw__talk button[type=submit]').isDisabled()), 'the model to answer', 240000);
    await third.page.waitForTimeout(1500);
    const card = await third.page.locator('.daw__cr-card:not([hidden])').count();
    const replyLines = await third.page.evaluate(() => [...document.querySelectorAll('.daw__talk-log > li')].map((li) => li.textContent.trim()).slice(-4));
    model = {
      model: process.env.CR_MODEL,
      agentRequests: agentCalls.length,
      cardOffered: card > 0,
      sentence: card ? (await third.page.locator('.daw__cr-sentence').innerText()).trim() : null,
      nothingPlacedBeforeHearIt: (await project(third.page)) === start,
      replyLines,
      historyRoles: agentCalls.map((b) => (b.history || []).map((h) => h.role)),
    };
    await third.page.screenshot({ path: join(SHOTS, '5-real-model.png') });
    assert.ok(agentCalls.length >= 1, 'the request went to the agent route');
    assert.ok(model.nothingPlacedBeforeHearIt, 'a model turn places nothing before Hear it');
    assert.deepEqual(third.errors, [], `page errors: ${third.errors.join(' | ')}`);
  }

  console.log(JSON.stringify({ ok: true, sentence, declined: reason, model, screenshots: SHOTS }, null, 2));
} finally {
  for (const b of browsers) await b.close().catch(() => {});
  await stopServer();
  if (process.env.CR_KEEP === '1') writeFileSync(join(work, 'server.log'), serverLog);
  else rmSync(work, { recursive: true, force: true });
}
