// Reuse First Hearing's imported songs, scratch Studio and Producer conversation.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function checkEclipseRange({ page, browser, dataDir, tell, check }) {
  await page.evaluate(() => {
    const s = window.__arrangement.session;
    const audioFile = Object.values(s.state.assets).find(a => a.durationSec >= 20);
    if (!audioFile) throw new Error('Expected a full imported stem');
    // The incoming clip starts two seconds before bar 33. Its four-second
    // fade is halfway through when the selected passage begins.
    const commands = [
      ['setMasterBpm', { masterBpm: 120 }],
      ['loadStemToTrack', { trackIndex: 0, startBeat: 124, audioFile, naturalSpeed: true,
        reuseAsset: true, newClipId: 'eclipse-incoming' }],
      ['setClipFades', { clipId: 'eclipse-incoming', fadeInBeats: 8, fadeOutBeats: 0 }],
      ['setTrackSolo', { trackIndex: 0, solo: true }],
    ];
    for (const [name, args] of commands) {
      const result = s.apply({ name, args });
      if (!result.ok) throw new Error(name + JSON.stringify(result));
    }
    s.setLoop(128, 160);
  });
  const snapshot = () => page.evaluate(() => {
    const s = window.__arrangement.session;
    return JSON.stringify([s.edit.revision, s.edit.historyDepth, s.playheadBeat(), s.phase(), s.state.transport.loopRange]);
  });
  const before = await snapshot();
  const reply = await tell('Make an HTML preview of this selection', 120000);
  check('Eclipse identifies the ruler selection before download', /Bars 33–40.*full mix.*16\.0 s/.test(reply), reply);
  if (!reply.includes('Eclipse is ready')) return;
  const download = page.waitForEvent('download', { timeout: 5000 });
  await page.getByRole('link', { name: /Download Eclipse HTML/ }).click();
  const file = join(dataDir, 'passage.html');
  await (await download).saveAs(file);
  check('selection preview preserves undo, cue, range and transport', before === await snapshot());

  const player = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await player.context().setOffline(true);
  await player.goto(pathToFileURL(file).href);
  await player.waitForSelector('#play:enabled', { timeout: 5000 });
  const wav = await player.evaluate(() => takes[0].audio);
  await player.click('#play');
  await player.waitForFunction(() => document.querySelector('progress').value > .05, null, { timeout: 5000 });
  check('offline phone plays only the requested sixteen seconds', await player.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth && takes.length === 1 && Math.abs(takes[0].buffer.duration - 16) < .001));
  await player.close();

  const result = await page.evaluate(async base64 => {
    const s = window.__arrangement.session;
    const { compileRenderPlan } = await import('/assets/js/arrangement/render-plan.js');
    const { renderOffline } = await import('/assets/js/arrangement/offline-render.js');
    const plan = compileRenderPlan(s.edit.snapshot(), { tailFrames: 24000 });
    const full = await renderOffline(plan, s.buffers, { ...s.deps.modules, StretchFactory: s.deps.StretchFactory });
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const header = new DataView(bytes.buffer);
    if (header.getUint32(24, true) !== 48000 || header.getUint16(34, true) !== 24 ||
        header.getUint16(22, true) !== 2 || bytes.length !== 44 + 16 * 48000 * 6) throw new Error('Unexpected WAV format');
    let error = 0, openingError = 0;
    for (let ch = 0; ch < 2; ch++) {
      const pcm = full.audioBuffer.getChannelData(ch);
      for (let i = 0; i < 16 * 48000; i++) {
        const p = 44 + i * 6 + ch * 3;
        const sample = ((bytes[p] << 8) | (bytes[p+1] << 16) | (bytes[p+2] << 24)) / 2 ** 31;
        error = Math.max(error, Math.abs(sample - pcm[64 * 48000 + i]));
        openingError = Math.max(openingError, Math.abs(sample - pcm[i]));
      }
    }
    return { error, openingError };
  }, wav);
  check('solo and fade match the full export at 64 s and differ from the opening',
    result.error < 1e-5 && result.openingError > .001, JSON.stringify(result));
}
