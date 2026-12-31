/**
 * Normalized policy model. This is what the engine walks and what the future
 * flowchart editor will render; the YAML file is parsed into it by `parsePolicy`.
 */

/** Terminal outcomes a policy path can end in (`review` escalates to an agent code review loop). */
export type Outcome = "merge" | "review" | "escalate" | "block";

/** What a failed gate or fallback contributes to the decision. */
export type FailOutcome = "review" | "escalate" | "block";

/** What an evaluator failure or error can contribute (evaluators can never block or merge). */
export type EvaluatorFailOutcome = "review" | "escalate";

/** Settings for the agent code review loop when a PR routes to `review`. */
export interface ReviewConfig {
  /** Maximum review rounds before promoting to human `escalate` (1-10, default 3). */
  maxRounds: number;
  /** Model to run the review agent on; the runner picks its default when absent. */
  model?: string;
}

/** Values a policy `vars` slot can hold (scalars or string lists, e.g. path globs). */
export type PolicyVarValue = string | number | boolean | string[];

/** Named policy variables, filled into gate args and evaluator questions as `{{vars.<name>}}`. */
export type PolicyVars = Record<string, PolicyVarValue>;

/**
 * Where a node in a resolved policy came from when inheriting from a shared policy:
 * - `shared`: inherited unchanged from the shared policy
 * - `override`: came from the shared policy, customized by a repo override or overridden variable
 * - `repo`: added only by the repository's overlay
 */
export type NodeProvenance = "shared" | "override" | "repo";

export interface GateNode {
  /** Stable node id used in decision records, e.g. `always[0]:ci_green`. */
  id: string;
  /** Registered gate name, e.g. `paths_only`. */
  gate: string;
  /** Gate arguments, already validated against the gate's argument schema. */
  args: unknown;
  /** Overrides the gate's default fail outcome. */
  onFail?: FailOutcome;
  /** Set when resolved from a shared policy + repo overlay. */
  provenance?: NodeProvenance;
}

export interface EvaluatorNode {
  /** Stable node id, e.g. `flagged_feature.eval[0]:fully_flag_gated`. */
  id: string;
  /** Evaluator name, e.g. `fully_flag_gated`. */
  evaluator: string;
  /**
   * The one question the model answers about the diff, where "pass" means yes.
   * May hold `{{flag}}` and `{{issue}}`, filled from the PR's declared intent.
   */
  question: string;
  /** True when the policy doesn't write the question and the built-in one for this name is used. */
  questionFromPreset: boolean;
  /** Verdicts below this confidence escalate. */
  minConfidence: number;
  /** Model to run the evaluator on; the runner picks a default when absent. */
  model?: string;
  /** Overrides `defaults.onEvaluatorError` when this evaluator fails or has low confidence. */
  onFail?: EvaluatorFailOutcome;
  /** Set when resolved from a shared policy + repo overlay. */
  provenance?: NodeProvenance;
}

export interface Category {
  name: string;
  gates: GateNode[];
  evaluators: EvaluatorNode[];
  /** Outcome when every gate passes and every evaluator is satisfied. */
  outcome: Outcome;
  /** Set when resolved from a shared policy + repo overlay. */
  provenance?: NodeProvenance;
}

export interface Policy {
  version: "v1";
  /** Optional named variables available as `{{vars.<name>}}`. */
  vars?: PolicyVars;
  /** Optional trusted guidance appended to evaluator (and future review) prompts. */
  instructions?: string;
  defaults: {
    /** Gates run on every path, whatever the declared category. */
    always: GateNode[];
    onEvaluatorError: EvaluatorFailOutcome;
    /** Optional settings for agent code review escalation (`review` outcome). */
    review?: ReviewConfig;
  };
  /** Keyed by category name, in file order. */
  categories: Record<string, Category>;
  /** Outcome for a declared category the policy doesn't define. */
  fallback: FailOutcome;
  /** Set when resolved from a shared policy + repo overlay. */
  fallbackProvenance?: NodeProvenance;
}
