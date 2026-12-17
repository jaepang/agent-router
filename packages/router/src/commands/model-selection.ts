import type { AgentId } from "../domain/ids.js";
import type { ModelProfile } from "../domain/model-profile.js";

/** Accepted spellings of `--agent`; `claude` is the short form of `claude-code`. */
const AGENT_ALIASES: Record<string, AgentId> = {
  codex: "codex",
  claude: "claude-code",
  "claude-code": "claude-code",
  cursor: "cursor",
};

export interface ModelSelection {
  /** Models the caller named; empty when the router picks on its own. */
  pinned: ModelProfile[];
  agent?: AgentId;
}

export type ModelSelectionResult =
  { ok: true; selection: ModelSelection } | { ok: false; error: string };

/**
 * Resolves `--model <id|launchName>` and `--agent` against the catalog. A model matches by
 * full id, launch name, or the id without its provider prefix, case-insensitively.
 */
export function resolveModelSelection(
  input: { model?: string; agent?: string },
  models: readonly ModelProfile[],
): ModelSelectionResult {
  let agent: AgentId | undefined;
  if (input.agent !== undefined) {
    agent = AGENT_ALIASES[input.agent.toLowerCase()];
    if (!agent) {
      return {
        ok: false,
        error: `Unknown agent "${input.agent}". Use one of: ${Object.keys(AGENT_ALIASES).join(", ")}.`,
      };
    }
  }
  if (input.model === undefined) {
    return { ok: true, selection: { pinned: [], ...(agent ? { agent } : {}) } };
  }
  const wanted = input.model.toLowerCase();
  const matches = models.filter(
    (model) =>
      model.id.toLowerCase() === wanted ||
      model.launchName.toLowerCase() === wanted ||
      model.id.toLowerCase().endsWith(`:${wanted}`),
  );
  const named = agent ? matches.filter((model) => model.agent === agent) : matches;
  if (named.length === 0) {
    const known = models.map((model) => model.launchName).join(", ");
    return {
      ok: false,
      error:
        matches.length > 0
          ? `Model "${input.model}" is not a ${agent} model.`
          : `Unknown model "${input.model}". Known launch names: ${known}.`,
    };
  }
  const exact = named.filter((model) => model.id.toLowerCase() === wanted);
  const pinned = exact.length > 0 ? exact : named;
  if (pinned.length > 1) {
    return {
      ok: false,
      error: `Model "${input.model}" is ambiguous (${pinned.map((model) => model.id).join(", ")}). Use the full id.`,
    };
  }
  return { ok: true, selection: { pinned, ...(agent ? { agent } : {}) } };
}
