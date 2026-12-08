import ELK from "elkjs/lib/elk.bundled.js";
import { describe, expect, it } from "vitest";
import { packRegions, planTidy, tidyItems } from "./tidy";
import { card, documentOf, edge, region } from "./fixtures";

const elk = new ELK();

const doc = documentOf({
  regions: [
    region("rg_00000001", { x: 0, y: 0, w: 920, h: 600 }),
    region("rg_00000002", { x: 1200, y: 40, w: 624, h: 300 }),
    region("rg_00000003", { x: 0, y: 900, w: 624, h: 300, placement: "manual" }),
  ],
  cards: [
    card("cd_00000001", "rg_00000001", { x: 24, y: 48 }),
    card("cd_00000002", "rg_00000001", { x: 400, y: 300, h: 168 }),
    card("cd_00000003", "rg_00000001", { x: 600, y: 48, placement: "manual" }),
    card("cd_00000004", "rg_00000002"),
  ],
  connections: [edge("cx_00000001", "cd_00000001", "cd_00000002"), edge("cx_00000002", "cd_00000002", "cd_00000004")],
});

describe("planTidy", () => {
  it("lays out a region's auto cards, leaving cards placed by hand alone", () => {
    const plan = planTidy(doc, "rg_00000001")!;
    expect(plan.graph.children!.map((c) => c.id)).toEqual(["cd_00000001", "cd_00000002"]);
    expect(plan.graph.layoutOptions!["elk.algorithm"]).toBe("layered"); // the region has an internal connection
    expect(plan.origin).toEqual({ x: 24, y: 48 });
  });

  it("tidies the canvas as top-level regions, with edges aggregated from card connections", () => {
    const plan = planTidy(doc, null)!;
    expect(plan.graph.children!.map((c) => c.id)).toEqual(["rg_00000001", "rg_00000002"]); // rg_3 is manual
    expect(plan.graph.edges).toEqual([{ id: "agg_0", sources: ["rg_00000001"], targets: ["rg_00000002"] }]);
  });

  it("returns nothing when there is too little to arrange", () => {
    expect(planTidy(doc, "rg_00000002")).toBeNull();
  });

  it("produces non-overlapping auto positions in the scope's coordinates", async () => {
    const plan = planTidy(documentOf({
      regions: [region("rg_00000001")],
      cards: Array.from({ length: 7 }, (_, i) => card(`cd_0000000${i}`, "rg_00000001", { h: i % 2 ? 168 : 88 })),
    }), "rg_00000001")!;
    const items = tidyItems(plan, await elk.layout(plan.graph));
    expect(items).toHaveLength(7);
    expect(items.every((item) => item.asAuto && item.x >= 24 && item.y >= 48)).toBe(true);
    const boxes = items.map((item, i) => ({ ...item, w: 280, h: i % 2 ? 168 : 88 }));
    for (const a of boxes)
      for (const b of boxes)
        if (a !== b) expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
  });
});

describe("packing the whole canvas", () => {
  it("lays a column of wide regions out in rows, in reading order, about 16:10", () => {
    const tall = Array.from({ length: 12 }, (_, i) => ({ id: `rg_${String(i).padStart(8, "0")}`, width: 2400, height: 600, x: 0, y: i * 700 }));
    const packed = packRegions(tall).children!;
    expect(packed.map((r) => r.id)).toEqual(tall.map((r) => r.id)); // order kept
    const width = Math.max(...packed.map((r) => r.x! + r.width!)), height = Math.max(...packed.map((r) => r.y! + r.height!));
    expect(width / height).toBeGreaterThan(1);
    expect(new Set(packed.map((r) => r.x)).size).toBeGreaterThanOrEqual(2);
    for (const [i, a] of packed.entries())
      for (const b of packed.slice(i + 1))
        expect(a.x! < b.x! + b.width! && b.x! < a.x! + a.width! && a.y! < b.y! + b.height! && b.y! < a.y! + a.height!).toBe(false);
  });

  it("is what Tidy uses for the canvas", () => {
    expect(planTidy(doc, null)!.packed!.children!.map((c) => c.id)).toEqual(["rg_00000001", "rg_00000002"]);
  });
});

describe("packing around a tall region", () => {
  it("fills the space beside a tall region instead of letting it set a whole row's height", () => {
    const items = [
      { id: "rg_tall0000", width: 600, height: 6000, x: 0, y: 0 },
      ...Array.from({ length: 10 }, (_, i) => ({ id: `rg_wide${String(i).padStart(4, "0")}`, width: 2400, height: 600, x: 0, y: 7000 + i * 700 })),
    ];
    const packed = packRegions(items).children!;
    const height = Math.max(...packed.map((r) => r.y! + r.height!));
    expect(height).toBeLessThan(6000 + 64 + 600 * 3); // the wide ones sit beside the tall one, not all below it
    for (const [i, a] of packed.entries())
      for (const b of packed.slice(i + 1))
        expect(a.x! < b.x! + b.width! && b.x! < a.x! + a.width! && a.y! < b.y! + b.height! && b.y! < a.y! + a.height!).toBe(false);
  });
});

describe("Tidy is a fixed point", () => {
  it("leaves an already tidied canvas as it is (mixed sizes, from a column)", () => {
    const start = [
      { id: "rg_a0000000", width: 920, height: 160, x: 0, y: 0, order: "2026-01-01T00:00:01Z" },
      { id: "rg_b0000000", width: 1216, height: 1000, x: 0, y: 1200, order: "2026-01-01T00:00:02Z" },
      { id: "rg_c0000000", width: 624, height: 1000, x: 0, y: 2400, order: "2026-01-01T00:00:03Z" },
    ];
    const first = packRegions(start).children!;
    const moved = start.map((r) => ({ ...r, x: first.find((p) => p.id === r.id)!.x!, y: first.find((p) => p.id === r.id)!.y! }));
    const second = packRegions(moved).children!;
    expect(second.map((r) => [r.id, r.x, r.y])).toEqual(first.map((r) => [r.id, r.x, r.y]));
    const height = (rs: typeof first) => Math.max(...rs.map((r) => r.y! + r.height!));
    expect(height(second)).toBe(height(first));
  });
});
