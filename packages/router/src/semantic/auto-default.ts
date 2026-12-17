import type { SemanticCandidate } from "./candidate.js";

/** Candidates the router may pick on its own: everything not reserved for an explicit request. */
export function autoCandidates<T extends Pick<SemanticCandidate, "explicitOnly">>(
  candidates: readonly T[],
): T[] {
  return candidates.filter((candidate) => !candidate.explicitOnly);
}

/**
 * The preferred pick when the router must choose without a clear winner: an `autoDefault`
 * model first, then the one with the most projected quota left. Ties keep input order.
 */
export function pickAutoDefault<
  T extends Pick<SemanticCandidate, "autoDefault" | "projectedRemainingRatio">,
>(candidates: readonly T[]): T | undefined {
  return [...candidates].sort(
    (left, right) =>
      Number(Boolean(right.autoDefault)) - Number(Boolean(left.autoDefault)) ||
      right.projectedRemainingRatio - left.projectedRemainingRatio,
  )[0];
}
