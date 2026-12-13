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
  await popup.waitForFunction(() => document.querySelectorAll('.score__head').length === 8);
  const heads = await popup.locator('.score__head').allInnerTexts();
  assert.equal(heads.length, 8, 'one column per lane, both banks');
  assert.deepEqual(await popup.locator('.score__head').evaluateAll((els) => els.map((e) => e.dataset.role)), ['vocals', 'drums', 'bass', 'other', 'vocals', 'drums', 'bass', 'other']);
  assert.deepEqual(await popup.locator('.score__head').evaluateAll((els) => els.map((e) => e.dataset.bank)), ['A', 'A', 'A', 'A', 'B', 'B', 'B', 'B']);
  for (const [i, role] of ['Vocals', 'Drums', 'Bass', 'Other'].entries()) assert.match(heads[i], new RegExp(role));
  await popup.waitForSelector('.score__word'); // words arrive from the real GET, then the score re-renders
  const bars = await popup.locator('.score__bar-no').count();
  assert.ok(bars >= 8, 'bars on the shared axis: ' + bars);
  assert.ok((await popup.locator('.score__word').count()) > 0, 'words are placed');
  assert.ok((await popup.locator('.score__word.is-unsure').count()) > 0, 'unsure words are styled');
  assert.ok((await popup.locator('.score__cell.is-empty').count()) > 0, 'empty bars stay');

  // ---- the canvas: a drawn silhouette in every column (pixel check), sized with the POPUP's ratio ----
  const inked = (page_, col) => page_.evaluate((c) => {
    let best = 0;
    for (const cv of document.querySelectorAll(`canvas[data-column="${c}"]`)) {
      const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 16) n += 1;
      best = Math.max(best, n);
    }
    return best;
  }, col);
  const ids = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'];
  await popup.waitForFunction(() => document.querySelectorAll('canvas.score__canvas').length >= 8);
  for (const id of ids) assert.ok((await inked(popup, id)) > 200, `column ${id} has a drawn silhouette`);
  const dprs = await popup.evaluate(() => [window.devicePixelRatio, document.querySelector('canvas.score__canvas').height / 71]);
  assert.equal(dprs[1], dprs[0], 'canvas pixels follow the host window ratio');
  assert.ok((await popup.locator('canvas.score__canvas').count()) < 8 * 60, 'only the viewport rows are canvases');
  await popup.screenshot({ path: out + '/popup-combined.png' });
  await popup.screenshot({ path: out + '/popup.png' });
  // every column: same number of rows, same top for the same bar
  const tops = await popup.evaluate(() => {
    const byCol = {};
    for (const c of document.querySelectorAll('.score__cell')) (byCol[c.dataset.column] ??= []).push(Math.round(c.getBoundingClientRect().top));
    return Object.values(byCol);
  });
  assert.equal(tops.length, 8);
  for (const t of tops) assert.deepEqual(t, tops[0], 'every column shares one bar grid');
  const status = await page.locator('.daw__score-launch [role=status]').innerText();
  assert.equal(status, 'The Living Score is open in its own window.');
  // Opening again focuses; no third page.
  await launch.click();
  assert.equal(context.pages().length, 2);
  await page.screenshot({ path: out + '/main-while-popped.png' });
  await popup.screenshot({ path: out + '/popup.png' });

  // ---- ghost: drums drawn behind the vocal column (pixel check) ----
  const drumsRgb = await popup.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = getComputedStyle(document.documentElement).getPropertyValue('--color-role-drums').trim();
    document.body.append(probe);
    const m = /(\d+), (\d+), (\d+)/.exec(getComputedStyle(probe).color);
    probe.remove();
    return m.slice(1).map(Number);
  });
  const drumPixels = (page_, col) => page_.evaluate(([c, rgb]) => {
    let n = 0;
    for (const cv of document.querySelectorAll(`canvas[data-column="${c}"]`)) {
      const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] > 8 && Math.abs(d[i] - rgb[0]) < 12 && Math.abs(d[i + 1] - rgb[1]) < 12 && Math.abs(d[i + 2] - rgb[2]) < 12) n += 1;
      }
    }
    return n;
  }, [col, drumsRgb]);
  assert.ok((await popup.locator('.score__ghost[aria-pressed="true"]').count()) === 0, 'ghosts default to none');
  assert.equal(await drumPixels(popup, 'L0'), 0, 'no drums colour on the vocal column yet');
  const ownBefore = await inked(popup, 'L0');
  await popup.locator('.score__ghost[data-column="L1"]').click();
  assert.equal(await popup.locator('.score__ghost[data-column="L1"]').getAttribute('aria-pressed'), 'true');
  await popup.waitForFunction(() => document.querySelector('.score__ghost[data-column="L1"]').getAttribute('aria-pressed') === 'true');
  assert.ok((await drumPixels(popup, 'L0')) > 100, 'the drums ghost shows on the vocal column');
  assert.ok((await inked(popup, 'L0')) > ownBefore, 'in addition to the vocal silhouette');
  // keyboard: a ghost toggles with Space/Enter on the focused button
  await popup.locator('.score__ghost[data-column="L2"]').focus();
  await popup.keyboard.press('Enter');
  assert.equal(await popup.locator('.score__ghost[data-column="L2"]').getAttribute('aria-pressed'), 'true');
  await popup.locator('.score__ghost[data-column="L2"]').click();
  assert.equal(await popup.locator('.score__ghost[data-column="L2"]').getAttribute('aria-pressed'), 'false');

  // ---- Words | Waves | Combined ----
  await popup.getByRole('button', { name: 'Waves', exact: true }).click();
  assert.equal(await popup.locator('.score__word').count(), 0, 'Waves hides words');
  assert.ok((await popup.locator('canvas.score__canvas').count()) > 0);
  await popup.waitForFunction(() => document.querySelectorAll('canvas.score__canvas').length >= 8);
  assert.ok((await drumPixels(popup, 'L0')) > 100, 'the ghost survives a view switch');
  await popup.screenshot({ path: out + '/popup-waves-ghost.png' });
  await popup.getByRole('button', { name: 'Words', exact: true }).click();
  assert.equal(await popup.locator('canvas.score__canvas').count(), 0, 'Words hides silhouettes');
  assert.ok((await popup.locator('.score__word').count()) > 0);
  await popup.getByRole('button', { name: 'Combined', exact: true }).click();
  await popup.waitForFunction(() => document.querySelectorAll('canvas.score__canvas').length >= 8 && document.querySelectorAll('.score__word').length > 0);
  await popup.locator('.score__ghost[data-column="L1"]').click();
  assert.equal(await drumPixels(popup, 'L0'), 0, 'ghost off again');

  // ---- Source | Arrangement ----
  await popup.getByRole('button', { name: 'Source', exact: true }).click();
  assert.match(await popup.locator('.score__basis').innerText(), /own file from its start/);
  assert.match(await popup.locator('.score__basis').innerText(), /estimated from peaks and project state/);
  await popup.waitForFunction(() => document.querySelector('canvas.score__canvas'));
  assert.ok((await inked(popup, 'L1')) > 100, 'the drums file is drawn from its own start');
  await popup.getByRole('button', { name: 'Arrangement', exact: true }).click();
  assert.match(await popup.locator('.score__basis').innerText(), /arrangement timeline/);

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
  for (const t of tops2) assert.deepEqual(t, tops2[0]);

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
  const stateBeforePlay = await stateJson();
  // A bar number sets the play cue only: no edit.
  const cueRevision = () => page.evaluate(() => window.__arrangement.session.edit.revision);
  const rev0 = await cueRevision();
  await popup.locator('.score__bar-no[data-bar="3"]').click();
  assert.equal(await page.evaluate(() => window.__arrangement.session.cueBeat), 8, 'bar 3 cues beat 8');
  assert.equal(await cueRevision(), rev0, 'not an edit');
  await popup.waitForFunction(() => document.querySelector('.score__grid').dataset.playRow === '3');
  await popup.locator('.score__bar-no[data-bar="1"]').click();
  await popup.waitForFunction(() => document.querySelector('.score__grid').dataset.playRow === '1');
  assert.equal(await popup.locator('.score__bar-no.is-playing-row').count(), 1);
  await popup.locator('.score__body').click({ position: { x: 5, y: 5 } });
  await popup.keyboard.press('Space');
  await page.waitForFunction(() => window.__arrangement.session.isPlaying() === true);
  await popup.waitForFunction(() => Number(document.querySelector('.score__grid').dataset.playRow) >= 2, null, { timeout: 15000 });
  const rowA = await popup.evaluate(() => Number(document.querySelector('.score__grid').dataset.playRow));
  const lineA = await popup.evaluate(() => parseFloat(document.querySelector('.score__playline').style.left));
  await popup.waitForTimeout(700);
  const lineB = await popup.evaluate(() => [Number(document.querySelector('.score__grid').dataset.playRow), parseFloat(document.querySelector('.score__playline').style.left)]);
  assert.ok(lineB[0] > rowA || lineB[1] !== lineA, 'the playhead moves while playing');
  assert.equal(await popup.locator('.score__bar-no.is-playing-row').count(), 1, 'one row highlighted');
  await popup.screenshot({ path: out + '/popup-playing.png' });
  await popup.keyboard.press('Space');
  await page.waitForFunction(() => window.__arrangement.session.isPlaying() === false);
  const stoppedRow = await popup.evaluate(() => document.querySelector('.score__grid').dataset.playRow);
  await popup.waitForTimeout(400);
  assert.equal(await popup.evaluate(() => document.querySelector('.score__grid').dataset.playRow), stoppedRow, 'the playhead holds when stopped');
  assert.ok(!/living|width|playRow/i.test(await stateJson()), 'view state never enters ProjectState');
  void stateBeforePlay;

  // Dock brings the same content back into the Studio page.
  await popup.getByRole('button', { name: 'Dock', exact: true }).click();
  await page.waitForSelector('.score-dock .score__grid');
  assert.equal(await page.locator('.score__head').count(), 8);
  await page.waitForFunction(() => document.querySelectorAll('.score-dock canvas.score__canvas').length >= 8);
  assert.ok((await inked(page, 'L1')) > 200, 'drawn again after Dock');
  await popup.waitForEvent('close').catch(() => {});
  assert.equal(popup.isClosed(), true, 'the empty popup is closed');
  assert.equal(await page.locator('.daw__score-launch [role=status]').innerText(), 'The Living Score is docked here.');
  await page.locator('.score-dock').scrollIntoViewIfNeeded();
  await page.screenshot({ path: out + '/docked.png' });
  // Pop out again from the dock; then close the popup window itself.
  const [again] = await Promise.all([context.waitForEvent('page'), page.getByRole('button', { name: 'Pop out', exact: true }).click()]);
  await again.waitForSelector('.score__grid');
  assert.equal(await page.locator('.score-dock').count(), 0);
  await again.waitForFunction(() => document.querySelectorAll('canvas.score__canvas').length >= 8);
  assert.ok((await inked(again, 'L3')) > 200, 'drawn again after Pop out');
  await again.close();
  await page.waitForFunction(() => document.querySelector('.daw__score-launch [role=status]').textContent.startsWith('Opens in its own window'));
  assert.equal(await page.locator('.score').count(), 0, 'closing the popup closed the score');
  const [popup3] = await Promise.all([context.waitForEvent('page'), page.getByRole('button', { name: 'Open Living Score', exact: true }).click()]);
  await popup3.waitForSelector('.score__grid');
  // Studio navigation leaves the popup alone.
  await page.evaluate(() => { location.hash = '#/library'; });
  await page.waitForTimeout(300);
  assert.equal(popup3.isClosed(), false);
  assert.equal(await popup3.locator('.score__head').count(), 8);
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

  // ---- performance: a 90-bar, 8-lane score built and scrolled in the real browser ----
  const perfPage = await context.newPage();
  await perfPage.goto(base + '/#/library');
  const perf = await perfPage.evaluate(async () => {
    const { mountScoreColumns } = await import('/assets/js/living-score/score-columns.js');
    const { createProject, makeAsset, makeClip } = await import('/assets/js/arrangement/project-state.js');
    const state = createProject({ masterBpm: 120 });
    const roles = ['vocals', 'drums', 'bass', 'other'];
    const n = 2000;
    const mk = (amp, k) => ({ bucketFrames: 4800, sampleRate: 48000,
      min: Float32Array.from({ length: n }, (_, i) => -amp * (0.2 + 0.8 * Math.abs(Math.sin(i * 0.07 * (k + 1))))),
      max: Float32Array.from({ length: n }, (_, i) => amp * (0.2 + 0.8 * Math.abs(Math.sin(i * 0.07 * (k + 1))))) });
    const store = new Map();
    for (let i = 0; i < 8; i += 1) {
      const role = roles[i % 4];
      const ref = `/perf/S${i}/audio?name=${role}`;
      store.set(ref, mk(0.8, i));
      state.assets[`a${i}`] = { ...makeAsset({ id: `a${i}`, name: role, durationSec: 190, bufferReference: ref, nativeBpm: null }), source: { stemSetId: `S${i}`, role, trackId: 't', title: `Perf ${i}` } };
      state.clips.push(makeClip({ id: `c${i}`, trackIndex: i, assetId: `a${i}`, timelineStartBeat: 0, durationBeats: 360, sourceOffsetSec: 0, stretchMode: 'manual', customStretchRatio: 1 }));
    }
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;background:#111;z-index:99999';
    document.body.append(host);
    const t0 = performance.now();
    const cols = mountScoreColumns({
      session: { state, playheadBeat: () => 0, isPlaying: () => false }, wordsFor: () => [], subscribeLyrics: () => () => {}, subscribeSession: () => () => {},
      peaksFor: (ref) => store.get(ref) ?? null, hostWindow: () => window, setCue: () => {},
    });
    host.append(cols.root);
    cols.root.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column';
    const mountMs = performance.now() - t0;
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(performance.now())));
    await frame();
    const first = cols.stats();
    let last = await frame();
    const gaps = [];
    const draws = [];
    const body = cols.body;
    const max = body.scrollHeight - body.clientHeight;
    for (let k = 0; k <= 60; k += 1) {
      body.scrollTop = (max * k) / 60;
      const t = performance.now();
      const now = await frame();
      draws.push(cols.stats().lastDrawMs);
      gaps.push(now - last);
      last = now;
      void t;
    }
    gaps.sort((a, b) => a - b);
    const result = {
      bars: cols.model().bars, lanes: cols.model().cols.length,
      mountMs: Math.round(mountMs * 10) / 10, buildScoreAndModelMs: Math.round(first.lastBuildMs * 10) / 10,
      firstDrawMs: Math.round(first.lastDrawMs * 10) / 10, canvasesAtOnce: cols.stats().canvases,
      scrollFrameMedianMs: Math.round(gaps[Math.floor(gaps.length / 2)] * 10) / 10, scrollFrameP95Ms: Math.round(gaps[Math.floor(gaps.length * 0.95)] * 10) / 10,
      worstDrawMs: Math.round(Math.max(...draws) * 10) / 10, drawMsMedian: Math.round(draws.sort((a, b) => a - b)[30] * 10) / 10,
    };
    cols.dispose();
    host.remove();
    return result;
  });
  console.log('PERF ' + JSON.stringify(perf));
  assert.equal(perf.bars, 90);
  assert.equal(perf.lanes, 8);
  assert.ok(perf.buildScoreAndModelMs < 300, 'buildScore for 90 bars x 8 lanes at quarter resolution: ' + perf.buildScoreAndModelMs);
  assert.ok(perf.worstDrawMs < 60, 'one scroll step draws in well under a frame budget of several: ' + perf.worstDrawMs);
  assert.ok(perf.canvasesAtOnce < 8 * 40);
  await perfPage.close();
  console.log('Living Score window passed');
} finally { await browser.close(); }
