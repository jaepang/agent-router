import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createProgram } from "../../src/cli.js";
import { loadModelCatalog } from "../../src/catalog/model-catalog.js";
import { executeRun, type RunDeps } from "../../src/commands/run.js";
import { resolveModelSelection } from "../../src/commands/model-selection.js";
import { AccountSchema } from "../../src/domain/account.js";
import { decideRoute } from "../../src/semantic/decision-engine.js";
import { deterministicFallback } from "../../src/semantic/fallback.js";
import { buildHandoff, formatHandoffPrompt } from "../../src/handoff/handoff-builder.js";
import { createHerdrClient } from "../../src/launch/herdr-client.js";
import { openDatabase } from "../../src/store/database.js";
import { SessionRepository } from "../../src/store/session-repository.js";
import {
  fakeTypeSafe,
  now,
  usageFor,
  weeklyExhaustedAccounts,
  weeklyExhaustedUsage,
} from "../cli/fixtures.js";

const catalog = loadModelCatalog().models;
const byLaunch = (name: string) => catalog.find((model) => model.launchName === name)!;

const codexAccount = AccountSchema.parse({
  id: "acct_codex",
  label: "codex",
  provider: "openai",
  agent: "codex",
  ownership: "personal",
  collectorPreference: ["official-cli"],
  enabledModels: ["openai:gpt-5.6-terra", "openai:gpt-5.6-luna", "openai:gpt-6-astra"],
  enabled: true,
});
const claudeAccount = AccountSchema.parse({
  id: "acct_claude",
  label: "claude",
  provider: "anthropic",
  agent: "claude-code",
  ownership: "personal",
  collectorPreference: ["official-cli"],
  enabledModels: ["anthropic:claude-sonnet", "anthropic:claude-opus"],
  enabled: true,
});

function deps(overrides: Partial<RunDeps> = {}, script: Parameters<typeof fakeTypeSafe>[0] = {}) {
  return {
    accounts: [codexAccount, claudeAccount],
    models: catalog,
    usage: {
      [codexAccount.id]: usageFor(codexAccount.id, 0.9),
      [claudeAccount.id]: usageFor(claudeAccount.id, 0.9),
    },
    client: fakeTypeSafe(script),
    env: {},
    now,
    ...overrides,
  } satisfies RunDeps;
}

const run = (options: Parameters<typeof executeRun>[1], d: RunDeps = deps()) =>
  executeRun("Implement the approved plan.", { dryRun: true, ...options }, d);

describe("catalog cost flags", () => {
  it("reserves astra and fable for explicit requests and defaults to terra and sonnet", () => {
    expect(byLaunch("gpt-6-astra").explicitOnly).toBe(true);
    expect(byLaunch("fable").explicitOnly).toBe(true);
    expect(byLaunch("fable").id).toBe("anthropic:claude-fable");
    expect(byLaunch("gpt-5.6-terra").autoDefault).toBe(true);
    expect(byLaunch("sonnet").autoDefault).toBe(true);
    expect(byLaunch("opus").explicitOnly).toBeUndefined();
    expect(byLaunch("gpt-5.6-luna").explicitOnly).toBeUndefined();
  });
});

describe("resolveModelSelection", () => {
  it("matches id, launch name, and id without provider, case-insensitively", () => {
    for (const name of ["openai:gpt-5.6-terra", "gpt-5.6-terra", "GPT-5.6-Terra"]) {
      const result = resolveModelSelection({ model: name }, catalog);
      expect(result).toMatchObject({
        ok: true,
        selection: { pinned: [{ id: "openai:gpt-5.6-terra" }] },
      });
    }
    expect(resolveModelSelection({ model: "claude-fable" }, catalog)).toMatchObject({
      ok: true,
      selection: { pinned: [{ launchName: "fable" }] },
    });
  });

  it("maps --agent claude to claude-code and rejects unknown values", () => {
    expect(resolveModelSelection({ agent: "claude" }, catalog)).toMatchObject({
      ok: true,
      selection: { agent: "claude-code", pinned: [] },
    });
    expect(resolveModelSelection({ agent: "gemini" }, catalog)).toMatchObject({ ok: false });
  });

  it("errors clearly for an unknown model or an agent mismatch", () => {
    expect(resolveModelSelection({ model: "nope" }, catalog)).toMatchObject({
      ok: false,
      error: expect.stringContaining('Unknown model "nope"'),
    });
    expect(resolveModelSelection({ model: "sonnet", agent: "codex" }, catalog)).toMatchObject({
      ok: false,
      error: expect.stringContaining("not a codex model"),
    });
  });
});

describe("automatic routing never picks explicit-only models", () => {
  it("ignores an explicit-only model even when TypeSafe prefers it", async () => {
    const astra = `${codexAccount.id}:openai:gpt-6-astra`;
    const result = await run({}, deps({ accounts: [codexAccount] }, { route: astra }));
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ selected: expect.not.stringContaining("astra") });
  });

  it("exits 75 with an exclusion when only explicit-only models are enabled", async () => {
    const onlyAstra = AccountSchema.parse({
      ...codexAccount,
      enabledModels: ["openai:gpt-6-astra"],
    });
    const result = await run(
      {},
      deps({ accounts: [onlyAstra], usage: { [onlyAstra.id]: usageFor(onlyAstra.id, 0.9) } }),
    );
    expect(result.code).toBe(75);
    expect(result.json).toMatchObject({ ok: false });
  });

  it("drops explicit-only candidates inside the decision engine (defence in depth)", async () => {
    const base = {
      agent: "codex" as const,
      supportedEfforts: ["low", "medium"] as const,
      projectedRemainingRatio: 0.9,
      capabilities: { planning: 1, coding: 1, debugging: 1, creativity: 1, research: 1 },
    };
    const decision = await decideRoute({
      task: "Implement the plan.",
      topTierUnlocked: false,
      client: fakeTypeSafe({ route: "astra" }),
      candidates: [
        { ...base, opaqueId: "astra", modelId: "openai:gpt-6-astra", explicitOnly: true },
        { ...base, opaqueId: "terra", modelId: "openai:gpt-5.6-terra", autoDefault: true },
      ],
    });
    expect(decision).toMatchObject({ status: "selected", candidateOpaqueId: "terra" });
    const onlyAstra = await decideRoute({
      task: "Implement the plan.",
      topTierUnlocked: false,
      client: fakeTypeSafe({}),
      candidates: [
        { ...base, opaqueId: "astra", modelId: "openai:gpt-6-astra", explicitOnly: true },
      ],
    });
    expect(onlyAstra.status).toBe("no-candidates");
  });

  it("does not reuse an explicit-only route from the previous session phase", async () => {
    const base = {
      agent: "codex" as const,
      supportedEfforts: ["low", "medium"] as const,
      projectedRemainingRatio: 0.9,
      capabilities: { planning: 1, coding: 1, debugging: 1, creativity: 1, research: 1 },
    };
    const decision = await decideRoute({
      task: "Continue.",
      topTierUnlocked: false,
      client: fakeTypeSafe({}),
      previousRoute: { opaqueId: "astra", phase: "implementation", effort: "medium" },
      candidates: [
        { ...base, opaqueId: "astra", modelId: "openai:gpt-6-astra", explicitOnly: true },
        { ...base, opaqueId: "terra", modelId: "openai:gpt-5.6-terra", autoDefault: true },
      ],
    });
    expect(decision).toMatchObject({
      status: "selected",
      candidateOpaqueId: "terra",
      sticky: false,
    });
  });

  it("deterministic fallback skips explicit-only and prefers the autoDefault model", () => {
    const base = {
      agent: "codex" as const,
      supportedEfforts: ["low", "high"] as const,
      projectedRemainingRatio: 0.5,
      capabilities: { planning: 1, coding: 1, debugging: 1, creativity: 1, research: 1 },
    };
    const picked = deterministicFallback({
      family: "routine-transformation",
      candidates: [
        {
          ...base,
          opaqueId: "astra",
          modelId: "a",
          explicitOnly: true,
          projectedRemainingRatio: 0.99,
        },
        { ...base, opaqueId: "luna", modelId: "l", projectedRemainingRatio: 0.9 },
        { ...base, opaqueId: "terra", modelId: "t", autoDefault: true },
      ],
    });
    expect(picked?.candidateOpaqueId).toBe("terra");
  });

  it("resolves low confidence to the autoDefault model among the top two", async () => {
    const terra = `${codexAccount.id}:openai:gpt-5.6-terra`;
    const luna = `${codexAccount.id}:openai:gpt-5.6-luna`;
    const result = await run(
      {},
      deps(
        { accounts: [codexAccount] },
        {
          family: "planning",
          phase: "planning",
          consequence: 3,
          route: luna,
          routeConfidence: 0.4,
          routeProbabilities: { [luna]: 0.46, [terra]: 0.44 },
        },
      ),
    );
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ selected: terra, autoResolvedAskUser: true });
  });
});

describe("--model and --agent", () => {
  it("routes an explicit-only model the account does not list when named", async () => {
    const result = await run({ model: "fable" });
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({
      selected: `${claudeAccount.id}:anthropic:claude-fable`,
      explicitModel: true,
    });
    expect(result.output).toContain("fable");
    expect((result.json as { reason: string }).reason).toContain("TypeSafe selected");
  });

  it("routes astra when named, and pins to terra by launch name", async () => {
    const astra = await run({ model: "gpt-6-astra" });
    expect(astra.json).toMatchObject({ selected: `${codexAccount.id}:openai:gpt-6-astra` });
    const terra = await run(
      { model: "openai:gpt-5.6-terra" },
      deps({}, { route: `${claudeAccount.id}:anthropic:claude-sonnet` }),
    );
    expect(terra.json).toMatchObject({ selected: `${codexAccount.id}:openai:gpt-5.6-terra` });
  });

  it("does not bypass the account agent: a model with no matching account is not routed", async () => {
    const result = await run({ model: "fable" }, deps({ accounts: [codexAccount] }));
    expect(result.code).toBe(75);
  });

  it("waives enabledModels only for explicit-only models: --model opus still needs the account to list it", async () => {
    const noOpus = AccountSchema.parse({
      ...claudeAccount,
      enabledModels: ["anthropic:claude-sonnet"],
    });
    const result = await run(
      { model: "opus" },
      deps({ accounts: [noOpus], usage: { [noOpus.id]: usageFor(noOpus.id, 0.9) } }),
    );
    expect(result.code).toBe(75);
    expect(result.output).toContain("model-not-enabled");
    const listed = await run({ model: "opus" });
    expect(listed.json).toMatchObject({ selected: `${claudeAccount.id}:anthropic:claude-opus` });
  });

  it("fails clearly for an unknown model and launches nothing", async () => {
    const d = deps();
    const result = await run({ model: "gpt-9-imaginary" }, d);
    expect(result.code).toBe(2);
    expect(result.json).toMatchObject({
      ok: false,
      error: expect.stringContaining("Unknown model"),
    });
    expect((d.client as unknown as { calls: unknown[] }).calls).toEqual([]);
  });

  it("restricts automatic routing to --agent", async () => {
    const codex = await run({ agent: "codex" });
    expect(codex.json).toMatchObject({ selected: expect.stringContaining(codexAccount.id) });
    const claude = await run(
      { agent: "claude" },
      deps({}, { route: `${codexAccount.id}:openai:gpt-5.6-terra` }),
    );
    expect(claude.json).toMatchObject({ selected: expect.stringContaining(claudeAccount.id) });
    expect((claude.json as { selected: string }).selected).not.toContain("fable");
  });

  it("--agent cursor keeps the Cursor policy: refused while Codex or Claude has quota", async () => {
    const cursorAccount = AccountSchema.parse({
      id: "acct_cursor",
      label: "cursor",
      provider: "cursor",
      agent: "cursor",
      ownership: "personal",
      collectorPreference: ["official-cli"],
      enabledModels: ["cursor:grok-4.6"],
      enabled: true,
    });
    const result = await run(
      { agent: "cursor" },
      deps({
        accounts: [codexAccount, claudeAccount, cursorAccount],
        usage: {
          [codexAccount.id]: usageFor(codexAccount.id, 0.9),
          [claudeAccount.id]: usageFor(claudeAccount.id, 0.9),
          [cursorAccount.id]: usageFor(cursorAccount.id, 0.9),
        },
      }),
    );
    expect(result.code).toBe(75);
    expect(result.output).toContain("primary-quota-policy");
  });

  it("--agent cursor routes Cursor only when both primary agents are weekly-exhausted", async () => {
    const cursorAccount = AccountSchema.parse({
      id: "acct_cursor",
      label: "cursor",
      provider: "cursor",
      agent: "cursor",
      ownership: "personal",
      collectorPreference: ["official-cli"],
      enabledModels: ["cursor:grok-4.6"],
      enabled: true,
    });
    const result = await run(
      { agent: "cursor" },
      deps({
        accounts: [...weeklyExhaustedAccounts, cursorAccount],
        usage: { ...weeklyExhaustedUsage, [cursorAccount.id]: usageFor(cursorAccount.id, 0.9) },
      }),
    );
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({ selected: expect.stringContaining("cursor") });
  });
});

describe("router run CLI flags", () => {
  it("accepts --model and --agent and passes them to the run", async () => {
    const run = vi.fn(async () => ({ output: "ok", json: { ok: true }, code: 0 }));
    const program = createProgram({
      stdout: { write: () => true },
      env: {},
      run,
      runDeps: deps(),
    });
    program.exitOverride();
    await program.parseAsync([
      "node",
      "router",
      "run",
      "task",
      "--model",
      "fable",
      "--agent",
      "claude",
      "--json",
    ]);
    expect(run).toHaveBeenCalledWith(
      "task",
      expect.objectContaining({ model: "fable", agent: "claude" }),
      expect.anything(),
    );
  });
});

describe("--session with --model", () => {
  function setup() {
    const home = mkdtempSync(path.join(os.tmpdir(), "router-pin-"));
    const sessions = new SessionRepository(openDatabase({ home }));
    const calls: string[][] = [];
    const herdr = createHerdrClient(async (argv) => {
      calls.push([...argv]);
      return { ok: true, code: 0, stdout: "pane_abc\n", stderr: "" };
    });
    return { sessions, calls, herdr };
  }
  const go = (ctx: ReturnType<typeof setup>, options: Parameters<typeof executeRun>[1]) =>
    executeRun(
      "Implement the approved plan.",
      options,
      deps({ sessions: ctx.sessions, herdr: ctx.herdr, env: { HERDR_ENV: "1" } }),
    );

  it("does not carry an explicit-only model into the next phase unless --model is repeated", async () => {
    const ctx = setup();
    const first = await go(ctx, { dryRun: false, model: "fable" });
    const id = (first.json as { sessionId: string }).sessionId;
    expect(first.json).toMatchObject({ selected: expect.stringContaining("fable") });
    // The handoff tells the agent to name the model again.
    expect(ctx.calls.flat().join("\n")).toContain("--model fable");

    const plain = await go(ctx, { dryRun: true, previousSessionId: id });
    expect((plain.json as { selected: string }).selected).not.toContain("fable");
    const again = await go(ctx, { dryRun: true, previousSessionId: id, model: "fable" });
    expect(again.json).toMatchObject({ selected: expect.stringContaining("fable") });
  });

  it("adds no --model hint to a run on an automatic model", async () => {
    const ctx = setup();
    await go(ctx, { dryRun: false });
    expect(ctx.calls.flat().join("\n")).not.toContain("--model ");
  });
});

describe("handoff prompt", () => {
  const handoff = buildHandoff({
    task: "t",
    constraints: [],
    currentPhase: "implementation",
    relevantFiles: [],
    completedChecks: [],
    remainingAcceptanceCriteria: [],
  });
  it("mentions --model only for an explicit-only run", () => {
    expect(
      formatHandoffPrompt(handoff, { sessionId: "s1", explicitModel: "gpt-6-astra" }),
    ).toContain("--model gpt-6-astra");
    expect(formatHandoffPrompt(handoff, { sessionId: "s1" })).not.toContain("--model");
  });
});
