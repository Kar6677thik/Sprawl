import { isDiagram, type CanvasDocument, type LineStyle, type MarkState, type Shape, type StepMark } from "../api/types";
import { SHAPES } from "./shapes";

/**
 * A legend written from the diagram itself (Simon Brown's rule: every notation needs a key, and the key should not be
 * hand-maintained). It explains only what is actually on screen and only where there is a difference to explain: one
 * shape or one line style needs no key. Examples come from the diagram's own titles and labels, which is what makes a
 * key readable ("Dashed: consume, OrderPlaced") rather than abstract ("Dashed: asynchronous").
 */
export type LegendEntry =
  | { kind: "shape"; shape: Shape; label: string; examples: string[] }
  | { kind: "line"; line: LineStyle; label: string; examples: string[] }
  | { kind: "mark"; state: MarkState; label: string; examples: string[] };

export const MARK_LABEL: Record<MarkState, string> = {
  down: "Down",
  slow: "Slow",
  hot: "Hot path",
  added: "Added",
  removed: "Removed",
  changed: "Changed",
};

const LINE_LABEL: Record<LineStyle, string> = { solid: "Solid", dashed: "Dashed", dotted: "Dotted", thick: "Thick" };
/**
 * Names that describe the shape, not a meaning the author may not have meant (a flowchart would call a hexagon
 * "Preparation"); only shapes whose meaning is near-universal in architecture diagrams are named for it.
 */
const SHAPE_LABEL: Record<Shape, string> = {
  rectangle: "Box", rounded: "Rounded box", terminal: "Pill", diamond: "Decision", ellipse: "Ellipse", circle: "Circle",
  cylinder: "Data store", queue: "Queue", parallelogram: "Slanted box", hexagon: "Hexagon", document: "Document",
  subroutine: "Framed box", cloud: "External", person: "Person", text: "Text",
};
const EXAMPLES = 3;

/**
 * @param scope top-level region ids to explain (a walkthrough step's diagrams), or null for every diagram on the canvas.
 * @param marks the current step's scenario marks, keyed by target id.
 */
export function legendFor(doc: Pick<CanvasDocument, "regions" | "cards" | "connections">, scope: ReadonlySet<string> | null, marks: ReadonlyMap<string, StepMark> = new Map()): LegendEntry[] {
  const regions = new Map(doc.regions.map((r) => [r.id, r]));
  const topOf = (regionId: string | null): string | null => {
    let top: string | null = null;
    for (let id = regionId; id; id = regions.get(id)?.parentId ?? null) top = id;
    return top;
  };
  const inDiagram = (regionId: string | null): boolean => {
    for (let id = regionId; id; id = regions.get(id)?.parentId ?? null) if (isDiagram(regions.get(id)?.layout)) return true;
    return false;
  };
  const shown = (regionId: string | null) => inDiagram(regionId) && (!scope || scope.has(topOf(regionId) ?? ""));
  const cards = doc.cards.filter((c) => shown(c.regionId));
  const cardIds = new Set(cards.map((c) => c.id));
  const titles = new Map(doc.cards.map((c) => [c.id, c.title]));
  for (const r of doc.regions) titles.set(r.id, r.title);
  const entries: LegendEntry[] = [];

  const shapes = new Map<Shape, string[]>();
  for (const card of cards) {
    const shape = card.shape ?? "rectangle";
    if (shape === "text") continue;
    shapes.set(shape, [...(shapes.get(shape) ?? []), card.title]);
  }
  if (shapes.size > 1) {
    for (const { shape } of SHAPES) {
      const list = shapes.get(shape);
      if (list) entries.push({ kind: "shape", shape, label: SHAPE_LABEL[shape] ?? shape, examples: [...new Set(list)].slice(0, EXAMPLES) });
    }
  }

  const lines = new Map<LineStyle, Map<string, number>>();
  for (const c of doc.connections) {
    if (!cardIds.has(c.sourceId) || !cardIds.has(c.targetId)) continue;
    const line = c.line ?? "solid";
    const labels = lines.get(line) ?? new Map<string, number>();
    const label = c.label?.trim();
    if (label) labels.set(label, (labels.get(label) ?? 0) + 1);
    lines.set(line, labels);
  }
  if (lines.size > 1) {
    for (const line of ["solid", "dashed", "dotted", "thick"] as LineStyle[]) {
      const labels = lines.get(line);
      if (labels) entries.push({ kind: "line", line, label: LINE_LABEL[line], examples: common(labels) });
    }
  }

  const states = new Map<MarkState, string[]>();
  for (const mark of marks.values()) {
    const name = mark.note?.trim() || titles.get(mark.target);
    states.set(mark.state, [...(states.get(mark.state) ?? []), ...(name ? [name] : [])]);
  }
  for (const state of Object.keys(MARK_LABEL) as MarkState[]) {
    const list = states.get(state);
    if (list) entries.push({ kind: "mark", state, label: MARK_LABEL[state], examples: [...new Set(list)].slice(0, EXAMPLES) });
  }
  return entries;
}

function common(counts: Map<string, number>): string[] {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, EXAMPLES).map(([label]) => label);
}
