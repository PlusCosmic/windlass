import { readFileSync } from "node:fs";
import type { MergeMethod } from "./port.js";
import type { RepoSettingsInfo, Simulation } from "./service.js";

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  readStdin?: () => string;
}

const DEFAULT_URL = "https://windlass.pluscosmic.dev";
const DEV_URL = "http://127.0.0.1:8080";

const USAGE = `Usage: windlass <command> [args] [options]

Commands:
  repos                                  List repositories known to Windlass
  get [owner/name] [--json]              Print the shared policy or a repo's overlay YAML
  simulate [owner/name] [--file F|--stdin] [--json]
                                         Replay stored PRs against a draft (or saved) policy
  set [owner/name] (--file F|--stdin|--reset)
                                         Validate and save the shared policy or repo overlay
  settings [owner/name] [--auto-merge on|off] [--merge-method squash|merge|rebase]
                        [--webhook-url URL|clear] [--discord-webhook-url URL|clear]
                                         Update global or per-repo settings
  evaluate [owner/name] [--file F|--stdin]
                                         Queue runner evaluations for unanswered stored PRs
  import <owner/name> [limit]            Import recent PRs from GitHub into Windlass

Environment:
  WINDLASS_URL         App origin (default: ${DEFAULT_URL}, or ${DEV_URL} with --dev)
  WINDLASS_API_TOKEN   Bearer token for /api/* (omit with --dev against local dev server)
`;

/**
 * CLI for inspecting, backtesting and updating Windlass policies and settings from
 * a terminal or coding agent. Never prints or logs tokens.
 */
export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const doFetch = deps.fetch ?? fetch;
  const out = deps.stdout ?? ((text) => process.stdout.write(text));
  const err = deps.stderr ?? ((text) => process.stderr.write(text));
  const readStdin = deps.readStdin ?? (() => readFileSync(0, "utf8"));

  const { positional, flags } = parseArgs(argv);
  const [command, ...rest] = positional;

  if (!command || command === "help" || flags.has("help") || flags.has("h")) {
    out(USAGE);
    return 0;
  }

  const baseUrl = (flags.get("url") ?? (flags.has("dev") ? DEV_URL : env.WINDLASS_URL || DEFAULT_URL)).replace(
    /\/+$/,
    "",
  );
  const token = env.WINDLASS_API_TOKEN?.trim() || null;

  const request = async <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await doFetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        typeof data === "object" && data !== null && "error" in data && typeof data.error === "string"
          ? data.error
          : `HTTP ${response.status}`;
      throw new Error(message);
    }
    return data as T;
  };

  const repoPath = (repo: string) => {
    const parts = repo.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error(`expected owner/name, got \`${repo}\``);
    return `/api/repos/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
  };

  const readInputPolicy = (): string | null => {
    const file = flags.get("file");
    if (file) return readFileSync(file, "utf8");
    if (flags.has("stdin")) return readStdin();
    return null;
  };

  const asJson = flags.has("json");

  try {
    switch (command) {
      case "repos": {
        const repos = await request<{ owner: string; name: string; connected: boolean; pulls: number }[]>(
          "GET",
          "/api/repos",
        );
        if (asJson) {
          out(`${JSON.stringify(repos, null, 2)}\n`);
          return 0;
        }
        if (repos.length === 0) {
          out("No repositories.\n");
          return 0;
        }
        for (const r of repos) {
          out(`${r.owner}/${r.name}\t${r.connected ? "connected" : "disconnected"}\t${r.pulls} PR(s)\n`);
        }
        return 0;
      }

      case "get": {
        const repo = rest[0];
        if (!repo) {
          const data = await request<{ source: string | null; globalWebhookUrl: string | null }>(
            "GET",
            "/api/shared-policy",
          );
          if (asJson) out(`${JSON.stringify(data, null, 2)}\n`);
          else out(data.source ? `${data.source.trimEnd()}\n` : "");
          return 0;
        }
        const data = await request<{
          source: string | null;
          sharedSource: string | null;
          instructionsFile: string | null;
          repoSettings: RepoSettingsInfo;
          globalWebhookUrl: string | null;
        }>("GET", `${repoPath(repo)}/policy`);
        if (asJson) out(`${JSON.stringify(data, null, 2)}\n`);
        else out(data.source ? `${data.source.trimEnd()}\n` : "");
        return 0;
      }

      case "simulate": {
        const repo = rest[0];
        const draft = readInputPolicy();
        const path = repo ? `${repoPath(repo)}/simulate` : "/api/shared-policy/simulate";
        const sim = await request<Simulation & { source: string | null }>("POST", path, { policy: draft });
        if (asJson) {
          out(`${JSON.stringify(sim, null, 2)}\n`);
          return sim.policy.ok ? 0 : 1;
        }
        out(formatSimulation(sim));
        return sim.policy.ok ? 0 : 1;
      }

      case "set": {
        const repo = rest[0];
        if (flags.has("reset")) {
          if (!repo) throw new Error("--reset applies to a repository overlay (`set <owner/name> --reset`)");
          const result = await request<{ ok: true; hash: string }>("PUT", `${repoPath(repo)}/policy`, { policy: null });
          out(`Cleared overrides for ${repo} (effective hash ${result.hash.slice(0, 10)}).\n`);
          return 0;
        }
        const policy = readInputPolicy();
        if (policy === null) throw new Error("provide --file <path> or --stdin");
        if (!repo) {
          const sim = await request<Simulation>("POST", "/api/shared-policy/simulate", { policy });
          if (!sim.policy.ok) {
            out(formatSimulation(sim));
            return 1;
          }
          const result = await request<{ ok: true; hash: string }>("PUT", "/api/shared-policy", { policy });
          out(`Saved shared policy (${result.hash.slice(0, 10)}).\n`);
          out(formatSimulation(sim));
          return 0;
        }
        const sim = await request<Simulation>("POST", `${repoPath(repo)}/simulate`, { policy });
        if (!sim.policy.ok) {
          out(formatSimulation(sim));
          return 1;
        }
        const result = await request<{ ok: true; hash: string }>("PUT", `${repoPath(repo)}/policy`, { policy });
        out(`Saved policy override for ${repo} (${result.hash.slice(0, 10)}).\n`);
        out(formatSimulation(sim));
        return 0;
      }

      case "settings": {
        const repo = rest[0];
        const webhookRaw = flags.get("webhook-url");
        const webhookUrl = webhookRaw === undefined ? undefined : webhookRaw === "clear" ? null : webhookRaw;
        const discordRaw = flags.get("discord-webhook-url");
        const discordWebhookUrl = discordRaw === undefined ? undefined : discordRaw === "clear" ? null : discordRaw;
        if (!repo) {
          if (webhookUrl === undefined && discordWebhookUrl === undefined) {
            throw new Error(
              "global settings supports --webhook-url <url|clear> and/or --discord-webhook-url <url|clear>",
            );
          }
          await request<{ ok: true }>("PUT", "/api/settings", {
            ...(webhookUrl !== undefined && { webhookUrl }),
            ...(discordWebhookUrl !== undefined && { discordWebhookUrl }),
          });
          if (webhookUrl !== undefined) {
            out(webhookUrl ? `Updated global webhook URL to ${webhookUrl}.\n` : "Cleared global webhook URL.\n");
          }
          if (discordWebhookUrl !== undefined) {
            out(
              discordWebhookUrl
                ? "Updated global Discord escalation webhook.\n"
                : "Cleared global Discord escalation webhook.\n",
            );
          }
          return 0;
        }
        if (discordWebhookUrl !== undefined) {
          throw new Error("--discord-webhook-url is a global setting (omit owner/name)");
        }
        const autoMergeRaw = flags.get("auto-merge");
        let autoMerge: boolean | undefined;
        if (autoMergeRaw === "on" || autoMergeRaw === "true") autoMerge = true;
        else if (autoMergeRaw === "off" || autoMergeRaw === "false") autoMerge = false;
        else if (autoMergeRaw !== undefined) throw new Error("--auto-merge must be `on` or `off`");

        const mergeMethodRaw = flags.get("merge-method");
        let mergeMethod: MergeMethod | undefined;
        if (mergeMethodRaw === "squash" || mergeMethodRaw === "merge" || mergeMethodRaw === "rebase") {
          mergeMethod = mergeMethodRaw;
        } else if (mergeMethodRaw !== undefined) {
          throw new Error("--merge-method must be `squash`, `merge`, or `rebase`");
        }

        if (autoMerge === undefined && mergeMethod === undefined && webhookUrl === undefined) {
          throw new Error("specify at least one of --auto-merge, --merge-method, or --webhook-url");
        }
        await request<{ ok: true }>("PUT", `${repoPath(repo)}/settings`, {
          ...(autoMerge !== undefined && { autoMerge }),
          ...(mergeMethod !== undefined && { mergeMethod }),
          ...(webhookUrl !== undefined && { webhookUrl }),
        });
        out(`Updated settings for ${repo}.\n`);
        return 0;
      }

      case "evaluate": {
        const repo = rest[0];
        const policy = readInputPolicy();
        const path = repo ? `${repoPath(repo)}/evaluate` : "/api/shared-policy/evaluate";
        const { queued } = await request<{ queued: number }>("POST", path, { policy });
        out(`Queued ${queued} evaluation(s).\n`);
        return 0;
      }

      case "import": {
        const repo = rest[0];
        if (!repo) throw new Error("usage: import <owner/name> [limit]");
        const limit = rest[1] ? Number(rest[1]) : 30;
        const { imported } = await request<{ imported: number }>("POST", `${repoPath(repo)}/import`, { limit });
        out(`Imported ${imported} pull request(s) for ${repo}.\n`);
        return 0;
      }

      default:
        err(`Unknown command: ${command}\n\n${USAGE}`);
        return 1;
    }
  } catch (error) {
    err(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function formatSimulation(sim: Simulation): string {
  const lines: string[] = [];
  if (!sim.policy.ok) {
    lines.push("Policy INVALID:");
    for (const e of sim.policy.errors) {
      lines.push(`  - ${e.path ? `${e.path}: ` : ""}${e.message}`);
    }
    return `${lines.join("\n")}\n`;
  }

  const counts = { merge: 0, review: 0, escalate: 0, block: 0, pending: 0 };
  const changed: string[] = [];
  for (const pull of sim.pulls) {
    counts[pull.draft.outcome]++;
    if (pull.current.outcome !== pull.draft.outcome) {
      const label = pull.repo ? `${pull.repo}#${pull.number}` : `#${pull.number}`;
      changed.push(`  ${label}: ${pull.current.outcome} -> ${pull.draft.outcome} (${pull.title})`);
    }
  }
  lines.push(
    `Policy OK (${sim.policy.hash.slice(0, 10)}) — ${sim.pulls.length} PR(s): ` +
      `${counts.merge} merge, ${counts.review} review, ${counts.escalate} escalate, ${counts.block} block` +
      (counts.pending > 0 ? `, ${counts.pending} pending` : ""),
  );
  if (changed.length > 0) {
    lines.push(`Changed (${changed.length}):`, ...changed);
  }
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv: string[]): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  const VALUE_FLAGS = new Set(["file", "url", "auto-merge", "merge-method", "webhook-url", "discord-webhook-url"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const stripped = arg.replace(/^-+/, "");
    const eq = stripped.indexOf("=");
    if (eq >= 0) {
      flags.set(stripped.slice(0, eq), stripped.slice(eq + 1));
    } else if (VALUE_FLAGS.has(stripped) && i + 1 < argv.length) {
      flags.set(stripped, argv[++i]!);
    } else {
      flags.set(stripped, "true");
    }
  }
  return { positional, flags };
}
