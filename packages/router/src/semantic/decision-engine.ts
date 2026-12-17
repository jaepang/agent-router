import type { ChoiceResponse, SystemOneRequest } from "@typesafe-ai/sdk";
import type { ReasoningEffort } from "../domain/model-profile.js";
import type { WorkflowPhase } from "../domain/session.js";
import type { EnrichmentShapes } from "../enrich/buckets.js";
import type { SemanticCandidate } from "./candidate.js";
import { cacheValueQuestion } from "./cache-assessor.js";
import { effortQuestion } from "./effort-selector.js";
import { isTopTier } from "../live-effort/levels.js";
import { autoCandidates } from "./auto-default.js";
import { deterministicFallback } from "./fallback.js";
import { phaseQuestion } from "./phase-classifier.js";
import { routeQuestion } from "./route-ranker.js";
import { taskFamilyQuestion } from "./task-classifier.js";
import { complexityQuestion, consequenceQuestion, creativityQuestion } from "./task-scorer.js";
import { assertSafeState, type TypeSafePort } from "./typesafe-client.js";
import { shouldReconsiderRoute } from "../sessions/phase-transition.js";

export type { SemanticCandidate } from "./candidate.js";

export interface DecideRouteInput {
  task: string;
  candidates: SemanticCandidate[];
  /**
   * The caller named the model (`--model`), so `explicitOnly` candidates stay in play.
   * Without it they are dropped here, whatever the caller passed.
   */
  explicitSelection?: boolean;
  topTierUnlocked: boolean;
  client: TypeSafePort;
  previousRoute?: {
    opaqueId: string;
    phase: WorkflowPhase;
    effort: ReasoningEffort;
  };
  /** Bucketed task size. Never carries a path; see enrich/buckets.ts. */
  enrichment?: EnrichmentShapes;
}

export type RouteDecisionResult =
  | {
      status: "selected";
      candidateOpaqueId: string;
      effort: ReasoningEffort;
      phase: WorkflowPhase;
      family: string;
      confidence: number;
      reason: string;
      sticky: boolean;
      /** Confidence was low and the router chose instead of asking; `options` were the top two. */
      autoResolvedAskUser?: { options: string[] };
      trace?: { fallbackUsed: boolean };
    }
  | { status: "invalid-choice" }
  | { status: "no-candidates" }
  | { status: "unsafe-state" }
  | { status: "typesafe-unavailable"; fallback?: ReturnType<typeof deterministicFallback> };

export function applyConfidencePolicy(input: {
  consequenceScore: number;
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
  eligibleIds: string[];
}): { action: "ask-user"; options: string[] } | { action: "use-default"; option: string } {
  const ranked = Object.entries(input.probabilities)
    .filter(([id]) => input.eligibleIds.includes(id))
    .sort((left, right) => right[1] - left[1])
    .map(([id]) => id);
  if (input.consequenceScore >= 2 && input.confidence < 0.75 && ranked.length >= 2) {
    return { action: "ask-user", options: ranked.slice(0, 2) };
  }
  const option = input.eligibleIds.includes(input.choice) ? input.choice : ranked[0];
  return { action: "use-default", option: option ?? input.choice };
}

export async function decideRoute(request: DecideRouteInput): Promise<RouteDecisionResult> {
  // High-cost models are routable only on an explicit request; this is the last line of
  // defence for every path below (ranking, ask-user, fallback, sticky reuse).
  const input = {
    ...request,
    candidates: request.explicitSelection ? request.candidates : autoCandidates(request.candidates),
  };
  if (input.candidates.length === 0) {
    return { status: "no-candidates" };
  }
  const eligibleIds = input.candidates.map((candidate) => candidate.opaqueId);
  const classificationState = {
    task: input.task,
    candidateCount: input.candidates.length,
    ...(input.enrichment ? { enrichment: input.enrichment } : {}),
  };
  try {
    assertSafeState(classificationState);
  } catch {
    return { status: "unsafe-state" };
  }

  let classification;
  try {
    classification = await input.client.systemOne({
      state: classificationState,
      questions: {
        family: taskFamilyQuestion(),
        phase: phaseQuestion(),
        complexity: complexityQuestion(),
        creativity: creativityQuestion(),
        consequence: consequenceQuestion(),
        cacheValue: cacheValueQuestion(),
      },
    });
  } catch {
    return {
      status: "typesafe-unavailable",
      fallback: deterministicFallback({
        family: "routine-transformation",
        candidates: input.candidates,
      }),
    };
  }

  const family = classification.answers.family.choice;
  const phase = classification.answers.phase.choice as WorkflowPhase;
  const previous = input.previousRoute;
  const previousCandidate = previous
    ? input.candidates.find((candidate) => candidate.opaqueId === previous.opaqueId)
    : undefined;
  const routeStillEligible = Boolean(
    previousCandidate?.supportedEfforts.includes(previous!.effort),
  );
  if (
    previous &&
    !shouldReconsiderRoute({
      currentPhase: previous.phase,
      nextPhase: phase,
      routeStillEligible,
    })
  ) {
    return {
      status: "selected",
      candidateOpaqueId: previous.opaqueId,
      effort: previous.effort,
      phase,
      family,
      confidence: 1,
      reason: `reused previous route ${previous.opaqueId} (same phase)`,
      sticky: true,
    };
  }
  const rankingState = {
    task: input.task,
    family,
    phase,
    complexity: classification.answers.complexity.score,
    creativity: classification.answers.creativity.score,
    consequence: classification.answers.consequence.score,
    cacheValue: classification.answers.cacheValue.score,
    candidates: input.candidates.map((candidate) => ({
      opaqueId: candidate.opaqueId,
      agent: candidate.agent,
      projectedRemainingRatio: candidate.projectedRemainingRatio,
      capabilities: candidate.capabilities,
      supportedEfforts: [...candidate.supportedEfforts],
    })),
  };
  try {
    assertSafeState(rankingState);
  } catch {
    return { status: "unsafe-state" };
  }

  let ranking;
  try {
    ranking = await input.client.systemOne({
      state: rankingState,
      questions: { route: routeQuestion(input.candidates) },
    });
  } catch {
    return {
      status: "typesafe-unavailable",
      fallback: deterministicFallback({
        family,
        candidates: input.candidates,
      }),
    };
  }
  const route = ranking.answers.route as ChoiceResponse;
  if (!eligibleIds.includes(route.choice)) {
    return { status: "invalid-choice" };
  }
  const confidenceDecision = applyConfidencePolicy({
    consequenceScore: classification.answers.consequence.score,
    choice: route.choice,
    confidence: route.confidence,
    probabilities: route.probabilities as Record<string, number>,
    eligibleIds,
  });
  // A low-confidence, high-consequence call is resolved here, never handed back to the user:
  // prefer an `autoDefault` model among the top two, else keep the better-ranked one.
  const askedOptions =
    confidenceDecision.action === "ask-user" ? confidenceDecision.options : undefined;
  const optionCandidates = askedOptions
    ? askedOptions.flatMap((id) => input.candidates.filter((c) => c.opaqueId === id))
    : [];
  const resolvedId = askedOptions
    ? (optionCandidates.find((candidate) => candidate.autoDefault)?.opaqueId ?? askedOptions[0])
    : confidenceDecision.action === "use-default"
      ? confidenceDecision.option
      : undefined;
  const selected = input.candidates.find((candidate) => candidate.opaqueId === resolvedId);
  if (!selected) {
    return { status: "invalid-choice" };
  }
  const autoResolvedAskUser = askedOptions ? { options: askedOptions } : undefined;
  let effortResponse;
  try {
    effortResponse = await input.client.systemOne({
      state: {
        task: input.task,
        family,
        phase,
        complexity: classification.answers.complexity.score,
        creativity: classification.answers.creativity.score,
        ...(input.enrichment ? { enrichment: input.enrichment } : {}),
      },
      questions: {
        effort: effortQuestion([...selected.supportedEfforts], input.topTierUnlocked),
      },
    });
  } catch {
    return {
      status: "selected",
      candidateOpaqueId: selected.opaqueId,
      effort: selected.supportedEfforts.includes("low")
        ? "low"
        : (selected.supportedEfforts[0] ?? "medium"),
      phase,
      family,
      confidence: route.confidence,
      reason: `${selectionReason(selected.opaqueId, route.confidence, askedOptions)}; default effort used after effort selection failed`,
      sticky: false,
      ...(autoResolvedAskUser ? { autoResolvedAskUser } : {}),
      trace: { fallbackUsed: true },
    };
  }
  const effort = effortResponse.answers.effort.choice as ReasoningEffort;
  if (isTopTier(effort) && !input.topTierUnlocked) {
    return { status: "invalid-choice" };
  }
  return {
    status: "selected",
    candidateOpaqueId: selected.opaqueId,
    effort,
    phase,
    family,
    confidence: route.confidence,
    reason: `${selectionReason(selected.opaqueId, route.confidence, askedOptions)} for ${family} in phase ${phase}`,
    sticky: false,
    ...(autoResolvedAskUser ? { autoResolvedAskUser } : {}),
  };
}

function selectionReason(opaqueId: string, confidence: number, askedOptions?: string[]): string {
  return askedOptions
    ? `Low confidence (${confidence.toFixed(2)}) between ${askedOptions.join(" and ")}; auto-resolved to ${opaqueId} (default model preferred)`
    : `TypeSafe selected ${opaqueId}`;
}

export type { SystemOneRequest };
