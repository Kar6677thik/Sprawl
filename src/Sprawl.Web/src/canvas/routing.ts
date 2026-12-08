import { createContext } from "react";
import { isDiagram, type CanvasDocument } from "../api/types";
import { absolute } from "./flow";
import { MAX_ROUTED_SHAPES, routeAll, type Rect, type Route } from "./route";

/** A routed connection, with the two rectangles it was routed for: if either has moved since, the route is stale. */
export interface RoutedEdge extends Route { from: Rect; to: Rect }

export const RouteContext = createContext<ReadonlyMap<string, RoutedEdge>>(new Map());

const cache = new Map<string, Map<string, RoutedEdge>>();

/** Shapes with a point or a curve where a side's middle is: their ports stay there (a diamond's tip, a circle's edge). */
const POINTY = new Set(["diamond", "hexagon", "circle", "person", "cloud", "parallelogram", "trapezoid", "triangle"]);

/**
 * Routes for every connection inside each diagram (flow-down and flow-right; causal loops curve instead). Each diagram is
 * routed on its own, around its own shapes, and cached by its geometry, so editing one diagram reroutes only that one.
 */
export function diagramRoutes(doc: Pick<CanvasDocument, "regions" | "cards" | "connections" | "meta"> & Partial<CanvasDocument>): Map<string, RoutedEdge> {
  const result = new Map<string, RoutedEdge>();
  const byId = new Map(doc.regions.map((r) => [r.id, r]));
  const outermost = doc.regions.filter((r) => isDiagram(r.layout) && r.layout !== "loops" && !(r.parentId && isDiagram(byId.get(r.parentId)?.layout)));
  const used = new Set<string>();
  for (const region of outermost) {
    const inside = new Set([region.id, ...doc.regions.filter((r) => r.parentId === region.id).map((r) => r.id)]);
    const shapes = new Map<string, Rect>();
    const pointy = new Set<string>();
    for (const card of doc.cards) {
      if (!card.regionId || !inside.has(card.regionId)) continue;
      const rect = absolute(doc as CanvasDocument, card.id);
      if (rect) shapes.set(card.id, rect);
      if (card.shape && POINTY.has(card.shape)) pointy.add(card.id);
    }
    if (shapes.size < 2 || shapes.size > MAX_ROUTED_SHAPES) continue;
    const requests = doc.connections.filter((c) => shapes.has(c.sourceId) && shapes.has(c.targetId) && c.sourceId !== c.targetId)
      .map((c) => ({ id: c.id, source: c.sourceId, target: c.targetId }));
    if (requests.length === 0) continue;
    const key = `${region.id}|${region.layout}|${[...pointy].join(",")}|${[...shapes].map(([id, r]) => `${id}:${r.x},${r.y},${r.w},${r.h}`).join(";")}|${requests.map((r) => `${r.id}:${r.source}>${r.target}`).join(";")}`;
    let routed = cache.get(key);
    if (!routed) {
      const routes = routeAll(shapes, requests, { flow: region.layout === "flow-down" ? "down" : "right", pointy });
      routed = new Map([...routes].map(([id, route]) => {
        const request = requests.find((r) => r.id === id)!;
        return [id, { ...route, from: shapes.get(request.source)!, to: shapes.get(request.target)! }];
      }));
      cache.set(key, routed);
    }
    used.add(key);
    for (const [id, edge] of routed) result.set(id, edge);
  }
  // Forget diagrams that are gone or have changed shape (keeps the cache to what is on screen).
  for (const key of cache.keys()) if (!used.has(key)) cache.delete(key);
  return result;
}
