/**
 * Why an evaluator shows `not_run`. The editor reads these to tell a question
 * that is already with a runner from one nobody has asked.
 */
export const NOT_RUN_WAITING = "waiting for the runner";
export const NOT_RUN_NO_RUNNER = "no evaluator runner is connected";

/** Permanent evaluator errors that asking a runner again cannot fix. */
export const ERROR_NO_RUNNER = "no evaluator runner is configured";
export const ERROR_MISSING_PLACEHOLDER_PREFIX = "the question needs ";

/** True when an evaluator error came from a run (or invalid answer) that can be retried. */
export function isRetryableEvaluatorError(reason: string): boolean {
  return reason !== ERROR_NO_RUNNER && !reason.startsWith(ERROR_MISSING_PLACEHOLDER_PREFIX);
}
