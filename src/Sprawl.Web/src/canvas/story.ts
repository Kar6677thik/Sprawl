import type { CanvasDocument, StepKind, StepMark, Walkthrough, WalkthroughChapter } from "../api/types";
import { litFor } from "./walkthrough";

/**
 * How a walkthrough plays: the steps as written, plus a generated "meet the parts" opening (pre-training: name the parts
 * before the story) and a numbered recap (the whole path, the still picture that survives a screenshot).
 * Pure functions of the document and the walkthrough, so the canvas, a share link and an export play the same story.
 */
export interface PlayStep {
  text: string;
  highlight: string[];
  marks: StepMark[];
  kind: StepKind | null;
  reveal: string[];
  notes: string | null;
  camera: "fit" | "hold" | "overview";
  goto: string | null;
  /** The written step this plays (an index into walkthrough.steps), or a generated one. */
  source: number | "intro" | "recap";
}

type Doc = Pick<CanvasDocument, "cards" | "regions" | "connections">;

/** Walkthroughs this long get a generated opening; any with three or more steps get a recap. */
const INTRO_FROM = 5;
const RECAP_FROM = 3;

export function playSteps(doc: Doc, walkthrough: Walkthrough): PlayStep[] {
  const written: PlayStep[] = walkthrough.steps.map((s, i) => ({
    text: s.text,
    highlight: [...(s.highlight ?? [])],
    marks: [...(s.marks ?? [])],
    kind: s.kind ?? null,
    reveal: [...(s.reveal ?? [])],
    notes: s.notes ?? null,
    camera: s.camera ?? (s.kind === "note" ? "hold" : s.kind === "intro" || s.kind === "conclusion" ? "overview" : "fit"),
    goto: s.goto ?? null,
    source: i,
  }));
  if (written.length === 0) return written;
  const touched = touchedBy(walkthrough);
  const steps = [...written];
  if (written.length >= INTRO_FROM && written[0]!.kind !== "intro") {
    steps.unshift({
      text: introText(doc, touched),
      highlight: touched,
      marks: [],
      kind: "intro",
      reveal: [],
      notes: null,
      camera: "overview",
      goto: null,
      source: "intro",
    });
  }
  if (written.length >= RECAP_FROM && written[written.length - 1]!.kind !== "conclusion") {
    steps.push({
      text: "Recap: the whole path, numbered in the order the tour took it.",
      highlight: touched,
      marks: [],
      kind: "conclusion",
      reveal: [],
      notes: null,
      camera: "overview",
      goto: null,
      source: "recap",
    });
  }
  return steps;
}

/** Everything any step names (highlights, marks and reveals), in first-mention order. */
export function touchedBy(walkthrough: Walkthrough): string[] {
  const seen = new Set<string>();
  for (const s of walkthrough.steps)
    for (const id of [...(s.highlight ?? []), ...(s.marks ?? []).map((m) => m.target), ...(s.reveal ?? [])]) seen.add(id);
  return [...seen];
}

/** "This tour covers 4 parts: Browser, API, Cache and Database." Regions when the tour spans several, else the items. */
export function introText(doc: Doc, ids: readonly string[]): string {
  const cards = new Map(doc.cards.map((c) => [c.id, c]));
  const regions = new Map(doc.regions.map((r) => [r.id, r]));
  const topOf = (id: string): string | null => {
    const regionId = cards.get(id)?.regionId ?? (regions.has(id) ? id : null);
    if (!regionId) return null;
    return regions.get(regionId)?.parentId ?? regionId;
  };
  const tops = [...new Set(ids.map(topOf).filter((r): r is string => r !== null))];
  const names = tops.length > 1
    ? tops.map((id) => regions.get(id)?.title ?? "")
    : ids.filter((id) => !id.startsWith("cx_")).map((id) => cards.get(id)?.title ?? regions.get(id)?.title ?? "");
  const list = names.filter((n) => n.length > 0);
  if (list.length === 0) return "Here is what this tour is about.";
  const shown = list.slice(0, 8);
  const rest = list.length - shown.length;
  const joined = shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")}${rest > 0 ? ", " : " and "}${shown[shown.length - 1]}`;
  return `This tour covers ${list.length} ${tops.length > 1 ? "areas" : "parts"}: ${joined}${rest > 0 ? ` and ${rest} more` : ""}.`;
}

/** Items revealed by a step after this one: hidden now, so the picture builds up. The opening hides them all. */
export function hiddenAt(doc: Doc, steps: readonly PlayStep[], index: number): Set<string> {
  const current = steps[index];
  if (!current || current.source === "recap") return new Set();
  const later = steps.filter((s, i) => (current.source === "intro" ? true : i > index) && s.reveal.length > 0).flatMap((s) => s.reveal);
  const shownSoFar = new Set(current.source === "intro" ? [] : steps.slice(0, index + 1).flatMap((s) => s.reveal));
  const ids = later.filter((id) => !shownSoFar.has(id));
  if (ids.length === 0) return new Set();
  // A revealed connection hides only itself: its ends may already be on show. Cards and regions hide with everything touching them.
  const hidden = new Set(litFor(doc, ids.filter((id) => !id.startsWith("cx_"))).nodes);
  for (const id of ids) if (id.startsWith("cx_")) hidden.add(id);
  for (const c of doc.connections) if (hidden.has(c.sourceId) || hidden.has(c.targetId)) hidden.add(c.id);
  return hidden;
}

/** Items revealed exactly at this step: they arrive with a short fade. */
export function arrivingAt(doc: Doc, steps: readonly PlayStep[], index: number): Set<string> {
  const step = steps[index];
  if (!step || step.reveal.length === 0) return new Set();
  const arriving = new Set(litFor(doc, step.reveal.filter((id) => !id.startsWith("cx_"))).nodes);
  for (const id of step.reveal) if (id.startsWith("cx_")) arriving.add(id);
  return arriving;
}

/** One lit connection's cue: when its colour starts to travel (ms after the step begins), and whether a packet rides it. */
export interface EdgeCue {
  delay: number;
  packet: boolean;
  /** Its number in the recap: the order in which the tour first lit it. */
  number?: number;
}

export const SPREAD_MS = 520;

/**
 * Lit connections in flow order: the colour travels from where the step starts, hop by hop, so the eye follows the path
 * (Boucheix and Lowe's continuous cue beat arrows). Connections named in the step keep the order they are named in;
 * the rest follow breadth-first from the lit items nothing lit points at. Parallel and alternate steps light together.
 */
export function cuesFor(doc: Doc, step: PlayStep, litEdges: ReadonlySet<string>, stepKey: number, numbers?: ReadonlyMap<string, number>): Map<string, EdgeCue> {
  const cues = new Map<string, EdgeCue>();
  const edges = doc.connections.filter((c) => litEdges.has(c.id));
  if (edges.length === 0) return cues;
  const together = step.kind === "parallel" || step.kind === "alternate" || step.kind === "intro" || step.kind === "conclusion";
  const packet = step.kind === "message";
  void stepKey;
  const named = step.highlight.filter((id) => id.startsWith("cx_") && litEdges.has(id));
  const depth = new Map<string, number>();
  if (!together) {
    named.forEach((id, i) => depth.set(id, i));
    const rest = edges.filter((e) => !depth.has(e.id));
    if (rest.length > 0) {
      const base = named.length;
      const incoming = new Set(rest.map((e) => e.targetId));
      let frontier = new Set(rest.filter((e) => !incoming.has(e.sourceId)).map((e) => e.sourceId));
      if (frontier.size === 0) frontier = new Set([rest[0]!.sourceId]); // a cycle: start anywhere, in a stable place
      const seenNodes = new Set(frontier);
      let level = 0;
      while (depth.size < edges.length && frontier.size > 0) {
        const next = new Set<string>();
        for (const e of rest) {
          if (depth.has(e.id) || !frontier.has(e.sourceId)) continue;
          depth.set(e.id, base + level);
          if (!seenNodes.has(e.targetId)) { seenNodes.add(e.targetId); next.add(e.targetId); }
        }
        level++;
        frontier = next;
      }
      for (const e of rest) if (!depth.has(e.id)) depth.set(e.id, base + level); // unreachable: after everything else
    }
  }
  for (const e of edges) {
    const n = numbers?.get(e.id);
    cues.set(e.id, { delay: together ? 0 : (depth.get(e.id) ?? 0) * SPREAD_MS * 0.8, packet, ...(n !== undefined ? { number: n } : {}) });
  }
  return cues;
}

/** Recap numbers: each connection's order of first appearance across the tour's steps (by lit flow order within a step). */
export function recapNumbers(doc: Doc, steps: readonly PlayStep[]): Map<string, number> {
  const numbers = new Map<string, number>();
  steps.forEach((step, i) => {
    if (step.source === "intro" || step.source === "recap" || step.kind === "conclusion") return;
    const lit = litFor(doc, [...step.highlight, ...step.marks.map((m) => m.target)]);
    const cues = [...cuesFor(doc, step, lit.edges, i)].sort((a, b) => a[1].delay - b[1].delay);
    for (const [id] of cues) if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
  });
  return numbers;
}

/** Where a play index sits among chapters: "Chapter 2 · 3 / 6". Generated steps belong to the first and last chapters. */
export function chapterAt(walkthrough: Walkthrough, steps: readonly PlayStep[], index: number):
  { index: number; title: string; position: number; count: number; chapters: { title: string; start: number }[] } | null {
  const chapters = walkthrough.chapters ?? [];
  if (chapters.length === 0) return null;
  const starts = chapters.map((c: WalkthroughChapter) => ({ title: c.title, start: Math.max(0, steps.findIndex((s) => s.source === c.step)) }));
  if (steps[0]?.source === "intro") starts[0] = { ...starts[0]!, start: 0 };
  let at = 0;
  for (let i = 0; i < starts.length; i++) if (index >= starts[i]!.start) at = i;
  const start = starts[at]!.start;
  const end = at + 1 < starts.length ? starts[at + 1]!.start : steps.length;
  return { index: at, title: starts[at]!.title, position: index - start + 1, count: end - start, chapters: starts };
}

/** How long autoplay rests on a step: longer captions need longer (Storylane: under 2 s rushes, over 8 s loses people). */
export function dwellMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(3000, Math.min(9000, 2200 + words * 260));
}

export function minutesFor(walkthrough: Walkthrough): number {
  const ms = walkthrough.steps.reduce((sum, s) => sum + dwellMs(s.text) + 1200, 0);
  return Math.max(1, Math.round(ms / 60000));
}

/** Camera move length: scaled to how far the view travels (Carbon: 400-700 ms for expressive moves), never a drag. */
export function cameraMs(distance: number, viewDiagonal: number): number {
  const ratio = viewDiagonal > 0 ? distance / viewDiagonal : 1;
  return Math.round(Math.max(400, Math.min(700, 400 + ratio * 300)));
}

/** Expressive ease-in-out (Carbon's cubic-bezier(0.4, 0.14, 0.3, 1)), solved for x by bisection. */
export function expressive(t: number): number {
  const [x1, y1, x2, y2] = [0.4, 0.14, 0.3, 1];
  const bez = (a: number, b: number, s: number) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  let lo = 0, hi = 1, s = t;
  for (let i = 0; i < 24; i++) {
    s = (lo + hi) / 2;
    if (bez(x1, x2, s) < t) lo = s; else hi = s;
  }
  return bez(y1, y2, s);
}

/** A step's address: ?w=<walkthrough>&s=<step, from 1>. Copying the address bar shares the moment. */
export function stepFromUrl(search: string): { walkthrough: string; step: number } | null {
  const params = new URLSearchParams(search);
  const walkthrough = params.get("w");
  if (!walkthrough || !/^wt_[0-9a-z]{8}$/.test(walkthrough)) return null;
  const step = Number.parseInt(params.get("s") ?? "1", 10);
  return { walkthrough, step: Number.isFinite(step) && step >= 1 ? step - 1 : 0 };
}

export function withStep(search: string, walk: { walkthrough: string; step: number } | null): string {
  const params = new URLSearchParams(search);
  params.delete("w");
  params.delete("s");
  if (walk) { params.set("w", walk.walkthrough); params.set("s", String(walk.step + 1)); }
  const text = params.toString();
  return text ? `?${text}` : "";
}
