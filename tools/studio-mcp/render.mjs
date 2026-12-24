// Run the Studio offline graph in a fresh muted browser, never in the live tab.
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';

const input = JSON.parse(readFileSync(0, 'utf8'));
const origin = 'http://127.0.0.1:' + Number(input.port);
const browser = await chromium.launch({
  executablePath: process.env.STUDIO_CHROMIUM || '/usr/bin/chromium',
  args: ['--disable-audio-output', '--mute-audio'],
});
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort();
  });
  await page.goto(origin + '/api/auditions');
  const result = await page.evaluate(async ({ project, name, memory }) => {
    const { DawSession } = await import('/assets/js/arrangement/daw-session.js');
    const { renderOffline } = await import('/assets/js/arrangement/offline-render.js');
    const { memoryCommands } = await import('/assets/js/arrangement/musical-memory.js');
    const session = new DawSession({
      fetchImpl: (url, init) => fetch(url, init),
      renderOffline,
      StretchFactory: async (ctx, opts) => {
        const { default: stretch } = await import('/assets/vendor/signalsmith-stretch/SignalsmithStretch.mjs');
        return stretch(ctx, opts);
      },
      modules: { limiterModuleUrl: '/assets/js/arrangement/limiter-worklet.js' },
    });
    try {
      const commands = memoryCommands(project, memory);
      const draft = await session.createAudition(name, { project, commands });
      return { ...draft, levelChanges: commands.length };
    } finally { await session.dispose(); }
  }, input);
  process.stdout.write(JSON.stringify(result));
} finally { await browser.close(); }
