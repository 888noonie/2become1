// JUNIOR REPAIR 002 / BLOCKER 3. Negative controls for the test-only
// evidence validator used by the First Hearing Chorus Fit browser journey.
// A stale, interrupted, incomplete or malformed report must be rejected and
// must never contribute timing evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAuditionReport } from '../../browser/audition-evidence.js';

// A completed report is bound to an explicit request id, a terminal
// 'completed' status, and the project generation it completed in.
const base = (over = {}) => ({
  ok: true, turn: 5, epoch: 2,
  status: 'completed', requestId: 7, projectGeneration: 3,
  candidates: [
    { label: 'as planned', measures: { renderMs: 15000 } },
    { label: 'with a drum crossfade', measures: { renderMs: 11000 } },
  ],
  ...over,
});

test('a fresh, complete report yields evidence tagged with the take identity', () => {
  const r = validateAuditionReport(base(), { floorTurn: 4, floorEpoch: 2, expectedCandidates: 2 });
  assert.equal(r.ok, true, r.reasons.join('; '));
  assert.deepEqual(r.entries.map((e) => e.renderMs), [15000, 11000]);
  assert.ok(r.entries.every((e) => e.turn === 5 && e.epoch === 2));
});

test('a stale report (turn not newer) is rejected and yields no evidence', () => {
  const r = validateAuditionReport(base(), { floorTurn: 5, floorEpoch: 2, expectedCandidates: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.entries.length, 0, 'no stale timings become evidence');
  assert.match(r.reasons.join(' '), /stale/);
});

test('an interrupted take with no completed audition is rejected', () => {
  const r = validateAuditionReport({ ok: false, error: 'the lanes changed' }, { expectedCandidates: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.entries.length, 0);
  assert.match(r.reasons.join(' '), /no completed audition/);
});

test('a report with no take identity is rejected', () => {
  assert.equal(validateAuditionReport(base({ turn: undefined }), { expectedCandidates: 2 }).ok, false);
  assert.equal(validateAuditionReport(base({ epoch: undefined }), { expectedCandidates: 2 }).ok, false);
});

test('non-positive, non-finite renderMs and wrong candidate counts are rejected', () => {
  const badValues = base({ candidates: [
    { label: 'x', measures: { renderMs: 0 } },
    { label: 'y', measures: { renderMs: 1 } },
  ] });
  assert.equal(validateAuditionReport(badValues, { expectedCandidates: 2 }).ok, false);
  const infinite = base({ candidates: [{ label: 'x', measures: { renderMs: Infinity } }] });
  assert.equal(validateAuditionReport(infinite, { expectedCandidates: 1 }).ok, false);
  assert.equal(validateAuditionReport(base(), { expectedCandidates: 3 }).ok, false);
  const empty = validateAuditionReport(base({ candidates: [] }), { expectedCandidates: 2 });
  assert.equal(empty.ok, false);
  assert.equal(empty.entries.length, 0);
});

// JUNIOR REPAIR 003 / BLOCKER 2. Evidence must belong to a TERMINAL successful
// completion, the exact currently-expected request, and the active project
// generation. On d6aaa98 the validator had none of these checks.

// C. A report is published (two candidates) while its Play is held, then Take
// over cancels the take before it replies. Publication is NOT completion.
test('C: a published report cancelled before successful completion is rejected (REPAIR 003)', () => {
  const opts = {
    floorTurn: 4, floorEpoch: 2, expectedCandidates: 2,
    expectedRequest: 7, projectGeneration: 3,
  };
  for (const status of ['pending', 'cancelled']) {
    const r = validateAuditionReport(base({ status }), opts);
    assert.equal(r.ok, false, `status ${status} must not be accepted as completed evidence`);
    assert.equal(r.entries.length, 0, 'no timings from a non-completed report');
    assert.match(r.reasons.join(' '), /completion|status/i);
  }
});

// D. A completed report from project A (generation 3) is collected after
// opening project B (generation 4). A reopen of the same project id also bumps
// the generation, so it must be rejected too. A mismatched request is rejected.
test('D: a completed report collected after switching projects is rejected (REPAIR 003)', () => {
  const opts = {
    floorTurn: 4, floorEpoch: 2, expectedCandidates: 2,
    expectedRequest: 7, projectGeneration: 4, // collection happens in B, report finished in A
  };
  const switched = validateAuditionReport(base(), opts);
  assert.equal(switched.ok, false, 'A’s report is not evidence for project B');
  assert.equal(switched.entries.length, 0);
  assert.match(switched.reasons.join(' '), /project generation|active project/i);
  // Same project id, changed generation (a reopen): still rejected.
  const reopened = validateAuditionReport(base({ projectGeneration: 3 }), {
    ...opts, expectedRequest: 7, projectGeneration: 4,
  });
  assert.equal(reopened.ok, false, 'a reopened same-id generation change invalidates the report');
  // A report for a different (not currently expected) request is rejected.
  const wrongRequest = validateAuditionReport(base(), { ...opts, expectedRequest: 99, projectGeneration: 3 });
  assert.equal(wrongRequest.ok, false, 'a stale request id is not the expected request');
});
