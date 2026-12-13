// Requires the disposable Full House fixture. Stub timed words for the synthetic instruments.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';
const base = process.argv[2];
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || base.endsWith(':8765')) throw Error('Use scratch Studio.');
const browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--disable-audio-output', '--mute-audio'] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/api/stem-sets/*/lyrics', route => route.fulfill({ json: {
    words: Array.from({ length: 40 }, (_, i) => ({ w: 'Moon' + i, start: 30 + i * 3, end: 31 + i * 3, p: 1 })), note: 'Fixture',
  } }));
  await page.goto(base + '/#/studio/arrangement');
  const state = () => page.evaluate(() => JSON.stringify(window.__arrangement.session.state));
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
  await pick('A', 'Midnight Circuit', 30);
  await pick('B', 'Paper Lanterns', 30);
  const before = await state();
  const clip = page.locator('.daw__clip[data-lens]').first();
  await page.waitForFunction(() => document.querySelectorAll('.daw__lyric-controls option').length === 2);
  await clip.evaluate(el => el.scrollIntoView({block:'center', inline:'start'}));
  const bounds = await clip.boundingBox();
  await page.mouse.move(bounds.x + 56, bounds.y + 35);
  await page.waitForSelector('.lyric-lens__word');
  const bubble = await page.locator('.lyric-lens').boundingBox();
  await page.mouse.move(bubble.x + bubble.width / 2, bubble.y + 10);
  await page.mouse.down();
  assert.equal(await page.locator('.lyric-lens__bar').count(), 3);
  await page.mouse.move(bounds.x + 230, bounds.y + 35);
  await page.screenshot({ path: process.argv[3] + '/lens.png' });
  await page.mouse.up();
  assert.equal(await state(), before);
  await page.click('.daw__lyric-controls > summary');
  await page.getByText('Lead & backing', { exact: true }).click();
  await page.waitForSelector('.daw__lyric-controls :text("Press Hear it")');
  const press = text => page.locator('.daw__producer-card').getByRole('button', { name: text, exact: true }).click();
  await press('Hear it');
  assert.notEqual(await state(), before);
  await press('Hear mine');
  assert.equal(await state(), before);
  await press('Reject');
  await page.getByText('Duet', { exact: true }).click();
  await press('Hear it');
  assert.equal(JSON.parse(await state()).tracks.filter(t => t.gainPoints?.length).length, 2);
  await press('Hear mine');
  assert.equal(await state(), before);
  // A Save made during a slow transcription lands, and the late transcription does not replace it.
  await page.unroute('**/api/stem-sets/*/lyrics');
  let saved = null, release, held = false;
  const gate = new Promise(r => { release = r; });
  const seen = [];
  await page.route('**/api/stem-sets/*/lyrics', async route => {
    const method = route.request().method();
    seen.push(method);
    if (method === 'POST') { held = true; await gate; return route.fulfill({ json: { words: [{ w: 'Computed', start: 5, end: 6, p: 1 }], note: 'Computed words' } }); }
    if (method === 'PUT') { saved = route.request().postDataJSON().words; return route.fulfill({ json: { words: saved, note: 'Owner words' } }); }
    return route.fulfill({ json: { words: saved ?? [], note: saved ? 'Owner words' : '' } });
  });
  const lens = page.locator('.daw__lyric-controls');
  const transcribeBtn = lens.getByRole('button', { name: 'Transcribe locally', exact: true });
  const saveBtn = lens.getByRole('button', { name: 'Save timed words', exact: true });
  const editor = lens.getByLabel('Timed words');
  await transcribeBtn.click();
  await page.waitForFunction(() => document.querySelector('.daw__lyric-controls').textContent.includes('Transcribing locally'));
  await page.waitForFunction(() => true);
  assert.equal(held, true, 'the transcription request is held open');
  assert.equal(await transcribeBtn.isDisabled(), true);
  if (!(await editor.isVisible())) await lens.getByText('Edit timed words', { exact: true }).click();
  assert.equal(await editor.isDisabled(), false, 'editor usable during transcription');
  assert.equal(await saveBtn.isDisabled(), false, 'Save usable during transcription');
  await editor.fill('1 2 Saved');
  await saveBtn.click();
  await page.waitForFunction(() => document.querySelector('.daw__lyric-controls textarea').value === '1 2 Saved');
  assert.deepEqual(saved, [{ start: 1, end: 2, w: 'Saved', p: 1 }]);
  assert.match(await lens.innerText(), /Transcribing locally/);
  await page.screenshot({ path: process.argv[3] + '/save-during-transcription.png' });
  release();
  await page.waitForFunction(() => !document.querySelector('.daw__lyric-controls').textContent.includes('Transcribing locally'));
  assert.equal(await editor.inputValue(), '1 2 Saved', 'the late transcription did not replace saved words');
  assert.equal(await transcribeBtn.isDisabled(), false);
  assert.match(await lens.innerText(), /Owner words/);
  assert.deepEqual(seen.filter(m => m !== 'GET'), ['POST', 'PUT']);
  await page.screenshot({ path: process.argv[3] + '/after-late-transcription.png' });
  assert.deepEqual(errors, []);
  console.log('Lyric Lens and reversible backing passed');
} finally { await browser.close(); }
