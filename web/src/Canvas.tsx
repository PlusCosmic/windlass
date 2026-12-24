import { IconAlertTriangle, IconChevronDown, IconChevronUp, IconPlus } from "@tabler/icons-react";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { cx, useAppearance } from "@pluscosmic/ui";
import { memo, useEffect, useMemo } from "react";
import { ROUTER_NODE, START_NODE, type FlowGraph, type FlowNode, type Trace, type TraceStatus } from "../../src/graph";
import { copy } from "./copy/app";
import { formatConfidence } from "./evaluators";
import { layoutGraph, PRELUDE_NODE } from "./layout";
import type { NodeTally, Replay } from "./trace";

/** What the "+" on an edge adds to: a category's gates and evaluators, or the always-gates (null). */
export type AddTarget = { category: string | null };

const BUILTIN_CHECKS = ["policy", "protected_paths", "intent"] as const;
const PRELUDE_IDS = new Set<string>([START_NODE, ...BUILTIN_CHECKS]);
const ALWAYS_GROUP_ID = "__always_group__";

interface CanvasProps {
  graph: FlowGraph;
  replay: Replay;
  /** The selected pull request's path; null when none is selected. */
  trace: Trace | null;
  selected: string | null;
  preludeExpanded: boolean;
  /** True when the policy can be edited structurally from the canvas (shared or standalone). */
  allowAdd: boolean;
  onTogglePrelude: () => void;
  onSelect: (id: string | null) => void;
  onAdd: (target: AddTarget) => void;
}

type PolicyNodeData = {
  node: FlowNode;
  width: number;
  height: number;
  targetPosition: Position | null;
  sourcePosition: Position | null;
  status: TraceStatus | null;
  /** A pull request is selected and never reached this node. */
  dimmed: boolean;
  tally: NodeTally | null;
  selected: boolean;
  /** Shown beneath the last expanded built-in node so the prelude can fold back up inline. */
  onCollapsePrelude?: () => void;
};

type PreludeNodeData = {
  width: number;
  height: number;
  offCount: number;
  status: TraceStatus | null;
  failedCheck: (typeof BUILTIN_CHECKS)[number] | null;
  dimmed: boolean;
  selected: boolean;
  onExpand: () => void;
};

type GroupNodeData = {
  width: number;
  height: number;
};

type EdgeData = {
  label: string | null;
  count: number | null;
  active: boolean;
  dimmed: boolean;
  add: AddTarget | null;
  onAdd: (target: AddTarget) => void;
};

type PolicyCanvasNode = Node<PolicyNodeData, "policy">;
type PreludeCanvasNode = Node<PreludeNodeData, "prelude">;
type GroupCanvasNode = Node<GroupNodeData, "alwaysGroup">;
type CanvasNode = PolicyCanvasNode | PreludeCanvasNode | GroupCanvasNode;
type CanvasEdge = Edge<EdgeData, "flow">;

function summarize(args: unknown): string {
  if (args === undefined || args === null) return copy.canvas.noArgs;
  if (Array.isArray(args)) return args.join(", ");
  if (typeof args === "object") {
    const parts = Object.entries(args).map(
      ([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`,
    );
    return parts.length > 0 ? parts.join(" · ") : copy.canvas.noArgs;
  }
  return String(args);
}

const PolicyNode = memo(function PolicyNode({ data }: NodeProps<PolicyCanvasNode>) {
  const { node, width, height, targetPosition, sourcePosition, status, dimmed, tally, selected, onCollapsePrelude } =
    data;
  const off = tally?.off.length ?? 0;
  const notRun = tally?.notRun ?? 0;

  let eyebrow: string | null = null;
  let title: string;
  let detail: string | null = null;
  let tag: { text: string; tone: string } | null = null;
  let tone: string | null = null;

  switch (node.kind) {
    case "start":
      title = copy.canvas.start;
      detail = copy.canvas.startHint;
      break;
    case "builtin":
      title = copy.canvas.builtin[node.check].title;
      detail = copy.canvas.builtin[node.check].hint;
      tag = { text: copy.canvas.builtinFail, tone: "escalate" };
      break;
    case "gate":
      eyebrow = copy.canvas.gate;
      title = node.gate;
      detail = summarize(node.args);
      tag = { text: copy.canvas.onFail(node.onFail), tone: node.onFail };
      break;
    case "router":
      title = copy.canvas.router.title;
      detail = copy.canvas.router.hint;
      break;
    case "evaluator":
      eyebrow = copy.canvas.evaluator;
      title = node.evaluator;
      detail = copy.canvas.evaluatorDetail(formatConfidence(node.minConfidence));
      tag = { text: copy.canvas.onFail(node.onFail), tone: node.onFail };
      break;
    case "outcome":
      title = copy.outcome[node.outcome];
      detail = node.fallback ? copy.canvas.fallbackTitle : copy.canvas.laneEnd(node.lane ?? "");
      tone = node.outcome;
      break;
  }

  return (
    <div
      className={cx(
        "wl-node",
        `wl-node-${node.kind}`,
        tone && `wl-tone-${tone}`,
        status && `wl-status-${status}`,
        // A failed node takes the colour of what its failure contributes.
        status === "fail" && node.kind === "gate" && `wl-fail-${node.onFail}`,
        dimmed && "wl-dimmed",
        selected && "wl-selected",
        node.errors.length > 0 && "wl-invalid",
      )}
      style={{ width, height }}
    >
      {targetPosition ? <Handle type="target" position={targetPosition} isConnectable={false} /> : null}
      <div className="wl-node-head">
        {eyebrow ? <span className="wl-node-eyebrow">{eyebrow}</span> : null}
        {node.provenance ? (
          <span className={`wl-provenance wl-provenance-${node.provenance}`}>
            {copy.canvas.provenance[node.provenance]}
          </span>
        ) : null}
        {status ? <span className="wl-node-status">{copy.canvas.status[status]}</span> : null}
        {!status && off > 0 ? (
          <span className="wl-node-count" title={copy.canvas.failing(off)}>
            {copy.canvas.count(off)}
          </span>
        ) : !status && notRun > 0 ? (
          <span className="wl-node-count wl-node-count-idle" title={copy.canvas.notRunHint(notRun)}>
            {copy.canvas.notRun(notRun)}
          </span>
        ) : null}
      </div>
      <div className="wl-node-title">{title}</div>
      {detail ? <div className="wl-node-detail">{detail}</div> : null}
      {node.errors.length > 0 ? (
        <div className="wl-node-tag wl-tag-invalid">
          <IconAlertTriangle size={12} aria-hidden="true" />
          {copy.canvas.problems(node.errors.length)}
        </div>
      ) : tag ? (
        <div className={cx("wl-node-tag", `wl-tag-${tag.tone}`)}>{tag.text}</div>
      ) : null}
      {sourcePosition ? <Handle type="source" position={sourcePosition} isConnectable={false} /> : null}
      {onCollapsePrelude ? (
        <button
          type="button"
          className="wl-prelude-toggle nodrag nopan"
          onClick={(event) => {
            event.stopPropagation();
            onCollapsePrelude();
          }}
        >
          {copy.canvas.prelude.collapse}
          <IconChevronUp size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
});

const PreludeNode = memo(function PreludeNode({ data }: NodeProps<PreludeCanvasNode>) {
  const { width, height, offCount, status, failedCheck, dimmed, selected, onExpand } = data;
  const detail = failedCheck
    ? copy.canvas.prelude.stoppedAt(copy.canvas.builtin[failedCheck].title)
    : copy.canvas.prelude.hint;

  return (
    <div
      className={cx(
        "wl-node",
        "wl-node-prelude",
        status && `wl-status-${status}`,
        dimmed && "wl-dimmed",
        selected && "wl-selected",
      )}
      style={{ width, height }}
    >
      <div className="wl-node-head">
        <span className="wl-node-eyebrow">{copy.canvas.prelude.eyebrow}</span>
        {status ? <span className="wl-node-status">{copy.canvas.status[status]}</span> : null}
        {!status && offCount > 0 ? (
          <span className="wl-node-count" title={copy.canvas.failing(offCount)}>
            {copy.canvas.count(offCount)}
          </span>
        ) : null}
      </div>
      <div className="wl-node-title">{copy.canvas.prelude.title}</div>
      <div className="wl-node-detail">{detail}</div>
      <div className="wl-node-tag wl-tag-escalate">{copy.canvas.builtinFail}</div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
      <button
        type="button"
        className="wl-prelude-toggle nodrag nopan"
        onClick={(event) => {
          event.stopPropagation();
          onExpand();
        }}
      >
        {copy.canvas.prelude.expand}
        <IconChevronDown size={12} aria-hidden="true" />
      </button>
    </div>
  );
});

const GroupNode = memo(function GroupNode({ data }: NodeProps<GroupCanvasNode>) {
  return <div className="wl-always-group" style={{ width: data.width, height: data.height }} aria-hidden="true" />;
});

/** How far right of a source node its stepped edge turns towards the target row. */
const COMB = 22;

/**
 * Straight down a vertical stack or straight along a row. When moving to another
 * row: out horizontally, bend vertically to the target row, then along it.
 */
function elbow(sx: number, sy: number, tx: number, ty: number): string {
  if (Math.abs(sx - tx) < 4) return `M ${sx} ${sy} V ${ty}`;
  if (Math.abs(sy - ty) < 4) return `M ${sx} ${sy} H ${tx}`;
  const bend = sx + COMB;
  const radius = Math.min(10, Math.abs(ty - sy) / 2);
  const down = ty > sy ? 1 : -1;
  return [
    `M ${sx} ${sy}`,
    `H ${bend - radius}`,
    `Q ${bend} ${sy} ${bend} ${sy + down * radius}`,
    `V ${ty - down * radius}`,
    `Q ${bend} ${ty} ${bend + radius} ${ty}`,
    `H ${tx}`,
  ].join(" ");
}

const FlowEdgeView = memo(function FlowEdgeView({
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  source,
}: EdgeProps<CanvasEdge>) {
  if (!data) return null;
  const fromRouter = source === ROUTER_NODE;
  const vertical = Math.abs(sourceX - targetX) < 1;
  const labelX = sourceX + COMB + 10;
  const add = vertical ? { x: targetX, y: targetY - 20 } : { x: targetX - 22, y: targetY };

  return (
    <>
      <BaseEdge
        path={elbow(sourceX, sourceY, targetX, targetY)}
        className={cx("wl-edge", data.active && "wl-edge-active", data.dimmed && "wl-edge-dimmed")}
      />
      <EdgeLabelRenderer>
        {fromRouter ? (
          <div
            className={cx("wl-edge-label", data.active && "wl-edge-label-active", data.dimmed && "wl-dimmed")}
            style={{ transform: `translate(0, -50%) translate(${labelX}px, ${targetY}px)` }}
          >
            <span className="wl-edge-name">{data.label ?? copy.canvas.fallback}</span>
            {data.count !== null && data.count > 0 ? <span className="wl-edge-count">{data.count}</span> : null}
          </div>
        ) : null}
        {data.add ? (
          <button
            type="button"
            className="wl-add nodrag nopan"
            style={{ transform: `translate(-50%, -50%) translate(${add.x}px, ${add.y}px)` }}
            aria-label={data.add.category === null ? copy.canvas.addAlways : copy.canvas.addTo(data.add.category)}
            title={data.add.category === null ? copy.canvas.addGate : copy.canvas.addNode}
            onClick={() => data.add && data.onAdd(data.add)}
          >
            <IconPlus size={13} aria-hidden="true" />
          </button>
        ) : null}
      </EdgeLabelRenderer>
    </>
  );
});

const nodeTypes = { policy: PolicyNode, prelude: PreludeNode, alwaysGroup: GroupNode };
/** Fit the whole policy cleanly without blowing small policies up past 1x. */
const FIT = { padding: 0.06, maxZoom: 1 };
const edgeTypes = { flow: FlowEdgeView };

/** Combines the 3 built-in checks into one status + off-path count for the collapsed prelude node. */
function summarizePrelude(
  replay: Replay,
  trace: Trace | null,
): {
  offCount: number;
  status: TraceStatus | null;
  failedCheck: (typeof BUILTIN_CHECKS)[number] | null;
} {
  const off = new Set<string>();
  for (const id of BUILTIN_CHECKS) {
    for (const pr of replay.nodes[id]?.off ?? []) off.add(pr);
  }
  if (!trace) return { offCount: off.size, status: null, failedCheck: null };

  for (const id of BUILTIN_CHECKS) {
    const s = trace.nodes[id];
    if (s === "fail" || s === "error") return { offCount: off.size, status: s, failedCheck: id };
  }
  const anyReached = BUILTIN_CHECKS.some((id) => id in trace.nodes) || START_NODE in trace.nodes;
  return { offCount: off.size, status: anyReached ? "pass" : null, failedCheck: null };
}

function handlePositions(
  node: FlowNode,
  alwaysCount: number,
): { targetPosition: Position | null; sourcePosition: Position | null } {
  if (node.kind === "start") return { targetPosition: null, sourcePosition: Position.Bottom };
  if (node.kind === "builtin") {
    return {
      targetPosition: Position.Top,
      sourcePosition: node.check === "intent" ? Position.Right : Position.Bottom,
    };
  }
  if (node.kind === "gate" && node.lane === null) {
    const isFirst = node.ref.index === 0;
    const isLast = node.ref.index === alwaysCount - 1;
    return {
      targetPosition: isFirst ? Position.Left : Position.Top,
      sourcePosition: isLast ? Position.Right : Position.Bottom,
    };
  }
  if (node.kind === "outcome") return { targetPosition: Position.Left, sourcePosition: null };
  return { targetPosition: Position.Left, sourcePosition: Position.Right };
}

function Flow({
  graph,
  replay,
  trace,
  selected,
  preludeExpanded,
  allowAdd,
  onTogglePrelude,
  onSelect,
  onAdd,
}: CanvasProps) {
  const { theme } = useAppearance();
  const { fitView, getViewport, setViewport } = useReactFlow();
  const layout = useMemo(() => layoutGraph(graph, { preludeExpanded }), [graph, preludeExpanded]);

  const nodes = useMemo<CanvasNode[]>(() => {
    const result: CanvasNode[] = [];
    const alwaysCount = graph.nodes.filter((n) => n.kind === "gate" && n.lane === null).length;

    if (layout.alwaysGroup) {
      result.push({
        id: ALWAYS_GROUP_ID,
        type: "alwaysGroup",
        position: { x: layout.alwaysGroup.x, y: layout.alwaysGroup.y },
        data: { width: layout.alwaysGroup.width, height: layout.alwaysGroup.height },
        draggable: false,
        connectable: false,
        selectable: false,
        focusable: false,
        zIndex: -1,
      });
    }

    if (!preludeExpanded) {
      const box = layout.boxes[PRELUDE_NODE];
      if (box) {
        const summary = summarizePrelude(replay, trace);
        result.push({
          id: PRELUDE_NODE,
          type: "prelude",
          position: { x: box.x, y: box.y },
          data: {
            width: box.width,
            height: box.height,
            offCount: summary.offCount,
            status: summary.status,
            failedCheck: summary.failedCheck,
            dimmed: trace !== null && summary.status === null,
            selected: selected === PRELUDE_NODE,
            onExpand: onTogglePrelude,
          },
          draggable: false,
          connectable: false,
          selectable: false,
        });
      }
    }

    for (const node of graph.nodes) {
      if (!preludeExpanded && PRELUDE_IDS.has(node.id)) continue;
      const box = layout.boxes[node.id];
      if (!box) continue;
      const { targetPosition, sourcePosition } = handlePositions(node, alwaysCount);
      result.push({
        id: node.id,
        type: "policy",
        position: { x: box.x, y: box.y },
        data: {
          node,
          width: box.width,
          height: box.height,
          targetPosition,
          sourcePosition,
          status: trace?.nodes[node.id] ?? null,
          dimmed: trace !== null && !(node.id in trace.nodes),
          tally: replay.nodes[node.id] ?? null,
          selected: selected === node.id,
          onCollapsePrelude:
            preludeExpanded && node.kind === "builtin" && node.check === "intent" ? onTogglePrelude : undefined,
        },
        draggable: false,
        connectable: false,
        // Selection is ours: one node at a time, kept in the editor's state.
        selectable: false,
      });
    }

    return result;
  }, [graph, layout, trace, replay, selected, preludeExpanded, onTogglePrelude]);

  const edges = useMemo<CanvasEdge[]>(() => {
    const result: CanvasEdge[] = [];
    for (const edge of graph.edges) {
      if (!preludeExpanded && PRELUDE_IDS.has(edge.source) && PRELUDE_IDS.has(edge.target)) continue;
      const source = !preludeExpanded && edge.source === "intent" ? PRELUDE_NODE : edge.source;
      const add = allowAdd && edge.id in layout.addOn ? { category: layout.addOn[edge.id] ?? null } : null;
      const active = trace?.edges.includes(edge.id) ?? false;
      result.push({
        id: edge.id,
        source,
        target: edge.target,
        type: "flow",
        focusable: false,
        selectable: false,
        zIndex: active ? 1 : 0,
        data: {
          label: edge.label ?? null,
          count: trace === null && edge.source === ROUTER_NODE ? (replay.edges[edge.id] ?? 0) : null,
          active,
          dimmed: trace !== null && !active,
          add,
          onAdd,
        },
      });
    }
    return result;
  }, [graph, layout, trace, replay, preludeExpanded, allowAdd, onAdd]);

  // Refit when the policy's shape or prelude expansion changes, not when a selection does.
  const shape = `${graph.nodes.length}:${graph.lanes.join(",")}:${preludeExpanded}`;
  useEffect(() => {
    const frame = requestAnimationFrame(() => void fitView({ ...FIT, duration: 220 }));
    return () => cancelAnimationFrame(frame);
  }, [shape, fitView]);

  // If selecting a node would leave it behind the floating right sheet, pan just enough to keep it in view.
  useEffect(() => {
    if (!selected) return;
    const box = layout.boxes[selected];
    if (!box) return;
    const { x, y, zoom } = getViewport();
    const rightEdge = (box.x + box.width) * zoom + x;
    const safeRight = window.innerWidth - 396;
    if (safeRight > 260 && rightEdge > safeRight) {
      void setViewport({ x: x - (rightEdge - safeRight), y, zoom }, { duration: 200 });
    }
  }, [selected, layout, getViewport, setViewport]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      colorMode={theme}
      fitView
      fitViewOptions={FIT}
      minZoom={0.2}
      maxZoom={1.5}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
      onNodeClick={(_, node) => {
        if (node.type !== "alwaysGroup") onSelect(node.id);
      }}
      onPaneClick={() => onSelect(null)}
    >
      <Background gap={24} size={1} />
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
  );
}

export function Canvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <Flow {...props} />
    </ReactFlowProvider>
  );
}
