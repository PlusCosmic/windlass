import { createHash } from "node:crypto";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import type { GateRegistry } from "../gates/registry.js";
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  EvaluatorFailOutcomeSchema,
  FailOutcomeSchema,
  formatPath,
  InstructionsSchema,
  MAX_INSTRUCTIONS_LENGTH,
  NAME,
  normalizeRawPolicy,
  OutcomeSchema,
  parsePolicy,
  PolicyVarsSchema,
  RawEvaluator,
  RawGate,
  RawPolicy,
  type NormalizeProvenance,
  type PolicyError,
  type PolicyResult,
  type RawPolicyData,
} from "./parse.js";
import type { NodeProvenance, PolicyVars } from "./types.js";

/** Default shared policy seeded into a fresh Windlass App database. */
export const DEFAULT_SHARED_POLICY = `# Shared Windlass policy: inherited by every connected repository unless overridden.
policy: v1

vars:
  doc_paths: ["**/*.md", "docs/**"]
  test_paths: ["**/test/**", "**/tests/**", "**/*.test.ts", "**/*_test.go"]
  ci_ignore: [windlass]

defaults:
  always:
    - gate: no_new_skips
    - gate: ci_green
      with:
        ignore: "{{vars.ci_ignore}}"
  on_evaluator_error: escalate

categories:
  docs_only:
    gates:
      - paths_only: "{{vars.doc_paths}}"
    outcome: merge

  test_only:
    gates:
      - paths_only: "{{vars.test_paths}}"
    outcome: merge

fallback: escalate
`;

const RawCategoryOverride = z.strictObject({
  gates: z.array(RawGate).optional(),
  gates_add: z.array(RawGate).optional(),
  evaluators: z.array(RawEvaluator).optional(),
  evaluators_add: z.array(RawEvaluator).optional(),
  outcome: OutcomeSchema.optional(),
});

const RawReviewOverride = z.strictObject({
  max_rounds: z.number().int().min(1).max(10).optional(),
  model: z.string().min(1).nullable().optional(),
});

const RawOverlay = z.strictObject({
  extends: z.literal("shared").optional(),
  vars: PolicyVarsSchema.optional(),
  instructions: InstructionsSchema.optional(),
  defaults: z
    .strictObject({
      always: z.array(RawGate).optional(),
      always_add: z.array(RawGate).optional(),
      on_evaluator_error: EvaluatorFailOutcomeSchema.optional(),
      review: RawReviewOverride.optional(),
    })
    .optional(),
  categories: z
    .record(z.string().regex(NAME, "must be a snake_case category name"), RawCategoryOverride.nullable())
    .optional(),
  fallback: FailOutcomeSchema.optional(),
});

export type RawOverlayData = z.infer<typeof RawOverlay>;

export interface ResolvePolicySources {
  /** Shared base policy YAML (e.g. from the Windlass DB), or null when none is configured. */
  base: string | null;
  /** Per-repo overlay YAML, legacy standalone policy YAML, or null/empty to inherit `base` as-is. */
  override?: string | null;
  /** Trusted extra repo instructions (e.g. `.windlass/instructions.md` read from the base branch). */
  extraInstructions?: string | null;
}

/**
 * True when `source` declares its own `policy:` header without `extends: shared`,
 * meaning it is a standalone full policy rather than an overlay over the shared policy.
 */
export function isStandalonePolicy(source: string): boolean {
  if (!source.trim()) return false;
  try {
    const raw: unknown = parseYaml(source);
    return (
      raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      "policy" in raw &&
      (raw as Record<string, unknown>).extends !== "shared"
    );
  } catch {
    return false;
  }
}

/**
 * Resolves a shared base policy plus an optional per-repo overlay and extra trusted
 * instructions into one validated `PolicyResult`.
 *
 * - A standalone `policy: v1` override (without `extends: shared`) stands on its own.
 * - An empty or null override inherits `base` unchanged (every node marked `shared`).
 * - Any YAML, schema, variable or gate error fails closed (`ok: false`).
 */
export function resolvePolicy(sources: ResolvePolicySources, registry: GateRegistry): PolicyResult {
  const base = sources.base !== null && sources.base.trim() ? sources.base : null;
  const override = sources.override != null && sources.override.trim() ? sources.override : null;
  const extraInstructions = sources.extraInstructions?.trim() || null;

  if (override !== null && isStandalonePolicy(override)) {
    if (!extraInstructions) return parsePolicy(override, registry);
    return parseStandaloneWithInstructions(override, extraInstructions, registry);
  }

  const hash = combinedHash(base, override, extraInstructions);
  if (base === null) {
    return { ok: false, hash, errors: [{ path: "", message: "no shared or repository policy is configured" }] };
  }

  let baseRaw: unknown;
  try {
    baseRaw = parseYaml(base);
  } catch (error) {
    const message = error instanceof YAMLParseError ? error.message : String(error);
    return { ok: false, hash, errors: [{ path: "", message: `shared policy has invalid YAML: ${message}` }] };
  }
  const baseParsed = RawPolicy.safeParse(baseRaw);
  if (!baseParsed.success) {
    return {
      ok: false,
      hash,
      errors: baseParsed.error.issues.map((issue) => ({
        path: formatPath(issue.path),
        message: `shared policy: ${issue.message}`,
      })),
    };
  }
  const baseData = baseParsed.data;

  let overlayData: RawOverlayData = {};
  const mergeErrors: PolicyError[] = [];
  if (override !== null) {
    let overlayRaw: unknown;
    try {
      overlayRaw = parseYaml(override);
    } catch (error) {
      const message = error instanceof YAMLParseError ? error.message : String(error);
      const baseNormalized = normalizeRawPolicy(baseData, hash, registry, sharedProvenance(baseData));
      const partial = baseNormalized.ok ? baseNormalized.policy : baseNormalized.partial;
      return {
        ok: false,
        hash,
        errors: [{ path: "", message: `invalid YAML: ${message}` }],
        ...(partial && { partial }),
      };
    }
    if (overlayRaw !== null && overlayRaw !== undefined) {
      const overlayParsed = RawOverlay.safeParse(overlayRaw);
      if (!overlayParsed.success) {
        const baseNormalized = normalizeRawPolicy(baseData, hash, registry, sharedProvenance(baseData));
        const partial = baseNormalized.ok ? baseNormalized.policy : baseNormalized.partial;
        return {
          ok: false,
          hash,
          errors: overlayParsed.error.issues.map((issue) => ({
            path: formatPath(issue.path),
            message: issue.message,
          })),
          ...(partial && { partial }),
        };
      }
      overlayData = overlayParsed.data;
    }
  }

  const mergedVars: PolicyVars | undefined =
    baseData.vars || overlayData.vars ? { ...baseData.vars, ...overlayData.vars } : undefined;
  const overriddenVars = new Set<string>(Object.keys(overlayData.vars ?? {}));

  const instructionsParts = [baseData.instructions, overlayData.instructions, extraInstructions].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
  const combinedInstructions = instructionsParts.length > 0 ? instructionsParts.join("\n\n") : undefined;
  if (combinedInstructions && combinedInstructions.length > MAX_INSTRUCTIONS_LENGTH) {
    mergeErrors.push({
      path: "instructions",
      message: `combined instructions exceed ${MAX_INSTRUCTIONS_LENGTH} characters`,
    });
  }

  const always: RawPolicyData["defaults"]["always"] = [];
  const alwaysProv: NodeProvenance[] = [];
  if (overlayData.defaults?.always !== undefined) {
    for (const gate of overlayData.defaults.always) {
      always.push(gate);
      alwaysProv.push("override");
    }
  } else {
    for (const gate of baseData.defaults.always) {
      always.push(gate);
      alwaysProv.push("shared");
    }
  }
  for (const gate of overlayData.defaults?.always_add ?? []) {
    always.push(gate);
    alwaysProv.push("repo");
  }

  const categories: RawPolicyData["categories"] = {};
  const categoryProv: NormalizeProvenance["categories"] = {};
  const overlayCategories = overlayData.categories ?? {};

  for (const [name, baseCat] of Object.entries(baseData.categories)) {
    if (Object.hasOwn(overlayCategories, name)) {
      const ov = overlayCategories[name];
      if (ov === null) continue;
      if (ov) {
        const gates: RawPolicyData["categories"][string]["gates"] = [];
        const gateProv: NodeProvenance[] = [];
        if (ov.gates !== undefined) {
          for (const g of ov.gates) {
            gates.push(g);
            gateProv.push("override");
          }
        } else {
          for (const g of baseCat.gates) {
            gates.push(g);
            gateProv.push("shared");
          }
        }
        for (const g of ov.gates_add ?? []) {
          gates.push(g);
          gateProv.push("repo");
        }

        const evaluators: RawPolicyData["categories"][string]["evaluators"] = [];
        const evalProv: NodeProvenance[] = [];
        if (ov.evaluators !== undefined) {
          for (const e of ov.evaluators) {
            evaluators.push(e);
            evalProv.push("override");
          }
        } else {
          for (const e of baseCat.evaluators) {
            evaluators.push(e);
            evalProv.push("shared");
          }
        }
        for (const e of ov.evaluators_add ?? []) {
          evaluators.push(e);
          evalProv.push("repo");
        }

        categories[name] = {
          gates,
          evaluators,
          outcome: ov.outcome ?? baseCat.outcome,
        };
        categoryProv[name] = {
          category: ov.outcome !== undefined ? "override" : "shared",
          gates: gateProv,
          evaluators: evalProv,
        };
        continue;
      }
    }
    categories[name] = {
      gates: [...baseCat.gates],
      evaluators: [...baseCat.evaluators],
      outcome: baseCat.outcome,
    };
    categoryProv[name] = {
      category: "shared",
      gates: baseCat.gates.map(() => "shared"),
      evaluators: baseCat.evaluators.map(() => "shared"),
    };
  }

  for (const [name, ov] of Object.entries(overlayCategories)) {
    if (Object.hasOwn(baseData.categories, name)) continue;
    if (ov === null) {
      mergeErrors.push({ path: `categories.${name}`, message: `cannot remove unknown shared category \`${name}\`` });
      continue;
    }
    const outcome = ov.outcome ?? "escalate";
    if (ov.outcome === undefined) {
      mergeErrors.push({
        path: `categories.${name}.outcome`,
        message: "new repository category must specify `outcome`",
      });
    }
    const gates = [...(ov.gates ?? []), ...(ov.gates_add ?? [])];
    const evaluators = [...(ov.evaluators ?? []), ...(ov.evaluators_add ?? [])];
    categories[name] = { gates, evaluators, outcome };
    categoryProv[name] = {
      category: "repo",
      gates: gates.map(() => "repo"),
      evaluators: evaluators.map(() => "repo"),
    };
  }

  const baseReview = baseData.defaults.review;
  const ovReview = overlayData.defaults?.review;
  const mergedReview =
    baseReview || ovReview
      ? {
          max_rounds: ovReview?.max_rounds ?? baseReview?.max_rounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
          ...(ovReview?.model === null
            ? {}
            : (ovReview?.model ?? baseReview?.model) !== undefined
              ? { model: (ovReview?.model ?? baseReview?.model)! }
              : {}),
        }
      : undefined;

  const merged: RawPolicyData = {
    policy: "v1",
    ...(mergedVars !== undefined && { vars: mergedVars }),
    ...(combinedInstructions !== undefined && { instructions: combinedInstructions }),
    defaults: {
      always,
      on_evaluator_error: overlayData.defaults?.on_evaluator_error ?? baseData.defaults.on_evaluator_error,
      ...(mergedReview !== undefined && { review: mergedReview }),
    },
    categories,
    fallback: overlayData.fallback ?? baseData.fallback,
  };

  const provenance: NormalizeProvenance = {
    always: alwaysProv,
    categories: categoryProv,
    fallback: overlayData.fallback !== undefined ? "override" : "shared",
    overriddenVars,
  };

  return normalizeRawPolicy(merged, hash, registry, provenance, mergeErrors);
}

function parseStandaloneWithInstructions(
  source: string,
  extraInstructions: string,
  registry: GateRegistry,
): PolicyResult {
  const hash = combinedHash(null, source, extraInstructions);
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    const message = error instanceof YAMLParseError ? error.message : String(error);
    return { ok: false, hash, errors: [{ path: "", message: `invalid YAML: ${message}` }] };
  }
  const parsed = RawPolicy.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      hash,
      errors: parsed.error.issues.map((issue) => ({ path: formatPath(issue.path), message: issue.message })),
    };
  }
  const combined = parsed.data.instructions ? `${parsed.data.instructions}\n\n${extraInstructions}` : extraInstructions;
  const extraErrors: PolicyError[] =
    combined.length > MAX_INSTRUCTIONS_LENGTH
      ? [{ path: "instructions", message: `combined instructions exceed ${MAX_INSTRUCTIONS_LENGTH} characters` }]
      : [];
  return normalizeRawPolicy({ ...parsed.data, instructions: combined }, hash, registry, undefined, extraErrors);
}

function sharedProvenance(base: RawPolicyData): NormalizeProvenance {
  const categories: NormalizeProvenance["categories"] = {};
  for (const [name, cat] of Object.entries(base.categories)) {
    categories[name] = {
      category: "shared",
      gates: cat.gates.map(() => "shared"),
      evaluators: cat.evaluators.map(() => "shared"),
    };
  }
  return {
    always: base.defaults.always.map(() => "shared"),
    categories,
    fallback: "shared",
    overriddenVars: new Set(),
  };
}

function combinedHash(base: string | null, override: string | null, extraInstructions: string | null): string {
  return createHash("sha256")
    .update(JSON.stringify([base, override, extraInstructions]))
    .digest("hex");
}
