import { createHash } from "node:crypto";
import {
  decide,
  defaultGateRegistry,
  resolvePolicy,
  type DecisionRecord,
  type EvaluatorRunner,
  type GateRegistry,
  type PolicyResult,
  type PullRequestInput,
} from "../src/index.js";
import { commentSha, renderComment, renderWaiting, type RenderCommentOptions } from "./comment.js";
import type { GitHubPort, PullRequestData } from "./port.js";

export const LABEL_PREFIX = "windlass/";
export const DEFAULT_INSTRUCTIONS_PATH = ".windlass/instructions.md";

/** Labels per outcome. In shadow mode a merge is only labelled, never performed. */
export const OUTCOME_LABELS = {
  merge: `${LABEL_PREFIX}would-merge`,
  review: `${LABEL_PREFIX}agent-review`,
  escalate: `${LABEL_PREFIX}escalate`,
  block: `${LABEL_PREFIX}block`,
} as const;

export interface RunConfig {
  /** Path of the policy file on the base branch. */
  policyPath: string;
  /** Optional path of checked-in repo instructions on the base branch (e.g. `.windlass/instructions.md`). */
  instructionsPath?: string;
  /** Shared base policy (e.g. from the Windlass App DB). */
  sharedPolicy?: string | null;
  /** DB-backed per-repo overlay (takes precedence over the repo's `.windlass/policy.yaml`). */
  repoOverride?: string | null;
  /** Gates available to the policy; defaults to the built-in gates. */
  gates?: GateRegistry;
  /** Answers the policy's evaluators. Without one they have no runner, and their lanes escalate. */
  evaluators?: EvaluatorRunner;
  evaluatorTimeoutMs?: number;
}

/** What a PR looked like when it was judged: enough to decide it again under another policy. */
export interface Snapshot {
  pr: PullRequestData;
  /** The policy file on the PR's base branch, or null when there isn't one. */
  policySource: string | null;
  /** Optional `.windlass/instructions.md` read from the PR's base branch. */
  repoInstructions?: string | null;
  input: PullRequestInput;
}

export type PullRequestResult =
  | { status: "decided"; number: number; decision: DecisionRecord; snapshot: Snapshot }
  | { status: "pending"; number: number; decision: DecisionRecord; snapshot: Snapshot }
  | { status: "skipped"; number: number; reason: string };

/** Reads everything the engine needs about a PR, open or not. Writes nothing. */
export async function snapshotPullRequest(github: GitHubPort, number: number, config: RunConfig): Promise<Snapshot> {
  const pr = await github.getPullRequest(number);
  // Always the base branch: a PR must never be judged by a policy or instructions it can edit.
  const [policySource, repoInstructions, diff, checks] = await Promise.all([
    github.getFile(config.policyPath, pr.baseRef),
    config.instructionsPath ? github.getFile(config.instructionsPath, pr.baseRef) : Promise.resolve(null),
    github.getDiff(number),
    github.getChecks(pr.headSha),
  ]);
  return {
    pr,
    policySource,
    ...(config.instructionsPath && { repoInstructions }),
    input: { baseSha: pr.baseSha, headSha: pr.headSha, body: pr.body, diff, ci: { checks } },
  };
}

/** Decides a snapshot under its own policy, or under `policy` when one is given. */
export function decideSnapshot(snapshot: Snapshot, config: RunConfig, policy?: string): Promise<DecisionRecord> {
  const gates = config.gates ?? defaultGateRegistry();
  let resolved: string | PolicyResult;
  if (policy !== undefined) {
    resolved = policy;
  } else if (config.sharedPolicy !== undefined || config.repoOverride !== undefined) {
    const base = config.sharedPolicy ?? null;
    const override = config.repoOverride ?? snapshot.policySource;
    resolved =
      base === null && override === null
        ? missingPolicy(config.policyPath, snapshot.pr.baseRef)
        : resolvePolicy({ base, override, extraInstructions: snapshot.repoInstructions ?? null }, gates);
  } else if (snapshot.policySource !== null) {
    resolved = snapshot.repoInstructions
      ? resolvePolicy(
          { base: null, override: snapshot.policySource, extraInstructions: snapshot.repoInstructions },
          gates,
        )
      : snapshot.policySource;
  } else {
    resolved = missingPolicy(config.policyPath, snapshot.pr.baseRef);
  }
  return decide(snapshot.input, {
    policy: resolved,
    gates,
    ...(config.evaluators && { evaluators: config.evaluators }),
    ...(config.evaluatorTimeoutMs !== undefined && { evaluatorTimeoutMs: config.evaluatorTimeoutMs }),
  });
}

/**
 * Evaluates one PR in shadow mode: decides, then reports the decision as a
 * comment and a label. Never merges.
 *
 * A pending decision (CI still running) posts nothing new, but clears labels and
 * marks any earlier comment as out of date so a stale verdict isn't left showing.
 */
export async function evaluatePullRequest(
  github: GitHubPort,
  number: number,
  config: RunConfig,
): Promise<PullRequestResult> {
  const snapshot = await snapshotPullRequest(github, number, config);
  const { pr } = snapshot;
  if (pr.state !== "open") return { status: "skipped", number, reason: "the pull request is closed" };
  if (pr.draft) return { status: "skipped", number, reason: "the pull request is a draft" };

  // The diff is fetched for the PR, not a SHA; if the head moved meanwhile, a newer run will decide.
  const current = await github.getPullRequest(number);
  if (current.headSha !== pr.headSha) {
    return { status: "skipped", number, reason: `the head moved to ${current.headSha} during evaluation` };
  }

  const decision = await decideSnapshot(snapshot, config);
  const status = await reportPullRequestDecision(github, number, pr.headSha, decision);
  return { status, number, decision, snapshot };
}

/** Posts or updates the Windlass comment and outcome label for a decided (or pending) PR. */
export async function reportPullRequestDecision(
  github: GitHubPort,
  number: number,
  headSha: string,
  decision: DecisionRecord,
  options: RenderCommentOptions = {},
): Promise<"decided" | "pending"> {
  const existing = await github.findComment(number);
  if (decision.outcome === "pending") {
    await setOutcomeLabel(github, number, null);
    const previousSha = existing ? commentSha(existing.body) : null;
    if (existing && previousSha !== headSha) {
      await github.updateComment(existing.id, renderWaiting(headSha, previousSha));
    }
    return "pending";
  }

  const body = renderComment(decision, options);
  if (existing) await github.updateComment(existing.id, body);
  else await github.createComment(number, body);
  const label = options.merged ? null : OUTCOME_LABELS[decision.outcome];
  await setOutcomeLabel(github, number, label);
  return "decided";
}

/** Leaves exactly one Windlass outcome label on the PR (or none). */
async function setOutcomeLabel(github: GitHubPort, number: number, label: string | null): Promise<void> {
  const labels = await github.getLabels(number);
  for (const stale of labels.filter((l) => l.startsWith(LABEL_PREFIX) && l !== label)) {
    await github.removeLabel(number, stale);
  }
  if (label && !labels.includes(label)) await github.addLabels(number, [label]);
}

function missingPolicy(path: string, ref: string): PolicyResult {
  return {
    ok: false,
    hash: createHash("sha256").update("").digest("hex"),
    errors: [{ path: "", message: `no policy file at ${path} on ${ref}` }],
  };
}

/** The minimal parts of a webhook payload used to find which PRs to evaluate. */
export interface EventPayload {
  pull_request?: { number: number };
  workflow_run?: { head_sha: string; pull_requests?: { number: number }[] };
}

/**
 * Works out which PRs an event is about.
 *
 * - `pull_request`: that PR.
 * - `workflow_run` (CI finished): the run's PRs, or open PRs whose head is the run's commit.
 * - `workflow_dispatch`: the `pull-request` input.
 */
export async function resolvePullRequests(
  eventName: string,
  payload: EventPayload,
  github: GitHubPort,
  manual: number | null,
): Promise<number[]> {
  if (manual !== null) return [manual];
  switch (eventName) {
    case "pull_request":
      if (!payload.pull_request) throw new Error("pull_request event without a pull_request payload");
      return [payload.pull_request.number];
    case "workflow_run": {
      const run = payload.workflow_run;
      if (!run) throw new Error("workflow_run event without a workflow_run payload");
      const listed = (run.pull_requests ?? []).map((pr) => pr.number);
      return listed.length > 0 ? listed : github.findOpenPullRequests(run.head_sha);
    }
    case "workflow_dispatch":
      throw new Error("workflow_dispatch needs the `pull-request` input");
    default:
      return [];
  }
}
