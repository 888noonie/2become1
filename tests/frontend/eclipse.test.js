import { Blob as nativeBlob } from "node:buffer";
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

test('the two-interpretation sentence is a local creative request, not a model turn', () => {
  assert.equal(previewRequest('Give me a spacious version and a driving version of this chorus'), 'creative');
  assert.equal(previewRequest('Give me a spacious version and a driving version of this chorus.'), 'creative');
  assert.equal(previewRequest('Could you give me spacious and driving version of the chorus?'), 'creative');
  assert.equal(previewRequest('Give me a spacious version of this chorus'), null);
  assert.equal(previewRequest('Give me a driving version and a spacious version of this chorus and mute the drums'), null);
});

// The interpretations worker owns the musical edits: the same vocal and time
// window, one Spacious one-bar drum fade-in and one Driving quarter-beat one.
// These fakes stand in for that module so the page, offer and staleness rules
// can be tested here without touching the other worker's file.
function pairTakes() {
  return [
    {
      style: 'spacious', label: 'Spacious · one-bar drum fade-in', sampleRate: 48000,
      l: tone(.1), r: tone(.1),
      commands: [{ name: 'setClipFades', args: { clipId: 'drums', fadeInBeats: 4 } }],
    },
    {
      style: 'driving', label: 'Driving · quarter-beat drum fade-in', sampleRate: 48000,
      l: tone(.2), r: tone(.2),
      commands: [{ name: 'setClipFades', args: { clipId: 'drums', fadeInBeats: .5 } }],
    },
  ];
}

function pairBuilder() {
  const calls = [];
  const build = async (session, region, valid) => {
    calls.push({ session, region, valid: valid() });
    return pairTakes();
  };
  build.calls = calls;
  return build;
}

function creativeSession() {
  const project = {
    clips: [{ timelineStartBeat: 128, durationBeats: 32 }],
    transport: { masterBpm: 120, timeSignature: [4, 4] },
    tracks: Array.from({ length: 8 }, (_, lane) => ({ name: 'Lane ' + (lane + 1) })),
  };
  return {
    transitions: 0, projectName: 'Chorus',
    edit: { revision: 1, snapshot: () => project },
    state: project,
    renderExcerpt: async () => { throw new Error('creative interpretations do not use the panel render path'); },
  };
}

async function creativePanel(t, { build = pairBuilder(), session = creativeSession(), region } = {}) {
  const dom = setupDom();
  globalThis.Blob = nativeBlob;
  globalThis.fetch = async () => new Response(template);
  t.after(() => teardownDom(dom));
  let current = region === undefined
    ? { startBeat: 128, endBeat: 130, trackIndices: [0, 1, 2, 3, 4, 5, 6, 7] }
    : region;
  const panel = eclipseExport(session, { previewPair: () => null }, () => current, { interpretations: build });
  t.after(() => panel.clear());
  return { panel, session, build, region: () => current, setRegion: (next) => { current = next; } };
}

test('creative interpretations need a full-mix ruler selection of at most 30 seconds', async (t) => {
  const noSelection = await creativePanel(t, { region: null });
  assert.match(await noSelection.panel.create('creative', () => true), /ruler/);
  assert.equal(noSelection.build.calls.length, 0);

  // A lane scope is not the shared full mix.
  const lane = await creativePanel(t, { region: { startBeat: 128, endBeat: 130, trackIndices: [2] } });
  assert.match(await lane.panel.create('creative', () => true), /full mix|all lanes/);
  assert.equal(lane.build.calls.length, 0);

  // The whole pair is bounded to the same 30-second window as a selection preview.
  const long = await creativePanel(t, { region: { startBeat: 128, endBeat: 200, trackIndices: [0, 1, 2, 3, 4, 5, 6, 7] } });
  assert.match(await long.panel.create('creative', () => true), /30 seconds/);
  assert.equal(long.build.calls.length, 0);
  assert.equal(long.panel.link.hidden, true);
});

test('Eclipse drops late renders and releases a pinned take on project change', async t => {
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

test('Eclipse uses the selected span and scope, refusing stale renders and mismatched pins', async t => {
  assert.equal(previewRequest('Make an HTML preview of this selection'), 'selection');
  assert.equal(previewRequest('Pin this selection for Eclipse'), 'pinSelection');
  const original = globalThis.fetch;
  const dom = setupDom();
  globalThis.Blob = nativeBlob;
  globalThis.fetch = async () => new Response(template);
  t.after(() => { globalThis.fetch = original; teardownDom(dom); });
  let region = null, opts, gain = .1;
  const transport = { masterBpm: 120, timeSignature: [4, 4] };
  const session = {
    edit: { revision: 1, snapshot: () => ({
      clips: [{ timelineStartBeat: 128, durationBeats: 32 }], transport,
    }) },
    renderExcerpt: async (_, options) => { opts = options; return mix(gain); },
  };
  const panel = eclipseExport(session, { previewPair: () => null }, () => region);
  const create = (mode = 'selection') => panel.create(mode, () => true);
  t.after(panel.clear);
  assert.match(await create(), /ruler/);
  region = { startBeat: 128, endBeat: 190, trackIndices: [2] };
  assert.match(await create(), /30 seconds/);
  assert.equal(opts, undefined);
  region.endBeat = 130;
  const late = create();
  region.trackIndices = [3];
  assert.match(await late, /changed/);
  assert.deepEqual(opts, { startBeat: 128, endBeat: 130, tracks: [2], maxRenderSeconds: 90 });
  assert.ok(panel.link.hidden);
  assert.match(await create('pinSelection'), /pinned/);
  gain = .2;
  for (const field of ['startBeat', 'endBeat', 'trackIndices']) {
    const saved = region[field];
    region[field] = field === 'trackIndices' ? [1] : saved + 1;
    assert.match(await create(), /differ/);
    region[field] = saved;
  }
  transport.timeSignature = [3, 4];
  assert.match(await create(), /differ/);
  transport.timeSignature = [4, 4];
  transport.masterBpm = 124;
  assert.match(await create(), /differ/);
  transport.masterBpm = 120;
  assert.match(await create(), /pinned and current mixes.*lane 4.*1.0 s/);
  await create('forget');
  gain = 0;
  await assert.rejects(create(), /silent/);
  gain = .2;
  const stale = create();
  session.transitions = 1;
  assert.match(await stale, /changed/);
  assert.ok(panel.link.hidden);
});

test('creative builds a blind two-take page and remembers each style for the later offer', async (t) => {
  const { panel, build, session } = await creativePanel(t);
  const realCreateObjectURL = URL.createObjectURL;
  let blob;
  URL.createObjectURL = (value) => {
    if (value instanceof Blob) blob = value;
    return realCreateObjectURL(value);
  };
  t.after(() => { URL.createObjectURL = realCreateObjectURL; });

  const reply = await panel.create('creative', () => true);
  assert.match(reply, /two interpretations.*Bar 33.*full mix.*1\.0 s/i);
  assert.match(reply, /drum/i);
  assert.match(reply, /Offer spacious/);
  assert.match(reply, /Offer driving/);
  assert.equal(panel.link.hidden, false);
  assert.equal(build.calls.length, 1);
  assert.deepEqual(build.calls[0].region, { startBeat: 128, endBeat: 130, trackIndices: [0, 1, 2, 3, 4, 5, 6, 7] });
  assert.equal(build.calls[0].valid, true);

  const html = await blob.text();
  const marker = 'const [title, ...takes] = ';
  const from = html.indexOf(marker);
  const to = html.indexOf(';\n', from);
  const [title, ...takes] = JSON.parse(html.slice(from + marker.length, to));
  assert.match(title, /Bar 33.*full mix/);
  assert.equal(takes.length, 2);
  assert.deepEqual(takes.map((take) => take.name).sort(),
    ['Driving · quarter-beat drum fade-in', 'Spacious · one-bar drum fade-in']);
  assert.ok(takes.every((take) => take.audio.length > 0 && Number.isFinite(take.level)));
  // Before the vote the page shows only Ember and Tide, never a style name.
  assert.ok(html.includes('>01　Ember<'));
  assert.ok(html.includes('02　Tide'));
  assert.ok(!html.includes('>01　Spacious<'));
  assert.ok(!html.includes('>01　Driving<'));

  const spacious = panel.choice('spacious');
  assert.equal(spacious.style, 'spacious');
  assert.deepEqual(spacious.commands, pairTakes()[0].commands);
  assert.equal(panel.choice('Spacious').style, 'spacious');
  assert.equal(panel.choice('driving').style, 'driving');
  assert.equal(panel.choice('energetic'), null);
  assert.equal(panel.choice('spacious').style, 'spacious', 'a wrong style does not retire the offer');
});

test('a revealed pair is offered only while its project, edit, selection and preview still stand', async (t) => {
  const { panel, session, region, setRegion } = await creativePanel(t);
  const fresh = async () => assert.match(await panel.create('creative', () => true), /two interpretations/);

  await fresh();
  assert.equal(panel.choice('spacious').style, 'spacious');

  session.edit.revision += 1;
  assert.equal(panel.choice('spacious'), null);
  await fresh();
  session.transitions += 1;
  assert.equal(panel.choice('driving'), null);
  await fresh();
  session.pendingTransitions = 1;
  assert.equal(panel.choice('spacious'), null);
  session.pendingTransitions = 0;
  await fresh();
  setRegion({ ...region(), endBeat: 131 });
  assert.equal(panel.choice('spacious'), null);
  setRegion({ startBeat: 128, endBeat: 130, trackIndices: [0, 1, 2, 3, 4, 5, 6, 7] });
  await fresh();
  session.edit = { ...session.edit };
  assert.equal(panel.choice('spacious'), null);
  await fresh();
  panel.sync();
  session.transitions += 1;
  panel.sync();
  assert.equal(panel.choice('spacious'), null);
  await fresh();
  panel.retireChoice();
  assert.equal(panel.choice('spacious'), null);
  assert.equal(panel.choice('driving'), null);
});

test('a creative render that finishes after its turn or selection changes is dropped', async (t) => {
  const region = { startBeat: 128, endBeat: 130, trackIndices: [0, 1, 2, 3, 4, 5, 6, 7] };
  let release;
  let alive = true;
  const first = await creativePanel(t, { build: () => new Promise((resolve) => { release = resolve; }), region });
  const pending = first.panel.create('creative', () => alive);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof release, 'function');
  alive = false;
  release(pairTakes());
  assert.match(await pending, /changed/);
  assert.equal(first.panel.choice('spacious'), null);

  const second = await creativePanel(t, { build: () => new Promise((resolve) => { release = resolve; }), region });
  const late = second.panel.create('creative', () => true);
  await new Promise((resolve) => setImmediate(resolve));
  second.setRegion({ ...region, endBeat: 131 });
  release(pairTakes());
  assert.match(await late, /changed/);
  assert.equal(second.panel.choice('spacious'), null);
});

test('a creative pair is refused unless it is one Spacious and one Driving over one window with real edits', async (t) => {
  const cases = [
    { build: async () => [pairTakes()[0], { ...pairTakes()[0] }], message: /one Spacious and one Driving/ },
    { build: async () => [pairTakes()[0]], message: /incomplete/ },
    { build: async () => [{ ...pairTakes()[0], commands: [] }, pairTakes()[1]], message: /no edit/ },
    { build: async () => [pairTakes()[0], { ...pairTakes()[1], l: tone(.2).subarray(1) }], message: /one time window/ },
    { build: async () => { throw new Error('Both interpretations need a complete drum stem.'); }, message: /complete drum stem/ },
    { build: async () => [pairTakes()[0], { ...pairTakes()[1], l: pairTakes()[0].l, r: pairTakes()[0].r }], message: /identical/ },
  ];
  for (const item of cases) {
    const { panel } = await creativePanel(t, { build: item.build });
    await assert.rejects(panel.create('creative', () => true), item.message);
    assert.equal(panel.choice('spacious'), null);
    assert.equal(panel.link.hidden, true);
  }
});
