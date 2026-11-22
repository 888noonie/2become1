// JUNIOR REPAIR 002 / BLOCKER 3. Negative controls for the test-only
// evidence validator used by the First Hearing Chorus Fit browser journey.
// A stale, interrupted, incomplete or malformed report must be rejected and
// must never contribute timing evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAuditionReport } from '../../browser/audition-evidence.js';

const base = (over = {}) => ({
  ok: true, turn: 5, epoch: 2,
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
