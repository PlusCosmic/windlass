import type { EvaluatorCatalog, GateInfo, Simulation } from "../../app/src/service";

export type { EvaluatorCatalog, GateInfo, RepoSettingsInfo, SimulatedPull, Simulation } from "../../app/src/service";

/** Whether a runner is there to answer evaluators, and how many questions it has waiting. */
export type RunnerStatus = Simulation["evaluators"];

export interface Me {
  login: string;
  mode: "app" | "dev";
  policyPath: string;
  hasSharedPolicy: boolean;
  gates: GateInfo[];
  /** The built-in questions an evaluator can ask, and what a question can refer to. */
  evaluators: EvaluatorCatalog;
}

export interface RepoSummary {
  owner: string;
  name: string;
  /** Whether Windlass can reach it on GitHub as the App. */
  connected: boolean;
  pulls: number;
}

/** A simulation, plus the editable YAML source it was compared against. */
export type SimulationResponse = Simulation & { source: string | null };

/** The API said no. `status` 401 means the session is missing or over. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method: "GET" | "POST" | "PUT" = body === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(path, {
    method,
    ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    ...(signal && { signal }),
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      typeof data === "object" && data !== null && "error" in data && typeof data.error === "string" ? data.error : "";
    throw new ApiError(response.status, message);
  }
  return data as T;
}

const repoPath = (repo: string) => `/api/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;

export const api = {
  me: () => call<Me>("/api/me"),
  repos: () => call<RepoSummary[]>("/api/repos"),
  simulateShared: (policy: string | null, signal?: AbortSignal) =>
    call<SimulationResponse>("/api/shared-policy/simulate", { policy }, signal),
  saveShared: (policy: string) => call<{ ok: true; hash: string }>("/api/shared-policy", { policy }, undefined, "PUT"),
  saveGlobalSettings: (settings: { webhookUrl?: string | null; discordWebhookUrl?: string | null }) =>
    call<{ ok: true }>("/api/settings", settings, undefined, "PUT"),
  evaluateShared: (policy: string | null) => call<{ queued: number }>("/api/shared-policy/evaluate", { policy }),
  simulate: (repo: string, policy: string | null, signal?: AbortSignal) =>
    call<SimulationResponse>(`${repoPath(repo)}/simulate`, { policy }, signal),
  saveRepoPolicy: (repo: string, policy: string | null) =>
    call<{ ok: true; hash: string }>(`${repoPath(repo)}/policy`, { policy }, undefined, "PUT"),
  saveRepoSettings: (
    repo: string,
    settings: { autoMerge?: boolean; mergeMethod?: "squash" | "merge" | "rebase"; webhookUrl?: string | null },
  ) => call<{ ok: true }>(`${repoPath(repo)}/settings`, settings, undefined, "PUT"),
  /** Asks a runner every evaluator question the stored pull requests have no answer for. Answers show on later simulations. */
  evaluate: (repo: string, policy: string | null) => call<{ queued: number }>(`${repoPath(repo)}/evaluate`, { policy }),
  importPulls: (repo: string, limit: number) => call<{ imported: number }>(`${repoPath(repo)}/import`, { limit }),
  propose: (repo: string, policy: string) => call<{ url: string }>(`${repoPath(repo)}/propose`, { policy }),
  signOut: () => call<{ ok: true }>("/auth/logout", {}),
};
