import { describe, expect, it } from "vitest";
import type { Walkthrough, WalkthroughStep } from "../api/types";
import { card, documentOf, edge, region } from "./fixtures";
import { cameraMs, chapterAt, cuesFor, dwellMs, expressive, hiddenAt, introText, playSteps, recapNumbers, stepFromUrl, withStep } from "./story";
import { litFor } from "./walkthrough";

// Browser → API → (Cache, Database), and the API also calls Audit.
const doc = documentOf({
  regions: [region("rg_00000001", { layout: "flow-right", title: "Reads" }), region("rg_00000002", { title: "Ops" })],
  cards: [
    card("cd_00000001", "rg_00000001", { title: "Browser" }), card("cd_00000002", "rg_00000001", { title: "API" }),
    card("cd_00000003", "rg_00000001", { title: "Cache" }), card("cd_00000004", "rg_00000001", { title: "Database" }),
    card("cd_00000005", "rg_00000002", { title: "Audit" }),
  ],
  connections: [
    edge("cx_00000001", "cd_00000001", "cd_00000002"),
    edge("cx_00000002", "cd_00000002", "cd_00000003"),
    edge("cx_00000003", "cd_00000002", "cd_00000004"),
    edge("cx_00000004", "cd_00000002", "cd_00000005"),
  ],
});

const tour = (steps: WalkthroughStep[], extra: Partial<Walkthrough> = {}): Walkthrough => ({
  id: "wt_00000001", regionId: "rg_00000001", title: "Tour", steps, createdBy: "ai", createdAt: "", updatedAt: "", ...extra,
});
const all = ["cd_00000001", "cd_00000002", "cd_00000003", "cd_00000004"];

describe("play steps", () => {
  it("open long tours by naming the parts and close them with a recap", () => {
    const steps = playSteps(doc, tour(Array.from({ length: 5 }, (_, i) => ({ text: `Step ${i}`, highlight: [all[i % 4]!] }))));
    expect(steps.map((s) => s.source)).toEqual(["intro", 0, 1, 2, 3, 4, "recap"]);
    expect(steps[0]!.text).toBe("This tour covers 4 parts: Browser, API, Cache and Database.");
    expect(steps[0]!.camera).toBe("overview");
  });

  it("keep short tours as written, and respect an authored intro or conclusion", () => {
    expect(playSteps(doc, tour([{ text: "a" }, { text: "b" }])).map((s) => s.source)).toEqual([0, 1]);
    const authored = playSteps(doc, tour([{ text: "a", kind: "intro" }, { text: "b" }, { text: "c" }, { text: "d" }, { text: "e", kind: "conclusion" }]));
    expect(authored.map((s) => s.source)).toEqual([0, 1, 2, 3, 4]);
    expect(authored[0]!.camera).toBe("overview");
    expect(playSteps(doc, tour([{ text: "x", kind: "note" }]))[0]!.camera).toBe("hold");
  });

  it("name areas rather than cards when the tour spans regions", () => {
    expect(introText(doc, ["cd_00000001", "cd_00000005"])).toBe("This tour covers 2 areas: Reads and Ops.");
  });
});

describe("reveals", () => {
  const steps = playSteps(doc, tour([
    { text: "API", highlight: ["cd_00000002"] },
    { text: "Cache arrives", reveal: ["cd_00000003"] },
    { text: "Database arrives", reveal: ["cd_00000004"] },
  ]));

  it("hide what a later step reveals, with its connections", () => {
    expect([...hiddenAt(doc, steps, 0)].sort()).toEqual(["cd_00000003", "cd_00000004", "cx_00000002", "cx_00000003"]);
    expect([...hiddenAt(doc, steps, 1)].sort()).toEqual(["cd_00000004", "cx_00000003"]);
    expect(hiddenAt(doc, steps, 2).size).toBe(0);
    expect(hiddenAt(doc, steps, 3).size).toBe(0); // the recap shows everything
  });

  it("hide only the connection when a later step reveals one, never the cards at its ends", () => {
    const wired = playSteps(doc, tour([
      { text: "Browser and API", highlight: ["cd_00000001", "cd_00000002"] },
      { text: "Now they talk", reveal: ["cx_00000001"] },
    ]));
    expect([...hiddenAt(doc, wired, 0)]).toEqual(["cx_00000001"]);
  });
});

describe("cues", () => {
  it("travel hop by hop from where the flow starts", () => {
    const step = playSteps(doc, tour([{ text: "go", highlight: all, kind: "message" }]))[0]!;
    const cues = cuesFor(doc, step, litFor(doc, all).edges, 0);
    expect(cues.get("cx_00000001")).toEqual({ delay: 0, packet: true });
    expect(cues.get("cx_00000002")!.delay).toBeGreaterThan(0);
    expect(cues.get("cx_00000002")!.delay).toBe(cues.get("cx_00000003")!.delay);
  });

  it("keep the order connections are named in, and light parallel paths together", () => {
    const named = playSteps(doc, tour([{ text: "go", highlight: ["cx_00000003", "cx_00000001"] }]))[0]!;
    const cues = cuesFor(doc, named, litFor(doc, named.highlight).edges, 0);
    expect(cues.get("cx_00000003")!.delay).toBe(0);
    expect(cues.get("cx_00000001")!.delay).toBeGreaterThan(0);
    const parallel = { ...named, kind: "parallel" as const };
    expect([...cuesFor(doc, parallel, litFor(doc, named.highlight).edges, 0).values()].every((c) => c.delay === 0)).toBe(true);
  });

  it("number the recap in the order the tour first took each connection", () => {
    const steps = playSteps(doc, tour([
      { text: "1", highlight: ["cd_00000002", "cd_00000004"] },
      { text: "2", highlight: ["cd_00000001", "cd_00000002"] },
      { text: "3", highlight: ["cd_00000002", "cd_00000004"] },
    ]));
    expect([...recapNumbers(doc, steps)]).toEqual([["cx_00000003", 1], ["cx_00000001", 2]]);
  });
});

describe("chapters and pacing", () => {
  it("place a step in its chapter, counting generated steps with the first and last", () => {
    const w = tour(Array.from({ length: 6 }, (_, i) => ({ text: `${i}` })), { chapters: [{ title: "Start", step: 0 }, { title: "Later", step: 3 }] });
    const steps = playSteps(doc, w);
    expect(chapterAt(w, steps, 0)).toMatchObject({ index: 0, title: "Start", position: 1, count: 4 });
    expect(chapterAt(w, steps, 4)).toMatchObject({ index: 1, title: "Later", position: 1, count: 4 });
    expect(chapterAt(tour([{ text: "x" }]), playSteps(doc, tour([{ text: "x" }])), 0)).toBeNull();
  });

  it("rest longer on longer captions, within bounds", () => {
    expect(dwellMs("short")).toBe(3000);
    expect(dwellMs("word ".repeat(100))).toBe(9000);
    expect(cameraMs(0, 1000)).toBe(400);
    expect(cameraMs(5000, 1000)).toBe(700);
  });

  it("ease expressively from 0 to 1", () => {
    expect(expressive(0)).toBeCloseTo(0, 3);
    expect(expressive(1)).toBeCloseTo(1, 3);
    expect(expressive(0.5)).toBeGreaterThan(0.5);
  });
});

describe("step addresses", () => {
  it("round-trip through the query string, keeping other parameters", () => {
    expect(stepFromUrl("?w=wt_0000000a&s=3")).toEqual({ walkthrough: "wt_0000000a", step: 2 });
    expect(stepFromUrl("?w=nope&s=3")).toBeNull();
    expect(stepFromUrl("?w=wt_0000000a&s=-4")).toEqual({ walkthrough: "wt_0000000a", step: 0 });
    expect(withStep("?focus=cd_1", { walkthrough: "wt_0000000a", step: 0 })).toBe("?focus=cd_1&w=wt_0000000a&s=1");
    expect(withStep("?w=wt_0000000a&s=2", null)).toBe("");
  });
});
