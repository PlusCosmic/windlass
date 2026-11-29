import { describe, expect, it } from "vitest";
import { defaultGateRegistry } from "../../src/gates/registry.js";
import { FALLBACK_END, laneEnd, policyToGraph, ROUTER_NODE } from "../../src/graph.js";
import { parsePolicy } from "../../src/policy/parse.js";
import { layoutGraph, PRELUDE_NODE, type Box, type LayoutOptions } from "./layout.js";

const registry = defaultGateRegistry();

function layoutOf(source: string, options?: LayoutOptions) {
  const parsed = parsePolicy(source, registry);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  const { graph } = policyToGraph(parsed.policy, registry);
  return { graph, ...layoutGraph(graph, options) };
}

const POLICY = `
policy: v1
defaults:
  always: [no_new_skips, ci_green]
categories:
  docs_only:
    gates:
      - paths_only: ["docs/**"]
      - ci_green
    outcome: merge
  test_only:
    gates:
      - paths_only: ["tests/**"]
    outcome: merge
  refactor:
    outcome: escalate
`;

/** With no always-gates, the trunk's last node before the router is the intent check. */
const START_GATES_END = "intent";

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("layoutGraph (collapsed prelude, default)", () => {
  const { graph, boxes, addOn, alwaysGroup } = layoutOf(POLICY);

  it("folds start and built-ins into PRELUDE_NODE and places every remaining node without overlap", () => {
    expect(boxes[PRELUDE_NODE]).toBeDefined();
    expect(boxes["pr"]).toBeUndefined();
    expect(boxes["policy"]).toBeUndefined();

    const entries = Object.entries(boxes);
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const [aId, aBox] = entries[i]!;
        const [bId, bBox] = entries[j]!;
        expect(overlaps(aBox, bBox), `${aId} over ${bId}`).toBe(false);
      }
    }
  });

  it("flows left-to-right: prelude → vertically stacked always-gates → router → lanes", () => {
    const prelude = boxes[PRELUDE_NODE]!;
    const always = graph.nodes
      .filter((node) => node.kind === "gate" && node.lane === null)
      .map((node) => boxes[node.id]!);
    const router = boxes[ROUTER_NODE]!;

    expect(always.length).toBe(2);
    expect(new Set(always.map((box) => box.x)).size).toBe(1);
    expect(always[0]!.y).toBeLessThan(always[1]!.y);
    expect(prelude.x + prelude.width).toBeLessThan(always[0]!.x);
    expect(always[0]!.x + always[0]!.width).toBeLessThan(router.x);

    expect(alwaysGroup).not.toBeNull();
    for (const box of always) {
      expect(alwaysGroup!.x).toBeLessThan(box.x);
      expect(alwaysGroup!.y).toBeLessThan(box.y);
      expect(alwaysGroup!.x + alwaysGroup!.width).toBeGreaterThan(box.x + box.width);
      expect(alwaysGroup!.y + alwaysGroup!.height).toBeGreaterThan(box.y + box.height);
    }

    for (const lane of graph.lanes) {
      const row = graph.nodes.filter((node) => node.lane === lane).map((node) => boxes[node.id]!);
      expect(new Set(row.map((box) => box.y)).size).toBe(1);
      expect(row[0]!.x).toBeGreaterThan(router.x + router.width);
    }
  });

  it("lines the outcomes up, and centres the lanes vertically on the router", () => {
    const ends = [...graph.lanes.map(laneEnd), FALLBACK_END].map((id) => boxes[id]!);
    expect(new Set(ends.map((box) => box.x)).size).toBe(1);
    const router = boxes[ROUTER_NODE]!;
    const middle = (ends[0]!.y + ends.at(-1)!.y + ends[0]!.height) / 2;
    expect(middle).toBeCloseTo(router.y + router.height / 2);
  });

  it("offers a gate at the end of the always-gates and of each category's", () => {
    expect(addOn).toEqual({
      [`always[1]:ci_green->${ROUTER_NODE}`]: null,
      [`docs_only[1]:ci_green->${laneEnd("docs_only")}`]: "docs_only",
      [`test_only[0]:paths_only->${laneEnd("test_only")}`]: "test_only",
      // A category with no gates yet: the edge from the router straight to its outcome.
      [`${ROUTER_NODE}->${laneEnd("refactor")}`]: "refactor",
    });
  });
});

describe("layoutGraph (expanded prelude)", () => {
  const { graph, boxes } = layoutOf(POLICY, { preludeExpanded: true });

  it("places every graph node cleanly with the prelude stacked in column 1", () => {
    expect(boxes[PRELUDE_NODE]).toBeUndefined();
    const placed = graph.nodes.map((node) => boxes[node.id]);
    expect(placed.every(Boolean)).toBe(true);

    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        expect(overlaps(placed[i]!, placed[j]!), `${graph.nodes[i]!.id} over ${graph.nodes[j]!.id}`).toBe(false);
      }
    }

    const prelude = graph.nodes
      .filter((node) => node.kind === "start" || node.kind === "builtin")
      .map((node) => boxes[node.id]!);
    expect(new Set(prelude.map((box) => box.x)).size).toBe(1);
    expect(prelude.map((box) => box.y)).toEqual([...prelude.map((box) => box.y)].sort((a, b) => a - b));
  });
});

describe("layoutGraph with evaluators and no always-gates", () => {
  const { graph, boxes, addOn, alwaysGroup } = layoutOf(`
policy: v1
categories:
  flagged_feature:
    gates:
      - flag_referenced
    evaluators:
      - id: fully_flag_gated
        min_confidence: 0.85
      - id: no_new_endpoints
        question: Does the diff add no HTTP endpoint?
        min_confidence: 0.9
    outcome: merge
  asked_only:
    evaluators:
      - id: fully_flag_gated
        min_confidence: 0.85
    outcome: merge
`);

  it("omits the always-group when there are no always-gates", () => {
    expect(alwaysGroup).toBeNull();
    expect(boxes[ROUTER_NODE]!.x).toBeGreaterThan(boxes[PRELUDE_NODE]!.x + boxes[PRELUDE_NODE]!.width);
  });

  it("runs a lane's evaluators along its row, after its gates and before its outcome", () => {
    const row = graph.nodes.filter((node) => node.lane === "flagged_feature");
    expect(row.map((node) => node.kind)).toEqual(["gate", "evaluator", "evaluator", "outcome"]);
    const placed = row.map((node) => boxes[node.id]!);
    expect(new Set(placed.map((box) => box.y)).size).toBe(1);
    expect(placed.map((box) => box.x)).toEqual([...placed.map((box) => box.x)].sort((a, b) => a - b));
    expect(new Set(placed.map((box) => box.x)).size).toBe(placed.length);
  });

  it("offers one add per lane, where its gates end and its evaluators begin", () => {
    expect(addOn).toEqual({
      [`${START_GATES_END}->${ROUTER_NODE}`]: null,
      "flagged_feature[0]:flag_referenced->flagged_feature.eval[0]:fully_flag_gated": "flagged_feature",
      // No gates: the edge from the router to the lane's first evaluator.
      [`${ROUTER_NODE}->asked_only.eval[0]:fully_flag_gated`]: "asked_only",
    });
  });
});
