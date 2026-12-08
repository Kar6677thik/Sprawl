/**
 * Orthogonal edge routing that goes around shapes, for diagrams. The search runs over a sparse grid built only from the
 * lines that matter (each shape's sides pushed out by a margin, the channels between shapes, and the ports), so a diagram
 * of a few dozen shapes routes in milliseconds. A* finds the cheapest path where every bend costs extra; lanes another
 * edge already uses cost extra too, so parallel edges spread into their own channels; what still overlaps is nudged apart.
 * The idea is libavoid's orthogonal visibility graph, simplified. Pure, so it is tested without a browser.
 */
export interface Rect { x: number; y: number; w: number; h: number }
export interface Point { x: number; y: number }
export type Side = "top" | "right" | "bottom" | "left";

export interface RouteRequest {
  id: string;
  source: string;
  target: string;
}

export interface Route {
  points: Point[];
  /** Where the label goes: the middle of the longest inner run. */
  label: Point;
  sourceSide: Side;
  targetSide: Side;
}

export interface RouteOptions {
  /** Room kept between a line and any shape it passes. */
  margin?: number;
  /** What one bend costs, in pixels of length. */
  bend?: number;
  /** Preferred direction of flow: ports facing it are cheaper. */
  flow?: "down" | "right";
  /** Distance between edges nudged apart. */
  spacing?: number;
  /** Shapes whose ports must stay at the middle of a side (a diamond's or hexagon's tip, a circle's edge). */
  pointy?: ReadonlySet<string>;
}

const SIDES: Side[] = ["top", "right", "bottom", "left"];
const DIR: Record<Side, Point> = { top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 } };

export function portOf(r: Rect, side: Side): Point {
  switch (side) {
    case "top": return { x: r.x + r.w / 2, y: r.y };
    case "bottom": return { x: r.x + r.w / 2, y: r.y + r.h };
    case "left": return { x: r.x, y: r.y + r.h / 2 };
    default: return { x: r.x + r.w, y: r.y + r.h / 2 };
  }
}

/** Route every request around every shape in `shapes` (the ends included). Unroutable requests are left out. */
export function routeAll(shapes: ReadonlyMap<string, Rect>, requests: readonly RouteRequest[], options: RouteOptions = {}): Map<string, Route> {
  const margin = options.margin ?? 16;
  const bend = options.bend ?? 48;
  const spacing = options.spacing ?? 7;
  const rects = [...shapes.values()];
  const routes = new Map<string, Route>();
  if (rects.length === 0 || requests.length === 0) return routes;

  // The grid: shape sides pushed out by the margin, channel centres between neighbouring shapes, ports, and a frame.
  const xsSet = new Set<number>(), ysSet = new Set<number>();
  for (const r of rects) {
    xsSet.add(r.x - margin); xsSet.add(r.x + r.w + margin); xsSet.add(r.x + r.w / 2);
    ysSet.add(r.y - margin); ysSet.add(r.y + r.h + margin); ysSet.add(r.y + r.h / 2);
  }
  const channels = (set: Set<number>) => {
    const sorted = [...set].sort((a, b) => a - b);
    for (let i = 0; i + 1 < sorted.length; i++) if (sorted[i + 1]! - sorted[i]! > margin * 2) set.add((sorted[i]! + sorted[i + 1]!) / 2);
  };
  channels(xsSet); channels(ysSet);
  const minX = Math.min(...rects.map((r) => r.x)) - margin * 3, maxX = Math.max(...rects.map((r) => r.x + r.w)) + margin * 3;
  const minY = Math.min(...rects.map((r) => r.y)) - margin * 3, maxY = Math.max(...rects.map((r) => r.y + r.h)) + margin * 3;
  xsSet.add(minX); xsSet.add(maxX); ysSet.add(minY); ysSet.add(maxY);
  const xs = [...xsSet].map(round).sort((a, b) => a - b).filter((v, i, a) => i === 0 || v !== a[i - 1]);
  const ys = [...ysSet].map(round).sort((a, b) => a - b).filter((v, i, a) => i === 0 || v !== a[i - 1]);
  const nx = xs.length, ny = ys.length;
  if (nx * ny * rects.length > MAX_GRID_WORK) return routes; // scattered shapes: callers draw plain edges instead
  const inside = (x: number, y: number) => {
    for (const r of rects) if (x > r.x - margin + 1 && x < r.x + r.w + margin - 1 && y > r.y - margin + 1 && y < r.y + r.h + margin - 1) return true;
    return false;
  };
  // Moves along a grid line between neighbouring coordinates: blocked when the stretch runs through a shape.
  const openH = new Uint8Array(nx * ny), openV = new Uint8Array(nx * ny); // from (i, j) to (i+1, j) / (i, j+1)
  const free = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    free[k] = inside(xs[i]!, ys[j]!) ? 0 : 1;
    if (i + 1 < nx) openH[k] = !inside((xs[i]! + xs[i + 1]!) / 2, ys[j]!) && free[k] ? 1 : 0;
    if (j + 1 < ny) openV[k] = !inside(xs[i]!, (ys[j]! + ys[j + 1]!) / 2) && free[k] ? 1 : 0;
  }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i;
    if (i + 1 < nx && !free[k + 1]) openH[k] = 0;
    if (j + 1 < ny && !free[k + nx]) openV[k] = 0;
  }
  const used = new Map<number, number>(); // lane use: (k * 2 + axis) → count

  const indexOf = (values: number[], v: number) => {
    let lo = 0, hi = values.length - 1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (values[mid]! === v) return mid; if (values[mid]! < v) lo = mid + 1; else hi = mid - 1; }
    return -1;
  };

  for (const request of requests) {
    const a = shapes.get(request.source), b = shapes.get(request.target);
    if (!a || !b || request.source === request.target) continue;
    const route = search(a, b);
    if (!route) continue;
    routes.set(request.id, route);
    // Mark the lanes it took.
    for (let s = 0; s + 1 < route.points.length; s++) {
      const p = route.points[s]!, q = route.points[s + 1]!;
      if (p.y === q.y) {
        const j = indexOf(ys, p.y); if (j < 0) continue;
        const [lo, hi] = p.x < q.x ? [p.x, q.x] : [q.x, p.x];
        for (let i = 0; i + 1 < nx; i++) if (xs[i]! >= lo && xs[i + 1]! <= hi) used.set((j * nx + i) * 2, (used.get((j * nx + i) * 2) ?? 0) + 1);
      } else {
        const i = indexOf(xs, p.x); if (i < 0) continue;
        const [lo, hi] = p.y < q.y ? [p.y, q.y] : [q.y, p.y];
        for (let j = 0; j + 1 < ny; j++) if (ys[j]! >= lo && ys[j + 1]! <= hi) used.set((j * nx + i) * 2 + 1, (used.get((j * nx + i) * 2 + 1) ?? 0) + 1);
      }
    }
  }
  spreadPorts(shapes, requests, routes, options.pointy ?? new Set());
  nudge(routes, spacing);
  for (const route of routes.values()) route.label = labelPoint(route.points);
  return routes;

  function sideCost(from: Rect, to: Rect, side: Side, leaving: boolean): number {
    const dx = (to.x + to.w / 2) - (from.x + from.w / 2), dy = (to.y + to.h / 2) - (from.y + from.h / 2);
    const d = DIR[side];
    const along = d.x * dx + d.y * dy;
    let cost = along > 0 ? 0 : along === 0 ? 30 : 90;
    // Diagrams read in one direction: leaving with the flow and arriving with it is cheaper.
    if (options.flow) {
      const wanted: Side = options.flow === "down" ? (leaving ? "bottom" : "top") : (leaving ? "right" : "left");
      if (side !== wanted) cost += 18;
    }
    return cost;
  }

  function search(a: Rect, b: Rect): Route | null {
    // States: grid point × heading. Start from each side's stub, end at each of the target's stubs.
    const STATES = nx * ny * 4;
    const best = new Float64Array(STATES).fill(Infinity);
    const prev = new Int32Array(STATES).fill(-1);
    const startSide = new Int8Array(STATES).fill(-1);
    const heap = new Heap();
    const goals = new Map<number, { side: Side; cost: number }>();
    for (const side of SIDES) {
      const port = portOf(b, side), d = DIR[side];
      const stub = { x: round(port.x + d.x * margin), y: round(port.y + d.y * margin) };
      const i = indexOf(xs, stub.x), j = indexOf(ys, stub.y);
      if (i < 0 || j < 0 || !free[j * nx + i]) continue;
      goals.set(j * nx + i, { side, cost: sideCost(b, a, side, false) });
    }
    if (goals.size === 0) return null;
    const goalPoints = [...goals.keys()].map((k) => ({ x: xs[k % nx]!, y: ys[Math.floor(k / nx)]! }));
    const h = (k: number) => {
      const x = xs[k % nx]!, y = ys[Math.floor(k / nx)]!;
      let m = Infinity;
      for (const g of goalPoints) m = Math.min(m, Math.abs(g.x - x) + Math.abs(g.y - y));
      return m;
    };
    SIDES.forEach((side, s) => {
      const port = portOf(a, side), d = DIR[side];
      const stub = { x: round(port.x + d.x * margin), y: round(port.y + d.y * margin) };
      const i = indexOf(xs, stub.x), j = indexOf(ys, stub.y);
      if (i < 0 || j < 0 || !free[j * nx + i]) return;
      const state = (j * nx + i) * 4 + s;
      const cost = margin + sideCost(a, b, side, true);
      if (cost < best[state]!) { best[state] = cost; startSide[state] = s; heap.push(state, cost + h(j * nx + i)); }
    });
    let found = -1, foundCost = Infinity;
    while (heap.size > 0) {
      const [state, f] = heap.pop();
      if (f >= foundCost) break;
      const g = best[state]!;
      const k = state >> 2, heading = state & 3;
      const goal = goals.get(k);
      if (goal) {
        // Arriving at a stub means turning into the target: the final heading must point into it.
        const into = SIDES.indexOf(opposite(goal.side));
        const total = g + goal.cost + margin + (heading === into ? 0 : bend);
        if (total < foundCost) { foundCost = total; found = state; }
      }
      const i = k % nx, j = Math.floor(k / nx);
      for (let dir = 0; dir < 4; dir++) {
        if (dir === (heading + 2) % 4) continue; // never reverse
        let ni = i, nj = j, open = 0, lane = 0;
        if (dir === 0) { nj = j - 1; open = nj >= 0 ? openV[nj * nx + i]! : 0; lane = (nj * nx + i) * 2 + 1; }
        else if (dir === 1) { ni = i + 1; open = ni < nx ? openH[j * nx + i]! : 0; lane = (j * nx + i) * 2; }
        else if (dir === 2) { nj = j + 1; open = nj < ny ? openV[j * nx + i]! : 0; lane = (j * nx + i) * 2 + 1; }
        else { ni = i - 1; open = ni >= 0 ? openH[j * nx + ni]! : 0; lane = (j * nx + ni) * 2; }
        if (!open) continue;
        const nk = nj * nx + ni;
        const length = Math.abs(xs[ni]! - xs[i]!) + Math.abs(ys[nj]! - ys[j]!);
        const crowd = (used.get(lane) ?? 0) * (length * 0.6 + 14);
        const cost = g + length + crowd + (dir === heading ? 0 : bend);
        const next = nk * 4 + dir;
        if (cost < best[next]!) { best[next] = cost; prev[next] = state; startSide[next] = startSide[state]!; heap.push(next, cost + h(nk)); }
      }
    }
    if (found < 0) return null;
    const cells: number[] = [];
    for (let s = found; s >= 0; s = prev[s]!) cells.push(s >> 2);
    cells.reverse();
    const sSide = SIDES[startSide[found]!]!;
    const tSide = goals.get(found >> 2)!.side;
    const points = [portOf(a, sSide), ...cells.map((k) => ({ x: xs[k % nx]!, y: ys[Math.floor(k / nx)]! })), portOf(b, tSide)];
    return { points: simplify(points), label: { x: 0, y: 0 }, sourceSide: sSide, targetSide: tSide };
  }
}

/**
 * Several edges leaving (or entering) the same side of a box get their own ports along it, ordered by where they head,
 * so they fan out instead of piling onto one point. Straight two-point routes and pointy shapes keep the middle.
 */
export function spreadPorts(shapes: ReadonlyMap<string, Rect>, requests: readonly RouteRequest[], routes: Map<string, Route>, pointy: ReadonlySet<string>) {
  type End = { id: string; at: "start" | "end"; toward: number };
  const bySide = new Map<string, End[]>();
  for (const request of requests) {
    const route = routes.get(request.id);
    if (!route || route.points.length < 3) continue;
    const ends: [string, Side, "start" | "end", Point][] = [
      [request.source, route.sourceSide, "start", route.points[route.points.length - 1]!],
      [request.target, route.targetSide, "end", route.points[0]!],
    ];
    for (const [shape, side, at, other] of ends) {
      if (pointy.has(shape)) continue;
      const key = `${shape}|${side}`;
      const toward = side === "top" || side === "bottom" ? other.x : other.y;
      (bySide.get(key) ?? bySide.set(key, []).get(key)!).push({ id: request.id, at, toward });
    }
  }
  for (const [key, ends] of bySide) {
    if (ends.length < 2) continue;
    const [shape, side] = key.split("|") as [string, Side];
    const rect = shapes.get(shape)!;
    const horizontal = side === "top" || side === "bottom";
    const span = horizontal ? rect.w : rect.h;
    const start = horizontal ? rect.x : rect.y;
    ends.sort((a, b) => a.toward - b.toward || a.id.localeCompare(b.id));
    ends.forEach((end, i) => {
      const position = Math.round((start + (span * (i + 1)) / (ends.length + 1)) * 2) / 2;
      const points = routes.get(end.id)!.points;
      // Move the end point and its neighbour together: the first (last) run stays perpendicular to the side.
      const [p, q] = end.at === "start" ? [points[0]!, points[1]!] : [points[points.length - 1]!, points[points.length - 2]!];
      if (horizontal) { p.x = position; q.x = position; } else { p.y = position; q.y = position; }
    });
  }
}

function opposite(side: Side): Side {
  return side === "top" ? "bottom" : side === "bottom" ? "top" : side === "left" ? "right" : "left";
}

function round(v: number): number {
  return Math.round(v * 2) / 2;
}

/** Drop repeated points and merge straight runs. */
export function simplify(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && last.x === p.x && last.y === p.y) continue;
    out.push({ ...p });
    while (out.length >= 3) {
      const [a, b, c] = [out[out.length - 3]!, out[out.length - 2]!, out[out.length - 1]!];
      if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) out.splice(out.length - 2, 1); else break;
    }
  }
  return out;
}

/**
 * Inner runs of different edges that lie on the same line and overlap are spread apart, centred on the line. The first
 * and last runs stay put: they are where an edge meets its shape, and moving them would leave the line short of it.
 */
export function nudge(routes: Map<string, Route>, spacing: number) {
  type Run = { id: string; index: number; axis: "h" | "v"; at: number; lo: number; hi: number };
  const runs: Run[] = [];
  for (const [id, route] of routes) {
    const p = route.points;
    for (let s = 1; s + 2 < p.length; s++) {
      const a = p[s]!, b = p[s + 1]!;
      if (a.y === b.y) runs.push({ id, index: s, axis: "h", at: a.y, lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x) });
      else runs.push({ id, index: s, axis: "v", at: a.x, lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y) });
    }
  }
  const groups = new Map<string, Run[]>();
  for (const run of runs) {
    const key = `${run.axis}:${run.at}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(run);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.lo - b.lo || a.hi - b.hi || a.id.localeCompare(b.id));
    // Clusters of runs that overlap each other (sharing only an end point does not count).
    let cluster: Run[] = [], reach = -Infinity;
    const flush = () => {
      const ids = new Set(cluster.map((r) => r.id));
      if (ids.size > 1) {
        const order = [...ids];
        cluster.forEach((run) => {
          const shift = (order.indexOf(run.id) - (order.length - 1) / 2) * spacing;
          const pts = routes.get(run.id)!.points;
          if (run.axis === "h") { pts[run.index]!.y += shift; pts[run.index + 1]!.y += shift; }
          else { pts[run.index]!.x += shift; pts[run.index + 1]!.x += shift; }
        });
      }
      cluster = [];
    };
    for (const run of group) {
      if (cluster.length > 0 && run.lo >= reach) flush();
      cluster.push(run);
      reach = Math.max(reach, run.hi);
    }
    flush();
  }
}

/** The middle of the longest run that is not the first or last (those hug the shapes), else of the longest one. */
export function labelPoint(points: Point[]): Point {
  let best = -1, at: Point = points[0] ?? { x: 0, y: 0 };
  const inner = points.length > 3;
  for (let s = 0; s + 1 < points.length; s++) {
    if (inner && (s === 0 || s === points.length - 2)) continue;
    const a = points[s]!, b = points[s + 1]!;
    const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    if (length > best) { best = length; at = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
  }
  return at;
}

/** An orthogonal polyline as an SVG path with rounded corners (radius shrinks on short runs). */
export function roundedPath(points: Point[], radius = 10): string {
  if (points.length === 0) return "";
  let d = `M ${points[0]!.x} ${points[0]!.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i - 1]!, c = points[i]!, n = points[i + 1]!;
    const r = Math.min(radius, Math.hypot(c.x - p.x, c.y - p.y) / 2, Math.hypot(n.x - c.x, n.y - c.y) / 2);
    const inX = c.x - Math.sign(c.x - p.x) * r, inY = c.y - Math.sign(c.y - p.y) * r;
    const outX = c.x + Math.sign(n.x - c.x) * r, outY = c.y + Math.sign(n.y - c.y) * r;
    d += ` L ${inX} ${inY} Q ${c.x} ${c.y} ${outX} ${outY}`;
  }
  const last = points[points.length - 1]!;
  return `${d} L ${last.x} ${last.y}`;
}

/** A small binary min-heap of (state, priority). */
class Heap {
  private items: number[] = [];
  private keys: number[] = [];
  get size() { return this.items.length; }
  push(item: number, key: number) {
    this.items.push(item); this.keys.push(key);
    let i = this.items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent]! <= key) break;
      this.swap(i, parent); i = parent;
    }
  }
  pop(): [number, number] {
    const top: [number, number] = [this.items[0]!, this.keys[0]!];
    const lastItem = this.items.pop()!, lastKey = this.keys.pop()!;
    if (this.items.length > 0) {
      this.items[0] = lastItem; this.keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < this.items.length && this.keys[l]! < this.keys[m]!) m = l;
        if (r < this.items.length && this.keys[r]! < this.keys[m]!) m = r;
        if (m === i) break;
        this.swap(i, m); i = m;
      }
    }
    return top;
  }
  private swap(a: number, b: number) {
    [this.items[a], this.items[b]] = [this.items[b]!, this.items[a]!];
    [this.keys[a], this.keys[b]] = [this.keys[b]!, this.keys[a]!];
  }
}

/** Rough size guard: past this many shapes a diagram keeps the simple edges (routing would cost more than it is worth live). */
export const MAX_ROUTED_SHAPES = 400;

/**
 * Grid cells times shapes allowed before giving up (see routeAll): building the grid tests every cell against every shape, and
 * scattered shapes make a grid of millions of cells. Laid-out diagrams sit on few lines and stay far below this.
 */
export const MAX_GRID_WORK = 40_000_000;
