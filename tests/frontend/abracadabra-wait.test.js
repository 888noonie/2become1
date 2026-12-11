// ABRACADABRA-0, contract section 3 "Waiting for an analysis" (PM decision 4, A13, N10).
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, teardownDom } from './helpers/dom.js';
import { ANALYSIS_WAIT_SEC } from '../../src/twobecomeone/studio_static/js/components/arrangement-producer.js';
import { FIXTURE, composeAction, composeAnswer, mounted, recordings, wait } from './helpers/abracadabra.js';

let dom;
test.beforeEach(() => { dom = setupDom(); });
test.afterEach(() => teardownDom(dom));

const ASK = 'Put the second-chorus vocals of X over the drums from Y and the bass from Z, and make them fit.';
const AWAIT_Y = { status: 200, body: { reply: 'I need to listen first.', steps: [], actions: [FIXTURE.awaitAnalysisAction] } };
const AWAIT_Z = { status: 200, body: { reply: '', steps: [], actions: [{ type: 'await_analysis', source: 'S3', trackId: 'trk-bass', title: 'Recording Z' }] } };
const gate = () => { let release; const p = new Promise((r) => { release = r; }); return { p, release }; };
const postsFor = (m, id) => m.calls.filter((c) => c.method === 'POST' && c.url === `/api/tracks/${id}/listening`);
const analyzing = (m) => m.lines().find((l) => l.classList.contains('is-analyzing'));

/** A Library where Y has no analysis yet; its POST waits on `g`. */
async function waiting(extra = {}) {
  const g = gate();
  const docs = recordings();
  const answers = extra.answers ?? [AWAIT_Y, composeAnswer()];
  const m = await mounted({
    docs, unanalysed: new Set(['trk-drums']), onAnalyse: () => g.p.then(() => docs['trk-drums']),
    onAgent: () => answers.shift() ?? { status: 200, body: { reply: 'done', steps: [], actions: [] } },
    ...extra.mount,
  });
  return { m, g, docs };
}

test('the timeout is a named exported constant, 300 s by default', () => {
  assert.equal(ANALYSIS_WAIT_SEC, 300);
});

test('A13: it shows "Analyzing [title]" with a visible Cancel, no progress or ETA; the Studio stays usable', async () => {
  const { m, g } = await waiting();
  await m.tell(ASK);
  const li = analyzing(m);
  assert.ok(li, 'an Analyzing line');
  assert.equal(li.firstChild.textContent, FIXTURE.analyzingLine.replace('{title}', 'Recording Y'));
  const cancel = [...li.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
  assert.ok(cancel && !cancel.disabled, 'a visible Cancel');
  assert.equal(m.prod.querySelector('progress, [role="progressbar"], meter'), null, 'no progress bar');
  assert.doesNotMatch(li.textContent, /\d\s*%|ETA|remaining|seconds? left|about \d/i, 'no ETA or percentage');
  assert.equal(postsFor(m, 'trk-drums').length, 1, 'the existing POST /api/tracks/{id}/listening started it');
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
  // Play and edits still work while it waits.
  const rev = m.s.edit.revision;
  assert.equal(m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 7, volumeDb: -5 } }).ok, true);
  assert.equal(m.s.edit.revision, rev + 1);
  assert.equal(await m.s.play(), true);
  assert.equal(m.prod.querySelector('.daw__talk-input').form.getAttribute('aria-busy'), 'false', 'the chat is not held busy by the wait');
  g.release();
  await wait(30);
});

test('A13: a success resumes the SAME request: the musician\'s words again, visibly, then the composition', async () => {
  const { m, g } = await waiting();
  await m.tell(ASK);
  assert.equal(m.agent().length, 1);
  g.release();
  await wait(60);
  assert.equal(m.agent().length, 2, 'the same request was asked again');
  assert.equal(m.agent()[1].body.message, ASK, 'with the musician\'s own words');
  const again = m.lines().filter((l) => l.classList.contains('is-continued'));
  assert.equal(again.length, 1);
  assert.equal(again[0].textContent, ASK, 'visibly, as the continuation');
  assert.ok(m.idea(), 'and the composition is offered');
  assert.match(analyzing(m).querySelector('.daw__confirm-note').textContent, /Analysis ready/);
  assert.equal(m.ideaClips().length, 0, 'nothing is placed until Hear it');
  m.btn('Hear it').click();
  assert.equal(m.ideaClips().length, 3);
});

test('A13: a change to a target lane while it waits places nothing (AUTHORITY_LOST) after the resume', async () => {
  const { m, g } = await waiting();
  await m.tell(ASK);
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 2, volumeDb: -6 } }); // A3 bass: a lane the composition writes
  const rev = m.s.edit.revision;
  g.release();
  await wait(60);
  assert.equal(m.agent().length, 2, 'the request resumed');
  assert.match(m.lastLine(), /AUTHORITY_LOST/);
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
  assert.equal(m.s.edit.revision, rev, 'zero commands');
  assert.equal(m.s.decodedBytes, 0);
});

test('A13: a change to a lane the composition does not write while it waits is free', async () => {
  const { m, g } = await waiting();
  await m.tell(ASK);
  m.s.apply({ name: 'setTrackVolume', args: { trackIndex: 7, volumeDb: -6 } });
  g.release();
  await wait(60);
  assert.ok(m.idea());
});

test('A13: Cancel retires the request at once, aborts its fetch, and says the server may still finish', async () => {
  const { m, g } = await waiting();
  await m.tell(ASK);
  const post = postsFor(m, 'trk-drums')[0];
  [...analyzing(m).querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
  assert.equal(post.signal.aborted, true, 'its fetch was aborted');
  assert.match(m.lastLine(), /Cancelled/);
  assert.match(m.lastLine(), /server may still finish analysing it and keep the result/);
  assert.match(m.lastLine(), /placed nothing/);
  assert.equal([...analyzing(m).querySelectorAll('button')].every((b) => b.disabled), true);
  g.release();
  await wait(60);
  assert.equal(m.agent().length, 1, 'nothing resumed');
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
});

test('A13: a failed analysis is ANALYSIS_FAILED and places nothing', async () => {
  const docs = recordings();
  const m = await mounted({ docs, unanalysed: new Set(['trk-drums']), onAnalyse: () => ({ __fail: 'the analyser crashed' }), onAgent: () => AWAIT_Y });
  await m.tell(ASK);
  await wait(40);
  assert.match(m.lastLine(), /ANALYSIS_FAILED/);
  assert.match(m.lastLine(), /the analyser crashed/);
  assert.match(m.lastLine(), /placed nothing/);
  assert.equal(m.agent().length, 1);
  assert.equal(m.idea(), null);
});

test('A13: past ANALYSIS_WAIT_SEC it is ANALYSIS_TIMEOUT: the fetch is aborted and nothing is placed', async () => {
  const { m, g } = await waiting({ mount: { analysisWaitSec: 0.05 } });
  await m.tell(ASK);
  const post = postsFor(m, 'trk-drums')[0];
  await wait(120);
  assert.match(m.lastLine(), /ANALYSIS_TIMEOUT/);
  assert.match(m.lastLine(), /after 0\.05 s/);
  assert.match(m.lastLine(), /server may still finish/);
  assert.equal(post.signal.aborted, true);
  g.release();
  await wait(40);
  assert.equal(m.agent().length, 1, 'a late answer resumes nothing');
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
});

test('A13: a stale return after a NEWER request places nothing and says AUTHORITY_LOST', async () => {
  const answers = [AWAIT_Y, { status: 200, body: { reply: 'Sure, a different thing.', steps: [], actions: [] } }, composeAnswer()];
  const { m, g } = await waiting({ answers });
  await m.tell(ASK);
  await m.tell('never mind that, what tempo is it?');
  assert.equal(m.agent().length, 2);
  assert.match(analyzing(m).querySelector('.daw__confirm-note').textContent, /Superseded/);
  g.release();
  await wait(60);
  assert.equal(m.agent().length, 2, 'the old request did not resume');
  assert.match(m.lastLine(), /AUTHORITY_LOST/);
  assert.match(m.lastLine(), /after you sent a newer request/);
  assert.equal(m.idea(), null);
  assert.equal(m.ideaClips().length, 0);
});

test('A13 / N10: a return after New places nothing in the new project', async () => {
  const { m, g } = await waiting();
  await m.tell(ASK);
  await m.s.newProject();
  g.release(); // straight away: the Producer has not yet noticed the new project
  await wait(60);
  assert.equal(m.agent().length, 1, 'the old request was not resumed in the new project');
  assert.equal(m.idea(), null);
  assert.equal(m.s.state.clips.length, 0);
  assert.equal(m.s.decodedBytes, 0);
  assert.match(m.prod.querySelector('.daw__producer-status').textContent, /AUTHORITY_LOST/);
});

test('A13: Stop everything ends the wait like Cancel: fetch aborted, nothing resumes', async () => {
  const { m, g } = await waiting();
  await m.tell(ASK);
  const post = postsFor(m, 'trk-drums')[0];
  let stops = 0;
  const stop = m.s.stop.bind(m.s);
  m.s.stop = () => { stops += 1; return stop(); };
  m.chatOptions.onUrgent('stopEverything');
  assert.equal(post.signal.aborted, true);
  assert.equal(stops, 1);
  assert.match(m.lastLine(), /Cancelled/);
  g.release();
  await wait(60);
  assert.equal(m.agent().length, 1);
  assert.equal(m.idea(), null);
});

test('A13: a second missing recording is analysed in turn, with its own line, one wait at a time', async () => {
  const docs = recordings();
  const g1 = gate();
  const g2 = gate();
  const answers = [AWAIT_Y, AWAIT_Z, composeAnswer()];
  const m = await mounted({
    docs, unanalysed: new Set(['trk-drums', 'trk-bass']),
    onAnalyse: (id) => (id === 'trk-drums' ? g1.p.then(() => docs[id]) : g2.p.then(() => docs[id])),
    onAgent: () => answers.shift(),
  });
  await m.tell(ASK);
  const live = () => m.prod.querySelectorAll('.daw__analyzing button:not([disabled])').length;
  assert.equal(live(), 1);
  g1.release();
  await wait(60);
  assert.equal(m.agent().length, 2);
  assert.equal(m.lines().filter((l) => l.classList.contains('is-analyzing')).length, 2, 'its own Analyzing line');
  assert.deepEqual(m.lines().filter((l) => l.classList.contains('is-analyzing')).map((l) => l.firstChild.textContent), ['Analyzing Recording Y', 'Analyzing Recording Z']);
  assert.equal(live(), 1, 'one wait at a time');
  assert.equal(m.idea(), null, 'still waiting');
  g2.release();
  await wait(60);
  assert.equal(m.agent().length, 3);
  assert.ok(m.idea());
  assert.deepEqual(m.agent().map((c) => c.body.message), [ASK, ASK, ASK]);
});

test('an analysis that finishes but is still unreadable ends the request instead of looping', async () => {
  const docs = recordings();
  const m = await mounted({ docs, unanalysed: new Set(['trk-drums']), onAnalyse: () => docs['trk-drums'], onAgent: () => AWAIT_Y });
  await m.tell(ASK);
  await wait(60);
  assert.equal(m.agent().length, 2, 'asked once more');
  assert.match(m.lastLine(), /ANALYSIS_FAILED/);
  assert.match(m.lastLine(), /was analysed, but I still cannot read it/);
  assert.equal(m.idea(), null);
  assert.equal(composeAction().parts.length, 3);
});
