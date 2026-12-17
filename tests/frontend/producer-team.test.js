import test from 'node:test';
import assert from 'node:assert/strict';
import { mounted, wait } from './helpers/abracadabra.js';
import { setupDom, teardownDom } from './helpers/dom.js';

const ok = body => ({ ok: true, status: 200, json: async () => body });
const advice = { advice: 'Leave a bar.', model: 'test', secondOpinion: true };

test('a second opinion waits for consent and leaves Junior in charge after a consult', async () => {
  const dom = setupDom();
  try {
    const m = await mounted({ fetchHook: url => url.endsWith('/advice') && ok(advice) });
    const brief = m.prod.querySelector('[aria-label="Creative Brief"]');
    const panel = brief.closest('details');
    brief.value = 'Build tension';
    panel.querySelector('[aria-label="Question for Producers"]').value = 'Where?';
    const calls = () => m.calls.filter(c => c.url.endsWith('/advice'));
    m.btn('Ask for advice').click();
    await wait(20);
    assert.equal(calls().length, 1);
    assert.equal(calls()[0].body.astra, undefined);
    assert.match(panel.textContent, /Leave a bar/);
    m.btn('Ask Astra once').click();
    await wait(20);
    assert.deepEqual(calls()[1].body, { astra: true, brief: 'Build tension', direction: 'Where?', score: null });
    assert.equal(panel.querySelector('select').value, 'junior');
    assert.equal(m.agent().length, 0);
    assert.equal(m.lines().length, 0);
    m.api.dispose();
  } finally { teardownDom(dom); }
});

test('collaborators get identical choices, each variation requires a separate save', async () => {
  const dom = setupDom();
  try {
    const m = await mounted({ fetchHook: url => url.endsWith('/develop') && ok({
      model: 'test', fills: [{ slot: 0, choice: 0, db: -3, delay: 0 }],
    }) });
    for (const startBeat of [0, 12]) {
      assert.ok(m.s.apply({ name: 'loadStemToTrack', args: {
        trackIndex: 0, startBeat, durationBeats: 8, newClipId: 'v' + startBeat,
        audioFile: { name: 'lead', bufferReference: '/api/stems/lead/audio?name=vocals', durationSec: 30,
          source: { role: 'vocals', title: 'lead', stemSetId: 'lead' } },
      } }).ok);
    }
    const before = m.s.edit.serialize();
    const brief = m.prod.querySelector('[aria-label="Creative Brief"]');
    brief.value = 'Quiet';
    brief.closest('details').querySelector('select').value = 'both';
    await m.tell('Develop 1.1.0 with model');
    const calls = m.calls.filter(c => c.url.endsWith('/develop'));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body.plan, calls[1].body.plan);
    assert.equal(calls[1].body.brief, 'Quiet');
    assert.equal(calls[1].body.astra, true);
    assert.equal(m.lines().filter(l => l.querySelector('button')).length, 2);
    assert.equal(m.s.edit.serialize(), before);
    assert.ok(!m.calls.some(c => c.method === 'PUT'));
    m.api.dispose();
  } finally { teardownDom(dom); }
});

test('Stop retires late advice and New clears the brief and recipient', async () => {
  const dom = setupDom();
  try {
    let release;
    const m = await mounted({ fetchHook: url => url.endsWith('/advice') &&
      new Promise(resolve => { release = () => resolve(ok(advice)); }) });
    const brief = m.prod.querySelector('[aria-label="Creative Brief"]');
    const panel = brief.closest('details');
    brief.value = 'Keep this private';
    panel.querySelector('select').value = 'astra';
    panel.querySelector('[aria-label="Question for Producers"]').value = 'Where?';
    m.btn('Ask for advice').click();
    await wait();
    m.chatOptions.onStop();
    release();
    await wait();
    assert.doesNotMatch(panel.textContent, /Leave a bar/);
    assert.equal(brief.disabled, false);
    await m.s.newProject();
    await wait(550); // The Producer follows engine replacement on its 500 ms refresh.
    m.api.render();
    assert.equal(brief.value, '');
    assert.equal(panel.querySelector('select').value, 'junior');
    m.api.dispose();
  } finally { teardownDom(dom); }
});

test('Develop stops both producers before sending a drifting rhythm bed', async () => {
  const dom = setupDom();
  try {
    const m = await mounted();
    for (const [trackIndex, role, nativeBpm, startBeat] of [
      [0, 'vocals', 96.8, 0], [0, 'vocals', 96.8, 12],
      [1, 'drums', 96.8, 0], [5, 'drums', 84.3, 0],
    ]) {
      assert.ok(m.s.apply({ name: 'loadStemToTrack', args: {
        naturalSpeed: true, trackIndex, startBeat, durationBeats: trackIndex ? 64 : 8,
        audioFile: { name: role, nativeBpm, durationSec: 90,
          bufferReference: '/api/stems/set' + trackIndex + '/audio?name=' + role,
          source: { role, stemSetId: 'set' + trackIndex } },
      } }).ok);
    }
    const before = m.s.edit.serialize();
    m.prod.querySelector('[aria-label="Creative Brief"]').closest('details').querySelector('select').value = 'both';
    await m.tell('Develop 1.1.0 with model');
    assert.equal(m.calls.filter(c => c.url.endsWith('/develop')).length, 0);
    assert.match(m.prod.textContent, /96.8.*84.3.*drift/i);
    assert.equal(m.s.edit.serialize(), before);
    m.api.dispose();
  } finally { teardownDom(dom); }
});
