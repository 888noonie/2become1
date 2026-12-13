// The Living Score pop-out window. Usage: node tests/browser/living_score.js http://127.0.0.1:8813 <screenshot dir>
// Requires the disposable Full House fixture on a scratch Studio (never port 8765).
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';
const base = process.argv[2];
const out = process.argv[3];
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || base.endsWith(':8765')) throw Error('Use scratch Studio.');
if (!out) throw Error('Give a screenshot directory.');
const browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--disable-audio-output', '--mute-audio'] });
const words = Array.from({ length: 40 }, (_, i) => ({ w: 'Moon' + i, start: 30 + i * 3, end: 31 + i * 3, p: i % 7 === 3 ? 0.3 : 1 }));
async function studio(context, { blockPopups = false } = {}) {
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // No request interception anywhere: a Playwright route (context or page) stalls stylesheet loads in about:blank popups.
  if (blockPopups) await page.addInitScript(() => { window.open = () => null; });
  await page.goto(base + '/#/studio/arrangement');
  await page.click('.daw__import > summary');
  await page.waitForFunction(() => document.querySelectorAll('.daw__import-row--A select[aria-label^="Track"] option').length > 1);
  const pick = async (group, title, from) => {
    const value = await page.$eval(`.daw__import-row--${group} select[aria-label^="Track"]`, (sel, t) => [...sel.options].find((o) => o.text.includes(t))?.value, title);
    await page.selectOption(`.daw__import-row--${group} select[aria-label^="Track"]`, value);
    await page.selectOption(`.daw__import-row--${group} select[aria-label^="Section length"]`, '60');
    await page.fill(`.daw__import-row--${group} input[type=number]`, String(from));
    await page.click(`.daw__bring--${group}`);
    await page.waitForFunction((g) => !document.querySelector(`.daw__bring--${g}`).disabled, group, { timeout: 120000 });
  };
  // Seed timed words through the real API (scratch data dir) BEFORE any stem is brought in: the
  // Studio reads a vocal's words once when it arrives, so a later PUT would never be seen.
  await page.evaluate(async (list) => {
    const tracks = await (await fetch('/api/tracks')).json();
    const items = Array.isArray(tracks) ? tracks : tracks.items;
    for (const t of items) {
      const stems = await (await fetch(`/api/tracks/${encodeURIComponent(t.id)}/stems`)).json();
      const ids = new Set((stems.variants || []).filter((v) => v.name === 'vocals').map((v) => v.stem_set_id));
      for (const id of ids) {
        const res = await fetch(`/api/stem-sets/${encodeURIComponent(id)}/lyrics`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words: list }) });
        if (!res.ok) throw Error('seed failed ' + res.status);
      }
    }
  }, words);
  await pick('A', 'Midnight Circuit', 30);
  await pick('B', 'Paper Lanterns', 30);
  await page.waitForFunction(() => document.querySelectorAll('.daw__lyric-controls option').length === 2);
  await page.click('.daw__lyric-controls > summary');
  return { page, errors };
}
const contexts = [];
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  contexts.push(context);
  const { page, errors } = await studio(context);
  const mutedA = () => page.evaluate(() => window.__arrangement.session.state.tracks[1].mute);
  const stateJson = () => page.evaluate(() => JSON.stringify(window.__arrangement.session.state));
  const audioContexts = () => page.evaluate(() => window.__arrangement.session.ctx ?? null);

  // Open from the Lyric Lens section: a real second page.
  const launch = page.getByRole('button', { name: 'Open Living Score', exact: true });
  const [popup] = await Promise.all([context.waitForEvent('page'), launch.click()]);
  await popup.waitForSelector('.score__grid');
  assert.equal(await popup.title(), 'Living Score — 2Become1');
  assert.ok(popup !== page);
  assert.equal(await page.locator('.score').count(), 0, 'the node left the Studio page');
  assert.equal(await popup.locator('.score').count(), 1);
  await popup.waitForFunction(() => document.querySelectorAll('.score__head').length === 2);
  const heads = await popup.locator('.score__head').allInnerTexts();
  assert.equal(heads.length, 2, 'one column per vocal source');
  for (const h of heads) assert.match(h, /Vocals/);
  await popup.waitForSelector('.score__cell:not(.is-empty)'); // words arrive from the real GET, then the score re-renders
  const bars = await popup.locator('.score__bar-no').count();
  assert.ok(bars >= 8, 'bars on the shared axis: ' + bars);
  assert.ok((await popup.locator('.score__cell:not(.is-empty)').count()) > 0, 'words are placed');
  assert.ok((await popup.locator('.score__word.is-unsure').count()) > 0, 'unsure words are styled');
  assert.ok((await popup.locator('.score__cell.is-empty').count()) > 0, 'empty bars stay');
  await popup.screenshot({ path: out + '/popup.png' });
  // every column: same number of rows, same top for the same bar
  const tops = await popup.evaluate(() => {
    const byCol = {};
    for (const c of document.querySelectorAll('.score__cell')) (byCol[c.dataset.column] ??= []).push(Math.round(c.getBoundingClientRect().top));
    return Object.values(byCol);
  });
  assert.equal(tops.length, 2);
  assert.deepEqual(tops[0], tops[1], 'both columns share one bar grid');
  const status = await page.locator('.daw__score-launch [role=status]').innerText();
  assert.equal(status, 'The Living Score is open in its own window.');
  // Opening again focuses; no third page.
  await launch.click();
  assert.equal(context.pages().length, 2);
  await page.screenshot({ path: out + '/main-while-popped.png' });
  await popup.screenshot({ path: out + '/popup.png' });

  // Resize from either edge, bar rows unchanged.
  const width = id => popup.evaluate((c) => document.querySelector(`.score__head[data-column="${c}"]`).getBoundingClientRect().width, id);
  const colId = await popup.locator('.score__head').first().getAttribute('data-column');
  const startH = popup.locator(`.score__handle--start[data-column="${colId}"]`);
  const endH = popup.locator(`.score__handle--end[data-column="${colId}"]`);
  const w0 = await width(colId);
  await endH.focus();
  await popup.keyboard.press('ArrowRight');
  assert.equal(Math.round(await width(colId)), Math.round(w0) + 16);
  await startH.focus();
  await popup.keyboard.press('ArrowLeft');
  assert.equal(Math.round(await width(colId)), Math.round(w0) + 32);
  const bb = await endH.boundingBox();
  await popup.mouse.move(bb.x + 4, bb.y + 8);
  await popup.mouse.down();
  await popup.mouse.move(bb.x + 64, bb.y + 8, { steps: 4 });
  await popup.mouse.up();
  assert.ok((await width(colId)) > w0 + 80, 'pointer drag widened the column');
  const tops2 = await popup.evaluate(() => {
    const byCol = {};
    for (const c of document.querySelectorAll('.score__cell')) (byCol[c.dataset.column] ??= []).push(Math.round(c.getBoundingClientRect().top));
    return Object.values(byCol);
  });
  assert.deepEqual(tops2[0], tops2[1]);

  // Ctrl+Z in the popup undoes an edit made in the main window.
  assert.equal(await mutedA(), false);
  const afterScore = await stateJson();
  await page.click('button[aria-label="Mute A Drums"]');
  assert.equal(await mutedA(), true);
  await popup.bringToFront();
  await popup.locator('.score__body').click({ position: { x: 5, y: 5 } });
  await popup.keyboard.press('Control+z');
  await page.waitForFunction(() => window.__arrangement.session.state.tracks[1].mute === false);
  assert.equal(await stateJson(), afterScore, 'undo restored the project exactly');
  await popup.keyboard.press('Control+Shift+Z');
  await page.waitForFunction(() => window.__arrangement.session.state.tracks[1].mute === true);
  await popup.keyboard.press('Control+z');
  await page.waitForFunction(() => window.__arrangement.session.state.tracks[1].mute === false);
  assert.ok(!/living|width/i.test(await stateJson()), 'view state never enters ProjectState');
  assert.equal(await audioContexts(), null, 'no AudioContext was created by opening or typing');

  // Space in the popup starts and stops playback in the MAIN window (one transport); the popup makes no audio.
  const playing = () => page.evaluate(() => window.__arrangement.session.isPlaying());
  assert.equal(await playing(), false);
  await popup.locator('.score__body').click({ position: { x: 5, y: 5 } });
  await popup.keyboard.press('Space');
  await page.waitForFunction(() => window.__arrangement.session.isPlaying() === true);
  await popup.keyboard.press('Space');
  await page.waitForFunction(() => window.__arrangement.session.isPlaying() === false);

  // Dock brings the same content back into the Studio page.
  await popup.getByRole('button', { name: 'Dock', exact: true }).click();
  await page.waitForSelector('.score-dock .score__grid');
  assert.equal(await page.locator('.score__head').count(), 2);
  await page.waitForFunction(() => window.__arrangement && true);
  await popup.waitForEvent('close').catch(() => {});
  assert.equal(popup.isClosed(), true, 'the empty popup is closed');
  assert.equal(await page.locator('.daw__score-launch [role=status]').innerText(), 'The Living Score is docked here.');
  await page.locator('.score-dock').scrollIntoViewIfNeeded();
  await page.screenshot({ path: out + '/docked.png' });
  // Pop out again from the dock; then close the popup window itself.
  const [again] = await Promise.all([context.waitForEvent('page'), page.getByRole('button', { name: 'Pop out', exact: true }).click()]);
  await again.waitForSelector('.score__grid');
  assert.equal(await page.locator('.score-dock').count(), 0);
  await again.close();
  await page.waitForFunction(() => document.querySelector('.daw__score-launch [role=status]').textContent.startsWith('Opens in its own window'));
  assert.equal(await page.locator('.score').count(), 0, 'closing the popup closed the score');
  const [popup3] = await Promise.all([context.waitForEvent('page'), page.getByRole('button', { name: 'Open Living Score', exact: true }).click()]);
  await popup3.waitForSelector('.score__grid');
  // Studio navigation leaves the popup alone.
  await page.evaluate(() => { location.hash = '#/library'; });
  await page.waitForTimeout(300);
  assert.equal(popup3.isClosed(), false);
  assert.equal(await popup3.locator('.score__head').count(), 2);
  await page.evaluate(() => { location.hash = '#/studio/arrangement'; });
  // Page unload closes the popup.
  await page.reload();
  await popup3.waitForEvent('close', { timeout: 5000 }).catch(() => {});
  assert.equal(popup3.isClosed(), true, 'main page unload closed the popup');
  assert.deepEqual(errors, []);

  // A blocked popup docks with the message.
  const blockedContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  contexts.push(blockedContext);
  const blocked = await studio(blockedContext, { blockPopups: true });
  await blocked.page.getByRole('button', { name: 'Open Living Score', exact: true }).click();
  await blocked.page.waitForSelector('.score-dock .score__grid');
  assert.equal(blockedContext.pages().length, 1);
  assert.equal(await blocked.page.locator('.daw__score-launch [role=status]').innerText(), 'Your browser blocked the window, so the score is docked here.');
  await blocked.page.locator('.score-dock').scrollIntoViewIfNeeded();
  await blocked.page.screenshot({ path: out + '/blocked-docked.png' });
  assert.deepEqual(blocked.errors, []);
  console.log('Living Score window passed');
} finally { await browser.close(); }
