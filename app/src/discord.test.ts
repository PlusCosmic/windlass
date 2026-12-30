import { describe, expect, it } from "vitest";
import type { DecisionRecord } from "../../src/index.js";
import { runCli } from "./cli.js";
import { loadRunnerConfig } from "./config.js";
import { isAllowedDiscordWebhookUrl, notifyDiscordEscalation } from "./discord.js";
import { Service } from "./service.js";
import { Store } from "./store.js";
import { accessTo, FakeGitHub, pull, SRC_DIFF } from "./testing.js";

function decision(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    schema: "windlass.decision/v1",
    outcome: "escalate",
    reasons: ["always[1]:paths_none: 1 changed path(s) match .github/workflows/**"],
    path: ["policy", "protected_paths", "intent", "always[1]:paths_none"],
    category: "feature",
    intent: { category: "feature" },
    builtins: [],
    gates: [],
    evaluators: [],
    changes: { files: [".github/workflows/ci.yml"], additions: 5, deletions: 1 },
    policy: { version: "v1", hash: "a".repeat(64), errors: [] },
    baseSha: "1".repeat(40),
    headSha: "2".repeat(40),
    engineVersion: "0.1.0",
    decidedAt: "2026-12-30T14:00:00.000Z",
    ...overrides,
  };
}

describe("isAllowedDiscordWebhookUrl", () => {
  it("accepts official Discord webhook URLs and loopback for dev/tests", () => {
    expect(isAllowedDiscordWebhookUrl("https://discord.com/api/webhooks/1234567890/abcDEF_123-xyz.456")).toBe(true);
    expect(isAllowedDiscordWebhookUrl("https://discord.com/api/v10/webhooks/1234567890/tok_1")).toBe(true);
    expect(isAllowedDiscordWebhookUrl("https://canary.discord.com/api/webhooks/123/tok")).toBe(true);
    expect(isAllowedDiscordWebhookUrl("https://ptb.discord.com/api/webhooks/123/tok")).toBe(true);
    expect(isAllowedDiscordWebhookUrl("https://discordapp.com/api/webhooks/123/tok")).toBe(true);
    expect(isAllowedDiscordWebhookUrl("http://127.0.0.1:9999/hook")).toBe(true);
  });

  it("rejects non-Discord hosts, non-webhook paths, and non-https remote URLs", () => {
    expect(isAllowedDiscordWebhookUrl("https://example.com/api/webhooks/123/tok")).toBe(false);
    expect(isAllowedDiscordWebhookUrl("https://discord.com/channels/123/456")).toBe(false);
    expect(isAllowedDiscordWebhookUrl("http://discord.com/api/webhooks/123/tok")).toBe(false);
    expect(isAllowedDiscordWebhookUrl("not a url")).toBe(false);
  });
});

describe("notifyDiscordEscalation", () => {
  it("posts a safe embed with mentions disabled", async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const result = await notifyDiscordEscalation({
      url: "https://discord.com/api/webhooks/12345/secret_tok",
      repo: "PlusCosmic/reelshelf",
      pullNumber: 451,
      title: "Fix @everyone workflow\nwith newline",
      author: "PlusCosmic",
      pullUrl: "https://github.com/PlusCosmic/reelshelf/pull/451",
      editorUrl: "https://windlass.pluscosmic.dev/?repo=PlusCosmic%2Freelshelf&pr=451",
      decision: decision({ reasons: ["touches @here workflow", "second reason"] }),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });

    expect(result).toEqual({ ok: true, status: 204, detail: "sent (204)" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.allowed_mentions).toEqual({ parse: [] });
    const embed = (sent[0]!.body.embeds as Record<string, unknown>[])[0]!;
    expect(embed.title).toBe("Fix @\u200beveryone workflow with newline");
    expect(embed.url).toBe("https://github.com/PlusCosmic/reelshelf/pull/451");
    expect(embed.description).toContain("https://windlass.pluscosmic.dev/?repo=PlusCosmic%2Freelshelf&pr=451");
    const fields = embed.fields as { name: string; value: string }[];
    expect(fields.find((f) => f.name === "Reasons")?.value).toContain("touches @\u200bhere workflow");
  });

  it("returns a failure result instead of throwing on HTTP or network errors", async () => {
    const httpErr = await notifyDiscordEscalation({
      url: "https://discord.com/api/webhooks/12345/secret_tok",
      repo: "PlusCosmic/reelshelf",
      pullNumber: 1,
      title: "Test",
      author: "alice",
      pullUrl: "https://github.com/PlusCosmic/reelshelf/pull/1",
      decision: decision(),
      fetch: (async () => new Response("rate limited", { status: 429 })) as typeof fetch,
    });
    expect(httpErr).toEqual({ ok: false, status: 429, detail: "failed (HTTP 429)" });
  });
});

describe("Service Discord escalation notifications", () => {
  it("notifies once per escalated head SHA, re-notifies on a new head, and skips non-escalate outcomes", async () => {
    const store = new Store(":memory:");
    const github = new FakeGitHub();
    const policy = `policy: v1
defaults:
  always: [no_new_skips, ci_green]
categories:
  docs_only:
    gates: [{ paths_only: ["docs/**"] }]
    outcome: merge
fallback: escalate
`;
    github.policy = policy;
    github.add(pull(42, { title: "Missing intent PR", body: "no windlass block", headSha: "1".repeat(40) }), SRC_DIFF);
    github.add(
      pull(43, { title: "Clean docs PR", body: "```windlass\ncategory: docs_only\n```", headSha: "3".repeat(40) }),
      `diff --git a/docs/a.md b/docs/a.md\n--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-old\n+new\n`,
    );

    const repo = store.upsertRepo("acme", "app", 1);
    store.setPolicySource(repo.id, policy);

    const calls: Record<string, unknown>[] = [];
    const service = new Service({
      store,
      github: accessTo(github),
      policyPath: ".windlass/policy.yaml",
      baseUrl: "https://windlass.example.com",
      discordWebhook: {
        url: null,
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(null, { status: 204 });
        }) as typeof fetch,
      },
    });
    service.updateGlobalSettings({ discordWebhookUrl: "https://discord.com/api/webhooks/111/secret_token" });
    expect(service.hasDiscordWebhook()).toBe(true);

    // 1. Escalated PR notifies Discord once.
    const d1 = await service.judge(repo, 42);
    expect(d1?.outcome).toBe("escalate");
    expect(calls).toHaveLength(1);

    // 2. Re-judging the same head SHA does not spam Discord.
    await service.judge(repo, 42);
    expect(calls).toHaveLength(1);

    // 3. A new commit that still escalates notifies again.
    github.pulls.get(42)!.headSha = "2".repeat(40);
    await service.judge(repo, 42);
    expect(calls).toHaveLength(2);

    // 4. A PR that merges does not notify Discord.
    const dMerge = await service.judge(repo, 43);
    expect(dMerge?.outcome).toBe("merge");
    expect(calls).toHaveLength(2);
  });

  it("refuses to start windlass-runner with WINDLASS_DISCORD_WEBHOOK_URL in env", () => {
    expect(() =>
      loadRunnerConfig({
        WINDLASS_RUNNER_TOKEN: "a".repeat(32),
        WINDLASS_APP_URL: "http://windlass:8080",
        WINDLASS_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/secret",
      }),
    ).toThrow(/WINDLASS_DISCORD_WEBHOOK_URL/);
  });

  it("supports updating and clearing Discord webhook via CLI without printing the secret URL", async () => {
    const sent: { path: string; body: unknown }[] = [];
    let output = "";
    const code = await runCli(
      ["settings", "--discord-webhook-url", "https://discord.com/api/webhooks/999/super_secret_token"],
      {
        env: { WINDLASS_URL: "https://windlass.example.com", WINDLASS_API_TOKEN: "t".repeat(32) },
        stdout: (t) => {
          output += t;
        },
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          sent.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body ?? "{}")) });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      },
    );
    expect(code).toBe(0);
    expect(sent).toEqual([
      { path: "/api/settings", body: { discordWebhookUrl: "https://discord.com/api/webhooks/999/super_secret_token" } },
    ]);
    expect(output).toContain("Updated global Discord escalation webhook.");
    expect(output).not.toContain("super_secret_token");
  });
});
