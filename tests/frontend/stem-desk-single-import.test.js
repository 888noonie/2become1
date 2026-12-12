import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { mountStemDeskPanel } from '../../src/twobecomeone/studio_static/js/components/stem-desk-panel.js';

let dom;
let dispose;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => {
  try { dispose?.(); } finally { dispose = null; teardownDom(dom); }
});

const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

test('Import My Stems offers one file with an explicit percussion role', async () => {
  const staged = [];
  const imported = [];
  const container = document.createElement('div');
  dispose = mountStemDeskPanel({
    container,
    onAnnounce: () => {},
    audioContextFactory: () => ({ name: 'fake' }),
    createDesk: () => ({ state: () => null }),
    listTracksImpl: async () => ({
      items: [{ id: 'track-1', name: 'kit.wav' }], total: 1, limit: 50, offset: 0,
    }),
    listStemsImpl: async () => ({ stems: ['full', 'percussion'], variants: [{ name: 'full' }] }),
    listJobsImpl: async () => ({ items: [] }),
    stageStemFileImpl: async (file) => {
      staged.push(file.name);
      return { staging_key: 'key-1', original_name: file.name };
    },
    importSingleStemImpl: async (trackId, entry) => {
      imported.push([trackId, entry]);
      return { method: 'imported', single: true, percussion: true };
    },
  });

  const select = container.querySelector('select[aria-label="Track for group A"]');
  select.dispatchEvent(new window.Event('focus'));
  await flush();
  select.value = 'track-1';
  select.dispatchEvent(new window.Event('change'));
  await flush();

  container.querySelector('button[aria-label="Import My Stems for group A"]').click();
  const dialog = document.querySelector('dialog');
  assert.ok(dialog, 'the import dialog opens');
  const role = dialog.querySelector('select[aria-label="Role for the single stem"]');
  const fileInput = dialog.querySelector('input[aria-label="Single stem WAV file"]');
  assert.ok(role, 'the single role selector exists');
  assert.ok([...role.options].some((option) => option.value === 'percussion'));
  assert.ok(fileInput, 'the single file input exists');

  role.value = 'percussion';
  Object.defineProperty(fileInput, 'files', {
    value: [new window.File(['RIFF'], 'perc.wav', { type: 'audio/wav' })],
    configurable: true,
  });
  const importOne = [...dialog.querySelectorAll('button')]
    .find((button) => button.textContent === 'Import one stem');
  importOne.click();
  await flush();

  assert.deepEqual(staged, ['perc.wav']);
  assert.deepEqual(imported, [[
    'track-1',
    { role: 'percussion', staging_key: 'key-1', original_name: 'perc.wav' },
  ]]);
  assert.equal(document.querySelector('dialog'), null, 'a successful import closes the dialog');
});
