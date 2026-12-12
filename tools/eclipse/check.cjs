// Run with node tools/eclipse/check.cjs /absolute/path/to/generated.html
const { chromium } = require('playwright-core');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium' });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.AudioContext = class extends OfflineAudioContext {
        constructor() { super(2, 48000, 48000); }
      };
    });
    await page.goto(pathToFileURL(process.argv[2]).href);
    await page.waitForSelector('#play:enabled');
    const errors = await page.evaluate(async () => {
      begin();
      const paused = context.suspend(.5);
      const result = context.startRendering();
      await paused;
      keys[1].click();
      await context.resume();
      const output = await result;
      return takes.map((take, i) => {
        let error = 0, wrong = 0;
        for (let channel = 0; channel < 2; channel++) {
          const actual = output.getChannelData(channel);
          const expected = take.buffer.getChannelData(channel);
          const other = takes[1-i];
          const control = other.buffer.getChannelData(channel);
          for (let frame = 6000 + i*24000; frame < 22000 + i*24000; frame++) {
            const offset = frame - Math.round(start*48000);
            error += Math.abs(actual[frame] - expected[offset]*take.scale);
            wrong += Math.abs(actual[frame] - control[offset]*other.scale);
          }
        }
        return { error, wrong };
      });
    });
    console.log(errors);
    for (const { error, wrong } of errors) assert(error < .02 && wrong > 1);
  } finally {
    await browser.close();
  }
})();
