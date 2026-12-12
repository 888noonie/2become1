// ABRACADABRA-0, the browser side of the shared wire fixture
// (tests/fixtures/abracadabra-0/contract.json): the compose action is accepted
// exactly as shaped, and every `composeInvalid` entry is rejected WHOLE.
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import {
  COMPOSE_LANE_ROLES, COMPOSE_MAX_PARTS, composeLaneIndex, validateAwaitAnalysis, validateComposeAction,
} from '../../src/twobecomeone/studio_static/js/arrangement/producer-intent.js';
import { FIXTURE, clone, composeAction, composeAnswer, invalidAction, mounted } from './helpers/abracadabra.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

test('the lane roles and the part cap are the fixture\'s', () => {
  assert.deepEqual({ ...COMPOSE_LANE_ROLES }, FIXTURE.laneRoles);
  assert.equal(COMPOSE_MAX_PARTS, FIXTURE.maxParts);
  assert.deepEqual(['A1', 'A2', 'A4', 'B1', 'B4'].map(composeLaneIndex), [0, 1, 3, 4, 7]);
  assert.equal(composeLaneIndex('C1'), -1);
});

test('the fixture composeAction is accepted exactly', () => {
  const out = validateComposeAction(FIXTURE.composeAction);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.parts.length, 3);
  assert.equal(out.why, FIXTURE.composeAction.why);
  assert.deepEqual(out.parts.map((p) => p.lane), ['A1', 'B2', 'A3']);
});

test('every composeInvalid entry is rejected whole', () => {
  assert.ok(FIXTURE.composeInvalid.length >= 4);
  const codes = [];
  for (const entry of FIXTURE.composeInvalid) {
    const out = validateComposeAction(invalidAction(entry));
    assert.equal(out.ok, false, `${entry.why} was accepted`);
    assert.equal(out.parts, undefined, 'no partial list leaks out');
    codes.push(out.code);
  }
  assert.deepEqual(codes, ['COMPOSE_INVALID', 'TOO_MANY_PARTS', 'LANE_DUPLICATE', 'LANE_ROLE_MISMATCH']);
  for (const code of codes.filter((c) => c !== 'COMPOSE_INVALID')) assert.ok(code in FIXTURE.refusalCodes, `${code} is a contract refusal code`);
});

test('an unknown field anywhere refuses the whole action', () => {
  for (const edit of [
    (a) => { a.extra = 1; },
    (a) => { a.parts[2].playbackRate = 1.1; },
    (a) => { a.parts[1].section.note = 'x'; },
    (a) => { a.parts[0].pitch = 2; },
  ]) {
    const a = composeAction((x) => { edit(x); return x; });
    assert.equal(validateComposeAction(a).ok, false, JSON.stringify(a).slice(0, 120));
  }
});

test('missing or mistyped fields refuse the action', () => {
  const bad = [
    (a) => { delete a.parts[0].trackId; },
    (a) => { a.parts[0].bar = 0; },
    (a) => { a.parts[0].bar = 9.5; },
    (a) => { a.parts[0].speed = 'double'; },
    (a) => { a.parts[0].role = 'guitar'; },
    (a) => { a.parts[0].startSec = 200; },
    (a) => { a.parts[0].gainDb = 40; },
    (a) => { a.parts[0].stemSampleRate = 0; },
    (a) => { a.parts[0].section.basis = 'guess'; },
    (a) => { a.parts[0].bpm = null; }, // a fit needs a tempo
    (a) => { a.parts = []; },
    (a) => { a.type = 'propose'; },
  ];
  for (const edit of bad) {
    const a = composeAction((x) => { edit(x); return x; });
    assert.equal(validateComposeAction(a).ok, false, JSON.stringify(a).slice(0, 160));
  }
  // one or two parts are fine, and a natural-speed part needs no tempo
  const one = composeAction((a) => { a.parts = [a.parts[2]]; a.parts[0].bpm = null; a.parts[0].bpmSource = null; return a; });
  assert.equal(validateComposeAction(one).ok, true);
});

test('the await_analysis action is accepted exactly and an unknown field refuses it', () => {
  const ok = validateAwaitAnalysis(FIXTURE.awaitAnalysisAction);
  assert.equal(ok.ok, true);
  assert.deepEqual([ok.source, ok.trackId, ok.title], ['S2', 'trk-drums', 'Recording Y']);
  assert.equal(validateAwaitAnalysis({ ...FIXTURE.awaitAnalysisAction, eta: 3 }).ok, false);
  assert.equal(validateAwaitAnalysis({ type: 'await_analysis', source: 'S2' }).ok, false);
});

test('through the Producer, an invalid action places nothing and fetches no stem', async () => {
  for (const entry of FIXTURE.composeInvalid) {
    const m = await mounted({ onAgent: () => composeAnswer(invalidAction(entry)) });
    const said = await m.tell('put them together');
    assert.match(said, /I have placed nothing/, entry.why);
    assert.equal(m.ideaClips().length, 0);
    assert.equal(m.idea(), null);
    assert.equal(m.calls.filter((c) => c.url.startsWith('/api/stems/')).length, 0, 'no section was fetched');
    assert.equal(m.s.decodedBytes, 0);
    assert.deepEqual(Object.keys(m.s.buffers), []);
    dom.window.document.getElementById('main').replaceChildren();
  }
});

test('a composition that is not the whole answer is refused whole', async () => {
  const m = await mounted({
    onAgent: () => ({ status: 200, body: { reply: '', steps: [], actions: [composeAction(), { type: 'transport', op: 'play' }] } }),
  });
  const said = await m.tell('compose and play');
  assert.match(said, /whole answer/);
  assert.equal(m.idea(), null);
  assert.equal(clone(FIXTURE).version, 'abracadabra-0/v1');
});
