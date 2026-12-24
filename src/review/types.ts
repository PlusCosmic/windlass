import { z } from "zod";
import type { ChangedFile, DiffStats } from "../facts/types.js";
import type { Intent } from "../intent.js";

export const MAX_REVIEW_COMMENTS = 30;
export const MAX_REVIEW_SUMMARY = 4_000;
export const MAX_REVIEW_COMMENT_BODY = 2_000;

export const ReviewCommentSchema = z.strictObject({
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  body: z.string().min(1),
});

export const ReviewVerdictSchema = z.strictObject({
  verdict: z.enum(["approve", "request_changes"]),
  summary: z.string().min(1),
  comments: z.array(ReviewCommentSchema).default([]),
});

export type ReviewComment = z.infer<typeof ReviewCommentSchema>;
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export interface PriorReviewRound {
  round: number;
  headSha: string;
  verdict: "approve" | "request_changes";
  summary: string;
  comments: ReviewComment[];
}

/**
 * What the review agent receives: the diff, changed file summary, trusted repo
 * instructions, and its own prior review rounds. Never the PR body prose.
 */
export interface ReviewRequest {
  headSha: string;
  diff: string;
  intent: Intent | null;
  instructions?: string;
  model?: string;
  round: number;
  maxRounds: number;
  priorRounds: PriorReviewRound[];
  facts: {
    files: Pick<ChangedFile, "path" | "previousPath" | "status" | "additions" | "deletions">[];
    stats: DiffStats;
  };
}

export type ReviewValidation = { ok: true; verdict: ReviewVerdict } | { ok: false; reason: string };

/**
 * Validates and bounds a review agent's structured output.
 * Fail closed: malformed output or `request_changes` without actionable feedback is rejected.
 */
export function validateReviewVerdict(output: unknown): ReviewValidation {
  const parsed = ReviewVerdictSchema.safeParse(output);
  if (!parsed.success) return { ok: false, reason: "review agent returned malformed output" };

  const summary = parsed.data.summary.trim().slice(0, MAX_REVIEW_SUMMARY);
  if (!summary) return { ok: false, reason: "review agent returned an empty summary" };

  const comments: ReviewComment[] = parsed.data.comments.slice(0, MAX_REVIEW_COMMENTS).map((item) => ({
    file: item.file.trim(),
    ...(item.line !== undefined && { line: item.line }),
    body: item.body.trim().slice(0, MAX_REVIEW_COMMENT_BODY),
  }));

  if (parsed.data.verdict === "request_changes" && comments.length === 0 && summary.length < 10) {
    return { ok: false, reason: "review agent requested changes without actionable feedback" };
  }

  return {
    ok: true,
    verdict: { verdict: parsed.data.verdict, summary, comments },
  };
}
