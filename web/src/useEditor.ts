import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyEdit, type PolicyEdit } from "../../src/policy/edit";
import { api, ApiError, type Me, type RepoSummary, type SimulationResponse } from "./api";

export const SHARED_TARGET = "__shared__";

export type Phase = "loading" | "signed-out" | "failed" | "ready";

export interface Editor {
  phase: Phase;
  failure: string;
  me: Me | null;
  repos: RepoSummary[];
  /** Selected scope: `SHARED_TARGET` for the shared policy, or `owner/name` for a repository. */
  repo: string | null;
  isShared: boolean;
  /** True when the selected repository inherits from the shared policy (overlay mode). */
  inheriting: boolean;
  selectRepo: (repo: string) => void;
  /** The editable YAML source: the draft, or the saved source when there is none. */
  source: string;
  /** True when the draft differs from the saved policy. */
  dirty: boolean;
  /** True when the selected repo has a non-empty saved override. */
  hasSavedOverride: boolean;
  simulation: SimulationResponse | null;
  simulating: boolean;
  canUndo: boolean;
  /** Makes a structured change. Returns the error message when it can't be made. */
  apply: (edit: PolicyEdit) => string | null;
  /** Replaces the whole source, as typed in the YAML pane. */
  write: (source: string) => void;
  undo: () => void;
  discard: () => void;
  /** Saves the current draft directly to the database. */
  save: () => Promise<void>;
  /** Clears a repository's DB overrides so it inherits the shared policy unchanged. */
  resetOverrides: () => Promise<void>;
  /** Runs the simulation again, after the stored pull requests changed. */
  refresh: () => Promise<void>;
  /**
   * Asks the runner every evaluator question the stored pull requests reach under the draft and have no answer
   * for. Resolves to how many were asked; the answers arrive on later simulations.
   */
  evaluate: () => Promise<number>;
  retry: () => void;
}

const UNDO_LIMIT = 100;
/** How often to replay while a runner still has questions to answer. */
const POLL_MS = 3000;

interface Draft {
  /** Null while the editor shows the saved policy unchanged. */
  draft: string | null;
  history: (string | null)[];
}

const NO_DRAFT: Draft = { draft: null, history: [] };

function repoFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get("repo");
}

/** Prefers the repo in the URL, then a real one with pull requests, else the shared policy. */
function pickTarget(repos: RepoSummary[], hasShared: boolean): string | null {
  const asked = repoFromUrl();
  if (asked === SHARED_TARGET || asked === "shared") return SHARED_TARGET;
  const names = repos.map((repo) => `${repo.owner}/${repo.name}`);
  const wanted = names.find((name) => name.toLowerCase() === asked?.toLowerCase());
  if (wanted) return wanted;
  if (hasShared && repos.length === 0) return SHARED_TARGET;
  const ranked = [...repos].sort((a, b) => Number(b.connected) - Number(a.connected) || b.pulls - a.pulls);
  const best = ranked.find((repo) => repo.owner !== "windlass" || repo.name !== "fixtures") ?? ranked[0];
  if (best) return `${best.owner}/${best.name}`;
  return hasShared ? SHARED_TARGET : null;
}

export function useEditor(): Editor {
  const [phase, setPhase] = useState<Phase>("loading");
  const [failure, setFailure] = useState("");
  const [me, setMe] = useState<Me | null>(null);
  const [repos, setRepos] = useState<RepoSummary[]>([]);
  const [repo, setRepo] = useState<string | null>(null);
  // The draft and its undo history change together, so they are one piece of state.
  const [{ draft, history }, setDocument] = useState<Draft>(NO_DRAFT);
  const [simulation, setSimulation] = useState<SimulationResponse | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [revision, setRevision] = useState(0);

  const isShared = repo === SHARED_TARGET;

  const fail = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) setPhase("signed-out");
    else {
      setFailure(error instanceof Error ? error.message : "");
      setPhase("failed");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPhase("loading");
    Promise.all([api.me(), api.repos()])
      .then(([who, list]) => {
        if (cancelled) return;
        setMe(who);
        setRepos(list);
        setRepo(pickTarget(list, who.hasSharedPolicy));
        setPhase("ready");
      })
      .catch((error: unknown) => !cancelled && fail(error));
    return () => {
      cancelled = true;
    };
  }, [attempt, fail]);

  const saved = simulation?.source ?? null;
  // A draft equal to the saved policy is no draft: the server compares the same policy against itself.
  const effectiveDraft = draft !== null && draft !== saved ? draft : null;

  // Typing in the YAML pane fires this on every key, so wait for a pause; the first load doesn't wait.
  const first = useRef(true);
  useEffect(() => {
    if (phase !== "ready" || repo === null) return;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        setSimulating(true);
        const call =
          repo === SHARED_TARGET
            ? api.simulateShared(effectiveDraft, controller.signal)
            : api.simulate(repo, effectiveDraft, controller.signal);
        call
          .then((result) => {
            setSimulation(result);
            setSimulating(false);
          })
          .catch((error: unknown) => {
            if (controller.signal.aborted) return;
            setSimulating(false);
            fail(error);
          });
      },
      first.current ? 0 : 180,
    );
    first.current = false;
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [phase, repo, effectiveDraft, revision, fail]);

  // A runner answers in its own time. While it has questions waiting, replay every few seconds to pick the
  // answers up. Each result arms one timer, and an edit or a replay in flight disarms it, so they never stack.
  const waiting = (simulation?.evaluators.queued ?? 0) > 0;
  useEffect(() => {
    if (!waiting || simulating) return;
    const timer = window.setTimeout(() => setRevision((n) => n + 1), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, simulating, simulation]);

  const source = draft ?? saved ?? "";
  const inheriting = !isShared && (simulation?.inheriting ?? false);
  const hasSavedOverride = !isShared && Boolean(saved && saved.trim());

  const change = useCallback((next: string | null) => {
    setDocument((current) =>
      current.draft === next
        ? current
        : { draft: next, history: [...current.history.slice(1 - UNDO_LIMIT), current.draft] },
    );
  }, []);

  const apply = useCallback(
    (edit: PolicyEdit): string | null => {
      try {
        change(applyEdit(source, edit));
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    [source, change],
  );

  const undo = useCallback(() => {
    setDocument((current) =>
      current.history.length === 0
        ? current
        : { draft: current.history.at(-1) ?? null, history: current.history.slice(0, -1) },
    );
  }, []);

  const selectRepo = useCallback((next: string) => {
    setRepo(next);
    setDocument(NO_DRAFT);
    setSimulation(null);
    first.current = true;
    const url = new URL(window.location.href);
    url.searchParams.set("repo", next === SHARED_TARGET ? "shared" : next);
    url.searchParams.delete("pr");
    window.history.replaceState(null, "", url);
  }, []);

  const refresh = useCallback(async () => {
    setRepos(await api.repos());
    setRevision((n) => n + 1);
  }, []);

  const save = useCallback(async () => {
    if (repo === null) return;
    if (repo === SHARED_TARGET) {
      await api.saveShared(source);
    } else {
      await api.saveRepoPolicy(repo, source.trim() ? source : null);
    }
    setDocument(NO_DRAFT);
    setRevision((n) => n + 1);
  }, [repo, source]);

  const resetOverrides = useCallback(async () => {
    if (repo === null || repo === SHARED_TARGET) return;
    await api.saveRepoPolicy(repo, null);
    setDocument(NO_DRAFT);
    setRevision((n) => n + 1);
  }, [repo]);

  const evaluate = useCallback(async () => {
    if (repo === null) return 0;
    const { queued } =
      repo === SHARED_TARGET ? await api.evaluateShared(effectiveDraft) : await api.evaluate(repo, effectiveDraft);
    setRevision((n) => n + 1);
    return queued;
  }, [repo, effectiveDraft]);

  return useMemo(
    () => ({
      phase,
      failure,
      me,
      repos,
      repo,
      isShared,
      inheriting,
      selectRepo,
      source,
      dirty: effectiveDraft !== null,
      hasSavedOverride,
      simulation,
      simulating,
      canUndo: history.length > 0,
      apply,
      write: change,
      undo,
      discard: () => change(null),
      save,
      resetOverrides,
      refresh,
      evaluate,
      retry: () => setAttempt((n) => n + 1),
    }),
    [
      phase,
      failure,
      me,
      repos,
      repo,
      isShared,
      inheriting,
      selectRepo,
      source,
      effectiveDraft,
      hasSavedOverride,
      simulation,
      simulating,
      history.length,
      apply,
      change,
      undo,
      save,
      resetOverrides,
      refresh,
      evaluate,
    ],
  );
}
