// Test-only evidence validator for the First Hearing Chorus Fit browser
// journey. It never touches the product: it turns a `session.lastAudition`
// report into timing evidence only when that report is a TERMINAL successful
// completion, belongs to the exact currently-expected take request, and comes
// from the active project generation.
//
// REPAIR 003: publication of preliminary measurements is not completion. The
// report carries an explicit requestId (not just a monotonic turn number), a
// status that is only 'completed' at the take's successful reply, and the
// projectGeneration (session.transitions) it completed in. A cancelled take,
// a wrong request, or a report collected after Open/New/reopen (even of the
// same project id, which bumps the generation) is rejected.
//
// Kept pure: all state is passed in as options. No product identifiers are
// minted here; the product supplies them on the report.

/**
 * @param {object|null} report  a `session.lastAudition`-shaped object
 * @param {object} options
 * @param {number} options.floorTurn  turn of the last accepted report
 * @param {number} options.floorEpoch epoch of the last accepted report
 * @param {number} options.expectedCandidates exact number of measured candidates
 * @param {number} [options.expectedRequest] the currently-expected take request id
 * @param {number} [options.projectGeneration] active project generation at collection
 * @returns {{ ok: boolean, reasons: string[], entries: Array<{label: string,
 *   renderMs: number, turn: number, epoch: number, requestId: number,
 *   projectGeneration: number, status: string}>, turn: number, epoch: number,
 *   requestId: number }}
 */
export function validateAuditionReport(report, {
  floorTurn = 0, floorEpoch = 0, expectedCandidates,
  expectedRequest, projectGeneration,
} = {}) {
  const reasons = [];
  const entries = [];
  const turn = report?.turn;
  const epoch = report?.epoch;
  const requestId = report?.requestId;
  const status = report?.status;

  if (!report || report.ok !== true) reasons.push('no completed audition (ok !== true)');

  // Terminal successful completion, not a pending publication or a cancelled
  // take. This is the definitive distinction between valid and stale evidence.
  if (status !== 'completed') {
    reasons.push(`report is not a terminal successful completion (status ${JSON.stringify(status)})`);
  }

  // Explicit request identity (independent of the monotonic turn number).
  if (!Number.isInteger(requestId) || requestId <= 0) {
    reasons.push('report has no positive integer requestId (no exact take request)');
  } else if (expectedRequest != null && requestId !== expectedRequest) {
    reasons.push(`report is for request ${requestId}, not the currently expected request ${expectedRequest}`);
  }

  // The report must belong to the active project generation; Open/New/reopen
  // bumps it even when the project id is unchanged.
  if (projectGeneration !== undefined) {
    if (!Number.isInteger(report?.projectGeneration)) {
      reasons.push('report has no integer projectGeneration (no active-project binding)');
    } else if (report.projectGeneration !== projectGeneration) {
      reasons.push(`report is from project generation ${report.projectGeneration}, not the active generation ${projectGeneration}`);
    }
  }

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
      // Only a fully validated, completed report contributes evidence; each
      // entry carries the completed take's identities for provenance.
      entries.push({ label: candidate.label, renderMs, turn, epoch, requestId, projectGeneration: report.projectGeneration, status });
    }
  }

  // A rejected report contributes NO evidence: stale, cancelled or malformed
  // timings must never masquerade as current. Only a fully valid report.
  const ok = reasons.length === 0;
  return { ok, reasons, entries: ok ? entries : [], turn, epoch, requestId };
}
