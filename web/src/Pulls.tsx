import { Button, Chip, ChipRow, cx, EmptyState } from "@pluscosmic/ui";
import { IconExternalLink } from "@tabler/icons-react";
import type { EvaluatorRecord } from "../../src/decision";
import type { FlowGraph, Trace } from "../../src/graph";
import type { SimulatedPull } from "./api";
import { copy } from "./copy/app";
import { formatConfidence } from "./evaluators";
import { pullKey, pullLabel } from "./trace";

type Outcome = SimulatedPull["draft"]["outcome"];
export type PullFilter = "all" | "changed";

function OutcomeMark({ outcome }: { outcome: Outcome }) {
  return (
    <span className={`wl-outcome wl-tone-${outcome}`}>
      <span className="wl-dot" />
      {copy.outcomeNoun[outcome]}
    </span>
  );
}

interface PullListProps {
  pulls: SimulatedPull[];
  selected: string | null;
  filter: PullFilter;
  onFilterChange: (next: PullFilter) => void;
  onSelect: (key: string | null) => void;
  /** Shown when there are no pull requests: whether importing can work, and how to start it. */
  canImport: boolean;
  importing: boolean;
  onImport: () => void;
}

export function PullList({
  pulls,
  selected,
  filter,
  onFilterChange,
  onSelect,
  canImport,
  importing,
  onImport,
}: PullListProps) {
  const changed = pulls.filter((pull) => pull.current.outcome !== pull.draft.outcome);
  const shown = filter === "changed" ? changed : pulls;

  if (pulls.length === 0) {
    return (
      <div className="wl-pulls wl-pulls-empty">
        <EmptyState
          title={copy.pulls.empty.title}
          actions={
            canImport ? (
              <Button variant="primary" disabled={importing} onClick={onImport}>
                {importing ? copy.pulls.empty.importing : copy.pulls.empty.action}
              </Button>
            ) : null
          }
        >
          {canImport ? copy.pulls.empty.body : copy.pulls.empty.unreachable}
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="wl-pulls">
      <div className="wl-pulls-filters">
        <ChipRow aria-label={copy.pulls.filter.label}>
          <Chip active={filter === "all"} onClick={() => onFilterChange("all")}>
            {copy.pulls.filter.all} · {pulls.length}
          </Chip>
          <Chip active={filter === "changed"} onClick={() => onFilterChange("changed")}>
            {copy.pulls.filter.changed} · {changed.length}
          </Chip>
        </ChipRow>
      </div>
      {shown.length === 0 ? <p className="wl-muted wl-pulls-none">{copy.pulls.noneChanged}</p> : null}
      <ul className="wl-pull-list">
        {shown.map((pull) => {
          const key = pullKey(pull);
          const moved = pull.current.outcome !== pull.draft.outcome;
          return (
            <li key={key}>
              <button
                type="button"
                className={cx("wl-pull", selected === key && "wl-selected")}
                aria-pressed={selected === key}
                onClick={() => onSelect(selected === key ? null : key)}
              >
                <span className="wl-pull-title">
                  <span className="wl-pull-number">{pullLabel(pull)}</span> {pull.title}
                </span>
                <span className="wl-pull-meta">
                  <span className="wl-code">{pull.draft.intent?.category ?? copy.pulls.noCategory}</span>
                  <OutcomeMark outcome={pull.draft.outcome} />
                  {moved ? (
                    <span className="wl-was">{copy.pulls.was(copy.outcomeNoun[pull.current.outcome])}</span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const MAX_EVIDENCE = 8;

/** One line of the node-by-node list: a built-in check, a gate or an evaluator. */
interface Step {
  node: string;
  status: EvaluatorRecord["status"] | "pending";
  reason: string;
  evidence: EvaluatorRecord["evidence"];
  /** Set on an evaluator's step: what the model answered, if it did. */
  evaluator: EvaluatorRecord | null;
}

/** How sure the model was against how sure it had to be, and which model it was. */
function Answer({ record }: { record: EvaluatorRecord }) {
  const needed = formatConfidence(record.minConfidence);
  return (
    <dl className="wl-facts wl-step-facts">
      <dt>{copy.detail.evaluator.confidence}</dt>
      <dd>
        {record.confidence === null
          ? copy.detail.evaluator.unanswered(needed)
          : copy.detail.evaluator.answered(formatConfidence(record.confidence), needed)}
      </dd>
      <dt>{copy.detail.evaluator.model}</dt>
      <dd className={record.model === null ? undefined : "wl-code"}>
        {record.model ?? copy.detail.evaluator.modelDefault}
      </dd>
    </dl>
  );
}

interface PullDetailProps {
  pull: SimulatedPull | null;
  trace: Trace | null;
  graph: FlowGraph | null;
  /** `owner/name` on GitHub, or null when the pull requests aren't from there (the bundled fixtures). */
  githubRepo: string | null;
  onSelectNode: (id: string) => void;
}

export function PullDetail({ pull, trace, graph, githubRepo, onSelectNode }: PullDetailProps) {
  if (!pull) {
    return (
      <div className="wl-inspector">
        <EmptyState title={copy.detail.empty.title}>{copy.detail.empty.body}</EmptyState>
      </div>
    );
  }
  const { draft, current } = pull;
  const known = new Set(graph?.nodes.map((node) => node.id));
  const steps: Step[] = [
    ...draft.builtins.map((b) => ({ node: b.node, status: b.status, reason: b.reason, evidence: [], evaluator: null })),
    ...draft.gates.map((g) => ({
      node: g.node,
      status: g.status,
      reason: g.reason,
      evidence: g.evidence,
      evaluator: null,
    })),
    ...draft.evaluators.map((e) => ({
      node: e.node,
      status: e.status,
      // A pass needs no explaining: the confidence beside it says how sure the model was.
      reason: e.status === "pass" ? "" : e.reason,
      evidence: e.evidence,
      evaluator: e,
    })),
  ];

  const linkRepo = pull.repo && pull.repo !== "windlass/fixtures" ? pull.repo : githubRepo;

  return (
    <div className="wl-inspector">
      <header>
        <p className="ui-eyebrow">
          {pullLabel(pull)} · {copy.pulls.state[pull.state]} · {copy.detail.by(pull.author)}
        </p>
        <h2 className="wl-heading">{pull.title}</h2>
        {linkRepo ? (
          <a
            className="wl-link"
            href={`https://github.com/${linkRepo}/pull/${pull.number}`}
            target="_blank"
            rel="noreferrer"
          >
            {copy.detail.openOnGitHub} <IconExternalLink size={13} aria-hidden="true" />
          </a>
        ) : null}
      </header>

      <dl className="wl-facts">
        <dt>{copy.detail.declared}</dt>
        <dd className="wl-code">{draft.intent?.category ?? copy.detail.noIntent}</dd>
        {draft.changes ? (
          <>
            <dt />
            <dd>{copy.detail.changes(draft.changes.files.length, draft.changes.additions, draft.changes.deletions)}</dd>
          </>
        ) : null}
        <dt>{copy.detail.underDraft}</dt>
        <dd>
          <OutcomeMark outcome={draft.outcome} />
        </dd>
        <dt>{copy.detail.underCurrent}</dt>
        <dd>
          <OutcomeMark outcome={current.outcome} />
        </dd>
      </dl>

      <section className="wl-section">
        <h3 className="ui-eyebrow">{copy.detail.reasons}</h3>
        {draft.reasons.length === 0 ? (
          <p className="wl-muted">{copy.detail.noReasons}</p>
        ) : (
          <ul className="wl-reasons">
            {draft.reasons.map((reason, i) => (
              <li key={i}>{reason}</li>
            ))}
          </ul>
        )}
      </section>

      {pull.reviews && pull.reviews.length > 0 ? (
        <section className="wl-section">
          <h3 className="ui-eyebrow">{copy.detail.reviews.title}</h3>
          <ol className="wl-review-rounds">
            {pull.reviews.map((review) => (
              <li
                key={review.id}
                className={cx("wl-review-round", review.verdict === "approve" ? "wl-tone-merge" : "wl-tone-review")}
              >
                <div className="wl-review-head">
                  <strong>{copy.detail.reviews.round(review.round)}</strong>
                  <span className="wl-code">{review.headSha.slice(0, 7)}</span>
                  <span className={cx("wl-verdict", review.verdict === "approve" ? "wl-tone-merge" : "wl-tone-review")}>
                    {copy.detail.reviews[review.verdict]}
                  </span>
                </div>
                <p className="wl-step-reason">{review.summary}</p>
                {review.comments.length > 0 ? (
                  <ul className="wl-evidence">
                    {review.comments.slice(0, MAX_EVIDENCE).map((item, i) => (
                      <li key={i}>
                        <span className="wl-code">
                          {item.line === undefined ? item.file : `${item.file}:${item.line}`}
                        </span>
                        <span className="wl-evidence-detail">{item.body}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {review.webhookStatus ? (
                  <p className="wl-muted wl-review-webhook">{copy.detail.reviews.webhook(review.webhookStatus)}</p>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      <section className="wl-section">
        <h3 className="ui-eyebrow">{copy.detail.nodes}</h3>
        <ol className="wl-steps">
          {steps.map((step) => (
            <li
              key={step.node}
              className={cx("wl-step", `wl-status-${step.status}`, step.evaluator && "wl-step-evaluator")}
            >
              <button
                type="button"
                className="wl-step-head"
                disabled={!known.has(step.node)}
                onClick={() => onSelectNode(step.node)}
              >
                <span className="wl-step-status">{copy.canvas.status[trace?.nodes[step.node] ?? step.status]}</span>
                <span className="wl-code">{step.node}</span>
              </button>
              {step.evaluator && step.evaluator.status !== "skipped" ? <Answer record={step.evaluator} /> : null}
              {step.reason ? <p className="wl-step-reason">{step.reason}</p> : null}
              {step.evidence.length > 0 ? (
                <ul className="wl-evidence">
                  {step.evidence.slice(0, MAX_EVIDENCE).map((item, i) => (
                    <li key={i}>
                      <span className="wl-code">
                        {item.line === undefined ? item.file : `${item.file}:${item.line}`}
                      </span>
                      <span className="wl-evidence-detail">{item.detail}</span>
                    </li>
                  ))}
                  {step.evidence.length > MAX_EVIDENCE ? (
                    <li className="wl-muted">{copy.detail.more(step.evidence.length - MAX_EVIDENCE)}</li>
                  ) : null}
                </ul>
              ) : null}
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
