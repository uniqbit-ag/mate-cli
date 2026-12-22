import { GRAPH_EDGE_STRIDE, type StudioSpecGraph } from "@uniqbit/mate-core/studio";
import type { Attributes } from "graphology-types";
import FA2Layout from "graphology-layout-forceatlas2/worker";
import { inferSettings } from "graphology-layout-forceatlas2";
import { useEffect, useEffectEvent, useRef } from "react";
import { Sigma } from "sigma";

import { cssColor, DEPTH_LAYERS, DIM_DEPTH, dimLayer } from "./dim-layer";
import {
  type EdgeAttributes,
  type EdgeFilter,
  edgeVisible,
  layoutWeight,
  type NodeAttributes,
  placeNodes,
  type Point,
} from "./model";
import { filterEdges, type SpecGraph, toGraphology } from "./spec-graph";

interface GraphCanvasProps {
  wire: StudioSpecGraph;
  /** Whose graph this is; laid-out positions are held per key, so a rebuild keeps them. */
  layoutKey: string;
  filter: EdgeFilter;
  selected: string | null;
  /** Each new value moves the camera to that node. */
  focus: { id: string; nonce: number } | null;
  onSelectNode: (id: string | null) => void;
  onSelectEdge: (index: number) => void;
}

const positionCacheByLayoutKey = new Map<string, ReadonlyMap<string, Point>>();

const HOVER_REST_MS = 70;

const STEPPED_LAYOUT_ORDER = 2_000;
/** Each step re-indexes the graph, so larger graphs step less often: 1s, up to 3s at 150k. */
const stepMs = (order: number) => Math.min(3_000, Math.max(1_000, order / 50));

const layoutBudget = (order: number) => Math.min(15_000, 3_000 + order * 0.6);
const MIN_BUDGET_SHARE = 0.2;

interface Palette {
  text: string;
  muted: string;
  accent: string;
  info: string;
  why: string;
  border: string;
  panel: string;
}

function readPalette(element: Element): Palette {
  const style = getComputedStyle(element);
  const token = (name: string, fallback: string) =>
    style.getPropertyValue(`--${name}`).trim() || fallback;
  return {
    text: token("text", "#e8e6e1"),
    muted: token("muted", "#8a8f8a"),
    accent: token("accent", "#7fb069"),
    info: token("info", "#6fa8dc"),
    why: token("why", "#caa8ff"),
    border: token("border", "#3a3f3a"),
    panel: token("panel", "#1d211e"),
  };
}

function nodeColor(palette: Palette, kind: NodeAttributes["kind"]): string {
  if (kind === "repository") return palette.why;
  if (kind === "area") return palette.info;
  return palette.accent;
}

const EDGE_OPACITY: Record<EdgeAttributes["kind"], number> = {
  binds: 0.18,
  in: 0.18,
  "co-change": 0.22,
  mentions: 0.45,
};

interface NodePaint {
  color: string;
  labelColor: string;
  backdropColor: string;
  hoverSize: number;
}

interface EdgePaint {
  color: string;
  highlightColor: string;
  opacity: number;
}

const DIM_ALPHA = 0.78;

type PaintedNode = NodeAttributes & Partial<NodePaint>;
type PaintedEdge = EdgeAttributes & Partial<EdgePaint>;

function paint(graph: SpecGraph, palette: Palette): void {
  graph.updateEachNodeAttributes((_node, attributes) => ({
    ...attributes,
    color: nodeColor(palette, attributes.kind),
    labelColor: palette.text,
    backdropColor: palette.panel,
    hoverSize: attributes.size * 1.6,
  }));
  graph.updateEachEdgeAttributes((_edge, attributes) => ({
    ...attributes,
    color: attributes.kind === "mentions" ? palette.text : palette.muted,
    highlightColor:
      attributes.kind === "binds" || attributes.kind === "in" ? palette.info : palette.accent,
    opacity: EDGE_OPACITY[attributes.kind],
  }));
}

const PRIMITIVES = { depthLayers: DEPTH_LAYERS };

/**
 * Styles are attribute bindings and item-state conditionals only: Sigma re-evaluates a style
 * function on every camera move, which on large graphs costs whole frames.
 */
// oxlint-disable unicorn/no-thenable -- Sigma's style conditionals are `{ whenState, then }` objects
function createRenderer(graph: SpecGraph, container: HTMLElement) {
  return new Sigma<PaintedNode, PaintedEdge, Attributes, object, object, object, typeof PRIMITIVES>(
    graph,
    container,
    {
      primitives: PRIMITIVES,
      styles: {
        nodes: [
          {
            x: { attribute: "x" },
            y: { attribute: "y" },
            label: { attribute: "label" },
            size: { attribute: "size" },
            color: { attribute: "color" },
            labelColor: { attribute: "labelColor" },
            labelVisibility: "auto",
            depth: "nodes",
            visibility: { whenState: "isHidden", then: "hidden", else: "visible" },
            backdropVisibility: "hidden",
            backdropColor: { attribute: "backdropColor" },
            backdropShadowColor: "rgba(0, 0, 0, 0.3)",
            backdropShadowBlur: 8,
            backdropPadding: 4,
          },
          { whenState: "isHighlighted", then: { labelVisibility: "visible", depth: "topNodes" } },
          {
            whenState: "isHovered",
            then: {
              size: { attribute: "hoverSize" },
              labelVisibility: "visible",
              depth: "topNodes",
              backdropVisibility: "visible",
            },
          },
        ],
        edges: [
          {
            size: { attribute: "size" },
            color: { attribute: "color" },
            opacity: { attribute: "opacity" },
            depth: "edges",
            visibility: { whenState: "isHidden", then: "hidden", else: "visible" },
          },
          {
            whenState: "isHighlighted",
            then: { color: { attribute: "highlightColor" }, opacity: 0.85, depth: "topEdges" },
          },
        ],
      },
      settings: {
        allowInvalidContainer: true,
        enableEdgeEvents: true,
        enableNodeDrag: true,
        // Sigma's default floor is 1.7px, which turns large graphs into a solid fill.
        minEdgeThickness: 0.5,
        // No hideEdgesOnMove/hideLabelsOnMove: Sigma re-indexes the whole graph on every release
        // to restore them, which freezes large graphs after each pan.
        labelDensity: 0.6,
        labelRenderedSizeThreshold: 6,
      },
    },
  );
}

// oxlint-enable unicorn/no-thenable

type Renderer = ReturnType<typeof createRenderer>;

function neighbourhood(graph: SpecGraph, node: string, filter: EdgeFilter) {
  const nodes = new Set([node]);
  const edges: string[] = [];
  graph.forEachEdge(node, (edge, attributes, source, target) => {
    if (!edgeVisible(attributes, filter)) return;
    edges.push(edge);
    nodes.add(source === node ? target : source);
  });
  return { nodes: [...nodes], edges };
}

export default function GraphCanvas({
  wire,
  layoutKey,
  filter,
  selected,
  focus,
  onSelectNode,
  onSelectEdge,
}: GraphCanvasProps) {
  const container = useRef<HTMLDivElement>(null);
  const renderer = useRef<Renderer | null>(null);
  const graphRef = useRef<SpecGraph | null>(null);
  const hoveredRef = useRef<string | null>(null);
  const shownRef = useRef<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] });
  const dimRef = useRef(false);
  const dimColorRef = useRef<readonly [number, number, number, number]>([0, 0, 0, DIM_ALPHA]);
  const layingNote = useRef<HTMLSpanElement>(null);
  const selectNode = useEffectEvent(onSelectNode);
  const selectEdge = useEffectEvent(onSelectEdge);

  const highlight = useEffectEvent((chosen: string | null = selected) => {
    const sigma = renderer.current;
    const graph = graphRef.current;
    if (!sigma || !graph) return;
    const target = hoveredRef.current ?? chosen;
    const next =
      target && graph.hasNode(target)
        ? neighbourhood(graph, target, filter)
        : { nodes: [], edges: [] };
    sigma.setNodesState(shownRef.current.nodes, { isHighlighted: false });
    sigma.setEdgesState(shownRef.current.edges, { isHighlighted: false });
    shownRef.current = next;
    sigma.setNodesState(next.nodes, { isHighlighted: true });
    sigma.setEdgesState(next.edges, { isHighlighted: true });
    dimRef.current = next.nodes.length > 0;
    sigma.scheduleRender();
  });

  const applyFilter = useEffectEvent((shown: EdgeFilter = filter) => {
    const sigma = renderer.current;
    const graph = graphRef.current;
    if (!sigma || !graph) return;
    const { hide, show } = filterEdges(graph, shown);
    sigma.setEdgesState(hide, { isHidden: true });
    sigma.setEdgesState(show, { isHidden: false });
  });

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const note = layingNote.current;
    const showLaying = (shown: boolean) => {
      if (note) note.hidden = !shown;
    };
    const held = positionCacheByLayoutKey.get(layoutKey);
    const { positions, missing } = placeNodes(wire, held);
    const graph = toGraphology(wire, positions);
    let palette = readPalette(element);
    paint(graph, palette);
    dimColorRef.current = cssColor(palette.panel, DIM_ALPHA);
    const sigma = createRenderer(graph, element);
    sigma.addCustomLayerProgram(
      DIM_DEPTH,
      DIM_DEPTH,
      dimLayer(
        () => dimRef.current,
        () => dimColorRef.current,
      ),
    );
    graphRef.current = graph;
    renderer.current = sigma;
    shownRef.current = { nodes: [], edges: [] };
    dimRef.current = false;
    hoveredRef.current = null;
    applyFilter();
    highlight();

    let hoverTimer: ReturnType<typeof setTimeout> | undefined;
    const hover = (node: string | null) => {
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        const { isPanning, isDragging } = sigma.getGraphState();
        if (node && (isPanning || isDragging)) return;
        if (hoveredRef.current === node) return;
        hoveredRef.current = node;
        highlight();
      }, HOVER_REST_MS);
    };
    const onEnterNode = ({ node }: { node: string }) => hover(node);
    const onLeaveNode = () => hover(null);
    const onClickNode = ({ node }: { node: string }) => selectNode(node);
    const onClickEdge = ({ edge }: { edge: string }) => selectEdge(Number(edge.slice(1)));
    const onClickStage = () => selectNode(null);
    sigma.on("enterNode", onEnterNode);
    sigma.on("leaveNode", onLeaveNode);
    sigma.on("clickNode", onClickNode);
    sigma.on("clickEdge", onClickEdge);
    sigma.on("clickStage", onClickStage);

    const recolor = () => {
      const next = readPalette(element);
      if (JSON.stringify(next) === JSON.stringify(palette)) return;
      palette = next;
      paint(graph, next);
      dimColorRef.current = cssColor(next.panel, DIM_ALPHA);
    };
    const themes = new MutationObserver(recolor);
    themes.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    scheme.addEventListener("change", recolor);

    let layout: FA2Layout | null = null;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let syncTimer: ReturnType<typeof setInterval> | undefined;
    const stepped = graph.order > STEPPED_LAYOUT_ORDER;
    const layoutGraph = stepped ? graph.copy() : graph;
    const sync = () => {
      if (!stepped) return;
      graph.updateEachNodeAttributes(
        (node, attributes) => {
          const { x, y } = layoutGraph.getNodeAttributes(node);
          return { ...attributes, x, y };
        },
        { attributes: ["x", "y"] },
      );
    };
    const keep = () => {
      positionCacheByLayoutKey.set(
        layoutKey,
        new Map(
          wire.nodes.map((node) => {
            const { x, y } = graph.getNodeAttributes(node.id);
            return [node.id, { x, y }];
          }),
        ),
      );
    };
    const finish = () => {
      clearTimeout(stopTimer);
      clearInterval(syncTimer);
      layout?.stop();
      sync();
      keep();
      showLaying(false);
    };
    const onDragStart = () => {
      if (layout?.isRunning()) finish();
    };
    sigma.on("nodeDragStart", onDragStart);
    sigma.on("nodeDragEnd", keep);
    if (missing > 0 && graph.order > 1) {
      layout = new FA2Layout(layoutGraph, {
        settings: {
          ...inferSettings(layoutGraph),
          barnesHutOptimize: graph.order > 1_000,
          adjustSizes: false,
          edgeWeightInfluence: 1,
          gravity: 0.5,
        },
        getEdgeWeight: (_edge, attributes) => layoutWeight(attributes as EdgeAttributes),
      });
      layout.start();
      if (stepped) {
        syncTimer = setInterval(() => {
          const { isPanning, isZooming, isDragging } = sigma.getGraphState();
          if (!isPanning && !isZooming && !isDragging) sync();
        }, stepMs(graph.order));
      }
      const share = held ? Math.max(MIN_BUDGET_SHARE, missing / graph.order) : 1;
      stopTimer = setTimeout(finish, layoutBudget(graph.order) * share);
      showLaying(true);
    }

    return () => {
      clearTimeout(stopTimer);
      clearTimeout(hoverTimer);
      clearInterval(syncTimer);
      if (layout) {
        if (layout.isRunning()) {
          sync();
          keep();
        }
        layout.kill();
        showLaying(false);
      }
      themes.disconnect();
      scheme.removeEventListener("change", recolor);
      sigma.off("enterNode", onEnterNode);
      sigma.off("leaveNode", onLeaveNode);
      sigma.off("clickNode", onClickNode);
      sigma.off("clickEdge", onClickEdge);
      sigma.off("clickStage", onClickStage);
      sigma.off("nodeDragStart", onDragStart);
      sigma.off("nodeDragEnd", keep);
      sigma.removeCustomLayerProgram(DIM_DEPTH);
      sigma.kill();
      renderer.current = null;
      graphRef.current = null;
    };
  }, [wire, layoutKey]);

  useEffect(() => highlight(selected), [selected]);
  useEffect(() => {
    applyFilter(filter);
    highlight();
  }, [filter]);

  useEffect(() => {
    const sigma = renderer.current;
    if (!sigma || !focus) return;
    const display = sigma.getNodeDisplayData(focus.id);
    if (!display) return;
    void sigma.getCamera().animate({ x: display.x, y: display.y, ratio: 0.25 }, { duration: 500 });
  }, [focus]);

  return (
    <div className="relative h-full min-h-[360px] w-full">
      <div
        ref={container}
        className="graph-canvas absolute inset-0"
        role="img"
        aria-label={`Spec graph: ${wire.nodes.length} nodes, ${wire.edges.length / GRAPH_EDGE_STRIDE} edges`}
      />
      <span
        ref={layingNote}
        hidden
        className="pointer-events-none absolute right-3 bottom-3 text-2xs text-muted"
        aria-live="polite"
      >
        Laying out…
      </span>
    </div>
  );
}
