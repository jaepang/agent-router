import type { AgentId } from "../domain/ids.js";
import type { ReasoningEffort } from "../domain/model-profile.js";

export interface SemanticCandidate {
  opaqueId: string;
  agent: AgentId;
  modelId: string;
  supportedEfforts: readonly ReasoningEffort[];
  projectedRemainingRatio: number;
  /** Routable only when the caller named the model; never an automatic pick. */
  explicitOnly?: boolean;
  /** Preferred automatic pick for its agent. */
  autoDefault?: boolean;
  capabilities: {
    planning: number;
    coding: number;
    debugging: number;
    creativity: number;
    research: number;
  };
}
