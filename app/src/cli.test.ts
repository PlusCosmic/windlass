import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { loadConfig, loadRunnerConfig } from "./config.js";
import { createHttpApp } from "./http.js";
import { Service } from "./service.js";
import { Store } from "./store.js";
import { accessTo, FakeGitHub, POLICY, pull, SRC_DIFF } from "./testing.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const API_TOKEN = "a".repeat(40);
const RUNNER_TOKEN = "r".repeat(40);

const appEnv = {
  WINDLASS_BASE_URL: "https://windlass.example",
  WINDLASS_ADMINS: "Harry",
  WINDLASS_SESSION_SECRET: "s".repeat(40),
  WINDLASS_DATA_DIR: ":memory:",
  WINDLASS_API_TOKEN: API_TOKEN,
  WINDLASS_RUNNER_TOKEN: RUNNER_TOKEN,
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: Buffer.from(pem).toString("base64"),
  GITHUB_WEBHOOK_SECRET: "hook",
  GITHUB_CLIENT_ID: "client",
  GITHUB_CLIENT_SECRET: "client-secret",
};

function setup() {
  const store = new Store(":memory:");
  const github = new FakeGitHub().add(pull(1)).add(pull(2), SRC_DIFF);
  const config = loadConfig(appEnv);
  const service = new Service({ store, github: accessTo(github), policyPath: config.policyPath });
  const repo = store.upsertRepo("acme", "app", 5);
  store.setPolicySource(repo.id, null);
  const app = createHttpApp({ config, store, service });

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url));
    return app.request(`${parsed.pathname}${parsed.search}`, init);
  }) as typeof fetch;

  const exec = async (argv: string[], opts: { stdin?: string; token?: string } = {}) => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(argv, {
      env: {
        WINDLASS_URL: "https://windlass.example",
        WINDLASS_API_TOKEN: opts.token ?? API_TOKEN,
      },
      fetch: fetchImpl,
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
      readStdin: () => opts.stdin ?? "",
    });
    return { code, stdout, stderr };
  };

  return { store, service, repo, app, exec };
}

describe("WINDLASS_API_TOKEN and policy CLI", () => {
  it("refuses to start windlass-runner if WINDLASS_API_TOKEN is in its environment", () => {
    expect(() =>
      loadRunnerConfig({
        WINDLASS_APP_URL: "http://windlass:8080",
        WINDLASS_RUNNER_TOKEN: RUNNER_TOKEN,
        WINDLASS_API_TOKEN: API_TOKEN,
      }),
    ).toThrow("WINDLASS_API_TOKEN");
  });

  it("rejects bad or runner tokens on /api/* and accepts WINDLASS_API_TOKEN without Origin", async () => {
    const { app } = setup();
    expect((await app.request("/api/repos")).status).toBe(401);
    expect((await app.request("/api/repos", { headers: { authorization: `Bearer ${RUNNER_TOKEN}` } })).status).toBe(
      401,
    );
    expect((await app.request("/api/repos", { headers: { authorization: `Bearer ${API_TOKEN}` } })).status).toBe(200);
    // Mutations work without browser Origin header when authenticated by Bearer token.
    const save = await app.request("/api/shared-policy", {
      method: "PUT",
      headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ policy: POLICY }),
    });
    expect(save.status).toBe(200);
  });

  it("lists repos, gets/simulates/sets shared & repo policies, and updates settings via CLI", async () => {
    const { service, repo, exec } = setup();
    await service.importPulls(repo, 10);

    const listed = await exec(["repos"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("acme/app\tconnected\t2 PR(s)");

    const shared = `policy: v1
vars:
  doc_paths: ["**/*.md"]
defaults:
  always: [no_new_skips, ci_green]
categories:
  docs_only:
    gates:
      - paths_only: "{{vars.doc_paths}}"
    outcome: merge
fallback: review
`;
    const savedShared = await exec(["set", "--stdin"], { stdin: shared });
    expect(savedShared.code).toBe(0);
    expect(savedShared.stdout).toContain("Saved shared policy");
    expect(savedShared.stdout).toContain("1 merge, 0 review, 1 escalate");

    const gotShared = await exec(["get"]);
    expect(gotShared.code).toBe(0);
    expect(gotShared.stdout).toContain('doc_paths: ["**/*.md"]');

    // Simulate a repo var override before saving it.
    const overlay = 'vars:\n  doc_paths: ["**/*.md", "src/**"]\n';
    const sim = await exec(["simulate", "acme/app", "--stdin"], { stdin: overlay });
    expect(sim.code).toBe(0);
    expect(sim.stdout).toContain("#2: escalate -> merge");

    // Save the repo overlay and verify `get acme/app`.
    const setRepo = await exec(["set", "acme/app", "--stdin"], { stdin: overlay });
    expect(setRepo.code).toBe(0);
    expect(setRepo.stdout).toContain("Saved policy override for acme/app");
    const gotRepo = await exec(["get", "acme/app"]);
    expect(gotRepo.stdout).toContain('doc_paths: ["**/*.md", "src/**"]');

    // Update repo auto-merge + global webhook settings.
    const repoSettings = await exec(["settings", "acme/app", "--auto-merge", "on", "--merge-method", "squash"]);
    expect(repoSettings.code).toBe(0);
    const globalSettings = await exec(["settings", "--webhook-url", "https://relay.t3.codes/v1/hooks/test"]);
    expect(globalSettings.code).toBe(0);

    const meta = await exec(["get", "acme/app", "--json"]);
    expect(JSON.parse(meta.stdout)).toMatchObject({
      repoSettings: { autoMerge: true, mergeMethod: "squash" },
      globalWebhookUrl: "https://relay.t3.codes/v1/hooks/test",
    });

    // Reset repo override cleanly.
    const reset = await exec(["set", "acme/app", "--reset"]);
    expect(reset.code).toBe(0);
    expect(reset.stdout).toContain("Cleared overrides for acme/app");
  });

  it("refuses to save an invalid policy and prints its errors", async () => {
    const { exec } = setup();
    const bad = await exec(["set", "--stdin"], { stdin: "policy: v2\ncategories: {}" });
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain("Policy INVALID");
    expect(bad.stdout).toContain("must be `v1`");
  });
});
