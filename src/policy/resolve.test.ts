import { describe, expect, it } from "vitest";
import { decide } from "../engine.js";
import { buildEvaluatorPrompt } from "../evaluators/prompt.js";
import { policyToGraph } from "../graph.js";
import { defaultGateRegistry } from "../gates/registry.js";
import { applyEdit, readPolicyMeta } from "./edit.js";
import { parsePolicy } from "./parse.js";
import { DEFAULT_SHARED_POLICY, isStandalonePolicy, resolvePolicy } from "./resolve.js";

const registry = defaultGateRegistry();

describe("vars and instructions in parsePolicy", () => {
  it("resolves typed whole-value and inline {{vars.*}} references", () => {
    const result = parsePolicy(
      `
policy: v1
vars:
  test_paths: ["tests/**", "e2e/**"]
  flag_file: src/flags.ts
instructions: |
  Tests run with bun test.
defaults:
  always:
    - no_new_skips
categories:
  test_only:
    gates:
      - paths_only: "{{vars.test_paths}}"
    outcome: merge
  flagged_feature:
    evaluators:
      - id: flag_check
        question: Is {{flag}} gated using {{vars.flag_file}}?
        min_confidence: 0.85
    outcome: merge
`,
      registry,
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.policy.categories.test_only?.gates[0]?.args).toEqual(["tests/**", "e2e/**"]);
    expect(result.policy.categories.flagged_feature?.evaluators[0]?.question).toBe(
      "Is {{flag}} gated using src/flags.ts?",
    );
    expect(result.policy.instructions).toBe("Tests run with bun test.");
  });

  it("fails closed when a {{vars.*}} variable is undefined", () => {
    const result = parsePolicy(
      `
policy: v1
categories:
  test_only:
    gates:
      - paths_only: "{{vars.missing_paths}}"
    outcome: merge
`,
      registry,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([
      { path: "categories.test_only.gates[0]", message: "unknown variable `missing_paths`" },
    ]);
  });

  it("parses DEFAULT_SHARED_POLICY cleanly", () => {
    const result = parsePolicy(DEFAULT_SHARED_POLICY, registry);
    expect(result.ok).toBe(true);
  });
});

describe("resolvePolicy", () => {
  it("inherits the shared policy unchanged when override is null or empty", () => {
    const result = resolvePolicy({ base: DEFAULT_SHARED_POLICY, override: "" }, registry);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.policy.categories.test_only?.gates[0]?.provenance).toBe("shared");
    expect(result.policy.categories.docs_only?.provenance).toBe("shared");
    expect(result.policy.fallbackProvenance).toBe("shared");

    const { graph } = policyToGraph(result.policy, registry);
    expect(graph.nodes.find((n) => n.id === "test_only[0]:paths_only")?.provenance).toBe("shared");
  });

  it("merges vars, instructions, extra always gates, and category overrides with provenance", () => {
    const override = `
vars:
  test_paths: ["spec/**", "e2e/**"]
instructions: |
  Feature flags live in src/flags.ts.
defaults:
  always_add:
    - paths_none: ["drizzle/**"]
categories:
  docs_only: null
  db_migration:
    gates:
      - paths_only: ["drizzle/**"]
    outcome: escalate
fallback: block
`;
    const result = resolvePolicy(
      { base: DEFAULT_SHARED_POLICY, override, extraInstructions: "Use Vitest for unit tests." },
      registry,
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));

    // Overridden var marks the gate that consumes it as `override`.
    expect(result.policy.categories.test_only?.gates[0]).toMatchObject({
      args: ["spec/**", "e2e/**"],
      provenance: "override",
    });
    // Removed category is gone; new repo category has provenance `repo`.
    expect(result.policy.categories.docs_only).toBeUndefined();
    expect(result.policy.categories.db_migration).toMatchObject({
      outcome: "escalate",
      provenance: "repo",
      gates: [{ gate: "paths_only", args: ["drizzle/**"], provenance: "repo" }],
    });
    // always_add appends with provenance `repo`, leaving shared always-gates intact.
    expect(result.policy.defaults.always.map((g) => [g.gate, g.provenance])).toEqual([
      ["no_new_skips", "shared"],
      ["ci_green", "shared"],
      ["paths_none", "repo"],
    ]);
    expect(result.policy.instructions).toBe("Feature flags live in src/flags.ts.\n\nUse Vitest for unit tests.");
    expect(result.policy.fallback).toBe("block");
    expect(result.policy.fallbackProvenance).toBe("override");
  });

  it("treats a standalone `policy: v1` override as self-contained for backwards compatibility", () => {
    const standalone = `policy: v1
categories:
  only_here:
    outcome: merge
`;
    expect(isStandalonePolicy(standalone)).toBe(true);
    const result = resolvePolicy({ base: DEFAULT_SHARED_POLICY, override: standalone }, registry);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(Object.keys(result.policy.categories)).toEqual(["only_here"]);
    expect(result.policy.categories.only_here?.provenance).toBeUndefined();
  });

  it("fails closed on invalid overlay while keeping base policy as partial for editors", () => {
    const result = resolvePolicy(
      { base: DEFAULT_SHARED_POLICY, override: "categories:\n  new_lane:\n    gates: []\n" },
      registry,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatchObject({ path: "categories.new_lane.outcome" });
    expect(result.partial?.categories.test_only).toBeDefined();
  });

  it("passes resolved instructions to evaluator prompts", async () => {
    let seenPrompt: { system: string; user: string } | null = null;
    const base = `policy: v1
categories:
  flagged_feature:
    evaluators:
      - id: fully_flag_gated
        min_confidence: 0.8
    outcome: merge
`;
    const resolved = resolvePolicy(
      { base, override: "instructions: Flags live in src/flags.ts and default off." },
      registry,
    );
    const decision = await decide(
      {
        baseSha: "base",
        headSha: "head",
        body: "```windlass\ncategory: flagged_feature\nflag: dark_mode\n```",
        diff: ["--- a/src/app.ts", "+++ b/src/app.ts", "@@ -1 +1 @@", "-a", "+if (flag('dark_mode')) b()"].join("\n"),
      },
      {
        policy: resolved,
        evaluators: {
          async run(request) {
            seenPrompt = buildEvaluatorPrompt(request);
            return { model: "test", output: { verdict: "pass", confidence: 0.95, evidence: [] } };
          },
        },
      },
    );
    expect(decision.outcome).toBe("merge");
    expect(seenPrompt!.user).toContain(
      "<repo_instructions>\nFlags live in src/flags.ts and default off.\n</repo_instructions>",
    );
  });
});

describe("edit helpers for vars and instructions", () => {
  it("sets, reads, and removes vars and instructions on empty or populated overlays", () => {
    let yaml = "";
    yaml = applyEdit(yaml, { type: "set_var", name: "test_paths", value: ["tests/**", "e2e/**"] });
    yaml = applyEdit(yaml, { type: "set_instructions", text: "Line one\nLine two" });
    expect(readPolicyMeta(yaml)).toEqual({
      vars: { test_paths: ["tests/**", "e2e/**"] },
      instructions: "Line one\nLine two",
      review: null,
    });

    yaml = applyEdit(yaml, { type: "set_var", name: "test_paths", value: null });
    yaml = applyEdit(yaml, { type: "set_instructions", text: null });
    expect(yaml).toBe("");
    expect(readPolicyMeta(yaml)).toEqual({ vars: {}, instructions: "", review: null });
  });
});
