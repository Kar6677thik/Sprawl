import { describe, expect, it } from "vitest";
import { labelPoint, nudge, roundedPath, routeAll, simplify, type Point, type Rect, type Route } from "./route";

const crosses = (points: Point[], r: Rect) => points.some((p, i) => {
  const q = points[i + 1];
  if (!q) return false;
  // Sample the run: any sample strictly inside the rectangle is a crossing.
  for (let t = 0.02; t < 1; t += 0.02) {
    const x = p.x + (q.x - p.x) * t, y = p.y + (q.y - p.y) * t;
    if (x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h) return true;
  }
  return false;
});
const orthogonal = (points: Point[]) => points.every((p, i) => { const q = points[i + 1]; return !q || p.x === q.x || p.y === q.y; });

describe("routing", () => {
  it("gives up quickly on shapes scattered so widely the grid would be enormous", () => {
    const shapes = new Map<string, Rect>(Array.from({ length: 300 }, (_, i) => [`s${i}`, { x: 24 + 241 * i, y: 48 + 181 * i, w: 120, h: 56 }]));
    const started = performance.now();
    expect(routeAll(shapes, [{ id: "e", source: "s0", target: "s299" }]).size).toBe(0);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("runs straight between aligned shapes", () => {
    const shapes = new Map<string, Rect>([["a", { x: 0, y: 0, w: 100, h: 40 }], ["b", { x: 300, y: 0, w: 100, h: 40 }]]);
    const route = routeAll(shapes, [{ id: "e", source: "a", target: "b" }]).get("e")!;
    expect(route.points).toEqual([{ x: 100, y: 20 }, { x: 300, y: 20 }]);
    expect(route.sourceSide).toBe("right");
    expect(route.targetSide).toBe("left");
  });

  it("goes around a shape in the way, with right angles only", () => {
    const blocker = { x: 160, y: -40, w: 80, h: 120 };
    const shapes = new Map<string, Rect>([["a", { x: 0, y: 0, w: 100, h: 40 }], ["b", { x: 300, y: 0, w: 100, h: 40 }], ["x", blocker]]);
    const route = routeAll(shapes, [{ id: "e", source: "a", target: "b" }]).get("e")!;
    expect(orthogonal(route.points)).toBe(true);
    expect(crosses(route.points, blocker)).toBe(false);
  });

  it("follows the diagram's flow when it is free to", () => {
    const shapes = new Map<string, Rect>([["a", { x: 0, y: 0, w: 100, h: 40 }], ["b", { x: 0, y: 200, w: 100, h: 40 }]]);
    const route = routeAll(shapes, [{ id: "e", source: "a", target: "b" }], { flow: "down" }).get("e")!;
    expect(route.sourceSide).toBe("bottom");
    expect(route.targetSide).toBe("top");
  });

  it("spreads edges that would share a lane", () => {
    // One source fanning out to two targets below and to the right: both want the same vertical run.
    const shapes = new Map<string, Rect>([
      ["s", { x: 0, y: 0, w: 120, h: 40 }],
      ["t1", { x: 300, y: 200, w: 120, h: 40 }],
      ["t2", { x: 300, y: 320, w: 120, h: 40 }],
    ]);
    const routes = routeAll(shapes, [{ id: "1", source: "s", target: "t1" }, { id: "2", source: "s", target: "t2" }], { flow: "down" });
    const inner = (r: Route) => r.points.slice(1, -1);
    const a = inner(routes.get("1")!), b = inner(routes.get("2")!);
    const sharedRuns = a.filter((p, i) => { const q = a[i + 1]; return q && b.some((u, j) => { const v = b[j + 1]; return v && u.x === p.x && v.x === q.x && u.y === p.y && v.y === q.y; }); });
    expect(sharedRuns).toEqual([]);
    for (const r of routes.values()) for (const shape of shapes.values()) expect(crosses(r.points.slice(1, -1), shape)).toBe(false);
  });
});

describe("polylines", () => {
  it("merge straight runs and repeated points", () => {
    expect(simplify([{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }])).toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }]);
  });

  it("nudge overlapping inner runs apart around their line", () => {
    const route = (id: string): [string, Route] => [id, { points: [{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 50, y: 10 }, { x: 50, y: 20 }], label: { x: 0, y: 0 }, sourceSide: "bottom", targetSide: "top" }];
    const routes = new Map([route("a"), route("b")]);
    nudge(routes, 8);
    expect(routes.get("a")!.points[1]!.y).toBe(6);
    expect(routes.get("b")!.points[1]!.y).toBe(14);
  });

  it("label the longest inner run and round the corners", () => {
    expect(labelPoint([{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 100, y: 10 }, { x: 100, y: 20 }])).toEqual({ x: 50, y: 10 });
    expect(roundedPath([{ x: 0, y: 0 }, { x: 0, y: 40 }, { x: 40, y: 40 }])).toBe("M 0 0 L 0 30 Q 0 40 10 40 L 40 40");
  });
});
