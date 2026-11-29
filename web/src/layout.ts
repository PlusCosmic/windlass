import { ROUTER_NODE, type FlowGraph, type FlowNode } from "../../src/graph";

/** Synthetic canvas id for the collapsed built-in prelude (start + policy + protected_paths + intent). */
export const PRELUDE_NODE = "prelude";

export const NODE_WIDTH = 208;
export const NODE_HEIGHT = 76;
export const PRELUDE_HEIGHT = 82;
const START_HEIGHT = 50;
const STACK_GAP = 18;
/** Horizontal room between Prelude → Always gates → Router (leaves room for the "+" on the edge into the router). */
export const STAGE_GAP = 54;
/** Horizontal room right of the router for the comb of edges and the category pills on them. */
export const ROUTER_GAP = 168;
const COLUMN_GAP = 42;
const ROW_GAP = 18;
const ALWAYS_GROUP_PAD = 10;

const COLUMN = NODE_WIDTH + COLUMN_GAP;
const ROW = NODE_HEIGHT + ROW_GAP;

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutOptions {
  /** When false (default), the start node and 3 built-in checks fold into one `PRELUDE_NODE` box. */
  preludeExpanded?: boolean;
}

export interface Layout {
  boxes: Record<string, Box>;
  /** Which gate list a "+" on this edge adds to: a category name, or null for the always-gates. */
  addOn: Record<string, string | null>;
  /** Bounding box for the subtle group frame behind vertically-stacked always-gates, or null when there are none. */
  alwaysGroup: Box | null;
}

function heightOf(node: FlowNode): number {
  return node.kind === "start" ? START_HEIGHT : NODE_HEIGHT;
}

/** Places a vertical stack of nodes at `x`, centred on `y = 0`, returning the stack's top and bottom y. */
function stackColumn(
  nodes: readonly FlowNode[],
  x: number,
  boxes: Record<string, Box>,
): { top: number; bottom: number } {
  const heights = nodes.map(heightOf);
  const total = heights.reduce((sum, h) => sum + h, 0) + Math.max(0, nodes.length - 1) * STACK_GAP;
  let y = -total / 2;
  const top = y;
  nodes.forEach((node, index) => {
    const height = heights[index]!;
    boxes[node.id] = { x, y, width: NODE_WIDTH, height };
    y += height + STACK_GAP;
  });
  return { top, bottom: top + total };
}

/**
 * Places the flowchart left-to-right to fit landscape laptop viewports cleanly:
 *   1. Prelude (collapsed into one `PRELUDE_NODE`, or the 4 built-in nodes stacked vertically)
 *   2. Always-gates stacked vertically in one column (omitted when empty)
 *   3. Category router, vertically centred with every other column
 *   4. Category lanes fanning right in tidy rows, ending with all outcomes aligned in one column.
 */
export function layoutGraph(graph: FlowGraph, options: LayoutOptions = {}): Layout {
  const { preludeExpanded = false } = options;
  const boxes: Record<string, Box> = {};
  const addOn: Record<string, string | null> = {};

  // Column 1: Prelude (start + built-ins)
  if (preludeExpanded) {
    const prelude = graph.nodes.filter((node) => node.kind === "start" || node.kind === "builtin");
    stackColumn(prelude, 0, boxes);
  } else {
    boxes[PRELUDE_NODE] = { x: 0, y: -PRELUDE_HEIGHT / 2, width: NODE_WIDTH, height: PRELUDE_HEIGHT };
  }

  // Column 2: Always-gates (stacked vertically so adding more doesn't stretch horizontal width)
  const always = graph.nodes.filter((node) => node.kind === "gate" && node.lane === null);
  let alwaysGroup: Box | null = null;
  let routerX = NODE_WIDTH + STAGE_GAP;

  if (always.length > 0) {
    const alwaysX = NODE_WIDTH + STAGE_GAP;
    const { top, bottom } = stackColumn(always, alwaysX, boxes);
    alwaysGroup = {
      x: alwaysX - ALWAYS_GROUP_PAD,
      y: top - ALWAYS_GROUP_PAD,
      width: NODE_WIDTH + ALWAYS_GROUP_PAD * 2,
      height: bottom - top + ALWAYS_GROUP_PAD * 2,
    };
    routerX = alwaysX + NODE_WIDTH + STAGE_GAP;
  }

  // Column 3: Router
  boxes[ROUTER_NODE] = { x: routerX, y: -NODE_HEIGHT / 2, width: NODE_WIDTH, height: NODE_HEIGHT };

  // Columns 4+: Category lanes + fallback outcome, centred vertically on y = 0 (the router's centre)
  const rows = graph.lanes.length + 1;
  const rowY = (row: number) => (row - (rows - 1) / 2) * ROW - NODE_HEIGHT / 2;

  const lanesX = routerX + NODE_WIDTH + ROUTER_GAP;
  const inLane = (lane: string) => graph.nodes.filter((node) => node.lane === lane);
  const longest = Math.max(1, ...graph.lanes.map((lane) => inLane(lane).length));
  const endX = lanesX + (longest - 1) * COLUMN;

  graph.lanes.forEach((lane, row) => {
    inLane(lane).forEach((node, column) => {
      const x = node.kind === "outcome" ? endX : lanesX + column * COLUMN;
      boxes[node.id] = { x, y: rowY(row), width: NODE_WIDTH, height: NODE_HEIGHT };
    });
  });
  for (const node of graph.nodes) {
    if (node.kind === "outcome" && node.fallback) {
      boxes[node.id] = { x: endX, y: rowY(rows - 1), width: NODE_WIDTH, height: NODE_HEIGHT };
    }
  }

  // A gate is added at the end of its list, so the "+" goes on the edge into whatever follows the list:
  // the router for the always-gates, a lane's first evaluator or its outcome for a category's.
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const edge of graph.edges) {
    const target = byId.get(edge.target);
    const source = byId.get(edge.source);
    if (!target || !source) continue;
    if (target.id === ROUTER_NODE) addOn[edge.id] = null;
    else if (target.lane !== null && target.kind !== "gate" && (source.kind === "gate" || source.id === ROUTER_NODE)) {
      addOn[edge.id] = target.lane;
    }
  }

  return { boxes, addOn, alwaysGroup };
}
