import {
  AppShell,
  Badge,
  Button,
  buttonClass,
  cx,
  EmptyState,
  MenuItem,
  ProfileMenu,
  Select,
  Spinner,
  ThemeMenuItem,
  useToast,
  Wordmark,
} from "@pluscosmic/ui";
import {
  IconAdjustments,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconCode,
  IconLogout,
  IconX,
} from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { START_NODE } from "../../src/graph";
import type { PolicyEdit } from "../../src/policy/edit";
import { api, type RunnerStatus } from "./api";
import { Canvas, type AddTarget } from "./Canvas";
import { ConfigPane } from "./ConfigPane";
import { copy } from "./copy/app";
import { Inspector } from "./Inspector";
import { PRELUDE_NODE } from "./layout";
import { PullDetail, PullList, type PullFilter } from "./Pulls";
import { countOutcomes, pullKey, pullLabel, replay as replayPulls } from "./trace";
import { SHARED_TARGET, useEditor } from "./useEditor";
import { YamlPane } from "./YamlPane";

type RightSheet = "node" | "pull" | "yaml" | "config" | null;

const IMPORT_LIMIT = 40;
const WIDE_BREAKPOINT = "(min-width: 1440px)";
const BUILTIN_IDS = new Set(["policy", "protected_paths", "intent"]);
/** Until the first simulation says otherwise. */
const NO_RUNNER: RunnerStatus = { online: false, models: [], queued: 0 };

function pullFromUrl(): string | null {
  const value = Number(new URLSearchParams(window.location.search).get("pr"));
  return Number.isInteger(value) && value > 0 ? `#${value}` : null;
}

function useWideViewport(): boolean {
  const [wide, setWide] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(WIDE_BREAKPOINT).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(WIDE_BREAKPOINT);
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return wide;
}

export function App() {
  const editor = useEditor();
  const toast = useToast();
  const isWide = useWideViewport();

  const [selectedPull, setSelectedPull] = useState<string | null>(pullFromUrl);
  const [rightSheet, setRightSheet] = useState<RightSheet>(() => (pullFromUrl() !== null ? "pull" : null));
  const [prSheetOpen, setPrSheetOpen] = useState(false);
  const [prFilter, setPrFilter] = useState<PullFilter>("all");
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [adding, setAdding] = useState<AddTarget | null>(null);
  const [preludeExpanded, setPreludeExpanded] = useState(false);
  const [busy, setBusy] = useState<"import" | "save" | "evaluate" | null>(null);

  const { simulation, repo, isShared, inheriting, me } = editor;
  const graph = simulation?.graph ?? null;
  const pulls = useMemo(() => simulation?.pulls ?? [], [simulation]);
  const replay = useMemo(() => (graph ? replayPulls(graph, pulls) : null), [graph, pulls]);
  const counts = useMemo(() => countOutcomes(pulls, "draft"), [pulls]);
  const changedCount = useMemo(
    () => pulls.filter((candidate) => candidate.current.outcome !== candidate.draft.outcome).length,
    [pulls],
  );

  const preludeSelected = selectedNode === PRELUDE_NODE;
  const node = graph?.nodes.find((candidate) => candidate.id === selectedNode) ?? null;
  const pull = pulls.find((candidate) => pullKey(candidate) === selectedPull) ?? null;
  const trace = (pull && replay?.traces.get(pullKey(pull))) ?? null;

  const apply = useCallback(
    (edit: PolicyEdit): boolean => {
      const error = editor.apply(edit);
      if (error !== null) toast.show({ message: copy.errors.edit(error), tone: "error" });
      return error === null;
    },
    [editor, toast],
  );

  const closeRightSheet = useCallback(() => {
    setRightSheet(null);
    setSelectedNode(null);
    setAdding(null);
  }, []);

  const selectNode = useCallback((id: string | null) => {
    if (id === START_NODE) return;
    if (id === null) {
      setSelectedNode(null);
      setAdding(null);
      setRightSheet((current) => (current === "node" ? null : current));
      return;
    }
    if (BUILTIN_IDS.has(id)) setPreludeExpanded(true);
    setSelectedNode(id);
    setAdding(null);
    setRightSheet("node");
  }, []);

  const selectPull = useCallback(
    (key: string | null) => {
      setSelectedPull(key);
      if (key === null) {
        setRightSheet((current) => (current === "pull" ? null : current));
        return;
      }
      setSelectedNode(null);
      setAdding(null);
      setRightSheet("pull");
      // On laptop screens, tuck the PR list away once a PR is picked so the traced path has room to breathe.
      if (!isWide) setPrSheetOpen(false);
    },
    [isWide],
  );

  const stepPull = useCallback(
    (delta: -1 | 1) => {
      if (pulls.length === 0) return;
      const index = pulls.findIndex((candidate) => pullKey(candidate) === selectedPull);
      const next =
        pulls[index === -1 ? (delta > 0 ? 0 : pulls.length - 1) : (index + delta + pulls.length) % pulls.length];
      if (!next) return;
      setSelectedPull(pullKey(next));
    },
    [pulls, selectedPull],
  );

  const startAdding = useCallback((target: AddTarget) => {
    setAdding(target);
    setSelectedNode(null);
    setRightSheet("node");
  }, []);

  const toggleYaml = useCallback(() => {
    setRightSheet((current) => {
      if (current === "yaml") return null;
      setSelectedNode(null);
      setAdding(null);
      return "yaml";
    });
  }, []);

  const toggleConfig = useCallback(() => {
    setRightSheet((current) => {
      if (current === "config") return null;
      setSelectedNode(null);
      setAdding(null);
      return "config";
    });
  }, []);

  const togglePrelude = useCallback(() => {
    setPreludeExpanded((expanded) => {
      const next = !expanded;
      setSelectedNode((current) => {
        if (!next && current !== null && BUILTIN_IDS.has(current)) return PRELUDE_NODE;
        return current;
      });
      return next;
    });
  }, []);

  // Changing repository (after initial load) leaves nothing of the old one selected.
  const previousRepo = useRef<string | null>(null);
  useEffect(() => {
    if (previousRepo.current !== null && previousRepo.current !== repo) {
      setSelectedNode(null);
      setAdding(null);
      setRightSheet(null);
      setPrFilter("all");
    }
    if (repo !== null) previousRepo.current = repo;
  }, [repo]);

  // Escape dismisses open floating sheets, right sheet first.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (rightSheet !== null) {
        closeRightSheet();
      } else if (prSheetOpen) {
        setPrSheetOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rightSheet, prSheetOpen, closeRightSheet]);

  if (editor.phase === "loading") {
    return (
      <div className="wl-centered">
        <Spinner />
        <span className="wl-muted">{copy.loading}</span>
      </div>
    );
  }
  if (editor.phase === "signed-out") {
    return (
      <div className="wl-centered">
        <EmptyState
          title={copy.signIn.title}
          actions={
            <a className={buttonClass("primary")} href="/auth/login">
              {copy.signIn.action}
            </a>
          }
        >
          {copy.signIn.body}
        </EmptyState>
      </div>
    );
  }
  if (editor.phase === "failed" || !me) {
    return (
      <div className="wl-centered">
        <EmptyState title={copy.failed.title} actions={<Button onClick={editor.retry}>{copy.failed.retry}</Button>}>
          {editor.failure || copy.errors.generic}
        </EmptyState>
      </div>
    );
  }

  const summary = editor.repos.find((candidate) => `${candidate.owner}/${candidate.name}` === repo);
  const isFixtures = repo === "windlass/fixtures";
  const valid = simulation?.policy.ok ?? false;
  // In dev mode a personal token can read GitHub; the server says so if it can't.
  const canImport = !isShared && !isFixtures && (me.mode === "dev" || (summary?.connected ?? false));

  const importPulls = async () => {
    if (!repo || isShared) return;
    setBusy("import");
    try {
      const { imported } = await api.importPulls(repo, IMPORT_LIMIT);
      await editor.refresh();
      toast.show({ message: copy.pulls.imported(imported) });
    } catch (error) {
      toast.show({ message: (error instanceof Error && error.message) || copy.errors.generic, tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  const savePolicy = async () => {
    if (!repo) return;
    setBusy("save");
    try {
      await editor.save();
      toast.show({ message: copy.toolbar.savedToast });
    } catch (error) {
      toast.show({ message: (error instanceof Error && error.message) || copy.errors.generic, tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  const resetOverrides = async () => {
    if (!repo || isShared) return;
    setBusy("save");
    try {
      await editor.resetOverrides();
      toast.show({ message: copy.toolbar.resetOverridesDone });
    } catch (error) {
      toast.show({ message: (error instanceof Error && error.message) || copy.errors.generic, tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  const saveGlobalSettings = async (settings: { webhookUrl?: string | null; discordWebhookUrl?: string | null }) => {
    try {
      await api.saveGlobalSettings(settings);
      await editor.refresh();
      toast.show({ message: copy.config.webhookSaved });
    } catch (error) {
      toast.show({ message: (error instanceof Error && error.message) || copy.errors.generic, tone: "error" });
    }
  };

  const saveRepoSettings = async (settings: {
    autoMerge?: boolean;
    mergeMethod?: "squash" | "merge" | "rebase";
    webhookUrl?: string | null;
  }) => {
    if (!repo || isShared) return;
    try {
      await api.saveRepoSettings(repo, settings);
      await editor.refresh();
      toast.show({ message: copy.config.settingsSaved });
    } catch (error) {
      toast.show({ message: (error instanceof Error && error.message) || copy.errors.generic, tone: "error" });
    }
  };

  const runEvaluators = async () => {
    setBusy("evaluate");
    try {
      toast.show({ message: copy.inspector.evaluator.runs.asked(await editor.evaluate()) });
    } catch (error) {
      toast.show({ message: (error instanceof Error && error.message) || copy.errors.generic, tone: "error" });
    } finally {
      setBusy(null);
    }
  };

  const copyYaml = async () => {
    await navigator.clipboard.writeText(editor.source);
    toast.show({ message: copy.toolbar.copied });
  };

  const showRightSheet =
    rightSheet === "yaml" ||
    rightSheet === "config" ||
    (rightSheet === "pull" && pull !== null) ||
    (rightSheet === "node" &&
      graph !== null &&
      replay !== null &&
      (adding !== null || preludeSelected || node !== null));

  const rightSheetTitle =
    rightSheet === "yaml"
      ? copy.panel.tabs.yaml
      : rightSheet === "config"
        ? isShared
          ? copy.panel.tabs.config
          : copy.panel.tabs.repoConfig
        : rightSheet === "pull"
          ? copy.panel.tabs.pull
          : copy.panel.tabs.node;

  const scopeOptions = [
    { value: SHARED_TARGET, label: copy.repo.shared },
    ...editor.repos.map((r) => ({ value: `${r.owner}/${r.name}`, label: `${r.owner}/${r.name}` })),
  ];

  const statusBadge = !valid
    ? { tone: "danger" as const, label: copy.toolbar.invalid }
    : editor.dirty
      ? { tone: "accent" as const, label: copy.toolbar.draft }
      : inheriting
        ? {
            tone: editor.hasSavedOverride ? ("accent" as const) : ("neutral" as const),
            label: editor.hasSavedOverride ? copy.toolbar.overridden : copy.toolbar.inheriting,
          }
        : { tone: "neutral" as const, label: copy.toolbar.saved };

  return (
    <AppShell
      className="wl-app"
      brand={<Wordmark>{copy.brand}</Wordmark>}
      nav={
        repo ? (
          <Select
            aria-label={copy.repo.label}
            className="wl-repo-select"
            value={repo}
            options={scopeOptions}
            onValueChange={(next) => {
              setSelectedPull(null);
              editor.selectRepo(next);
            }}
          />
        ) : undefined
      }
      actions={
        <>
          {editor.simulating ? <Spinner /> : null}
          {simulation ? <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge> : null}
          {editor.canUndo ? (
            <Button variant="ghost" onClick={editor.undo}>
              {copy.toolbar.undo}
            </Button>
          ) : null}
          {editor.dirty ? (
            <Button variant="ghost" onClick={editor.discard}>
              {copy.toolbar.reset}
            </Button>
          ) : null}
          {simulation ? (
            <Button
              variant="ghost"
              className={cx("wl-yaml-toggle", rightSheet === "config" && "wl-yaml-toggle-active")}
              aria-pressed={rightSheet === "config"}
              onClick={toggleConfig}
            >
              <IconAdjustments size={15} aria-hidden="true" />
              {copy.toolbar.config}
            </Button>
          ) : null}
          {simulation ? (
            <Button
              variant="ghost"
              className={cx("wl-yaml-toggle", rightSheet === "yaml" && "wl-yaml-toggle-active")}
              aria-pressed={rightSheet === "yaml"}
              onClick={toggleYaml}
            >
              <IconCode size={15} aria-hidden="true" />
              {copy.toolbar.yaml}
            </Button>
          ) : null}
          <Button onClick={() => void copyYaml()}>{copy.toolbar.copy}</Button>
          <Button
            variant="primary"
            disabled={!editor.dirty || !valid || busy === "save"}
            onClick={() => void savePolicy()}
          >
            {busy === "save" ? copy.toolbar.saving : copy.toolbar.save}
          </Button>
          <ProfileMenu name={me.login} header={me.mode === "dev" ? copy.menu.dev : copy.menu.signedInAs(me.login)}>
            <ThemeMenuItem />
            {me.mode === "app" ? (
              <MenuItem onClick={() => void api.signOut().then(() => window.location.reload())}>
                <IconLogout size={16} aria-hidden="true" />
                {copy.menu.signOut}
              </MenuItem>
            ) : null}
          </ProfileMenu>
        </>
      }
    >
      {!repo ? (
        <div className="wl-centered">
          <EmptyState title={copy.repo.none.title}>
            {me.mode === "dev" ? copy.repo.none.dev : copy.repo.none.app}
          </EmptyState>
        </div>
      ) : (
        <div className={cx("wl-workspace", prSheetOpen && "wl-pr-open")}>
          <section className="wl-canvas" aria-label={copy.panel.tabs.node}>
            {graph && replay ? (
              <Canvas
                graph={graph}
                replay={replay}
                trace={trace}
                selected={adding ? null : selectedNode}
                preludeExpanded={preludeExpanded}
                allowAdd={!inheriting}
                onTogglePrelude={togglePrelude}
                onSelect={selectNode}
                onAdd={startAdding}
              />
            ) : simulation ? (
              <div className="wl-centered">
                <EmptyState
                  title={copy.canvas.undrawable.title}
                  actions={
                    <Button variant="primary" onClick={toggleYaml}>
                      {copy.toolbar.yaml}
                    </Button>
                  }
                >
                  {copy.canvas.undrawable.body}
                </EmptyState>
              </div>
            ) : (
              <div className="wl-centered">
                <Spinner />
              </div>
            )}
          </section>

          {simulation ? (
            <div className="wl-hud wl-hud-left">
              <button
                type="button"
                className={cx("wl-hud-btn", prSheetOpen && "wl-hud-btn-active")}
                aria-expanded={prSheetOpen}
                aria-label={copy.hud.pullsToggle}
                onClick={() => setPrSheetOpen((open) => !open)}
              >
                <span>{copy.hud.pullsLabel(pulls.length)}</span>
                {prSheetOpen ? (
                  <IconChevronUp size={14} aria-hidden="true" />
                ) : (
                  <IconChevronDown size={14} aria-hidden="true" />
                )}
              </button>

              {pulls.length > 0 ? (
                <div className="wl-hud-counts">
                  {(["merge", "review", "escalate", "block", "pending"] as const).map((outcome) =>
                    counts[outcome] === 0 && (outcome === "pending" || outcome === "review") ? null : (
                      <span key={outcome} className={`wl-hud-count wl-tone-${outcome}`}>
                        <strong>{counts[outcome]}</strong> {copy.hud.outcomeShort[outcome]}
                      </span>
                    ),
                  )}
                </div>
              ) : null}

              {changedCount > 0 ? (
                <button
                  type="button"
                  className="wl-hud-delta"
                  title={copy.hud.changedHint}
                  onClick={() => {
                    setPrFilter("changed");
                    setPrSheetOpen(true);
                  }}
                >
                  {copy.hud.changed(changedCount)}
                </button>
              ) : null}
            </div>
          ) : null}

          {simulation && pulls.length > 0 ? (
            <div className="wl-hud wl-hud-right">
              <span className="wl-hud-eyebrow">{copy.hud.trace}</span>
              <button
                type="button"
                className="wl-hud-icon"
                aria-label={copy.hud.prevPull}
                title={copy.hud.prevPull}
                onClick={() => stepPull(-1)}
              >
                <IconChevronLeft size={15} aria-hidden="true" />
              </button>
              {pull ? (
                <>
                  <button
                    type="button"
                    className={cx("wl-hud-trace-pill", rightSheet === "pull" && "wl-hud-btn-active")}
                    title={copy.hud.openPullDetail}
                    onClick={() => {
                      setSelectedNode(null);
                      setAdding(null);
                      setRightSheet("pull");
                    }}
                  >
                    <span className="wl-code">{pullLabel(pull)}</span>
                    <span className={`wl-outcome wl-tone-${pull.draft.outcome}`}>
                      <span className="wl-dot" />
                      {copy.hud.outcomeShort[pull.draft.outcome]}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="wl-hud-icon"
                    aria-label={copy.hud.clearTrace}
                    title={copy.hud.clearTrace}
                    onClick={() => selectPull(null)}
                  >
                    <IconX size={14} aria-hidden="true" />
                  </button>
                </>
              ) : (
                <button type="button" className="wl-hud-step-prompt" onClick={() => stepPull(1)}>
                  {copy.hud.stepPrompt}
                </button>
              )}
              <button
                type="button"
                className="wl-hud-icon"
                aria-label={copy.hud.nextPull}
                title={copy.hud.nextPull}
                onClick={() => stepPull(1)}
              >
                <IconChevronRight size={15} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {simulation && prSheetOpen ? (
            <aside className="wl-sheet wl-sheet-left" aria-label={copy.pulls.title}>
              <div className="wl-sheet-head">
                <span className="ui-eyebrow">{copy.pulls.title}</span>
                <button
                  type="button"
                  className="wl-sheet-close"
                  aria-label={copy.hud.closeSheet}
                  onClick={() => setPrSheetOpen(false)}
                >
                  <IconX size={16} aria-hidden="true" />
                </button>
              </div>
              <div className="wl-sheet-body wl-sheet-body-flush">
                <PullList
                  pulls={pulls}
                  selected={selectedPull}
                  filter={prFilter}
                  onFilterChange={setPrFilter}
                  onSelect={selectPull}
                  canImport={canImport}
                  importing={busy === "import"}
                  onImport={() => void importPulls()}
                />
              </div>
            </aside>
          ) : null}

          {showRightSheet ? (
            <aside
              className={cx("wl-sheet wl-sheet-right", rightSheet === "yaml" && "wl-sheet-wide")}
              aria-label={rightSheetTitle}
            >
              <div className="wl-sheet-head">
                <span className="ui-eyebrow">{rightSheetTitle}</span>
                <button
                  type="button"
                  className="wl-sheet-close"
                  aria-label={copy.hud.closeSheet}
                  onClick={closeRightSheet}
                >
                  <IconX size={16} aria-hidden="true" />
                </button>
              </div>
              <div className="wl-sheet-body">
                {rightSheet === "yaml" ? (
                  <YamlPane source={editor.source} errors={simulation?.policy.errors ?? []} onChange={editor.write} />
                ) : rightSheet === "config" ? (
                  <ConfigPane
                    isShared={isShared}
                    inheriting={inheriting}
                    source={editor.source}
                    sharedSource={simulation?.sharedSource ?? null}
                    repoInstructionsFile={simulation?.repoInstructionsFile ?? null}
                    hasSavedOverride={editor.hasSavedOverride}
                    runner={simulation?.evaluators ?? NO_RUNNER}
                    repoSettings={simulation?.repoSettings ?? null}
                    globalWebhookUrl={simulation?.globalWebhookUrl ?? null}
                    hasWebhookSecret={simulation?.hasWebhookSecret ?? false}
                    hasDiscordWebhook={simulation?.hasDiscordWebhook ?? false}
                    busy={busy === "save"}
                    apply={apply}
                    onSaveGlobalSettings={saveGlobalSettings}
                    onSaveRepoSettings={saveRepoSettings}
                    onOpenShared={() => {
                      setSelectedPull(null);
                      editor.selectRepo(SHARED_TARGET);
                    }}
                    onResetOverrides={() => void resetOverrides()}
                  />
                ) : rightSheet === "pull" ? (
                  <PullDetail
                    pull={pull}
                    trace={trace}
                    graph={graph}
                    githubRepo={isShared || isFixtures ? null : repo}
                    onSelectNode={selectNode}
                  />
                ) : graph && replay ? (
                  <Inspector
                    graph={graph}
                    node={node}
                    preludeSelected={preludeSelected}
                    preludeExpanded={preludeExpanded}
                    adding={adding}
                    source={editor.source}
                    gates={me.gates}
                    evaluators={me.evaluators}
                    runner={simulation?.evaluators ?? NO_RUNNER}
                    replay={replay}
                    pulls={pulls}
                    selectedPull={selectedPull}
                    inheriting={inheriting}
                    valid={valid}
                    running={busy === "evaluate"}
                    apply={apply}
                    onSelectNode={selectNode}
                    onSelectPull={selectPull}
                    onTogglePrelude={togglePrelude}
                    onCancelAdd={closeRightSheet}
                    onOpenShared={() => {
                      setSelectedPull(null);
                      editor.selectRepo(SHARED_TARGET);
                    }}
                    onOpenConfig={() => {
                      setSelectedNode(null);
                      setAdding(null);
                      setRightSheet("config");
                    }}
                    onOpenYaml={() => {
                      setSelectedNode(null);
                      setAdding(null);
                      setRightSheet("yaml");
                    }}
                    onRunEvaluators={() => void runEvaluators()}
                  />
                ) : null}
              </div>
            </aside>
          ) : null}
        </div>
      )}
    </AppShell>
  );
}
