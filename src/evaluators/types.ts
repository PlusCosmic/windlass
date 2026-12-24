import { z } from "zod";
import type { ChangedFile, DiffStats } from "../facts/types.js";
import type { Intent } from "../intent.js";

/**
 * What an evaluator gets: the diff and gate-computed facts. The PR description,
 * commit messages and the authoring agent's reasoning are deliberately absent.
 */
export interface EvaluatorRequest {
  evaluator: string;
  /** The question, with its placeholders filled from the declared intent. */
  question: string;
  /** Trusted repo- or policy-level instructions (from DB or base branch), never from the PR. */
  instructions?: string;
  model?: string;
  headSha: string;
  diff: string;
  /** Category and its references (`issue`, `flag`); structured, never free text. */
  intent: Intent;
  facts: {
    files: Pick<ChangedFile, "path" | "previousPath" | "status" | "additions" | "deletions">[];
    stats: DiffStats;
  };
}

export interface EvaluatorResponse {
  /** The exact model ID that produced the output, recorded in the decision. */
  model: string;
  /** Raw structured output; the engine validates it against `VerdictSchema`. */
  output: unknown;
}

/**
 * Runs evaluators, typically by calling an LLM in a fresh context. The engine
 * treats a thrown error, a timeout or output that fails validation as an
 * evaluator error, which escalates.
 */
export interface EvaluatorRunner {
  run(request: EvaluatorRequest, signal: AbortSignal): Promise<EvaluatorResponse>;
}

/**
 * Thrown by a runner that has no verdict and didn't ask for one: a replay that
 * only reads stored verdicts, or no runner connected. The engine records
 * `not_run` and escalates, as for any other evaluator failure.
 */
export class EvaluatorNotRun extends Error {
  constructor(message = "not run yet") {
    super(message);
    this.name = "EvaluatorNotRun";
  }
}

/** What the engine keeps of a verdict's evidence, however much the model returns. */
export const MAX_EVIDENCE = 20;
export const MAX_EVIDENCE_DETAIL = 600;

export const VerdictSchema = z.strictObject({
  verdict: z.enum(["pass", "fail"]),
  confidence: z.number().min(0).max(1),
  evidence: z.array(
    z.strictObject({
      file: z.string().min(1),
      line: z.number().int().positive().optional(),
      detail: z.string().min(1),
    }),
  ),
});

export type Verdict = z.infer<typeof VerdictSchema>;

export type ValidatedVerdict = { ok: true; verdict: Verdict } | { ok: false; reason: string };

/**
 * Checks a model's structured output against the schema and the diff it was asked about.
 * A verdict citing files the diff doesn't touch, or failing without evidence, is rejected.
 */
export function validateVerdict(output: unknown, changedPaths: ReadonlySet<string>): ValidatedVerdict {
  const parsed = VerdictSchema.safeParse(output);
  if (!parsed.success) return { ok: false, reason: "evaluator returned malformed output" };

  const { verdict, confidence } = parsed.data;
  const evidence = parsed.data.evidence
    .slice(0, MAX_EVIDENCE)
    .map((item) => ({ ...item, detail: item.detail.slice(0, MAX_EVIDENCE_DETAIL) }));

  // Evidence has to point at the change itself. A verdict that cites files the diff
  // doesn't touch was not reached by reading the diff, so it isn't one to act on.
  const stray = evidence.find((item) => !changedPaths.has(item.file));
  if (stray) return { ok: false, reason: "evaluator cited a file the diff does not change" };
  if (verdict === "fail" && evidence.length === 0) {
    return { ok: false, reason: "evaluator failed the PR without evidence" };
  }
  return { ok: true, verdict: { verdict, confidence, evidence } };
}
