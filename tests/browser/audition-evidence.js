// Test-only evidence validator for the First Hearing Chorus Fit browser
// journey. It never touches the product: it turns a `session.lastAudition`
// report into timing evidence only when that report is fresh, complete and
// belongs to a take newer than the last one already reported.
//
// Freshness uses the Producer's EXISTING authoritative lifecycle markers,
// `conv.turn` and `conv.epoch`, surfaced on the report by the product (see
// arrangement-producer.js). No new identifier is introduced here. A report
// whose turn is not strictly newer than the floor is stale (for example an
// interrupted take that never published its own report) and is rejected.

/**
 * @param {object|null} report  a `session.lastAudition`-shaped object
 * @param {object} options
 * @param {number} options.floorTurn  turn of the last accepted report
 * @param {number} options.floorEpoch epoch of the last accepted report
 * @param {number} options.expectedCandidates exact number of measured candidates
 * @returns {{ ok: boolean, reasons: string[], entries: Array<{label: string,
 *   renderMs: number, turn: number, epoch: number}>, turn: number, epoch: number }}
 */
export function validateAuditionReport(report, { floorTurn = 0, floorEpoch = 0, expectedCandidates } = {}) {
  const reasons = [];
  const entries = [];
  const turn = report?.turn;
  const epoch = report?.epoch;

  if (!report || report.ok !== true) reasons.push('no completed audition (ok !== true)');

  if (!Number.isInteger(turn) || turn <= 0) {
    reasons.push('report has no positive integer turn (no take identity)');
  } else if (turn <= floorTurn) {
    reasons.push(`stale report: turn ${turn} is not newer than ${floorTurn}`);
  }
  if (!Number.isInteger(epoch) || epoch < 0) {
    reasons.push('report has no integer epoch (no lifecycle generation)');
  } else if (epoch < floorEpoch) {
    reasons.push(`stale report: epoch ${epoch} predates ${floorEpoch}`);
  }

  const candidates = report?.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    reasons.push('no measured candidates');
  } else if (Number.isInteger(expectedCandidates) && candidates.length !== expectedCandidates) {
    reasons.push(`expected ${expectedCandidates} measured candidates, saw ${candidates.length}`);
  }

  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      const renderMs = candidate?.measures?.renderMs;
      if (!Number.isFinite(renderMs) || renderMs <= 0) {
        reasons.push(`candidate ${JSON.stringify(candidate?.label)} has non-positive or non-finite renderMs ${renderMs}`);
        continue;
      }
      // Only a fully validated, fresh report contributes evidence; each entry
      // carries the completed take's identity.
      entries.push({ label: candidate.label, renderMs, turn, epoch });
    }
  }

  // A rejected report contributes NO evidence: stale or malformed timings must
  // never masquerade as current. Only a fully valid report exposes its entries.
  const ok = reasons.length === 0;
  return { ok, reasons, entries: ok ? entries : [], turn, epoch };
}
