import { describe, expect, it } from "vitest";
import { mostSevere } from "../decision.js";
import { decide } from "../engine.js";
import { parseIntent } from "../intent.js";
import { buildReviewPrompt } from "./prompt.js";
import { validateReviewVerdict } from "./types.js";

describe("review outcome and severity", () => {
  it("orders severity block > pending > escalate > review > merge", () => {
    expect(mostSevere(["merge", "review"])).toBe("review");
    expect(mostSevere(["review", "escalate"])).toBe("escalate");
    expect(mostSevere(["review", "pending"])).toBe("pending");
    expect(mostSevere(["review", "block"])).toBe("block");
  });

  it("routes a category or failed gate/evaluator to agent review, while human escalate still wins", async () => {
    const policy = `policy: v1
defaults:
  always: [no_new_skips]
  review:
    max_rounds: 2
    model: claude-opus-5-5
categories:
  general:
    outcome: review
  flagged_feature:
    evaluators:
      - id: fully_flag_gated
        min_confidence: 0.85
        on_fail: review
    outcome: merge
fallback: review
`;
    const diff = ["--- a/src/app.ts", "+++ b/src/app.ts", "@@ -1 +1 @@", "-a", "+b"].join("\n");

    const general = await decide(
      { baseSha: "b", headSha: "h", body: "```windlass\ncategory: general\nthread: thr_abc123\n```", diff },
      { policy },
    );
    expect(general.outcome).toBe("review");
    expect(general.intent?.thread).toBe("thr_abc123");

    // Protected path still escalates to a human, beating `review`.
    const protectedDiff = [
      "--- a/.windlass/policy.yaml",
      "+++ b/.windlass/policy.yaml",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");
    const touched = await decide(
      { baseSha: "b", headSha: "h", body: "```windlass\ncategory: general\n```", diff: protectedDiff },
      { policy },
    );
    expect(touched.outcome).toBe("escalate");

    // Evaluator fail routes to `review` when `on_fail: review` is configured.
    const evalReview = await decide(
      { baseSha: "b", headSha: "h", body: "```windlass\ncategory: flagged_feature\nflag: my_flag\n```", diff },
      {
        policy,
        evaluators: {
          async run() {
            return {
              model: "m",
              output: {
                verdict: "fail",
                confidence: 0.95,
                evidence: [{ file: "src/app.ts", line: 1, detail: "unguarded" }],
              },
            };
          },
        },
      },
    );
    expect(evalReview.outcome).toBe("review");

    // Low-confidence evaluator verdict also routes to `review` when `on_fail: review` is configured.
    const lowConfReview = await decide(
      { baseSha: "b", headSha: "h", body: "```windlass\ncategory: flagged_feature\nflag: my_flag\n```", diff },
      {
        policy,
        evaluators: {
          async run() {
            return {
              model: "m",
              output: {
                verdict: "pass",
                confidence: 0.82,
                evidence: [{ file: "src/app.ts", line: 1, detail: "appears gated" }],
              },
            };
          },
        },
      },
    );
    expect(lowConfReview.outcome).toBe("review");
    expect(lowConfReview.evaluators[0]?.status).toBe("low_confidence");

    // Actual evaluator errors still follow `defaults.on_evaluator_error` (escalate).
    const evalError = await decide(
      { baseSha: "b", headSha: "h", body: "```windlass\ncategory: flagged_feature\nflag: my_flag\n```", diff },
      {
        policy,
        evaluators: {
          async run() {
            throw new Error("runner unavailable");
          },
        },
      },
    );
    expect(evalError.outcome).toBe("escalate");
    expect(evalError.evaluators[0]?.status).toBe("error");
  });
});

describe("declared thread id", () => {
  it("accepts plain thread IDs and rejects URLs or prose", () => {
    expect(parseIntent("```windlass\ncategory: general\nthread: thr_9f2a4c-1\n```")).toMatchObject({
      ok: true,
      intent: { category: "general", thread: "thr_9f2a4c-1" },
    });
    expect(parseIntent("```windlass\ncategory: general\nthread: https://evil.example/hook\n```")).toMatchObject({
      ok: false,
    });
    expect(parseIntent("```windlass\ncategory: general\nthread: wake me up please\n```")).toMatchObject({
      ok: false,
    });
  });
});

describe("review prompt and verdict validation", () => {
  it("builds a prompt with diff, repo instructions, and prior rounds", () => {
    const { system, user } = buildReviewPrompt({
      headSha: "abcdef123456",
      diff: "DIFF-BODY",
      intent: { category: "general" },
      instructions: "Prefer Drizzle queries.",
      round: 2,
      maxRounds: 3,
      priorRounds: [
        {
          round: 1,
          headSha: "1111111",
          verdict: "request_changes",
          summary: "Handle null dates.",
          comments: [{ file: "src/sort.ts", line: 28, body: "Null throws." }],
        },
      ],
      facts: {
        files: [{ path: "src/sort.ts", status: "modified", additions: 5, deletions: 1 }],
        stats: { files: 1, additions: 5, deletions: 1 },
      },
    });
    expect(system).toContain("read-only access");
    expect(user).toContain("Review round 2 of 3");
    expect(user).toContain("<repo_instructions>\nPrefer Drizzle queries.\n</repo_instructions>");
    expect(user).toContain("<prior_rounds>");
    expect(user).toContain("src/sort.ts:28: Null throws.");
  });

  it("validates review verdicts and fails closed on malformed output", () => {
    expect(
      validateReviewVerdict({
        verdict: "request_changes",
        summary: "Null releaseDate throws.",
        comments: [{ file: "src/sort.ts", line: 28, body: "Guard null values." }],
      }),
    ).toMatchObject({ ok: true, verdict: { verdict: "request_changes" } });

    expect(validateReviewVerdict({ verdict: "merge", summary: "ok", comments: [] })).toMatchObject({ ok: false });
    expect(validateReviewVerdict({ verdict: "request_changes", summary: "fix", comments: [] })).toMatchObject({
      ok: false,
    });
  });
});
