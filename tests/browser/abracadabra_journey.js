// Drive the real Studio, including its passage tools and stem media routes.
// The fixture scripts only the model's tool choices and seeds synthetic songs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';

const portProbe = createServer().listen(0, '127.0.0.1');
await once(portProbe, 'listening');
const port = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));
const base = `http://127.0.0.1:${port}`;
const scratch = await mkdtemp(join(tmpdir(), 'three-passages-'));
const liveModel = process.argv.includes('--live-model') ? process.env.TWOBECOMEONE_PRODUCER_MODEL : null;
if (process.argv.includes('--live-model') && !liveModel) throw Error('Set TWOBECOMEONE_PRODUCER_MODEL for the live run');
const server = spawn('.venv/bin/python', ['-m', 'tests.browser.abracadabra_fixture', scratch, String(port), ...process.argv.slice(2)], {
  env: { ...process.env, PYTHONPATH: 'src' }, stdio: 'inherit',
});
const closed = once(server, 'close');
let browser;
try {
  for (let i = 0; i < 200; i++) {
    if (server.exitCode !== null) throw Error('Fixture exited during startup');
    if (await fetch(base + '/api/health').then(r => r.ok).catch(() => false)) break;
    await delay(100);
  }
  browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--mute-audio', '--disable-audio-output', '--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()); });
  const modelsReady = page.waitForResponse(r => r.url().endsWith('/api/producer/models'));
  await page.goto(base + '/#/studio/arrangement');
  const input = page.getByLabel('Tell the Producer');
  await modelsReady;
  if (liveModel) await page.getByLabel('Producer model').selectOption(liveModel);
  const request = process.argv.includes('--freeform')
    ? 'At bar 9, layer Recording X’s second chorus vocal, Recording Y’s first verse drums, and Recording Z’s first verse bass. Make a single idea with three passages, fitted to project tempo.'
    : 'Put the second chorus vocals of Recording X over drums from Recording Y and bass from Recording Z at bar nine.';
  await input.fill(request);
  const answered = page.waitForResponse(r => r.url().endsWith('/api/producer/agent'), { timeout: liveModel ? 360000 : 30000 });
  await input.press('Enter');
  const body = await (await answered).json();
  assert.deepEqual(body.actions?.map(action => action.type), ['compose'], JSON.stringify(body));
  if (liveModel) {
    assert.equal(body.model?.name, liveModel);
    console.log('Producer answer', body.model);
  }
  const proposal = body.actions[0];
  assert.equal(proposal.parts.length, 3);
  assert.ok(proposal.parts.every(part => part.bar === 9));
  assert.equal(proposal.parts.find(part => part.role === 'vocals')?.section.id, 's3');
  const card = page.locator('.daw__producer-card');
  const button = name => card.getByRole('button', { name, exact: true });
  const clips = () => page.evaluate(() => {
    const { state } = window.__arrangement.session;
    return state.clips.map(c => state.assets[c.assetId].source);
  });
  assert.equal((await clips()).length, 0);
  const revision = () => page.evaluate(() => window.__arrangement.session.edit.revision);
  const before = await revision();
  try {
    await button('Hear it').click({ timeout: 60000 });
  } catch (error) {
    throw Error(await page.locator('.daw__talk-log').innerText(), { cause: error });
  }
  assert.equal(await revision(), before + 1);
  const sources = await clips();
  assert.deepEqual(sources.map(s => [s.title, s.role]).sort(), [
    ['Recording X', 'vocals'], ['Recording Y', 'drums'], ['Recording Z', 'bass'],
  ]);
  await button('Hear mine').click();
  assert.equal((await clips()).length, 0);
  await button('Hear it').click();
  await button('Keep it').click();
  await button('Undo').click();
  assert.equal((await clips()).length, 0);
  if (!liveModel) {
    const start = await revision();
    await page.locator('.daw__production').check();
    await page.locator('.daw__automatic').check();
    const tempo = () => page.evaluate(() => window.__arrangement.session.state.transport.masterBpm);
    const originalTempo = await tempo();
    await input.fill('Produce 32 bars at 123 BPM with a drum break and return.');
    await input.press('Enter');
    try {
      await page.locator('.daw__talk-log').getByText(/Reviewed arrangement through bar 32/).first().waitFor({ timeout: 45000 });
    } catch (error) {
      throw Error(await page.locator('.daw__talk-log').innerText(), { cause: error });
    }
    assert.match(await page.locator('.daw__talk-log').innerText(), /measured the opening only/);
    assert.equal((await clips()).length, 7);
    assert.equal(await revision(), start + 1);
    assert.equal(await tempo(), 123);
    await button('Hear mine').click();
    assert.equal(await tempo(), originalTempo);
    assert.equal((await clips()).length, 0);
    await button('Reject').click();
    await page.locator('.daw__production').uncheck();
    await page.locator('.daw__automatic').uncheck();
    console.log('PASS full track, offline opening measurement and reversal');
  }
  if (!liveModel) {
    const stub = (pattern, json) => page.route('**/api/' + pattern, route => route.fulfill({ json }), { times: 1 });
    await stub('producer/agent', { actions: [], reply: 'No match.' });
    await stub('producer/youtube-search', { demucs: true, items: [
      { title: 'Test instrumental', channel: 'Fixture', seconds: 200, url: 'https://www.youtube.com/watch?v=abcdefghijk' },
    ] });
    await stub('imports/youtube', { status: 'complete', result: { track_id: 'fixture' } });
    await stub('jobs?kind=separate&limit=100', { items: [] });
    await stub('tracks/fixture/stems', { variants: ['drums', 'bass', 'other', 'vocals'].map(name =>
      ({ name, stem_set_id: 'testset', method: 'demucs', audio_url: '/fixture' })) });
    await card.getByText('YouTube fallback in Jam').click();
    await card.getByRole('searchbox').fill('deep house instrumental');
    await input.fill('Arrange a track with drums');
    await input.press('Enter');
    const approve = card.getByRole('button', { name: /I have permission/ });
    await approve.waitFor({ timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('.daw__producer-card form').getAttribute('aria-busy') !== 'true');
    await stub('producer/agent', { actions: [], reply: 'Imported source checked.' });
    const resumed = page.waitForRequest(r => r.url().endsWith('/api/producer/agent'), { timeout: 8000 });
    await page.route('**/audit.js', route => route.fulfill({ path: 'tests/browser/a11y.js', contentType: 'text/javascript' }));
    for (const [width, height] of [[1280, 800], [390, 844]]) {
      await page.setViewportSize({ width, height });
      if (width === 390) await page.locator('#sidebar-open').click();
      await approve.focus();
      const audit = await page.evaluate(async () => (await import('/audit.js')).auditDocument(document, { viewportWidth: innerWidth }));
      assert.deepEqual(audit.findings.filter(f => f.severity !== 'info'), []);
    }
    await approve.press('Enter');
    const continuation = (await resumed).postDataJSON();
    const added = continuation.project.sources.find(s => s.trackId === 'fixture');
    assert.equal(added.stemSetId, 'testset');
    assert.ok(continuation.message.includes(added.handle));
    await card.getByText('Imported source checked.').first().waitFor();
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 800 });
    console.log('PASS YouTube fallback and guarded continuation');
  }
  let releaseRequest;
  const pending = new Promise(resolve => { releaseRequest = resolve; });
  await page.route('**/api/producer/agent', releaseRequest, { times: 1 });
  const sent = page.waitForRequest(r => r.url().endsWith('/api/producer/agent'));
  await input.fill('Find another passage for me.');
  await input.press('Enter');
  await sent;
  const held = await pending;
  const form = page.getByRole('form', { name: 'Talk to the Producer' });
  assert.equal(await form.getAttribute('aria-busy'), 'true');
  await input.fill('Stop everything');
  await input.press('Enter');
  await page.locator('.daw__talk-log').getByText(/Stopped everything/).waitFor();
  assert.equal(await form.getAttribute('aria-busy'), 'false');
  assert.equal(await page.evaluate(() => window.__arrangement.session.isPlaying()), false);
  await held.fulfill({ json: body });
  assert.equal((await clips()).length, 0);
  assert.equal(await button('Hear it').isDisabled(), true);
  assert.deepEqual(pageErrors, []);
  console.log('PASS three-source preview, compare, keep and undo', sources);
} finally {
  await browser?.close();
  server.kill();
  await closed;
  await rm(scratch, { recursive: true, force: true });
}
