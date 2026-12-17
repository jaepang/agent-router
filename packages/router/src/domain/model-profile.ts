import { z } from "zod";
import { AgentIdSchema, ModelIdSchema, ProviderIdSchema } from "./ids.js";
import { RatioSchema } from "./account.js";

export const ReasoningEffortSchema = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export const ModelCapabilitiesSchema = z.object({
  planning: RatioSchema,
  coding: RatioSchema,
  debugging: RatioSchema,
  creativity: RatioSchema,
  research: RatioSchema,
});

export const ModelProfileSchema = z.object({
  id: ModelIdSchema,
  provider: ProviderIdSchema,
  agent: AgentIdSchema,
  launchName: z.string().min(1),
  supportedEfforts: z.array(ReasoningEffortSchema).min(1),
  capabilities: ModelCapabilitiesSchema,
  relativeQuotaCost: z.number().positive(),
  relativeLatency: z.number().positive(),
  // The provider quota pool this model draws from; matches UsageWindow.pool.
  quotaPool: z.string().min(1).optional(),
  /**
   * High-cost model that is never an automatic candidate: it is routable only when the
   * caller names it (`router run --model`). Automatic ranking, ask-user resolution,
   * fallbacks, and session continuation all skip it.
   */
  explicitOnly: z.boolean().optional(),
  /** The preferred automatic pick for its agent when the router must choose without a clear winner. */
  autoDefault: z.boolean().optional(),
});

export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;
export type ModelProfile = z.infer<typeof ModelProfileSchema>;
