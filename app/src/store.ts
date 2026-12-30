import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DecisionRecord, PullRequestInput, ReviewComment } from "../../src/index.js";
import type { MergeMethod } from "./port.js";

export interface Repo {
  id: number;
  owner: string;
  name: string;
  /** The App installation that can reach it; null in dev mode or once the App is uninstalled. */
  installationId: number | null;
  /** Legacy `.windlass/policy.yaml` on the default branch, as last seen. */
  policySource: string | null;
  /** DB-backed per-repo overlay YAML (or standalone override), edited directly in Windlass. */
  overrideSource: string | null;
  /** Optional `.windlass/instructions.md` on the default branch, as last seen. */
  instructionsSource: string | null;
  /** When true, PRs resolving to `merge` are merged automatically via GitHub API. Defaults to false (shadow mode). */
  autoMerge: boolean;
  /** GitHub merge method used when `autoMerge` is enabled. */
  mergeMethod: MergeMethod;
  /** Optional per-repo override for the outbound authoring-agent webhook URL (e.g. T3 Code). */
  webhookUrl: string | null;
}

export interface StoredReview {
  id: number;
  repoId: number;
  number: number;
  round: number;
  headSha: string;
  verdict: "approve" | "request_changes";
  model: string;
  summary: string;
  comments: ReviewComment[];
  webhookStatus: string | null;
  createdAt: string;
}

export type PullState = "open" | "closed" | "merged";

/** A PR as Windlass last saw it: what it needs to decide it again, and what it decided. */
export interface StoredPull {
  repoId: number;
  number: number;
  title: string;
  author: string;
  state: PullState;
  headSha: string;
  input: PullRequestInput;
  /** Null when no decision has been made for this head (imported PRs are only ever simulated). */
  decision: DecisionRecord | null;
  updatedAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  installation_id INTEGER,
  policy_source TEXT,
  override_source TEXT,
  instructions_source TEXT,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  merge_method TEXT NOT NULL DEFAULT 'squash',
  webhook_url TEXT,
  UNIQUE (owner, name)
);
CREATE TABLE IF NOT EXISTS pulls (
  repo_id INTEGER NOT NULL REFERENCES repos (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  state TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  input TEXT NOT NULL,
  decision TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, number)
);
-- Every decision Windlass has reported, never rewritten.
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  outcome TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  record TEXT NOT NULL,
  decided_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_by_pull ON decisions (repo_id, number, id);
-- Who may take evaluation jobs. A runner holds the model credential; Windlass never does.
CREATE TABLE IF NOT EXISTS runners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  -- The one installation it serves; NULL serves them all (a deployment with a single owner).
  installation_id INTEGER,
  models TEXT NOT NULL DEFAULT '[]',
  last_seen_at TEXT
);
-- Verdicts by what was asked (prompt version, model, question, diff), so nothing is asked twice.
CREATE TABLE IF NOT EXISTS verdicts (
  key TEXT PRIMARY KEY,
  evaluator TEXT NOT NULL,
  model TEXT NOT NULL,
  output TEXT NOT NULL,
  duration_ms INTEGER,
  created_at TEXT NOT NULL
);
-- Agent code review rounds per pull request.
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos (id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  round INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  verdict TEXT NOT NULL,
  model TEXT NOT NULL,
  summary TEXT NOT NULL,
  comments TEXT NOT NULL,
  webhook_status TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_by_pull ON reviews (repo_id, number, round);
`;

const SHARED_POLICY_KEY = "shared_policy";

interface RepoRow {
  id: number;
  owner: string;
  name: string;
  installation_id: number | null;
  policy_source: string | null;
  override_source: string | null;
  instructions_source: string | null;
  auto_merge: number;
  merge_method: string;
  webhook_url: string | null;
}

interface ReviewRow {
  id: number;
  repo_id: number;
  number: number;
  round: number;
  head_sha: string;
  verdict: string;
  model: string;
  summary: string;
  comments: string;
  webhook_status: string | null;
  created_at: string;
}

interface PullRow {
  repo_id: number;
  number: number;
  title: string;
  author: string;
  state: string;
  head_sha: string;
  input: string;
  decision: string | null;
  updated_at: string;
}

/** Something that answers evaluation jobs with a model credential of its own. */
export interface Runner {
  id: number;
  name: string;
  installationId: number | null;
  /** The models it said it can run when it last asked for work; the first is its default. */
  models: string[];
  lastSeenAt: string | null;
}

export interface StoredVerdict {
  /** The model that answered. */
  model: string;
  /** The model's structured output, as the engine validates it. */
  output: unknown;
}

interface RunnerRow {
  id: number;
  name: string;
  installation_id: number | null;
  models: string;
  last_seen_at: string | null;
}

/** Windlass's own state: the repos it watches, the PRs it has seen and the decisions it has made. */
export class Store {
  private readonly db: DatabaseSync;

  /** `dir` holds the database file; `:memory:` keeps it in memory, for tests. */
  constructor(dir: string) {
    if (dir === ":memory:") {
      this.db = new DatabaseSync(":memory:");
    } else {
      mkdirSync(dir, { recursive: true });
      this.db = new DatabaseSync(join(dir, "windlass.db"));
      this.db.exec("PRAGMA journal_mode = WAL");
    }
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Safe additive migrations for existing databases. */
  private migrate(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(repos)").all() as unknown as { name: string }[]).map((c) => c.name),
    );
    if (!columns.has("override_source")) this.db.exec("ALTER TABLE repos ADD COLUMN override_source TEXT");
    if (!columns.has("instructions_source")) this.db.exec("ALTER TABLE repos ADD COLUMN instructions_source TEXT");
    if (!columns.has("auto_merge")) this.db.exec("ALTER TABLE repos ADD COLUMN auto_merge INTEGER NOT NULL DEFAULT 0");
    if (!columns.has("merge_method")) {
      this.db.exec("ALTER TABLE repos ADD COLUMN merge_method TEXT NOT NULL DEFAULT 'squash'");
    }
    if (!columns.has("webhook_url")) this.db.exec("ALTER TABLE repos ADD COLUMN webhook_url TEXT");
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string | null, at: string = new Date().toISOString()): void {
    if (value === null) {
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, at);
  }

  getSharedPolicy(): string | null {
    return this.getSetting(SHARED_POLICY_KEY);
  }

  setSharedPolicy(source: string | null, at: string = new Date().toISOString()): void {
    this.setSetting(SHARED_POLICY_KEY, source, at);
  }

  close(): void {
    this.db.close();
  }

  /** Adds the repo if it's new. `installationId` is left alone when not given. */
  upsertRepo(owner: string, name: string, installationId?: number | null): Repo {
    this.db
      .prepare("INSERT INTO repos (owner, name) VALUES (?, ?) ON CONFLICT (owner, name) DO NOTHING")
      .run(owner, name);
    if (installationId !== undefined) {
      this.db
        .prepare("UPDATE repos SET installation_id = ? WHERE owner = ? AND name = ?")
        .run(installationId, owner, name);
    }
    return this.getRepo(owner, name)!;
  }

  getRepo(owner: string, name: string): Repo | null {
    const row = this.db
      .prepare("SELECT * FROM repos WHERE owner = ? COLLATE NOCASE AND name = ? COLLATE NOCASE")
      .get(owner, name) as RepoRow | undefined;
    return row ? toRepo(row) : null;
  }

  listRepos(): Repo[] {
    return (this.db.prepare("SELECT * FROM repos ORDER BY owner, name").all() as unknown as RepoRow[]).map(toRepo);
  }

  /** Forgets which installation reaches these repos, when the App is uninstalled or a repo is removed from it. */
  detachInstallation(installationId: number, only?: { owner: string; name: string }[]): void {
    if (!only) {
      this.db.prepare("UPDATE repos SET installation_id = NULL WHERE installation_id = ?").run(installationId);
      return;
    }
    const statement = this.db.prepare(
      "UPDATE repos SET installation_id = NULL WHERE installation_id = ? AND owner = ? AND name = ?",
    );
    for (const repo of only) statement.run(installationId, repo.owner, repo.name);
  }

  setPolicySource(repoId: number, source: string | null): void {
    this.db.prepare("UPDATE repos SET policy_source = ? WHERE id = ?").run(source, repoId);
  }

  setOverrideSource(repoId: number, source: string | null): void {
    this.db.prepare("UPDATE repos SET override_source = ? WHERE id = ?").run(source, repoId);
  }

  setInstructionsSource(repoId: number, source: string | null): void {
    this.db.prepare("UPDATE repos SET instructions_source = ? WHERE id = ?").run(source, repoId);
  }

  setRepoSettings(
    repoId: number,
    settings: { autoMerge?: boolean; mergeMethod?: MergeMethod; webhookUrl?: string | null },
  ): void {
    if (settings.autoMerge !== undefined) {
      this.db.prepare("UPDATE repos SET auto_merge = ? WHERE id = ?").run(settings.autoMerge ? 1 : 0, repoId);
    }
    if (settings.mergeMethod !== undefined) {
      this.db.prepare("UPDATE repos SET merge_method = ? WHERE id = ?").run(settings.mergeMethod, repoId);
    }
    if (settings.webhookUrl !== undefined) {
      this.db.prepare("UPDATE repos SET webhook_url = ? WHERE id = ?").run(settings.webhookUrl, repoId);
    }
  }

  listReviews(repoId: number, number: number): StoredReview[] {
    const rows = this.db
      .prepare("SELECT * FROM reviews WHERE repo_id = ? AND number = ? ORDER BY round ASC, id ASC")
      .all(repoId, number) as unknown as ReviewRow[];
    return rows.map(toReview);
  }

  saveReview(review: Omit<StoredReview, "id">): StoredReview {
    const result = this.db
      .prepare(
        `INSERT INTO reviews (repo_id, number, round, head_sha, verdict, model, summary, comments, webhook_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        review.repoId,
        review.number,
        review.round,
        review.headSha,
        review.verdict,
        review.model,
        review.summary,
        JSON.stringify(review.comments),
        review.webhookStatus,
        review.createdAt,
      );
    const id = Number(result.lastInsertRowid);
    return { id, ...review };
  }

  savePull(pull: StoredPull): void {
    this.db
      .prepare(
        `INSERT INTO pulls (repo_id, number, title, author, state, head_sha, input, decision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo_id, number) DO UPDATE SET
           title = excluded.title, author = excluded.author, state = excluded.state, head_sha = excluded.head_sha,
           input = excluded.input, decision = excluded.decision, updated_at = excluded.updated_at`,
      )
      .run(
        pull.repoId,
        pull.number,
        pull.title,
        pull.author,
        pull.state,
        pull.headSha,
        JSON.stringify(pull.input),
        pull.decision ? JSON.stringify(pull.decision) : null,
        pull.updatedAt,
      );
  }

  setPullState(repoId: number, number: number, state: PullState): void {
    this.db.prepare("UPDATE pulls SET state = ? WHERE repo_id = ? AND number = ?").run(state, repoId, number);
  }

  getPull(repoId: number, number: number): StoredPull | null {
    const row = this.db.prepare("SELECT * FROM pulls WHERE repo_id = ? AND number = ?").get(repoId, number);
    return row ? toPull(row as unknown as PullRow) : null;
  }

  /** Newest PR first. */
  listPulls(repoId: number): StoredPull[] {
    const rows = this.db.prepare("SELECT * FROM pulls WHERE repo_id = ? ORDER BY number DESC").all(repoId);
    return (rows as unknown as PullRow[]).map(toPull);
  }

  logDecision(repoId: number, number: number, record: DecisionRecord): void {
    this.db
      .prepare(
        `INSERT INTO decisions (repo_id, number, head_sha, outcome, policy_hash, record, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        repoId,
        number,
        record.headSha,
        record.outcome,
        record.policy.hash,
        JSON.stringify(record),
        record.decidedAt,
      );
  }

  countDecisions(repoId: number): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE repo_id = ?").get(repoId) as { n: number };
    return row.n;
  }

  /** Registers a runner, or gives an existing name a new token or scope. Only the token's hash is kept. */
  upsertRunner(name: string, tokenHash: string, installationId: number | null): Runner {
    this.db
      .prepare(
        `INSERT INTO runners (name, token_hash, installation_id) VALUES (?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET token_hash = excluded.token_hash, installation_id = excluded.installation_id`,
      )
      .run(name, tokenHash, installationId);
    return toRunner(this.db.prepare("SELECT * FROM runners WHERE name = ?").get(name) as unknown as RunnerRow);
  }

  removeRunner(name: string): void {
    this.db.prepare("DELETE FROM runners WHERE name = ?").run(name);
  }

  findRunnerByTokenHash(tokenHash: string): Runner | null {
    const row = this.db.prepare("SELECT * FROM runners WHERE token_hash = ?").get(tokenHash) as RunnerRow | undefined;
    return row ? toRunner(row) : null;
  }

  listRunners(): Runner[] {
    return (this.db.prepare("SELECT * FROM runners ORDER BY name").all() as unknown as RunnerRow[]).map(toRunner);
  }

  /** Notes that a runner asked for work, and what it can run. */
  touchRunner(id: number, models: string[], at: string): void {
    this.db.prepare("UPDATE runners SET models = ?, last_seen_at = ? WHERE id = ?").run(JSON.stringify(models), at, id);
  }

  getVerdict(key: string): StoredVerdict | null {
    const row = this.db.prepare("SELECT model, output FROM verdicts WHERE key = ?").get(key) as
      { model: string; output: string } | undefined;
    return row ? { model: row.model, output: JSON.parse(row.output) as unknown } : null;
  }

  saveVerdict(
    key: string,
    verdict: StoredVerdict & { evaluator: string; durationMs?: number | undefined; createdAt: string },
  ): void {
    this.db
      .prepare(
        `INSERT INTO verdicts (key, evaluator, model, output, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           model = excluded.model, output = excluded.output, duration_ms = excluded.duration_ms,
           created_at = excluded.created_at`,
      )
      .run(
        key,
        verdict.evaluator,
        verdict.model,
        JSON.stringify(verdict.output),
        verdict.durationMs ?? null,
        verdict.createdAt,
      );
  }

  countVerdicts(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM verdicts").get() as { n: number }).n;
  }
}

function toRunner(row: RunnerRow): Runner {
  return {
    id: row.id,
    name: row.name,
    installationId: row.installation_id,
    models: JSON.parse(row.models) as string[],
    lastSeenAt: row.last_seen_at,
  };
}

function toRepo(row: RepoRow): Repo {
  return {
    id: row.id,
    owner: row.owner,
    name: row.name,
    installationId: row.installation_id,
    policySource: row.policy_source,
    overrideSource: row.override_source,
    instructionsSource: row.instructions_source,
    autoMerge: row.auto_merge === 1,
    mergeMethod: (row.merge_method === "merge" || row.merge_method === "rebase"
      ? row.merge_method
      : "squash") as MergeMethod,
    webhookUrl: row.webhook_url,
  };
}

function toReview(row: ReviewRow): StoredReview {
  return {
    id: row.id,
    repoId: row.repo_id,
    number: row.number,
    round: row.round,
    headSha: row.head_sha,
    verdict: row.verdict === "approve" ? "approve" : "request_changes",
    model: row.model,
    summary: row.summary,
    comments: JSON.parse(row.comments) as ReviewComment[],
    webhookStatus: row.webhook_status,
    createdAt: row.created_at,
  };
}

function toPull(row: PullRow): StoredPull {
  return {
    repoId: row.repo_id,
    number: row.number,
    title: row.title,
    author: row.author,
    state: row.state as PullState,
    headSha: row.head_sha,
    input: JSON.parse(row.input) as PullRequestInput,
    decision: row.decision ? (JSON.parse(row.decision) as DecisionRecord) : null,
    updatedAt: row.updated_at,
  };
}
