import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setupDom, teardownDom } from './helpers/dom.js';
import { integratedLevel, previewPage } from '../../src/twobecomeone/studio_static/js/arrangement/eclipse.js';
import { eclipseExport, previewRequest } from '../../src/twobecomeone/studio_static/js/components/eclipse-export.js';

const template = readFileSync(new URL('../../src/twobecomeone/studio_static/eclipse.txt', import.meta.url), 'utf8');
const tone = gain => Float32Array.from({ length: 48000 }, (_,i) => gain * Math.sin(i * Math.PI / 24));
function mix(gain) {
  return { sampleRate: 48000, l: tone(gain), r: tone(gain), label: 'test' };
}

test('Eclipse matches stereo 1 kHz levels, rejects silence and escapes script boundaries', async () => {
  const { l, r } = mix(.1);
  assert.ok(Math.abs(integratedLevel([l,r]) + 20) < .1);
  assert.throws(() => integratedLevel([tone(0), tone(0)]), /silent/);
  const opts = {
    title: '</script><script>alert(1)</script>$&', sampleRate: 48000,
    span: { startFrame: 0, endFrame: 48000 }, takes: [mix(.1)],
  };
  const page = await previewPage(template, opts).text();
  assert.equal(page.match(/<script>/g).length, 1);
  assert.ok(page.includes('\\u003c/script>'));
  assert.ok(!page.includes('/*DATA*/'));
  opts.takes.push(mix(.1));
  assert.throws(() => previewPage(template, opts), /identical/);
});

test('Eclipse requests stay separate from transport and general editing', () => {
  assert.equal(previewRequest('Pin this mix for Eclipse'), 'pin');
  assert.equal(previewRequest('Make an HTML preview'), 'auto');
  assert.equal(previewRequest('Make an HTML preview of the handoff'), 'handoff');
  assert.equal(previewRequest('Create an HTML preview of my mix'), 'mix');
  assert.equal(previewRequest('Play Solar Eclipse'), null);
  assert.equal(previewRequest('Make an HTML preview and mute the drums'), null);
});

test('Eclipse drops late renders and releases a pinned take on project change', async t => {
  const nativeBlob = globalThis.Blob;
  const dom = setupDom();
  globalThis.Blob = nativeBlob; // Node object URLs require Node’s Blob.
  t.after(() => teardownDom(dom));
  const session = {
    transitions: 0, edit: { revision: 1, snapshot: () => ({
      clips: [{ timelineStartBeat: 0, durationBeats: 2 }], transport: { masterBpm: 120 },
    }) },
    renderExcerpt: async () => mix(.1),
  };
  const panel = eclipseExport(session, { previewPair: () => null });
  t.after(() => panel.clear());
  const live = () => true;
  const pending = panel.create('pin', live);
  session.edit.revision++;
  assert.match(await pending, /changed/);
  assert.match(await panel.create('pin', live), /pinned/);
  session.transitions++;
  panel.sync();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(template);
  assert.match(await panel.create('auto', live), /current mix /);
  const url = panel.link.href;
  session.pendingTransitions = 1;
  panel.sync();
  assert.equal(panel.link.hidden, true);
  await assert.rejects(original(url));
});
