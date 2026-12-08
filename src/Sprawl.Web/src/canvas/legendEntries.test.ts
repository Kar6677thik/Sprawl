import { describe, expect, it } from "vitest";
import { legendFor } from "./legendEntries";
import { card, documentOf, edge, region } from "./fixtures";

const doc = documentOf({
  regions: [region("rg_d", { layout: "flow-right" }), region("rg_e", { layout: "flow-down" }), region("rg_notes")],
  cards: [
    card("cd_api", "rg_d", { title: "API", shape: "rounded" }),
    card("cd_db", "rg_d", { title: "Orders DB", shape: "cylinder" }),
    card("cd_bus", "rg_d", { title: "Bus", shape: "queue" }),
    card("cd_x", "rg_e", { title: "Only rectangles" }),
    card("cd_note", "rg_notes", { title: "Plain card" }),
  ],
  connections: [
    edge("cx_1", "cd_api", "cd_db", { kind: "leads-to", label: "write" }),
    edge("cx_2", "cd_api", "cd_bus", { kind: "leads-to", label: "OrderPlaced", line: "dashed" }),
  ],
});

describe("legendFor", () => {
  it("explains the shapes and line styles a diagram uses, with its own titles and labels as examples", () => {
    const entries = legendFor(doc, null);
    expect(entries.filter((e) => e.kind === "shape").map((e) => [e.label, e.examples])).toEqual([
      ["Box", ["Only rectangles"]], ["Rounded box", ["API"]], ["Data store", ["Orders DB"]], ["Queue", ["Bus"]],
    ]);
    expect(entries.filter((e) => e.kind === "line").map((e) => [e.label, e.examples])).toEqual([["Solid", ["write"]], ["Dashed", ["OrderPlaced"]]]);
  });

  it("says nothing where there is no difference to explain", () => {
    expect(legendFor(doc, new Set(["rg_e"]))).toEqual([]);
  });

  it("keys the step's scenario marks, using the mark's note or the item's title", () => {
    const marks = new Map([["cd_db", { target: "cd_db", state: "down" as const }], ["cx_1", { target: "cx_1", state: "slow" as const, note: "p99 2s" }]]);
    const entries = legendFor(doc, new Set(["rg_e"]), marks);
    expect(entries).toEqual([
      { kind: "mark", state: "down", label: "Down", examples: ["Orders DB"] },
      { kind: "mark", state: "slow", label: "Slow", examples: ["p99 2s"] },
    ]);
  });
});
