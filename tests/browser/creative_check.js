import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function checkCreativePair({ page, browser, dataDir, tell, check }) {
  const request = 'Give me a spacious version and a driving version of this chorus';
  const snapshot = () => page.evaluate(() => {
    const s = window.__arrangement.session;
    return { revision: s.edit.revision, cue: s.playheadBeat(), phase: s.phase(), project: s.edit.snapshot() };
  });
  const button = name => page.locator('.daw__producer-card').getByRole('button', { name, exact: true });
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  await page.evaluate(() => window.__arrangement.session.setLoop(0, 8));
  const before = await snapshot();
  const reply = await tell(request, 120000);
  check('pair ready on the eight imported lanes', /Eclipse is ready/.test(reply), reply);
  if (!reply.includes('Eclipse is ready')) return;
  check('preview preserves project, history and transport', same(before, await snapshot()));
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: /Download Eclipse HTML/ }).click();
  const file = join(dataDir, 'creative.html');
  await (await download).saveAs(file);

  const player = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const requests = [];
  player.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  try {
    await player.context().setOffline(true);
    await player.goto(pathToFileURL(file).href);
    await player.waitForSelector('#play:enabled', { timeout: 10000 });
    check('blind labels on mobile', await player.evaluate(() =>
      takes.length === 2 && !/spacious|driving/i.test(document.body.innerText + document.title)
      && document.documentElement.scrollWidth <= innerWidth));
    await player.click('#play');
    await player.waitForFunction(() => document.querySelector('progress').value > .05);
    await player.keyboard.press('2');
    await player.click('#choose');
    const reveal = await player.locator('#note').innerText();
    check('vote reveals both drum entrances', /spacious/i.test(reveal) && /driving/i.test(reveal), reveal);
    check('offline vote stays local', !requests.length && await player.evaluate(() => !localStorage.length && !sessionStorage.length));
    const diff = await player.evaluate(bpm => {
      const [a,b] = takes.map(t => t.buffer);
      const end = Math.ceil((4 * 60 / bpm + .1) * a.sampleRate);
      let early = 0, late = 0;
      for (let c = 0; c < 2; c++) {
        const x = a.getChannelData(c), y = b.getChannelData(c);
        for (let i = 0; i < x.length; i++) {
          const delta = Math.abs(x[i] - y[i]);
          if (i < end) early = Math.max(early, delta);
          else late = Math.max(late, delta);
        }
      }
      return { early, late, duration: a.duration, sameLength: a.length === b.length };
    }, before.project.transport.masterBpm);
    check('matched duration, distinct opening and matching second bar',
      diff.sameLength && diff.early > .001 && diff.late < .00001
      && Math.abs(diff.duration - 480 / before.project.transport.masterBpm) < .001, JSON.stringify(diff));
  } finally { await player.close(); }

  for (const [style, fade] of [['spacious', 4], ['driving', .25]]) {
    if (style === 'driving') await tell(request, 120000);
    const start = await snapshot();
    const response = await tell('Offer ' + style);
    check(style + ' waits for Hear it', /Hear it/.test(response) && same(start, await snapshot()), response);
    if (!response.includes('Hear it')) return;
    await button('Hear it').click({ timeout: 5000 });
    const heard = await snapshot();
    const expected = structuredClone(start.project);
    const drum = expected.clips.find(c => c.trackIndex === 1);
    drum.fadeInBeats = fade;
    check(style + ' changes only the first drum fade, preserving both vocals',
      expected.assets[drum.assetId].source.role === 'drums' && same(expected, heard.project)
      && heard.revision === start.revision + 1);
    await button('Keep it').click({ timeout: 5000 });
    check('Keep preserves ' + style, same(heard, await snapshot()));
    await button('Undo').click({ timeout: 5000 });
    check('Undo restores the original arrangement', same(start.project, (await snapshot()).project));
  }
}
