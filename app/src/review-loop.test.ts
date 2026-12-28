import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { claudeBackend, type SdkMessage } from "./claude-backend.js";
import { Evaluations, hashRunnerToken } from "./evaluations.js";
import { Service } from "./service.js";
import { Store, type Repo, type Runner } from "./store.js";
import { accessTo, FakeGitHub, pull, SRC_DIFF } from "./testing.js";

const REVIEW_POLICY = `policy: v1
defaults:
  always: [no_new_skips, ci_green]
  review:
    max_rounds: 2
    model: claude-opus-5-5
categories:
  general:
    outcome: review
fallback: escalate
`;

describe("agent code review loop, T3 webhook, and opt-in auto-merge", () => {
  let store: Store;
  let github: FakeGitHub;
  let evaluations: Evaluations;
  let runner: Runner;
  let repo: Repo;
  let webhookCalls: { url: string; headers: Record<string, string>; body: string }[];
  let service: Service;

  beforeEach(() => {
    store = new Store(":memory:");
    github = new FakeGitHub();
    github.policy = REVIEW_POLICY;
    github.add(
      pull(10, {
        body: "```windlass\ncategory: general\nthread: thr_9f2a4c\n```",
        headSha: "1".repeat(40),
      }),
      SRC_DIFF,
    );
    evaluations = new Evaluations({ store });
    runner = store.upsertRunner("default", hashRunnerToken("t".repeat(32)), null);
    repo = store.upsertRepo("acme", "app", 5);
    store.setPolicySource(repo.id, REVIEW_POLICY);
    webhookCalls = [];
    service = new Service({
      store,
      github: accessTo(github),
      policyPath: ".windlass/policy.yaml",
      evaluations,
      authorWebhook: {
        url: "https://connect.t3.example/hooks/windlass",
        secret: "webhook-secret-xyz",
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          webhookCalls.push({
            url: String(url),
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: String(init?.body ?? ""),
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      },
      now: () => new Date("2026-12-24T20:00:00Z"),
    });
  });

  it("runs review round 1 (request_changes + signed T3 webhook), then round 2 (approve + auto-merge)", async () => {
    service.updateRepoSettings(repo, { autoMerge: true, mergeMethod: "squash" });
    repo = store.getRepo("acme", "app")!;

    // Bring runner online.
    await evaluations.claim(runner, ["claude-opus-5-5"], 0);

    // Round 1: review agent requests changes.
    const judge1 = service.judge(repo, 10);
    const job1 = await evaluations.claim(runner, ["claude-opus-5-5"], 5_000);
    expect(job1).toMatchObject({
      kind: "review",
      model: "claude-opus-5-5",
      archivePath: expect.stringContaining("/archive"),
    });
    // Runner can fetch the read-only archive for its claimed job.
    expect(await evaluations.archive(runner, job1!.id)).toEqual(github.tarball);

    evaluations.complete(runner, job1!.id, {
      ok: true,
      model: "claude-opus-5-5",
      output: {
        verdict: "request_changes",
        summary: "Handle null input before calling trim().",
        comments: [{ file: "src/a.ts", line: 1, body: "Guard against null." }],
      },
    });

    const decision1 = await judge1;
    expect(decision1?.outcome).toBe("review");
    expect(github.reviews).toHaveLength(1);
    expect(github.reviews[0]?.review.event).toBe("REQUEST_CHANGES");
    expect(github.labels.get(10)).toEqual(["windlass/agent-review"]);
    expect(github.comments.get(10)?.body).toContain("**Code review**");
    expect(github.comments.get(10)?.body).toContain("| 💬 | `1/2` | `claude-opus-5-5` | Changes requested |");
    expect(github.merges).toHaveLength(0);

    // Signed webhook was fired to T3 Code with the PR's threadId.
    expect(webhookCalls).toHaveLength(1);
    const call = webhookCalls[0]!;
    expect(call.url).toBe("https://connect.t3.example/hooks/windlass");
    const expectedSig = `sha256=${createHmac("sha256", "webhook-secret-xyz").update(call.body).digest("hex")}`;
    expect(call.headers["x-windlass-signature-256"]).toBe(expectedSig);
    expect(JSON.parse(call.body)).toMatchObject({
      event: "review.changes_requested",
      repo: "acme/app",
      pullNumber: 10,
      threadId: "thr_9f2a4c",
      round: 1,
      maxRounds: 2,
    });

    // Authoring agent pushes a fix commit (new headSha).
    github.pulls.get(10)!.headSha = "2".repeat(40);
    const judge2 = service.judge(repo, 10);
    const job2 = await evaluations.claim(runner, ["claude-opus-5-5"], 5_000);
    // Round 2 prompt includes round 1's findings.
    expect(job2!.user).toContain("<prior_rounds>");
    expect(job2!.user).toContain("Handle null input before calling trim().");

    evaluations.complete(runner, job2!.id, {
      ok: true,
      model: "claude-opus-5-5",
      output: { verdict: "approve", summary: "Null input is now guarded cleanly.", comments: [] },
    });

    const decision2 = await judge2;
    expect(decision2?.outcome).toBe("merge");
    expect(github.reviews).toHaveLength(2);
    expect(github.reviews[1]?.review.event).toBe("APPROVE");
    expect(github.merges).toEqual([{ number: 10, headSha: "2".repeat(40), method: "squash" }]);
    expect(github.comments.get(10)?.body).toContain("Auto-merged");
    expect(github.comments.get(10)?.body).toContain("| ✅ | `2/2` | `claude-opus-5-5` | Approved → merge |");
    expect(store.listReviews(repo.id, 10)).toHaveLength(2);
  });

  it("promotes to human escalate when max_rounds is reached without approval, stopping webhooks", async () => {
    await evaluations.claim(runner, ["claude-opus-5-5"], 0);

    // Round 1 -> request_changes (fires webhook)
    const j1 = service.judge(repo, 10);
    const job1 = await evaluations.claim(runner, ["claude-opus-5-5"], 5_000);
    evaluations.complete(runner, job1!.id, {
      ok: true,
      model: "claude-opus-5-5",
      output: {
        verdict: "request_changes",
        summary: "Fix bug 1.",
        comments: [{ file: "src/a.ts", line: 1, body: "bug 1" }],
      },
    });
    expect((await j1)?.outcome).toBe("review");
    expect(webhookCalls).toHaveLength(1);

    // Round 2 (max_rounds = 2) -> still request_changes -> promotes to human escalate & does NOT fire another webhook.
    github.pulls.get(10)!.headSha = "2".repeat(40);
    const j2 = service.judge(repo, 10);
    const job2 = await evaluations.claim(runner, ["claude-opus-5-5"], 5_000);
    evaluations.complete(runner, job2!.id, {
      ok: true,
      model: "claude-opus-5-5",
      output: {
        verdict: "request_changes",
        summary: "Still broken.",
        comments: [{ file: "src/a.ts", line: 1, body: "still broken" }],
      },
    });
    const d2 = await j2;
    expect(d2?.outcome).toBe("escalate");
    expect(github.labels.get(10)).toEqual(["windlass/escalate"]);
    expect(webhookCalls).toHaveLength(1);
    expect(store.listReviews(repo.id, 10)[1]?.webhookStatus).toBe("cap_reached");
  });

  it("fails closed to human escalate when no review runner is connected", async () => {
    const decision = await service.judge(repo, 10);
    expect(decision?.outcome).toBe("escalate");
    expect(decision?.reasons.join(" ")).toContain("no evaluator runner is connected");
  });

  it("enforces strictly read-only tools in claudeBackend for review jobs", async () => {
    const seenOptions: Record<string, unknown>[] = [];
    const backend = claudeBackend({
      query: async function* ({ options }): AsyncIterable<SdkMessage> {
        seenOptions.push(options);
        yield { type: "system", subtype: "init", tools: ["Read", "Glob", "Grep", "StructuredOutput"], model: "m" };
        yield {
          type: "result",
          subtype: "success",
          structured_output: { verdict: "approve", summary: "ok", comments: [] },
        };
      },
    });
    const ok = await backend.ask(
      { id: "1", kind: "review", model: "m", system: "s", user: "u", schema: {}, cwd: "/tmp" },
      AbortSignal.timeout(5_000),
    );
    expect(ok.ok).toBe(true);
    expect(seenOptions[0]?.tools).toEqual(["Read", "Glob", "Grep"]);

    // Rejects any write/shell tool even on review jobs.
    const unsafe = claudeBackend({
      query: async function* (): AsyncIterable<SdkMessage> {
        yield { type: "system", subtype: "init", tools: ["Read", "Bash", "StructuredOutput"], model: "m" };
      },
    });
    const rejected = await unsafe.ask(
      { id: "2", kind: "review", model: "m", system: "s", user: "u", schema: {}, cwd: "/tmp" },
      AbortSignal.timeout(5_000),
    );
    expect(rejected).toMatchObject({ ok: false, kind: "error", message: expect.stringContaining("Bash") });
  });
});
