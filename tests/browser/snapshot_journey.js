// Use only with the throwaway Full House fixture after full_house_daw.js.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';

const [base, out] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || base.endsWith(':8765')) throw Error('Use a scratch Studio.');
const browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--disable-audio-output', '--mute-audio'] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(12000);
  page.on('pageerror', e => console.log('ERROR', e.message));
  await page.goto(base + '/#/studio/arrangement');
  const button = name => page.getByRole('button', { name, exact: true });
  await page.waitForFunction(() => window.__arrangement);
  const id = await page.evaluate(async () => {
    const s = window.__arrangement.session;
    await s.open((await s.listSaved()).find(x => x.name === 'Full House demo').id);
    return (await s.save('Snapshot test', { newId: true })).id;
  });
  const rail = page.locator('.workspace-sidebar');
  const draft = rail.locator('.daw__talk-input');
  await draft.fill('Try late drums');
  await rail.locator('[data-tab="crate"][role="tab"]').click();
  await rail.locator('[data-tab="producer"][role="tab"]').click();
  await button('Expand').click();
  assert.equal(await draft.inputValue(), 'Try late drums');
  await page.screenshot({ path: out + '/expanded.png' });
  await button('Collapse').click();
  await button('Hide Producer and Crate').click();
  await rail.locator('.workspace-sidebar__reopen').click();
  assert.equal(await draft.inputValue(), 'Try late drums');
  for (const width of [1280, 2048, 390]) {
    await page.setViewportSize({ width, height: width === 2048 ? 1280 : width === 390 ? 844 : 800 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: out + '/studio-' + width + '.png' });
    console.log(width, await page.evaluate(() => [document.documentElement.scrollWidth, ...Array.from(document.querySelectorAll('.workspace-sidebar,.daw__head,.daw__producer-card')).slice(0, 3).map(e => [e.clientWidth, e.scrollWidth])]));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.locator('#sidebar-open').click();
  const sheet = page.locator('.workspace-sheet');
  assert.equal(await sheet.locator('.daw__talk-input').inputValue(), 'Try late drums');
  assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth));
  await sheet.getByRole('button', { name: 'Done' }).click();
  await page.waitForFunction(() => document.activeElement.id === 'sidebar-open');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('.daw__snapshots summary').click();
  const status = page.locator('.daw__snapshots [role="status"]');
  for (const [slot, label] of [[1, 'Original'], [2, 'Quiet']]) {
    if (slot === 2) await page.evaluate(() => window.__arrangement.session.apply({ name: 'setMasterVolume', args: { volumeDb: -15 } }));
    await page.getByLabel('Name for snapshot ' + slot).fill(label);
    await button('Save snapshot').first().click();
    await button('Recall ' + label).waitFor();
  }
  await page.evaluate(id => window.__arrangement.session.open(id), id);
  await button('Recall Quiet').waitFor();
  await page.evaluate(() => window.__arrangement.session.setLoop(0, 8));
  await button('Compare selected bars').click();
  await page.waitForFunction(() => !document.querySelector('.daw__snapshots > div').inert, null, { timeout: 90000 });
  console.log(await status.innerText());
  assert.ok(await page.locator('.daw__snapshots a').isVisible());
  const state = () => page.evaluate(() => {
    const s = window.__arrangement.session;
    return [s.state.master.volumeDb, s.edit.historyDepth.past];
  });
  const before = await state();
  await button('Recall Quiet').click();
  await page.waitForFunction(() => !document.querySelector('.daw__snapshots > div').inert);
  console.log(await status.innerText());
  assert.deepEqual(await state(), [-15, before[1] + 1]);
  await button('Undo one').click();
  assert.deepEqual(await state(), before);
  await page.route('**/api/stems/**/audio?*', route => route.fulfill({ status: 404 }));
  await button('Recall Quiet').click();
  await page.waitForFunction(() => !document.querySelector('.daw__snapshots > div').inert);
  assert.match(await status.innerText(), /Cannot load/);
  assert.deepEqual(await state(), before);
  console.log('Snapshot checks passed');
} finally { await browser.close(); }
