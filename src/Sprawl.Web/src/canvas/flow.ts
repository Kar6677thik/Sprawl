import { MarkerType, type Edge, type Node } from "@xyflow/react";
import { isDiagram, type Card, type CanvasDocument, type Connection, type Region, type Sketch } from "../api/types";
import { orderRegions } from "./document";
import type { ZoomLevel } from "./zoom";
import { sign } from "./loops";

/** A descendant's rectangle relative to its top-level region, drawn as the zoomed-out miniature. */
export type MiniBox = { id: string; x: number; y: number; w: number; h: number; kind: "card" | "region" };
export type RegionNodeData = { region: Region; cardCount: number; minis: MiniBox[]; group: boolean };
export type CardNodeData = { card: Card; fresh: boolean; diagram: boolean; canvasId: string };
export type RegionNode = Node<RegionNodeData, "region">;
export type CardNode = Node<CardNodeData, "card">;
export type SketchNode = Node<{ sketch: Sketch }, "sketch">;
export type SprawlNode = RegionNode | CardNode | SketchNode;

const DIRECTIONAL = new Set(["leads-to", "depends-on", "example-of"]);

/**
 * Map a canvas document onto React Flow. Positions come straight from the server: cards are relative to their region
 * and sub-regions to their parent, which is exactly React Flow's `parentId` model. Parents are emitted before children.
 */
export function toNodes(doc: CanvasDocument, fresh: ReadonlySet<string> = new Set(), level: ZoomLevel = "mid"): SprawlNode[] {
  // Zoomed out, only top-level regions are nodes: each draws a miniature of its contents under its title, so labels
  // never collide with child nodes (which always render above their parent) and edges to hidden cards drop away.
  const far = level === "far";
  const minis = miniatures(doc);
  const counts = new Map<string, number>();
  for (const card of doc.cards) if (card.regionId) counts.set(card.regionId, (counts.get(card.regionId) ?? 0) + 1);
  const byId = new Map(doc.regions.map((r) => [r.id, r]));
  const regions: RegionNode[] = orderRegions(doc.regions).map((region) => ({
    id: region.id,
    type: "region",
    position: { x: region.x, y: region.y },
    width: region.w,
    height: region.h,
    ...(region.parentId ? { parentId: region.parentId } : {}),
    data: { region, cardCount: counts.get(region.id) ?? 0, minis: minis.get(region.id) ?? [], group: region.parentId !== null && isDiagram(byId.get(region.parentId)?.layout) },
    className: region.placement === "manual" ? "is-manual" : undefined,
    zIndex: region.parentId ? 1 : 0,
    hidden: far && region.parentId !== null,
  }));
  const cards: CardNode[] = doc.cards.map((card) => ({
    id: card.id,
    type: "card",
    position: { x: card.x, y: card.y },
    width: card.w,
    height: card.h,
    ...(card.regionId ? { parentId: card.regionId } : {}),
    data: { card, fresh: fresh.has(card.id), diagram: card.regionId !== null && isDiagram(byId.get(card.regionId)?.layout), canvasId: doc.meta.id },
    zIndex: 3,
    hidden: far && card.regionId !== null,
  }));
  // Sketches sit above regions and below cards (layer 2, with edges), so they never hide card text.
  const sketches: SketchNode[] = (doc.sketches ?? []).map((sketch) => ({
    id: sketch.id,
    type: "sketch",
    position: { x: sketch.x, y: sketch.y },
    width: sketch.w,
    height: sketch.h,
    ...(sketch.regionId ? { parentId: sketch.regionId } : {}),
    data: { sketch },
    zIndex: 2,
    hidden: far && sketch.regionId !== null,
  }));
  return [...regions, ...sketches, ...cards];
}

function miniatures(doc: CanvasDocument): Map<string, MiniBox[]> {
  const regions = new Map(doc.regions.map((r) => [r.id, r]));
  const result = new Map<string, MiniBox[]>();
  const push = (topId: string, box: MiniBox) => {
    const list = result.get(topId) ?? [];
    list.push(box);
    result.set(topId, list);
  };
  for (const sub of doc.regions) if (sub.parentId) push(sub.parentId, { id: sub.id, x: sub.x, y: sub.y, w: sub.w, h: sub.h, kind: "region" });
  for (const card of doc.cards) {
    const parent = card.regionId ? regions.get(card.regionId) : undefined;
    if (!parent) continue;
    if (parent.parentId) push(parent.parentId, { id: card.id, x: parent.x + card.x, y: parent.y + card.y, w: card.w, h: card.h, kind: "card" });
    else push(parent.id, { id: card.id, x: card.x, y: card.y, w: card.w, h: card.h, kind: "card" });
  }
  return result;
}

/** Ids of everything inside a diagram (its cards, its groups and their cards): their connections are drawn as diagram edges. */
export function diagramMembers(doc: Pick<CanvasDocument, "regions" | "cards">): Set<string> {
  const byId = new Map(doc.regions.map((r) => [r.id, r]));
  const inDiagram = (regionId: string | null): boolean => {
    for (let id = regionId; id; id = byId.get(id)?.parentId ?? null) if (isDiagram(byId.get(id)?.layout)) return true;
    return false;
  };
  const members = new Set<string>();
  for (const region of doc.regions) if (region.parentId && inDiagram(region.parentId)) members.add(region.id);
  for (const card of doc.cards) if (inDiagram(card.regionId)) members.add(card.id);
  return members;
}

// Sized in pixels, not in multiples of the line width, so a thick line does not get a giant arrowhead.
const ARROW = { type: MarkerType.ArrowClosed, width: 13, height: 13, markerUnits: "userSpaceOnUse" } as const;

/**
 * Connections as edges. Arrowheads follow the connection's ends, or its kind when unset; the line style shows as a dash
 * pattern or weight. Inside diagrams edges run orthogonally and show their labels at every reading zoom.
 */
export function toEdges(connections: Connection[], level: ZoomLevel, members: ReadonlySet<string> = new Set(), loopMembers: ReadonlySet<string> = new Set()): Edge[] {
  return connections.map((connection) => {
    const ends = connection.ends ?? (DIRECTIONAL.has(connection.kind) ? "end" : "none");
    const curved = loopMembers.has(connection.sourceId) && loopMembers.has(connection.targetId);
    const orthogonal = !curved && members.has(connection.sourceId) && members.has(connection.targetId);
    const showLabel = connection.label && (level === "near" || ((orthogonal || curved) && level === "mid"));
    return {
    id: connection.id,
    source: connection.sourceId,
    target: connection.targetId,
    type: "floating",
    className: `edge-${connection.kind} line-${connection.line ?? "solid"}${orthogonal || curved ? " is-diagram" : ""}${curved ? ` is-causal${polarityClass(connection.label)}` : ""}`,
    ...(ends === "end" || ends === "both" ? { markerEnd: ARROW } : {}),
    ...(ends === "start" || ends === "both" ? { markerStart: ARROW } : {}),
    ...(showLabel ? { label: connection.label } : {}),
    data: { kind: connection.kind, orthogonal, curved },
    // Layers (with zIndexMode="manual"): regions 0, sub-regions 1, edges 2, cards 3. Lines never cross card text.
    zIndex: 2,
    selectable: true,
    focusable: true,
    };
  });
}

function polarityClass(label: string | null): string {
  const s = sign(label);
  return s > 0 ? " is-plus" : s < 0 ? " is-minus" : "";
}

/** Ids of the direct members of causal-loop regions: their connections curve around the loop. */
export function loopMembers(doc: Pick<CanvasDocument, "regions" | "cards">): Set<string> {
  const loops = new Set(doc.regions.filter((r) => r.layout === "loops").map((r) => r.id));
  const members = new Set<string>();
  for (const card of doc.cards) if (card.regionId && loops.has(card.regionId)) members.add(card.id);
  for (const region of doc.regions) if (region.parentId && loops.has(region.parentId)) members.add(region.id);
  return members;
}

/** Edge ids for `[[links]]` drawn from card text; they are not connections and cannot be selected or deleted. */
export const LINK_EDGE_PREFIX = "ln:";

/**
 * `[[links]]` in card text, drawn as quiet dotted lines with an arrow. A link that duplicates a connection between the
 * same two cards is not drawn twice. Hidden zoomed out, where cards are not nodes.
 */
export function toLinkEdges(links: [string, string][], connections: Connection[], level: ZoomLevel): Edge[] {
  if (level === "far") return [];
  const connected = new Set(connections.flatMap((c) => [`${c.sourceId}>${c.targetId}`, `${c.targetId}>${c.sourceId}`]));
  return links.filter(([from, to]) => !connected.has(`${from}>${to}`)).map(([from, to]) => ({
    id: `${LINK_EDGE_PREFIX}${from}:${to}`,
    source: from,
    target: to,
    type: "floating",
    className: "edge-text-link",
    markerEnd: { type: MarkerType.Arrow, width: 12, height: 12 },
    zIndex: 2,
    selectable: false,
    focusable: false,
  }));
}

/** Absolute canvas position of a node, walking up the parent chain (needed to focus a region or card). */
export function absolute(doc: CanvasDocument, id: string): { x: number; y: number; w: number; h: number } | undefined {
  const regions = new Map(doc.regions.map((r) => [r.id, r]));
  const card = doc.cards.find((c) => c.id === id);
  let item: { x: number; y: number; w: number; h: number; parent: string | null } | undefined = card
    ? { x: card.x, y: card.y, w: card.w, h: card.h, parent: card.regionId }
    : (() => {
        const region = regions.get(id);
        return region ? { x: region.x, y: region.y, w: region.w, h: region.h, parent: region.parentId } : undefined;
      })();
  if (!item) return undefined;
  let { x, y } = item;
  for (let parent = item.parent; parent; parent = regions.get(parent)?.parentId ?? null) {
    const region = regions.get(parent);
    if (!region) break;
    x += region.x;
    y += region.y;
  }
  return { x, y, w: item.w, h: item.h };
}

/** Edge ids for the zoomed-out map's bundles: many connections between two regions drawn as one weighted line. */
export const BUNDLE_EDGE_PREFIX = "bx:";

export interface Bundle {
  /** Visible ends on the map: top-level regions, or cards and regions that sit loose on the canvas. */
  source: string;
  target: string;
  /** Connections running each way (source → target, target → source), and those with no direction. */
  forward: number;
  backward: number;
  plain: number;
  /** Distinct labels, most common first. */
  labels: string[];
}

/**
 * Zoomed out, cards inside regions are not nodes, so their connections have nothing to attach to. Lift each end to the
 * top-level region that holds it and merge the connections between the same two regions into one bundle: the map then
 * shows how the parts depend on each other (the C4 container view), weighted by how much runs between them.
 */
export function bundles(doc: Pick<CanvasDocument, "regions" | "cards" | "connections">): Bundle[] {
  const regions = new Map(doc.regions.map((r) => [r.id, r]));
  const topOf = (regionId: string | null): string | null => {
    let top: string | null = null;
    for (let id = regionId; id; id = regions.get(id)?.parentId ?? null) top = id;
    return top;
  };
  const visible = new Map<string, string>();
  for (const card of doc.cards) visible.set(card.id, topOf(card.regionId) ?? card.id);
  for (const region of doc.regions) visible.set(region.id, topOf(region.id) ?? region.id);
  const merged = new Map<string, Bundle & { counts: Map<string, number> }>();
  for (const connection of doc.connections) {
    const a = visible.get(connection.sourceId), b = visible.get(connection.targetId);
    if (!a || !b || a === b) continue;
    // Both ends already visible: the connection draws itself.
    if (a === connection.sourceId && b === connection.targetId) continue;
    const [source, target] = a < b ? [a, b] : [b, a];
    const key = `${source}>${target}`;
    const bundle = merged.get(key) ?? { source, target, forward: 0, backward: 0, plain: 0, labels: [], counts: new Map<string, number>() };
    const ends = connection.ends ?? (DIRECTIONAL.has(connection.kind) ? "end" : "none");
    const along = a === source;
    if (ends === "none" || ends === "both") bundle.plain++;
    else if ((ends === "end") === along) bundle.forward++;
    else bundle.backward++;
    const label = connection.label?.trim();
    if (label) bundle.counts.set(label, (bundle.counts.get(label) ?? 0) + 1);
    merged.set(key, bundle);
  }
  return [...merged.values()].map(({ counts, ...bundle }) => ({
    ...bundle,
    labels: [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([label]) => label),
  }));
}

export function toBundleEdges(doc: Pick<CanvasDocument, "regions" | "cards" | "connections">, level: ZoomLevel): Edge[] {
  if (level !== "far") return [];
  return bundles(doc).map((bundle) => {
    const total = bundle.forward + bundle.backward + bundle.plain;
    return {
      id: `${BUNDLE_EDGE_PREFIX}${bundle.source}:${bundle.target}`,
      source: bundle.source,
      target: bundle.target,
      type: "bundle",
      className: "edge-bundle",
      ...(bundle.forward ? { markerEnd: ARROW } : {}),
      ...(bundle.backward ? { markerStart: ARROW } : {}),
      data: { total, labels: bundle.labels },
      zIndex: 2,
      selectable: false,
      focusable: false,
    };
  });
}
