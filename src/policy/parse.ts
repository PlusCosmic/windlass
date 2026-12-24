import { createHash } from "node:crypto";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import { evaluatorPreset } from "../evaluators/presets.js";
import { isQuestionPlaceholder, MAX_QUESTION_LENGTH, questionPlaceholders } from "../evaluators/question.js";
import type { GateRegistry } from "../gates/registry.js";
import type { Category, EvaluatorNode, FailOutcome, GateNode, NodeProvenance, Policy, PolicyVars } from "./types.js";

export interface PolicyError {
  /** Where in the file the problem is, e.g. `categories.test_only.gates[0]`. */
  path: string;
  message: string;
}

export interface LoadedPolicy {
  policy: Policy;
  /** sha256 of the policy source, recorded in every decision. */
  hash: string;
}

export type PolicyResult =
  | ({ ok: true } & LoadedPolicy)
  | {
      ok: false;
      errors: PolicyError[];
      hash: string;
      /**
       * The policy as far as it could be read, when the file's structure is sound but a gate is
       * unknown or its arguments are wrong. For editors to draw; the engine never walks it.
       */
      partial?: Policy;
    };

export const MAX_INSTRUCTIONS_LENGTH = 16_000;

export const NAME = /^[a-z][a-z0-9_]*$/;
export const FailOutcomeSchema = z.enum(["review", "escalate", "block"]);
export const OutcomeSchema = z.enum(["merge", "review", "escalate", "block"]);
export const EvaluatorFailOutcomeSchema = z.enum(["review", "escalate"], {
  error: "must be `escalate` or `review`",
});

export const DEFAULT_MAX_REVIEW_ROUNDS = 3;
export const RawReviewConfig = z.strictObject({
  max_rounds: z.number().int().min(1).max(10).default(DEFAULT_MAX_REVIEW_ROUNDS),
  model: z.string().min(1).optional(),
});

export const PolicyVarValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export const PolicyVarsSchema = z.record(
  z.string().regex(NAME, "must be a snake_case variable name"),
  PolicyVarValueSchema,
);
export const InstructionsSchema = z.string().trim().min(1).max(MAX_INSTRUCTIONS_LENGTH);

export const RawGate = z.union([z.string(), z.record(z.string(), z.unknown())]);

export const RawEvaluator = z.strictObject({
  id: z.string().regex(NAME, "must be a snake_case evaluator name"),
  question: z.string().trim().min(1).max(MAX_QUESTION_LENGTH).optional(),
  min_confidence: z.number().min(0).max(1),
  model: z.string().min(1).optional(),
  on_fail: EvaluatorFailOutcomeSchema.optional(),
});

export const RawCategory = z.strictObject({
  gates: z.array(RawGate).default([]),
  evaluators: z.array(RawEvaluator).default([]),
  outcome: OutcomeSchema,
});

export const RawPolicy = z.strictObject({
  policy: z.literal("v1", { error: "must be `v1`" }),
  vars: PolicyVarsSchema.optional(),
  instructions: InstructionsSchema.optional(),
  defaults: z
    .strictObject({
      always: z.array(RawGate).default([]),
      on_evaluator_error: EvaluatorFailOutcomeSchema.default("escalate"),
      review: RawReviewConfig.optional(),
    })
    .default({ always: [], on_evaluator_error: "escalate" }),
  categories: z.record(z.string().regex(NAME, "must be a snake_case category name"), RawCategory),
  fallback: FailOutcomeSchema.default("escalate"),
});

export type RawPolicyData = z.infer<typeof RawPolicy>;

export interface NormalizeProvenance {
  always: NodeProvenance[];
  categories: Record<
    string,
    {
      category: NodeProvenance;
      gates: NodeProvenance[];
      evaluators: NodeProvenance[];
    }
  >;
  fallback: NodeProvenance;
  overriddenVars: Set<string>;
}

/**
 * Parses and validates a policy file. Gate names and arguments are checked
 * against the registry, so a policy that references a gate the engine doesn't
 * have is invalid rather than silently skipped.
 */
export function parsePolicy(source: string, registry: GateRegistry): PolicyResult {
  const hash = createHash("sha256").update(source).digest("hex");

  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    const message = error instanceof YAMLParseError ? error.message : String(error);
    return { ok: false, hash, errors: [{ path: "", message: `invalid YAML: ${message}` }] };
  }

  const structural = RawPolicy.safeParse(raw);
  if (!structural.success) {
    return {
      ok: false,
      hash,
      errors: structural.error.issues.map((issue) => ({ path: formatPath(issue.path), message: issue.message })),
    };
  }

  return normalizeRawPolicy(structural.data, hash, registry);
}

/** Normalizes an already structurally validated `RawPolicyData`, resolving `{{vars.*}}` and checking gates. */
export function normalizeRawPolicy(
  data: RawPolicyData,
  hash: string,
  registry: GateRegistry,
  provenance?: NormalizeProvenance,
  extraErrors: readonly PolicyError[] = [],
): PolicyResult {
  const errors: PolicyError[] = [...extraErrors];
  const vars: PolicyVars = data.vars ?? {};
  const overriddenVars = provenance?.overriddenVars ?? new Set<string>();

  const always = data.defaults.always.map((entry, i) =>
    normalizeGate(
      entry,
      `defaults.always[${i}]`,
      `always[${i}]`,
      registry,
      vars,
      errors,
      provenance?.always[i],
      overriddenVars,
    ),
  );

  const categories: Record<string, Category> = {};
  for (const [name, category] of Object.entries(data.categories)) {
    const catProv = provenance?.categories[name];
    const resolved: Category = {
      name,
      gates: category.gates.map((entry, i) =>
        normalizeGate(
          entry,
          `categories.${name}.gates[${i}]`,
          `${name}[${i}]`,
          registry,
          vars,
          errors,
          catProv?.gates[i],
          overriddenVars,
        ),
      ),
      evaluators: category.evaluators.map((entry, i) =>
        normalizeEvaluator(
          entry,
          `categories.${name}.evaluators[${i}]`,
          `${name}.eval[${i}]`,
          vars,
          errors,
          catProv?.evaluators[i],
          overriddenVars,
        ),
      ),
      outcome: category.outcome,
    };
    if (catProv?.category) resolved.provenance = catProv.category;
    categories[name] = resolved;
  }

  const review = data.defaults.review
    ? {
        maxRounds: data.defaults.review.max_rounds,
        ...(data.defaults.review.model !== undefined && { model: data.defaults.review.model }),
      }
    : undefined;

  const policy: Policy = {
    version: data.policy,
    ...(data.vars !== undefined && { vars: data.vars }),
    ...(data.instructions !== undefined && { instructions: data.instructions }),
    defaults: {
      always,
      onEvaluatorError: data.defaults.on_evaluator_error,
      ...(review !== undefined && { review }),
    },
    categories,
    fallback: data.fallback,
    ...(provenance && { fallbackProvenance: provenance.fallback }),
  };
  if (errors.length > 0) return { ok: false, hash, errors, partial: policy };
  return { ok: true, hash, policy };
}

const WHOLE_VAR_REF = /^\{\{\s*vars\.([^}\s]+)\s*\}\}$/;
const INLINE_VAR_REF = /\{\{\s*vars\.([^}\s]+)\s*\}\}/g;

/**
 * Replaces `{{vars.<name>}}` inside a value. A whole-string reference expands to
 * the variable's typed value (so an array variable can fill `paths_only`); an
 * embedded reference is interpolated into the string.
 */
function substituteVars(
  value: unknown,
  vars: PolicyVars,
  path: string,
  errors: PolicyError[],
  usedVars: Set<string>,
): { value: unknown; failed: boolean } {
  if (typeof value === "string") {
    const whole = WHOLE_VAR_REF.exec(value.trim());
    if (whole) {
      const key = whole[1]!;
      if (!Object.hasOwn(vars, key)) {
        errors.push({ path, message: `unknown variable \`${key}\`` });
        return { value, failed: true };
      }
      usedVars.add(key);
      return { value: structuredClone(vars[key]), failed: false };
    }
    let failed = false;
    const replaced = value.replace(INLINE_VAR_REF, (match, key: string) => {
      if (!Object.hasOwn(vars, key)) {
        errors.push({ path, message: `unknown variable \`${key}\`` });
        failed = true;
        return match;
      }
      usedVars.add(key);
      const v = vars[key];
      return Array.isArray(v) ? v.join(", ") : String(v);
    });
    return { value: replaced, failed };
  }
  if (Array.isArray(value)) {
    let failed = false;
    const out = value.map((item, idx) => {
      const sub = substituteVars(item, vars, `${path}[${idx}]`, errors, usedVars);
      if (sub.failed) failed = true;
      return sub.value;
    });
    return { value: out, failed };
  }
  if (value !== null && typeof value === "object") {
    let failed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const sub = substituteVars(v, vars, `${path}.${k}`, errors, usedVars);
      if (sub.failed) failed = true;
      out[k] = sub.value;
    }
    return { value: out, failed };
  }
  return { value, failed: false };
}

function effectiveProvenance(
  base: NodeProvenance | undefined,
  usedVars: ReadonlySet<string>,
  overriddenVars: ReadonlySet<string>,
): NodeProvenance | undefined {
  if (!base) return undefined;
  if (base === "shared") {
    for (const key of usedVars) {
      if (overriddenVars.has(key)) return "override";
    }
  }
  return base;
}

/**
 * An evaluator asks its own `question`, or the built-in one for its name. One
 * with neither is invalid, like an unknown gate: there is nothing to ask.
 */
function normalizeEvaluator(
  entry: z.infer<typeof RawEvaluator>,
  path: string,
  idPrefix: string,
  vars: PolicyVars,
  errors: PolicyError[],
  baseProvenance: NodeProvenance | undefined,
  overriddenVars: ReadonlySet<string>,
): EvaluatorNode {
  const preset = evaluatorPreset(entry.id);
  if (entry.question === undefined && !preset) {
    errors.push({
      path,
      message: `evaluator \`${entry.id}\` has no \`question\` and is not a built-in evaluator`,
    });
  }
  const usedVars = new Set<string>();
  const rawQuestion = entry.question ?? preset?.question ?? "";
  const substituted = substituteVars(rawQuestion, vars, `${path}.question`, errors, usedVars);
  const question = typeof substituted.value === "string" ? substituted.value : rawQuestion;
  if (!substituted.failed) {
    for (const name of questionPlaceholders(question)) {
      if (!isQuestionPlaceholder(name)) {
        errors.push({ path: `${path}.question`, message: `unknown placeholder \`{{${name}}}\`` });
      }
    }
  }
  const provenance = effectiveProvenance(baseProvenance, usedVars, overriddenVars);
  const node: EvaluatorNode = {
    id: `${idPrefix}:${entry.id}`,
    evaluator: entry.id,
    question,
    questionFromPreset: entry.question === undefined,
    minConfidence: entry.min_confidence,
  };
  if (entry.model !== undefined) node.model = entry.model;
  if (entry.on_fail !== undefined) node.onFail = entry.on_fail;
  if (provenance !== undefined) node.provenance = provenance;
  return node;
}

/**
 * Accepts the three ways a gate can be written:
 *
 *   - no_migrations                       # bare name
 *   - paths_only: ["docs/**"]             # name: args
 *   - gate: ci_green                      # explicit form
 *     with: { required: [build] }
 *
 * Any form can also carry `on_fail: escalate | block`.
 */
function normalizeGate(
  entry: z.infer<typeof RawGate>,
  path: string,
  id: string,
  registry: GateRegistry,
  vars: PolicyVars,
  errors: PolicyError[],
  baseProvenance: NodeProvenance | undefined,
  overriddenVars: ReadonlySet<string>,
): GateNode {
  let name: string;
  let args: unknown;
  let onFail: unknown;

  if (typeof entry === "string") {
    name = entry;
  } else if ("gate" in entry) {
    const { gate, with: withArgs, on_fail, ...rest } = entry;
    for (const key of Object.keys(rest)) errors.push({ path: `${path}.${key}`, message: "unknown key" });
    if (typeof gate !== "string") {
      errors.push({ path: `${path}.gate`, message: "must be a gate name" });
      return { id, gate: "", args: undefined };
    }
    name = gate;
    args = withArgs;
    onFail = on_fail;
  } else {
    const { on_fail, ...rest } = entry;
    const keys = Object.keys(rest);
    if (keys.length !== 1) {
      errors.push({ path, message: "must name exactly one gate, e.g. `paths_only: [...]`" });
      return { id, gate: "", args: undefined };
    }
    name = keys[0]!;
    args = rest[name];
    onFail = on_fail;
  }

  const node: GateNode = { id: `${id}:${name}`, gate: name, args: undefined };
  if (baseProvenance !== undefined) node.provenance = baseProvenance;

  const gate = registry.get(name);
  if (!gate) {
    errors.push({ path, message: `unknown gate \`${name}\` (known: ${registry.names().join(", ")})` });
    return node;
  }

  // YAML `name:` with no value parses as null; treat it as "no arguments".
  const usedVars = new Set<string>();
  const resolvedArgs = substituteVars(args === null ? undefined : args, vars, path, errors, usedVars);
  const provenance = effectiveProvenance(baseProvenance, usedVars, overriddenVars);
  if (provenance !== undefined) node.provenance = provenance;

  if (!resolvedArgs.failed) {
    const parsedArgs = gate.args.safeParse(resolvedArgs.value);
    if (parsedArgs.success) {
      node.args = parsedArgs.data;
    } else {
      for (const issue of parsedArgs.error.issues) {
        const where = issue.path.length ? `${path}.${formatPath(issue.path)}` : path;
        errors.push({ path: where, message: `${name}: ${issue.message}` });
      }
    }
  }

  if (onFail !== undefined) {
    const parsedOnFail = FailOutcomeSchema.safeParse(onFail);
    if (parsedOnFail.success) node.onFail = parsedOnFail.data as FailOutcome;
    else errors.push({ path: `${path}.on_fail`, message: "must be `review`, `escalate` or `block`" });
  }
  return node;
}

export function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((out, key) => {
    if (typeof key === "number") return `${out}[${key}]`;
    return out ? `${out}.${String(key)}` : String(key);
  }, "");
}
