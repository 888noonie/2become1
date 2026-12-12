// Scratch Full House fixture only. Add owner WAVs beside an existing quad.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveChromium } from './chromium.js';
const base = process.argv[2];
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || base.endsWith(':8765')) throw Error('Use a scratch Studio.');
const browser = await chromium.launch({ executablePath: resolveChromium(), args: ['--disable-audio-output', '--mute-audio'] });
try {
  const page = await browser.newPage();
  await page.goto(base + '/#/studio/arrangement');
  await page.waitForFunction(() => window.__arrangement);
  const api = page.request;
  const track = (await (await api.get(base + '/api/tracks')).json()).items[0];
  for (const role of ['other', 'percussion']) {
    const { readFileSync } = await import('node:fs');
    const file = { name: 'take.wav', mimeType: 'audio/wav', buffer: readFileSync('tests/fixtures/a_minor_140.wav') };
    const staged = await api.post(base + '/api/stems/stage', { multipart: { file } });
    const attached = await api.post(base + '/api/tracks/' + track.id + '/stem-import/single', {
      data: { staging_key: (await staged.json()).staging_key, original_name: file.name, role },
    });
    assert.ok(attached.ok(), await attached.text());
    const result = await page.evaluate(async ({ role, trackId, setId }) => {
      const { stemsFromVariants } = await import('/assets/js/stem-sleeve.js');
      const response = await (await fetch('/api/tracks/' + trackId + '/stems')).json();
      const stem = stemsFromVariants(response, { trackId, trackName: 'Kit' }).find(x => x.stemSetId === setId);
      if (stem?.role !== role) throw Error('Missing ' + role);
      const audio = await fetch(stem.audioUrl, { headers: { Range: 'bytes=0-99' } });
      if (!audio.ok) throw Error('Audition unavailable');
      const s = window.__arrangement.session;
      await s.newProject();
      const placed = await s.placeStem(stem, { section: 'full', trackIndex: 0, startBeat: 0, url: stem.audioUrl });
      if (!placed.ok) throw placed.error;
      if (!s.undo() || s.state.clips.length || !s.redo()) throw Error('Undo or redo failed');
      const { id } = await s.save('Solo ' + role);
      await s.open(id);
      if (s.state.assets[s.state.clips[0].assetId].source.role !== role) throw Error('Role changed');
      return (await s.exportMix()).report;
    }, { role, trackId: track.id, setId: (await attached.json()).stem_set_id });
    assert.equal(result.nonFiniteSamples, 0);
    assert.ok(Number.isFinite(result.peakDbfs));
    console.log(role, result.bytes, result.peakDbfs);
  }
} finally { await browser.close(); }
