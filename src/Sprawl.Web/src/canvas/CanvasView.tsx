import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyNodeChanges, Background, ConnectionLineType, ConnectionMode, ReactFlow, ReactFlowProvider, useReactFlow, useStore, type Connection as FlowConnection, type Node, type NodeChange } from "@xyflow/react";
import { api } from "../api/client";
import type { CanvasDocument, CardKind, LayoutItem } from "../api/types";
import { navigate } from "../router";
import { applyTheme, nextTheme, readTheme } from "../theme/theme";
import { Palette, type PaletteEntry, type PaletteMode } from "../palette/Palette";
import { CardPanel } from "./CardPanel";
import { Composer, type ComposerMode } from "./Composer";
import { edgeTypes } from "./edges";
import { absolute, diagramMembers, LINK_EDGE_PREFIX, loopMembers, toBundleEdges, toEdges, toLinkEdges, toNodes, type SprawlNode } from "./flow";
import { loopBadges } from "./loops";
import { ShareDialog } from "./ShareDialog";
import { MermaidDialog, type MermaidDraft } from "./MermaidDialog";
import { isDiagram, type RegionLayout } from "../api/types";
import { regionAt, relativeTo } from "./geometry";
import { HistoryPanel } from "./HistoryPanel";
import { InsightsPanel } from "./InsightsPanel";
import { ReviewPanel } from "./ReviewPanel";
import { Replay } from "./Replay";
import { DrawLayer, INK_TINTS, type InkTint } from "./DrawLayer";
import type { Stroke } from "./ink";
import { LinkContext, type LinkActions } from "./parts";
import { LinkIndex, mayBeExternal } from "./semantics";
import { warmTidy } from "./tidy";
import { WidgetUrlContext, DetailContext, LoopContext, MarkContext, nodeTypes, WalkthroughContext, ZoomLevelContext } from "./nodes";
import { Player, type Box } from "./Player";
import { Intro } from "./Intro";
import { Legend } from "./Legend";
import { legendFor } from "./legendEntries";
import { PresenterWindow } from "./PresenterWindow";
import { litFor, marksOf, walkthroughsOf } from "./walkthrough";
import { arrivingAt, cameraMs, cuesFor, dwellMs, expressive, hiddenAt, playSteps, recapNumbers, stepFromUrl, touchedBy, withStep, type PlayStep } from "./story";
import type { Cue } from "./edges";
import { useMotion } from "./motion";
import { diagramRoutes, RouteContext } from "./routing";
import { useLivePublisher, useLiveViewer } from "./live";
import type { LiveState } from "../api/types";
import { Shortcuts } from "./Shortcuts";
import type { CanvasController } from "./useCanvas";
import { LEVEL_ZOOM, levelFor, type ZoomLevel } from "./zoom";

/** Saved palette searches, per canvas and per browser: they are a view preference, not canvas content. */
const savedKey = (canvasId: string) => `sprawl:saved-searches:${canvasId}`;
function readSaved(canvasId: string): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(savedKey(canvasId)) ?? "[]");
    return Array.isArray(value) ? value.filter((q): q is string => typeof q === "string").slice(0, 20) : [];
  } catch { return []; }
}
function writeSaved(canvasId: string, queries: string[]) {
  try { window.localStorage.setItem(savedKey(canvasId), JSON.stringify(queries)); } catch { /* storage full or blocked: keep it in memory */ }
}

/** Quick captures land here (the server creates the region on first use); Claude's triage_inbox prompt sorts it. */
const INBOX = "Inbox";
const CAPTURE = { kind: "card" as const, where: `in ${INBOX}`, region: INBOX, capture: true };

interface Props {
  canvas: CanvasController;
  initialFocus?: string | null;
  /** A share link's view: look, zoom, play walkthroughs and present; nothing that changes the canvas or reaches beyond it. */
  readOnly?: boolean;
  /** Where a widget card's page is served from (share links use their own, scoped address). */
  widgetUrl?: (cardId: string, theme: string) => string;
  /** Open on the tour's intro (share links): its chapters, one action to start, and a way to just look. */
  intro?: boolean;
  /** A share link's token: follow the owner when they present live. */
  follow?: string;
}

export function CanvasView(props: Props) {
  return (
    <ReactFlowProvider>
      <Flow {...props} />
    </ReactFlowProvider>
  );
}

type Panel = { kind: "card"; id: string } | { kind: "history" } | { kind: "insights" } | { kind: "review" } | null;
type Composing = (ComposerMode & { region?: string; at?: { x: number; y: number }; capture?: boolean }) | null;

function Flow({ canvas, initialFocus, readOnly = false, widgetUrl, intro = false, follow }: Props) {
  // While replaying history the view draws a past, read-only state instead of the live document.
  const [replaying, setReplaying] = useState(false);
  const [pastDoc, setPastDoc] = useState<CanvasDocument | null>(null);
  const doc = (replaying ? pastDoc : null) ?? canvas.doc!;
  const [level, setLevel] = useState<ZoomLevel>("mid");
  const [nodes, setNodes] = useState<SprawlNode[]>(() => toNodes(doc, canvas.fresh));
  const [panel, setPanel] = useState<Panel>(null);
  const [palette, setPalette] = useState<PaletteMode | null>(null);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [composing, setComposing] = useState<Composing>(null);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const [presenting, setPresenting] = useState<number | null>(null);
  /** The walkthrough playing, its step (in play order) and, after a goto, where to return. */
  const [walking, setWalking] = useState<{ id: string; step: number; back: { id: string; step: number }[] } | null>(null);
  const [wandered, setWandered] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [motion, setMotion] = useMotion();
  const [quiz, setQuiz] = useState<{ regionId: string; revealed: ReadonlySet<string> } | null>(null);
  const [sketch, setSketch] = useState(() => localStorage.getItem("sprawl.sketch") === "1");
  const [ink, setInk] = useState<{ tint: InkTint; width: number } | null>(null);
  const [mermaidDraft, setMermaidDraft] = useState<(MermaidDraft & { near?: string }) | null>(null);
  const [sharing, setSharing] = useState(false);
  const dragging = useRef(false);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const focusedInitial = useRef(false);
  const flow = useReactFlow();

  // The document is the truth; keep local selection, but never yank a node out from under an active drag.
  useEffect(() => {
    if (dragging.current) return;
    setNodes((previous) => {
      const selected = new Set(previous.filter((node) => node.selected).map((node) => node.id));
      return toNodes(doc, canvas.fresh, level).map((node) => (selected.has(node.id) ? { ...node, selected: true } : node));
    });
  }, [doc, canvas.fresh, level]);

  const linkIndex = useMemo(() => new LinkIndex(doc), [doc]);
  const textLinks = useMemo(() => linkIndex.links(doc), [doc, linkIndex]);
  const members = useMemo(() => diagramMembers(doc), [doc]);
  const looped = useMemo(() => loopMembers(doc), [doc]);
  const badges = useMemo(() => loopBadges(doc), [doc]);
  const routes = useMemo(() => diagramRoutes(doc), [doc]);
  const edges = useMemo(() => [...toEdges(doc.connections, level, members, looped), ...toLinkEdges(textLinks, doc.connections, level), ...toBundleEdges(doc, level)], [doc, level, looped, members, textLinks]);

  /** Dragging from one node's port to another connects them: an arrow inside a diagram, a plain relation elsewhere. */
  const onConnect = useCallback((link: FlowConnection) => {
    if (!link.source || !link.target || link.source === link.target || replaying) return;
    const both = members.has(link.source) && members.has(link.target);
    void canvas.write([{ type: "connect", from: link.source, to: link.target, kind: both ? "leads-to" : "relates" }], [link.source, link.target]);
  }, [canvas, members, replaying]);
  const onNodesChange = useCallback((changes: NodeChange<SprawlNode>[]) => {
    setNodes((current) => applyNodeChanges(changes, current));
    const resized = changes.filter((c): c is Extract<NodeChange<SprawlNode>, { type: "dimensions" }> => c.type === "dimensions" && c.resizing === false && !!c.dimensions);
    if (resized.length === 0 || replaying) return;
    const items = resized.map((c) => {
      const node = flow.getNode(c.id);
      return { id: c.id, x: Math.round(node?.position.x ?? 0), y: Math.round(node?.position.y ?? 0), w: Math.round(c.dimensions!.width), h: Math.round(c.dimensions!.height) };
    });
    void canvas.move(items);
  }, [canvas, flow, replaying]);

  /** Centre an item at reading zoom (works from the zoomed-out map, where cards are not nodes). */
  const focus = useCallback((id: string) => {
    const rect = absolute(doc, id);
    if (!rect) return;
    const zoom = id.startsWith("rg_") ? Math.min(1, Math.max(0.35, Math.min(window.innerWidth / (rect.w + 160), window.innerHeight / (rect.h + 200)))) : 1;
    void flow.setCenter(rect.x + rect.w / 2, rect.y + rect.h / 2, { zoom, duration: 350 });
    setNodes((current) => current.map((node) => ({ ...node, selected: node.id === id })));
  }, [doc, flow]);

  const openCard = useCallback((id: string) => { focus(id); setPanel({ kind: "card", id }); }, [focus]);

  /** From a panel: a card opens in the panel, a region is focused. */
  const openOrFocus = useCallback((id: string) => (id.startsWith("cd_") ? openCard(id) : focus(id)), [focus, openCard]);

  const openPalette = useCallback((mode: PaletteMode, query = "") => { setPaletteQuery(query); setPalette(mode); }, []);
  const showTag = useCallback((tag: string) => openPalette("canvas", `#${tag}`), [openPalette]);

  /** `[[links]]` open their card; a link naming no card yet offers to create it beside the card that links to it. */
  const linkActions = useMemo<LinkActions>(() => ({
    open: (target) => {
      const found = linkIndex.resolve(target);
      if (found) { openCard(found.id); return; }
      if (mayBeExternal(target)) {
        void api.resolveLink(doc.meta.id, target).then(
          (hit) => navigate(`/c/${hit.canvasId}?focus=${hit.cardId}`),
          () => canvas.say(`No card matches [[${target}]] on any canvas.`));
        return;
      }
      const from = panel?.kind === "card" ? doc.cards.find((c) => c.id === panel.id) : undefined;
      canvas.say(`No card called "${target}" yet.`, { action: { label: "Create it", run: () => void canvas.write([{
        type: "addCard", ref: "new", kind: "note", title: target, ...(from?.regionId ? { region: from.regionId } : {}),
      }], []).then((result) => { const id = result?.refs["new"]; if (id) window.setTimeout(() => openCard(id), 300); }) } });
    },
    tag: showTag,
    exists: (target) => linkIndex.resolve(target) !== undefined || mayBeExternal(target),
  }), [canvas, doc.cards, doc.meta.id, linkIndex, openCard, panel, showTag]);

  useEffect(() => {
    if (focusedInitial.current || !initialFocus) return;
    focusedInitial.current = true;
    window.setTimeout(() => (initialFocus.startsWith("cd_") ? openCard(initialFocus) : focus(initialFocus)), 50);
  }, [focus, initialFocus, openCard]);

  useEffect(() => {
    const idle = window.setTimeout(warmTidy, 1500);
    return () => window.clearTimeout(idle);
  }, []);

  const onNodeDragStart = useCallback(() => { dragging.current = true; }, []);
  /** Dropping a card inside another region moves it there; dropping it on open canvas makes it a loose card. */
  const onNodeDragStop = useCallback((_event: unknown, _node: Node, dragged: Node[]) => {
    dragging.current = false;
    const draggedIds = new Set(dragged.map((n) => n.id));
    const items: LayoutItem[] = dragged.map((node) => {
      const item: LayoutItem = { id: node.id, x: Math.round(node.position.x), y: Math.round(node.position.y) };
      const card = doc.cards.find((c) => c.id === node.id);
      if (!card || (card.regionId && draggedIds.has(card.regionId))) return item;
      const internal = flow.getInternalNode(node.id);
      if (!internal) return item;
      const topLeft = internal.internals.positionAbsolute;
      const target = regionAt(doc, { x: topLeft.x + card.w / 2, y: topLeft.y + card.h / 2 });
      if (target === card.regionId) return item;
      const position = relativeTo(doc, target, topLeft);
      return { id: node.id, ...position, container: target ?? "canvas" };
    });
    void canvas.move(items);
  }, [canvas, doc, flow]);

  // Double-click zooms into a card's detail when it has one (Enter still opens its panel); otherwise it opens the card.
  const onNodeDoubleClick = useCallback((_event: unknown, node: Node) => {
    const detail = doc.cards.find((c) => c.id === node.id)?.detail;
    if (detail && doc.regions.some((r) => r.id === detail)) { focus(detail); return; }
    if (node.id.startsWith("cd_") && !replaying && !readOnly) setPanel({ kind: "card", id: node.id });
    else focus(node.id);
  }, [doc.cards, doc.regions, focus, readOnly, replaying]);

  const detailContext = useMemo(() => {
    const owners = new Map<string, { id: string; title: string }>();
    for (const card of doc.cards) if (card.detail) owners.set(card.detail, { id: card.id, title: card.title });
    return { open: (regionId: string) => focus(regionId), owners, back: (cardId: string) => focus(cardId) };
  }, [doc.cards, focus]);

  const selection = useCallback(() => ({
    nodes: flow.getNodes().filter((n) => n.selected).map((n) => n.id),
    edges: flow.getEdges().filter((e) => e.selected).map((e) => e.id),
  }), [flow]);

  /** Where a new card goes: into the selected region (or the selected card's region), else under the cursor. */
  const startCard = useCallback(() => {
    const selected = selection().nodes[0];
    const region = selected?.startsWith("rg_") ? selected : doc.cards.find((c) => c.id === selected)?.regionId ?? undefined;
    if (region) {
      setComposing({ kind: "card", where: `in ${doc.regions.find((r) => r.id === region)?.title ?? "region"}`, region });
      return;
    }
    const screen = pointer.current ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const point = flow.screenToFlowPosition(screen);
    const target = regionAt(doc, point);
    setComposing({
      kind: "card",
      where: target ? `in ${doc.regions.find((r) => r.id === target)?.title}` : "here",
      ...(target ? { region: target } : {}),
      at: relativeTo(doc, target, point),
    });
  }, [doc, flow, selection]);

  const createCard = useCallback(async (title: string, kind: CardKind) => {
    const target = composing;
    setComposing(null);
    if (!target || target.kind !== "card") return;
    // A selected region gets an auto-placed card; a card dropped "here" on the canvas or in a region keeps that spot.
    const inDiagram = target.region !== undefined && isDiagram(doc.regions.find((r) => r.id === target.region)?.layout);
    const result = await canvas.write([{
      type: "addCard", ref: "new", kind, title,
      ...(inDiagram ? { shape: kind === "question" ? "diamond" as const : "rounded" as const } : {}),
      ...(target.region ? { region: target.region } : {}),
      ...(target.at ? { at: target.at } : {}),
    }], []);
    const id = result?.refs["new"];
    // Capture keeps the composer open for the next thought; a normal quick-add opens the new card.
    if (target.capture) { if (id) canvas.say(`Captured to ${INBOX}.`, { focus: id }); setComposing({ ...target }); }
    else if (id) setPanel({ kind: "card", id });
  }, [canvas, composing, doc.regions]);

  const createRegion = useCallback(async (title: string) => {
    setComposing(null);
    const result = await canvas.write([{ type: "addRegion", ref: "new", title }], []);
    const id = result?.refs["new"];
    if (id) window.setTimeout(() => focus(id), 400);
  }, [canvas, focus]);

  const deleteSelection = useCallback(() => {
    const { nodes: ids, edges: allEdges } = selection();
    const edgeIds = allEdges.filter((id) => !id.startsWith(LINK_EDGE_PREFIX));
    const cards = ids.filter((id) => id.startsWith("cd_"));
    const regions = ids.filter((id) => id.startsWith("rg_"));
    const sketches = ids.filter((id) => id.startsWith("sk_"));
    if (cards.length === 0 && edgeIds.length === 0 && regions.length === 0 && sketches.length === 0) return;
    // Regions are deleted only when empty (or emptied by this same delete); otherwise the server refuses.
    const emptyRegions = regions.filter((id) => doc.cards.every((c) => c.regionId !== id || cards.includes(c.id)) && !doc.regions.some((r) => r.parentId === id));
    if (regions.length > emptyRegions.length) canvas.say("Regions with cards are kept; move or delete their cards first.");
    if (cards.length === 0 && edgeIds.length === 0 && emptyRegions.length === 0 && sketches.length === 0) return;
    void canvas.write([
      ...(cards.length > 0 ? [{ type: "deleteCards" as const, ids: cards }] : []),
      ...(sketches.length > 0 ? [{ type: "deleteSketches" as const, ids: sketches }] : []),
      ...edgeIds.filter((id) => !id.startsWith(LINK_EDGE_PREFIX)).map((id) => ({ type: "disconnect" as const, id })),
      ...emptyRegions.map((id) => ({ type: "deleteRegion" as const, id })),
    ], [...cards, ...edgeIds, ...emptyRegions, ...sketches]).then((result) => {
      if (result?.changed) canvas.say(result.summary, { action: { label: "Undo", run: () => void canvas.undoVersion(result.version) } });
    });
    if (panel?.kind === "card" && cards.includes(panel.id)) setPanel(null);
  }, [canvas, doc.cards, doc.regions, panel, selection]);

  /** A finished stroke joins the region under its centre (so it moves with it), or stays loose on the canvas. */
  const addStroke = useCallback((stroke: Stroke) => {
    const region = regionAt(doc, { x: stroke.x + stroke.w / 2, y: stroke.y + stroke.h / 2 });
    const at = relativeTo(doc, region, { x: stroke.x, y: stroke.y });
    void canvas.write([{
      type: "addSketch", path: stroke.path, x: at.x, y: at.y, w: stroke.w, h: stroke.h, stroke: ink?.width ?? 2,
      ...(region ? { region } : {}), ...(ink?.tint ? { tint: ink.tint } : {}),
    }], []);
  }, [canvas, doc, ink]);

  // ---- Walkthroughs ------------------------------------------------------------------------------------------
  const walkthroughs = useMemo(() => walkthroughsOf(doc), [doc]);
  const walkRegions = useMemo(() => new Set(walkthroughs.map((w) => w.regionId)), [walkthroughs]);
  const active = walking ? walkthroughs.find((w) => w.id === walking.id) ?? null : null;
  const play = useMemo(() => (active ? playSteps(doc, active) : []), [active, doc]);
  const step: PlayStep | undefined = walking ? play[walking.step] : undefined;
  const marks = useMemo(() => marksOf(step?.marks), [step]);
  const lit = useMemo(() => step ? litFor(doc, [...step.highlight, ...marks.keys()]) : null, [doc, marks, step]);
  // Two tiers of fading (IcePanel): what the tour touches but this step does not stays half-present; the rest recedes.
  const near = useMemo(() => (active ? litFor(doc, touchedBy(active)) : null), [active, doc]);
  const hidden = useMemo(() => (walking && step ? hiddenAt(doc, play, walking.step) : null), [doc, play, step, walking]);
  const arriving = useMemo(() => (walking && step ? arrivingAt(doc, play, walking.step) : null), [doc, play, step, walking]);
  const numbers = useMemo(() => (step?.kind === "conclusion" ? recapNumbers(doc, play) : undefined), [doc, play, step]);
  const cues = useMemo(() => (step && lit && walking ? cuesFor(doc, step, lit.edges, walking.step, numbers) : null), [doc, lit, numbers, step, walking]);
  const [cueRound, setCueRound] = useState(0);
  const cueKey = walking ? `${walking.id}:${walking.step}:${cueRound}` : "";
  const quizzed = useMemo(() => {
    if (!quiz) return null;
    const inside = new Set([quiz.regionId, ...doc.regions.filter((r) => r.parentId === quiz.regionId).map((r) => r.id)]);
    return new Set(doc.cards.filter((c) => c.regionId && inside.has(c.regionId)).map((c) => c.id));
  }, [doc.cards, doc.regions, quiz]);
  const quizNodes = useMemo(() => !quizzed || !quiz ? nodes : nodes.map((node) => quizzed.has(node.id)
    ? { ...node, className: `${node.className ?? ""} ${quiz.revealed.has(node.id) ? "is-revealed" : "is-hidden"}` } : node), [nodes, quiz, quizzed]);
  const shownNodes = useMemo(() => !lit ? quizNodes : quizNodes.map((node) => {
    const mark = marks.get(node.id);
    const extra = `${mark ? ` mark-${mark.state}` : ""}${hidden?.has(node.id) ? " is-unrevealed" : ""}${arriving?.has(node.id) ? " is-arriving" : ""}`;
    if (node.type === "region") return lit.nodes.has(node.id) || extra ? { ...node, className: `${node.className ?? ""}${lit.nodes.has(node.id) ? " is-lit" : ""}${extra}` } : node;
    const tier = lit.nodes.has(node.id) ? "is-lit" : near?.nodes.has(node.id) ? "is-near" : "is-dim";
    return { ...node, className: `${node.className ?? ""} ${tier}${extra}` };
  }), [arriving, hidden, lit, marks, near, quizNodes]);
  // Connections between two different top-level regions run across everything in between, so they stay faint until a card or
  // region at either end is selected.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const onSelectionChange = useCallback(({ nodes: chosen }: { nodes: Node[] }) => {
    setPicked((before) => {
      const next = new Set(chosen.map((n) => n.id));
      return next.size === before.size && [...next].every((id) => before.has(id)) ? before : next;
    });
  }, []);
  const crossEdges = useMemo(() => {
    const regions = new Map(doc.regions.map((r) => [r.id, r]));
    const cards = new Map(doc.cards.map((c) => [c.id, c]));
    const top = (id: string) => {
      const regionId = cards.get(id)?.regionId ?? (regions.has(id) ? id : null);
      return regionId ? regions.get(regionId)?.parentId ?? regionId : null;
    };
    // Selecting a card, its own region (a group too) or its top-level region brings the connection back.
    const inside = (id: string, region: string | null) => !!region && (id === region || cards.get(id)?.regionId === region || top(id) === region);
    return edges.map((edge) => {
      if (edge.type === "bundle") return edge;
      const [a, b] = [top(edge.source), top(edge.target)];
      if (!a || !b || a === b) return edge;
      const active = [...picked].some((id) => id === edge.source || id === edge.target || inside(edge.source, id) || inside(edge.target, id));
      return { ...edge, className: `${edge.className ?? ""} is-cross${active ? " is-active" : ""}` };
    });
  }, [doc.cards, doc.regions, edges, picked]);
  const quizEdges = useMemo(() => !quizzed ? crossEdges : crossEdges.map((edge) => quizzed.has(edge.source) && quizzed.has(edge.target)
    ? { ...edge, className: `${edge.className ?? ""} is-quiz` } : edge), [crossEdges, quizzed]);
  // Lit connections carry a cue: colour that travels once in flow order (and a packet on message steps), then holds.
  // No marching dashes: continuous motion draws the eye without teaching, and costs frames on big canvases.
  const shownEdges = useMemo(() => !lit ? quizEdges : quizEdges.map((edge) => {
    if (hidden?.has(edge.id) || hidden?.has(edge.source) || hidden?.has(edge.target)) return { ...edge, className: `${edge.className ?? ""} is-unrevealed` };
    const mark = marks.get(edge.id);
    if (!mark && !lit.edges.has(edge.id)) return { ...edge, className: `${edge.className ?? ""} ${near?.edges.has(edge.id) ? "is-near" : "is-dim"}` };
    const cue = cues?.get(edge.id);
    const text = mark?.note ?? (typeof edge.label === "string" ? edge.label : undefined);
    const label = cue?.number !== undefined ? (text ? `${cue.number} · ${text}` : `${cue.number}`) : text;
    const data: Cue = { key: cueKey, delay: cue?.delay ?? 0, packet: !!cue?.packet && (!mark || mark.state === "hot" || mark.state === "slow"), motion };
    return {
      ...edge,
      ...(label ? { label } : {}),
      className: `${edge.className ?? ""} is-lit${mark ? ` mark-${mark.state}` : ""}${cue?.number !== undefined ? " is-numbered" : ""}`,
      data: { ...edge.data, cue: data },
    };
  }), [cueKey, cues, hidden, lit, marks, motion, near, quizEdges]);

  const toggleSketch = useCallback(() => setSketch((on) => { localStorage.setItem("sprawl.sketch", on ? "0" : "1"); return !on; }), []);

  const onNodeClick = useCallback((_event: unknown, node: Node) => {
    if (quiz && quizzed?.has(node.id)) { setQuiz({ ...quiz, revealed: new Set([...quiz.revealed, node.id]) }); return; }
    if (!connectFrom || replaying || node.id.startsWith("sk_")) return;
    if (node.id !== connectFrom) void canvas.write([{ type: "connect", from: connectFrom, to: node.id }], [connectFrom, node.id]);
    setConnectFrom(null);
  }, [canvas, connectFrom, quiz, quizzed, replaying]);

  /** The union of some items' rectangles, in canvas coordinates. */
  const boundsOf = useCallback((ids: Iterable<string>): Box | null => {
    const rects = [...ids].map((id) => absolute(doc, id)).filter((r): r is NonNullable<typeof r> => !!r);
    if (rects.length === 0) return null;
    const x = Math.min(...rects.map((r) => r.x)), y = Math.min(...rects.map((r) => r.y));
    return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
  }, [doc]);

  /** What a step is about, for the camera and the caption: its lit items (a region only when named), else the whole region. */
  const boxFor = useCallback((w: { regionId: string }, s: PlayStep | undefined): Box | null => {
    if (!s) return null;
    const named = [...s.highlight, ...s.marks.map((m) => m.target), ...s.reveal];
    const ids = [...litFor(doc, named).nodes].filter((id) => !id.startsWith("rg_") || named.includes(id));
    return boundsOf(ids.length > 0 ? ids : [w.regionId]);
  }, [boundsOf, doc]);
  const stepBox = useMemo(() => (active ? boxFor(active, step) : null), [active, boxFor, step]);

  /**
   * Move the camera to a box, leaving room for the caption beside it (wide screens) or below it (narrow ones). The move's
   * length scales with the distance; a long jump pulls back first to show where it is going (Prezi's overview rule).
   * Without motion it cuts.
   */
  const cameraGen = useRef(0);
  const glide = useCallback(async (box: Box) => {
    const gen = ++cameraGen.current;
    const pane = document.querySelector<HTMLElement>(".flow .react-flow");
    const W = pane?.clientWidth ?? window.innerWidth, H = pane?.clientHeight ?? window.innerHeight;
    const side = W >= 1000 ? 396 : 0;
    // Phones keep room for the swipe deck under the picture and spend less of their narrow width on margins.
    const phone = W <= 640;
    const availW = W - side, availH = H - (side ? 72 : phone ? 292 : 250);
    const zoom = Math.max(0.12, Math.min(1.1, availW / (box.w + (phone ? 40 : 160)), availH / (box.h + (phone ? 60 : 120))));
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    const target = { zoom, x: availW / 2 - cx * zoom, y: availH / 2 - cy * zoom + (side ? 0 : 8) };
    if (!motion) { await flow.setViewport(target); return; }
    const now = flow.getViewport();
    const from = { x: (W / 2 - now.x) / now.zoom, y: (H / 2 - now.y) / now.zoom };
    const distance = Math.hypot(from.x - cx, from.y - cy) * now.zoom;
    const diagonal = Math.hypot(W, H);
    if (distance > diagonal * 1.4) {
      const viewW = W / now.zoom, viewH = H / now.zoom;
      const ux = Math.min(from.x - viewW / 2, box.x), uy = Math.min(from.y - viewH / 2, box.y);
      const uw = Math.max(from.x + viewW / 2, box.x + box.w) - ux, uh = Math.max(from.y + viewH / 2, box.y + box.h) - uy;
      const z = Math.max(0.04, Math.min(W / (uw + 200), H / (uh + 200)));
      await flow.setViewport({ zoom: z, x: W / 2 - (ux + uw / 2) * z, y: H / 2 - (uy + uh / 2) * z }, { duration: 440, ease: expressive });
      if (gen !== cameraGen.current) return;
      await flow.setViewport(target, { duration: 560, ease: expressive });
      return;
    }
    await flow.setViewport(target, { duration: cameraMs(distance, diagonal), ease: expressive });
  }, [flow, motion]);

  const frameStep = useCallback((w: { regionId: string; id: string }, s: PlayStep | undefined, steps: PlayStep[]) => {
    if (!s || s.camera === "hold") return;
    const box = s.camera === "overview"
      ? boundsOf(steps.flatMap((x) => [...x.highlight, ...x.marks.map((m) => m.target), ...x.reveal]).filter((id) => !id.startsWith("cx_"))) ?? boundsOf([w.regionId])
      : boxFor(w, s);
    if (box) void glide(box);
  }, [boundsOf, boxFor, glide]);

  const walk = useCallback((id: string | null, index = 0, back?: { id: string; step: number }[], camera = true) => {
    if (!id) { setWalking(null); setPlaying(false); setWandered(false); return; }
    const w = walkthroughs.find((x) => x.id === id);
    if (!w || w.steps.length === 0) return;
    const steps = playSteps(doc, w);
    const clamped = Math.max(0, Math.min(index, steps.length - 1));
    setPanel(null);
    setPresenting(null);
    setWandered(false);
    setWalking((previous) => ({ id, step: clamped, back: back ?? (previous?.id === id ? previous.back : []) }));
    if (camera) frameStep(w, steps[clamped], steps);
  }, [doc, frameStep, walkthroughs]);

  /** Next: a goto step plays its walkthrough first; the end of a goto returns to the step after it; the very end finishes. */
  const next = useCallback(() => {
    if (!walking || !active) return;
    const current = play[walking.step];
    if (current?.kind === "goto" && current.goto && walkthroughs.some((w) => w.id === current.goto)) {
      walk(current.goto, 0, [...walking.back, { id: active.id, step: walking.step }]);
      return;
    }
    if (walking.step + 1 < play.length) { walk(active.id, walking.step + 1); return; }
    for (let i = walking.back.length - 1; i >= 0; i--) {
      const ret = walking.back[i]!;
      const parent = walkthroughs.find((w) => w.id === ret.id);
      if (parent && ret.step + 1 < playSteps(doc, parent).length) { walk(ret.id, ret.step + 1, walking.back.slice(0, i)); return; }
    }
    walk(null);
  }, [active, doc, play, walk, walking, walkthroughs]);

  const resume = useCallback(() => {
    if (!active || !walking) return;
    setWandered(false);
    setCueRound((n) => n + 1);
    frameStep(active, play[walking.step], play);
  }, [active, frameStep, play, walking]);

  // Autoplay: rest on each step long enough to read it (plus the camera and the cue), then go on; stop at the end.
  useEffect(() => {
    if (!playing || !walking || !step) return;
    const cueTime = cues && cues.size > 0 ? Math.max(...[...cues.values()].map((c) => c.delay)) + 900 : 0;
    const atEnd = walking.step === play.length - 1 && walking.back.length === 0;
    const timer = window.setTimeout(() => (atEnd ? setPlaying(false) : next()), dwellMs(step.text) + (motion ? 650 + cueTime : 0));
    return () => window.clearTimeout(timer);
  }, [cues, motion, next, play.length, playing, step, walking]);

  // A share link opens on its tour's intro (unless the address already names a step).
  const [introOpen, setIntroOpen] = useState(() => intro && !stepFromUrl(window.location.search));
  const startTour = useCallback((id: string, writtenStep?: number) => {
    setIntroOpen(false);
    const w = walkthroughs.find((x) => x.id === id);
    if (!w) return;
    const steps = playSteps(doc, w);
    const at = writtenStep === undefined || writtenStep === 0 ? 0 : Math.max(0, steps.findIndex((s) => s.source === writtenStep));
    walk(id, at, []);
  }, [doc, walk, walkthroughs]);

  // Behind the intro, the whole canvas fits the space beside the panel: the map is the picture.
  useEffect(() => {
    if (!introOpen) return;
    const timer = window.setTimeout(() => {
      const box = boundsOf(doc.regions.filter((r) => !r.parentId).map((r) => r.id).concat(doc.cards.filter((c) => !c.regionId).map((c) => c.id)));
      const pane = document.querySelector<HTMLElement>(".flow .react-flow");
      if (!box || !pane) return;
      const W = pane.clientWidth, H = pane.clientHeight;
      const left = W > 720 ? Math.min(400, W) : 0, bottom = W > 720 ? 0 : Math.round(H * 0.6);
      const zoom = Math.max(0.05, Math.min(1, (W - left - 64) / box.w, (H - bottom - 64) / box.h));
      void flow.setViewport({ zoom, x: left + (W - left) / 2 - (box.x + box.w / 2) * zoom, y: (H - bottom) / 2 - (box.y + box.h / 2) * zoom });
    }, 60);
    return () => window.clearTimeout(timer);
    // Only when the intro first shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [introOpen]);

  // Every step has an address: ?w=<walkthrough>&s=<step>. Opening one starts there; a missing step starts at the beginning.
  const startedFromUrl = useRef(false);
  const everWalked = useRef(false);
  useEffect(() => {
    if (startedFromUrl.current || walkthroughs.length === 0) return;
    startedFromUrl.current = true;
    const at = stepFromUrl(window.location.search);
    if (at && walkthroughs.some((w) => w.id === at.walkthrough)) window.setTimeout(() => walk(at.walkthrough, at.step), 120);
  }, [walk, walkthroughs]);
  useEffect(() => {
    if (walking) everWalked.current = true;
    if (!everWalked.current) return;
    const search = withStep(window.location.search, walking ? { walkthrough: walking.id, step: walking.step } : null);
    if (search !== window.location.search) window.history.replaceState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
  }, [walking]);

  // ---- Live presenting ----------------------------------------------------------------------------------------
  // The owner broadcasts; a share-link viewer follows: the presenter's step, and their view fitted to this screen. Any pan
  // or zoom stops following; the presenter's next step brings everyone back (Miro's lock-back-in).
  const presenter = useLivePublisher(doc.meta.id);
  const [laser, setLaser] = useState(false);
  // The legend shows itself where people read rather than edit (a walkthrough, present mode, a share link); K opens it anywhere.
  // Open by default where there is room for it; folded on phones, where it would cover the picture.
  const [legendOpen, setLegendOpen] = useState(() => {
    const saved = localStorage.getItem("sprawl.legend");
    return saved !== null ? saved === "1" : !window.matchMedia("(max-width: 640px)").matches;
  });
  const [legendAsked, setLegendAsked] = useState(false);
  const reading = !!walking || readOnly || presenting !== null;
  // Reading, K folds the legend; editing, K brings it up open or puts it away.
  const toggleLegend = useCallback(() => {
    if (!reading) { setLegendAsked((asked) => !asked); setLegendOpen(true); return; }
    setLegendOpen((open) => { localStorage.setItem("sprawl.legend", open ? "0" : "1"); return !open; });
  }, [reading]);
  const legendScope = useMemo(() => {
    if (!lit) return null;
    const byId = new Map(doc.regions.map((r) => [r.id, r]));
    const regionOf = new Map(doc.cards.map((c) => [c.id, c.regionId]));
    const scope = new Set<string>();
    for (const id of lit.nodes) {
      let top: string | null = null;
      for (let r = byId.has(id) ? id : regionOf.get(id) ?? null; r; r = byId.get(r)?.parentId ?? null) top = r;
      if (top) scope.add(top);
    }
    return scope;
  }, [doc.cards, doc.regions, lit]);
  const legend = useMemo(() => legendFor(doc, legendScope, marks), [doc, legendScope, marks]);
  const legendShown = reading || legendAsked;
  const [desk, setDesk] = useState(false);
  const closeDesk = useCallback(() => setDesk(false), []);
  const remote = useLiveViewer(readOnly ? follow ?? null : null);
  const [following, setFollowing] = useState(true);
  // Share links count how far viewers get through each walkthrough: each written step once per visit, only when the viewer
  // chose to go there (not autoplay, not following a live presenter). Nothing identifies the viewer.
  const reachedSteps = useRef(new Set<string>());
  const carriedTo = useRef(""); // the step autoplay or the presenter last brought the viewer to: still not their choice once that stops
  useEffect(() => {
    if (!readOnly || !follow || !walking) return;
    const source = play[walking.step]?.source;
    if (typeof source !== "number") return;
    const key = `${walking.id}:${source}`;
    if (playing || (remote && following)) { carriedTo.current = key; return; }
    if (key === carriedTo.current) return;
    carriedTo.current = "";
    if (reachedSteps.current.has(key)) return;
    reachedSteps.current.add(key);
    api.reached(follow, walking.id, source);
  }, [follow, following, play, playing, readOnly, remote, walking]);
  const appliedStep = useRef<string>("");
  useEffect(() => {
    if (!remote) { appliedStep.current = ""; return; }
    const key = `${remote.walkthrough ?? ""}:${remote.step ?? ""}`;
    if (key === appliedStep.current) return;
    appliedStep.current = key;
    setFollowing(true);
    setIntroOpen(false);
    if (remote.walkthrough && remote.step !== null && remote.step !== undefined) walk(remote.walkthrough, remote.step, [], false);
    else walk(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remote?.walkthrough, remote?.step]);
  useEffect(() => {
    if (!remote?.view || !following) return;
    const pane = document.querySelector<HTMLElement>(".flow .react-flow");
    const W = pane?.clientWidth ?? window.innerWidth, H = pane?.clientHeight ?? window.innerHeight;
    const v = remote.view;
    // tldraw's rule: fit the presenter's view to this screen's shape, rather than copying their zoom.
    const zoom = Math.max(0.04, Math.min(2, W / v.w, H / v.h));
    void flow.setViewport({ zoom, x: W / 2 - (v.x + v.w / 2) * zoom, y: H / 2 - (v.y + v.h / 2) * zoom }, motion ? { duration: 160 } : undefined);
  }, [flow, following, motion, remote?.view]);

  const playRegion = useCallback((regionId: string) => {
    const first = walkthroughs.find((w) => w.regionId === regionId);
    if (first) walk(first.id);
  }, [walk, walkthroughs]);
  const walkContext = useMemo(() => ({ regions: walkRegions, play: playRegion }), [playRegion, walkRegions]);

  /** Present: top-level regions in reading order, one per step, framed to fill the screen. */
  const steps = useMemo(() => doc.regions.filter((r) => r.parentId === null).sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id)), [doc.regions]);
  const present = useCallback((index: number | null) => {
    if (index === null || steps.length === 0) { setPresenting(null); return; }
    const step = Math.max(0, Math.min(index, steps.length - 1));
    setPresenting(step);
    setPanel(null);
    const region = steps[step]!;
    void flow.fitBounds({ x: region.x, y: region.y, width: region.w, height: region.h }, { padding: 0.08, duration: 500 });
  }, [flow, steps]);

  /** The current view as a PNG at twice screen resolution: frame what you want (the whole map, or one region), then export. */
  const exportPng = useCallback(async () => {
    const viewport = document.querySelector<HTMLElement>(".flow .react-flow__viewport");
    const pane = document.querySelector<HTMLElement>(".flow .react-flow");
    if (!viewport || !pane) return;
    try {
      const { toPng } = await import("html-to-image");
      const { x, y, zoom } = flow.getViewport();
      const url = await toPng(viewport, {
        width: pane.clientWidth,
        height: pane.clientHeight,
        pixelRatio: 2,
        backgroundColor: getComputedStyle(pane).getPropertyValue("--canvas").trim() || getComputedStyle(document.body).backgroundColor,
        style: { width: `${pane.clientWidth}px`, height: `${pane.clientHeight}px`, transform: `translate(${x}px, ${y}px) scale(${zoom})` },
      });
      const link = document.createElement("a");
      link.href = url;
      link.download = `${doc.meta.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "canvas"}.png`;
      link.click();
    } catch {
      canvas.say("The image could not be made.");
    }
  }, [canvas, doc.meta.title, flow]);

  const download = useCallback((format: "markdown" | "json-canvas") => {
    const link = document.createElement("a");
    link.href = api.exportUrl(doc.meta.id, format);
    link.download = "";
    link.click();
  }, [doc.meta.id]);

  /** Collections are one level of folders on the home page; typing a name in the palette offers to file this canvas there. */
  const [saved, setSaved] = useState<string[]>(() => readSaved(doc.meta.id));
  const saveSearches = useCallback((next: string[]) => { setSaved(next); writeSaved(doc.meta.id, next); }, [doc.meta.id]);

  const dynamicEntries = useCallback((query: string, mode: PaletteMode): PaletteEntry[] => {
    const entries: PaletteEntry[] = [];
    // Any search (e.g. "#risk question") can be saved; saved ones are listed under Ctrl+K and rerun with one keystroke.
    if (query && !/^(collection:|move to )/i.test(query)) {
      if (saved.includes(query))
        entries.push({ id: "search-forget", group: "Saved searches", label: `Forget saved search “${query}”`, run: () => saveSearches(saved.filter((q) => q !== query)) });
      else if (mode === "canvas" || query.startsWith("#"))
        entries.push({ id: "search-save", group: "Saved searches", label: `Save search “${query}”`, run: () => { saveSearches([...saved, query].slice(-20)); canvas.say(`Saved “${query}”: find it under Ctrl+K.`); } });
    }
    if (mode !== "all") return entries;
    const prefixed = /^(collection:|move to )/i.test(query);
    const name = query.replace(/^(collection:|move to )\s*/i, "").trim();
    if (prefixed && name && name.length <= 80 && name.toLowerCase() !== (doc.meta.collection ?? "").toLowerCase())
      entries.push({ id: "collection-set", group: "Collection", label: `Move this canvas to “${name}”`,
        run: () => void canvas.write([{ type: "updateCanvas", collection: name }], []) });
    if (doc.meta.collection && /^(collection|remove from)/i.test(query))
      entries.push({ id: "collection-clear", group: "Collection", label: `Take this canvas out of “${doc.meta.collection}”`,
        run: () => void canvas.write([{ type: "updateCanvas", clearCollection: true }], []) });
    return entries;
  }, [canvas, doc.meta.collection, saveSearches, saved]);

  const selectedRegion = useCallback(() => {
    const selected = selection().nodes[0];
    const id = selected?.startsWith("rg_") ? selected : doc.cards.find((c) => c.id === selected)?.regionId ?? null;
    return id ? doc.regions.find((r) => r.id === id) ?? null : null;
  }, [doc.cards, doc.regions, selection]);

  const startQuiz = useCallback(() => {
    const region = selectedRegion();
    if (!region) { canvas.say("Select a region (or a card in it) to be quizzed on."); return; }
    setPanel(null);
    setWalking(null);
    setQuiz({ regionId: region.id, revealed: new Set() });
    focus(region.id);
  }, [canvas, focus, selectedRegion]);

  const setLayout = useCallback((layout: RegionLayout) => {
    const region = selectedRegion();
    if (!region) { canvas.say("Select a region (or a card in it) first."); return; }
    void canvas.write([{ type: "updateRegion", id: region.id, layout }], [region.id]);
  }, [canvas, selectedRegion]);

  const editMermaid = useCallback(() => {
    const region = selectedRegion();
    if (!region) { setMermaidDraft({ title: "", mermaid: "", replace: false }); return; }
    void api.mermaid(doc.meta.id, region.id).then((mermaid) => setMermaidDraft({ title: region.title, mermaid, replace: true }),
      () => canvas.say("Could not read that diagram."));
  }, [canvas, doc.meta.id, selectedRegion]);

  const drawMermaid = useCallback(async (draft: MermaidDraft & { near?: string }) => {
    const result = await canvas.write([{
      type: "addDiagram", title: draft.title, mermaid: draft.mermaid, ref: "d", replace: draft.replace,
      ...(draft.near ? { near: draft.near } : {}),
    }], []);
    if (!result) return;
    setMermaidDraft(null);
    const region = doc.regions.find((r) => r.title.toLowerCase() === draft.title.toLowerCase())?.id;
    window.setTimeout(() => { const id = region ?? Object.entries(result.refs).find(([k]) => k === "d")?.[1]; if (id) focus(id); }, 450);
  }, [canvas, doc.regions, focus]);

  const tidySelection = useCallback(() => {
    const selected = selection().nodes[0];
    const region = selected?.startsWith("rg_") ? selected : doc.cards.find((c) => c.id === selected)?.regionId ?? null;
    void canvas.tidy(region);
  }, [canvas, doc.cards, selection]);

  const actions = useMemo<PaletteEntry[]>(() => [
    ...saved.map((query) => ({ id: `saved:${query}`, group: "Saved searches", label: query, hint: "saved search", run: () => window.setTimeout(() => openPalette("canvas", query)) })),
    { id: "new-card", group: "Actions", label: "New card", keys: "N", run: startCard },
    { id: "new-region", group: "Actions", label: "New region", keys: "⇧N", run: () => setComposing({ kind: "region" }) },
    { id: "search", group: "Actions", label: "Search this canvas", keys: "/", run: () => window.setTimeout(() => openPalette("canvas")) },
    { id: "search-all", group: "Actions", label: "Search all canvases", keys: "Ctrl ⇧F", run: () => window.setTimeout(() => openPalette("global")) },
    { id: "tags", group: "Actions", label: "Browse by tag", hint: "#tag", run: () => window.setTimeout(() => openPalette("canvas", "#")) },
    { id: "insights", group: "Actions", label: "Insights", hint: "gaps, orphans, missing cards", keys: "I", run: () => setPanel({ kind: "insights" }) },
    { id: "tidy", group: "Actions", label: "Tidy canvas", run: () => void canvas.tidy(null) },
    { id: "tidy-region", group: "Actions", label: "Tidy selected region", keys: "T", run: tidySelection },
    { id: "fit", group: "Actions", label: "Fit canvas", keys: "⇧F", run: () => void flow.fitView({ duration: 300, padding: 0.1 }) },
    { id: "zoom-map", group: "Actions", label: "Zoom: map", keys: "1", run: () => void flow.zoomTo(LEVEL_ZOOM.far, { duration: 250 }) },
    { id: "zoom-titles", group: "Actions", label: "Zoom: titles", keys: "2", run: () => void flow.zoomTo(LEVEL_ZOOM.mid, { duration: 250 }) },
    { id: "legend", group: "Actions", label: legendOpen ? "Hide the legend" : "Show the legend", keys: "K", run: toggleLegend },
    { id: "zoom-bodies", group: "Actions", label: "Zoom: bodies", keys: "3", run: () => void flow.zoomTo(LEVEL_ZOOM.near, { duration: 250 }) },
    { id: "undo", group: "Actions", label: "Undo", keys: "Ctrl Z", run: () => void canvas.undo() },
    { id: "redo", group: "Actions", label: "Redo", keys: "Ctrl ⇧Z", run: () => void canvas.redo() },
    { id: "history", group: "Actions", label: "History", keys: "H", run: () => setPanel({ kind: "history" }) },
    { id: "capture", group: "Actions", label: "Capture to Inbox", hint: "quick thoughts, sort later", keys: "⇧I", run: () => setComposing(CAPTURE) },
    { id: "review", group: "Actions", label: "Review open questions", keys: "R", run: () => setPanel({ kind: "review" }) },
    { id: "replay", group: "Actions", label: "Replay history", hint: "watch the canvas grow", keys: "⇧H", run: () => { setPanel(null); setReplaying(true); } },
    { id: "draw", group: "Actions", label: "Draw", hint: "freehand sketch", keys: "D", run: () => setInk({ tint: null, width: 2 }) },
    { id: "diagram-new", group: "Diagrams", label: "New diagram from Mermaid", hint: "architecture, flow, flowchart", keys: "M", run: () => {
      const near = selectedRegion();
      setMermaidDraft({ title: "", mermaid: "", replace: false, ...(near && !near.parentId ? { near: near.id } : {}) });
    } },
    { id: "diagram-edit", group: "Diagrams", label: "Edit selected diagram as Mermaid", run: editMermaid },
    { id: "diagram-copy", group: "Diagrams", label: "Copy selected region as Mermaid", run: () => {
      const region = selectedRegion();
      if (!region) { canvas.say("Select a region first."); return; }
      void api.mermaid(doc.meta.id, region.id).then((text) => navigator.clipboard.writeText(text)).then(() => canvas.say("Copied as Mermaid."), () => canvas.say("Could not copy."));
    } },
    { id: "diagram-svg", group: "Diagrams", label: "Export selected region as SVG", hint: "drawn by the server", run: () => {
      const region = selectedRegion();
      if (!region) { canvas.say("Select a region first."); return; }
      const link = document.createElement("a");
      link.href = `/api/v1/canvases/${encodeURIComponent(doc.meta.id)}/regions/${encodeURIComponent(region.id)}/svg`;
      link.download = `${region.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-") || "diagram"}.svg`;
      link.click();
    } },
    { id: "layout-down", group: "Diagrams", label: "Make selected region a diagram (flows down)", run: () => setLayout("flow-down") },
    { id: "layout-right", group: "Diagrams", label: "Make selected region a diagram (flows right)", run: () => setLayout("flow-right") },
    { id: "layout-loops", group: "Diagrams", label: "Make selected region a causal-loop diagram", hint: "label links + or −", run: () => setLayout("loops") },
    { id: "layout-cards", group: "Diagrams", label: "Turn selected diagram back into cards", run: () => setLayout("cards") },
    ...walkthroughs.map((w) => ({ id: `walk:${w.id}`, group: "Walkthroughs", label: `Play: ${w.title}`, hint: `${doc.regions.find((r) => r.id === w.regionId)?.title ?? ""} · ${w.steps.length} steps`, run: () => walk(w.id) })),
    ...walkthroughs.map((w) => ({ id: `walk-delete:${w.id}`, group: "Walkthroughs", label: `Delete walkthrough: ${w.title}`, run: () => void canvas.write([{ type: "deleteWalkthrough", id: w.id }], [w.id]) })),
    { id: "quiz", group: "Learn", label: "Quiz me on the selected region", hint: "labels hidden; click to check", keys: "Q", run: startQuiz },
    { id: "sketch", group: "Actions", label: sketch ? "Clean style" : "Sketch style", hint: "hand-drawn look", run: toggleSketch },
    ...(() => {
      // The walkthrough being played, else the canvas's first.
      const tour = (walking ? walkthroughs.find((w) => w.id === walking.id) : undefined) ?? walkthroughs[0];
      if (!tour || readOnly) return [];
      const base = `/api/v1/canvases/${encodeURIComponent(doc.meta.id)}/walkthroughs/${encodeURIComponent(tour.id)}`;
      return [
        { id: "walk-svg", group: "Walkthroughs", label: `Export "${tour.title}" as an animated SVG`, hint: "plays by itself in a README, wiki or slide", run: () => {
          const link = document.createElement("a");
          link.href = `${base}/svg`;
          link.download = `${tour.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-") || "walkthrough"}.svg`;
          link.click();
        } },
        { id: "walk-sequence", group: "Walkthroughs", label: `Copy "${tour.title}" as a sequence diagram`, hint: "Mermaid", run: () => void fetch(`${base}/sequence`)
          .then((r) => (r.ok ? r.text() : Promise.reject(new Error())))
          .then((text) => navigator.clipboard.writeText(text))
          .then(() => canvas.say("Copied the walkthrough as a Mermaid sequence diagram."), () => canvas.say("Could not copy the sequence diagram.")) },
      ];
    })(),
    { id: "share", group: "Actions", label: "Share read-only link…", hint: "a canvas or one region, no sign-in needed", run: () => setSharing(true) },
    { id: "present", group: "Actions", label: "Present", hint: "regions one by one", keys: "P", run: () => present(0) },
    ...(readOnly ? [] : [presenter.live
      ? { id: "live-stop", group: "Present", label: "Stop presenting live", run: () => { presenter.stop(); setLaser(false); } }
      : { id: "live-start", group: "Present", label: "Present live to share-link viewers", hint: "they follow your view, steps and laser", run: presenter.start }]),
    { id: "laser", group: "Present", label: laser ? "Laser off" : "Laser pointer", keys: "L", run: () => setLaser((on) => !on) },
    { id: "export-md", group: "Actions", label: "Export as Markdown", run: () => download("markdown") },
    { id: "export-canvas", group: "Actions", label: "Export as JSON Canvas", hint: "Obsidian .canvas", run: () => download("json-canvas") },
    { id: "export-png", group: "Actions", label: "Export view as PNG", hint: "what is on screen, at 2×", run: () => void exportPng() },
    { id: "copy-md", group: "Actions", label: "Copy canvas as Markdown", run: () => void api.exportMarkdown(doc.meta.id)
      .then((text) => navigator.clipboard.writeText(text)).then(() => canvas.say("Copied the canvas as Markdown."), () => canvas.say("Could not copy the canvas.")) },
    { id: "theme", group: "Actions", label: "Switch theme", run: () => applyTheme(nextTheme(readTheme())) },
    { id: "shortcuts", group: "Actions", label: "Keyboard shortcuts", keys: "?", run: () => setShortcuts(true) },
    { id: "home", group: "Actions", label: "All canvases", run: () => navigate("/") },
    { id: "backup", group: "Actions", label: "Back up now", hint: "verified copy of every canvas", run: () => void api.backupNow()
      .then((r) => canvas.say(`Backed up: ${r.file}`), (e: unknown) => canvas.say(e instanceof Error ? e.message : "Backup failed.")) },
  ], [canvas, doc.meta.id, doc.regions, laser, walking, presenter.live, presenter.start, presenter.stop, readOnly, sketch, startQuiz, toggleSketch, walk, walkthroughs, download, editMermaid, exportPng, flow, openPalette, present, saved, selectedRegion, setLayout, startCard, tidySelection]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key;
      if (replaying) return; // Replay owns the keyboard; nothing may edit a past state.
      if (sharing) return; // The Share dialog is modal: Delete or Ctrl+Z there must never reach the canvas behind it.
      if (quiz && !mod && key === "Escape") { event.preventDefault(); setQuiz(null); return; }
      if (introOpen && !walking && key === "Escape") { event.preventDefault(); setIntroOpen(false); return; }
      if (walking && active && !mod && !(event.target instanceof Element && event.target.closest("input, textarea, select"))) {
        const forward = ["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"], backward = ["ArrowLeft", "ArrowUp", "PageUp"];
        if (key === "Escape") { event.preventDefault(); walk(null); return; }
        if (key === "Home") { event.preventDefault(); setPlaying(false); walk(active.id, 0); return; }
        if (key === "End") { event.preventDefault(); setPlaying(false); walk(active.id, play.length - 1); return; }
        // Enter and Space belong to a focused button or link (the Player's own controls), not to the tour.
        const activates = (key === "Enter" || key === " ") && event.target instanceof Element
          && event.target.closest("button, a[href], summary, [role='button'], [role='menuitem'], [role='option']") !== null;
        if (forward.includes(key) && !activates) { event.preventDefault(); setPlaying(false); next(); return; }
        if (backward.includes(key)) { event.preventDefault(); setPlaying(false); if (walking.step > 0) walk(active.id, walking.step - 1); return; }
        if (key === "r" && wandered) { event.preventDefault(); resume(); return; }
      }
      if (ink && !mod) {
        // Draw mode: Esc or D leaves, 1-6 pick a colour, [ and ] change the line; Ctrl+Z still undoes a stroke.
        const typingHere = event.target instanceof Element && event.target.closest("input, textarea, select") !== null;
        if (typingHere) return;
        if (key === "Escape" || key === "d") { event.preventDefault(); setInk(null); return; }
        const swatch = Number(key);
        if (swatch >= 1 && swatch <= INK_TINTS.length) { event.preventDefault(); setInk({ ...ink, tint: INK_TINTS[swatch - 1]! }); return; }
        if (key === "[" || key === "]") { event.preventDefault(); setInk({ ...ink, width: Math.max(1, Math.min(12, ink.width + (key === "]" ? 1 : -1))) }); return; }
        if (key !== "z") return;
      }
      if (presenting !== null && !mod) {
        const moves: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, PageDown: 1, " ": 1, ArrowLeft: -1, ArrowUp: -1, PageUp: -1 };
        if (key === "Escape") { event.preventDefault(); present(null); return; }
        if (key === "Home") { event.preventDefault(); present(0); return; }
        if (key === "End") { event.preventDefault(); present(steps.length - 1); return; }
        if (moves[key] !== undefined) { event.preventDefault(); present(presenting + moves[key]!); return; }
      }
      // Read-only: zoom (1-3), fit and focus, present, walkthroughs, quiz and help. Nothing that writes or opens an editor.
      if (readOnly && (mod || !["1", "2", "3", "F", "f", "k", "p", "q", "w", "?", "Escape"].includes(key))) return;
      if (mod && key.toLowerCase() === "k") { event.preventDefault(); setPaletteQuery(""); setPalette((open) => (open ? null : "all")); return; }
      if (mod && event.shiftKey && key.toLowerCase() === "f") { event.preventDefault(); openPalette("global"); return; }
      // Keys typed into a field are text, not shortcuts. (The target is not always an element, e.g. the window.)
      const typing = event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]") !== null;
      if (typing || palette || shortcuts || composing || mermaidDraft) return;
      if (mod && key.toLowerCase() === "z") { event.preventDefault(); void (event.shiftKey ? canvas.redo() : canvas.undo()); return; }
      if (mod && key.toLowerCase() === "y") { event.preventDefault(); void canvas.redo(); return; }
      if (mod || event.altKey) return;
      if (key === "Escape") { setConnectFrom(null); setPanel(null); return; }
      const zoomTo: Record<string, ZoomLevel> = { "1": "far", "2": "mid", "3": "near" };
      if (zoomTo[key]) { void flow.zoomTo(LEVEL_ZOOM[zoomTo[key]!], { duration: 250 }); return; }
      const selected = selection().nodes;
      switch (key) {
        case "/": event.preventDefault(); openPalette("canvas"); return;
        case "#": event.preventDefault(); openPalette("canvas", "#"); return;
        case "p": present(0); return;
        case "q": startQuiz(); return;
        case "w": {
          const region = selectedRegion();
          const target = (region && walkthroughs.find((w) => w.regionId === region.id || w.regionId === region.parentId)) ?? walkthroughs[0];
          if (target) walk(target.id); else canvas.say("No walkthroughs on this canvas yet. Ask Claude for one, or add one with add_walkthrough.");
          return;
        }
        case "m": event.preventDefault(); { const near = selectedRegion(); setMermaidDraft({ title: "", mermaid: "", replace: false, ...(near && !near.parentId ? { near: near.id } : {}) }); } return;
        case "d": setInk({ tint: null, width: 2 }); return;
        case "l": setLaser((on) => !on); return;
        case "k": toggleLegend(); return;
        case "I": event.preventDefault(); setComposing(CAPTURE); return;
        case "r": setPanel((p) => (p?.kind === "review" ? null : { kind: "review" })); return;
        case "i": setPanel((p) => (p?.kind === "insights" ? null : { kind: "insights" })); return;
        case "?": setShortcuts(true); return;
        case "N": event.preventDefault(); setComposing({ kind: "region" }); return;
        case "n": event.preventDefault(); startCard(); return;
        case "H": setPanel(null); setReplaying(true); return;
        case "h": setPanel((p) => (p?.kind === "history" ? null : { kind: "history" })); return;
        case "t": tidySelection(); return;
        case "F": void flow.fitView({ duration: 300, padding: 0.1 }); return;
        case "f": if (selected[0]) focus(selected[0]); return;
        case "c": if (selected[0]) setConnectFrom(selected[0]); return;
        case "Enter": if (selected[0]?.startsWith("cd_")) { event.preventDefault(); setPanel({ kind: "card", id: selected[0] }); } return;
        case "Delete":
        case "Backspace": event.preventDefault(); deleteSelection(); return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canvas, composing, mermaidDraft, sharing, deleteSelection, flow, focus, openPalette, palette, present, presenting, readOnly, replaying, ink, selectedRegion, selection, walking, active, walk, walkthroughs, quiz, introOpen, next, play.length, resume, wandered, startQuiz, shortcuts, startCard, steps.length, tidySelection]);

  const connectTitle = connectFrom ? doc.cards.find((c) => c.id === connectFrom)?.title ?? doc.regions.find((r) => r.id === connectFrom)?.title : null;

  return (
    <WidgetUrlContext.Provider value={widgetUrl ?? null}>
    <RouteContext.Provider value={routes}>
    <ZoomLevelContext.Provider value={level}>
      <LinkContext.Provider value={linkActions}>
      <LoopContext.Provider value={badges}>
      <MarkContext.Provider value={marks}>
      <WalkthroughContext.Provider value={walkContext}>
      <DetailContext.Provider value={detailContext}>
      <div className={`flow level-${level}${connectFrom ? " is-connecting" : ""}${presenting !== null ? " is-presenting" : ""}${replaying ? " is-replaying" : ""}${ink ? " is-drawing" : ""}${walking ? " is-walking" : ""}${motion ? "" : " is-still"}${remote && following ? " is-following" : ""}${laser ? " is-lasering" : ""}${quiz ? " is-quizzing" : ""}${sketch ? " is-sketch" : ""}`} onPointerMove={(e) => { pointer.current = { x: e.clientX, y: e.clientY }; }}>
        <ReactFlow
          nodes={shownNodes}
          edges={shownEdges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          nodesDraggable={!replaying && !readOnly}
          onNodeDragStart={onNodeDragStart}
          onNodeDragStop={onNodeDragStop}
          onNodeClick={onNodeClick}
          onSelectionChange={onSelectionChange}
          onNodeDoubleClick={onNodeDoubleClick}
          onPaneClick={() => { setConnectFrom(null); setPlaying(false); }}
          onMoveStart={(event) => {
            if (!event) return;
            if (remote) { setFollowing(false); return; }
            if (walking) { setWandered(true); setPlaying(false); }
          }}
          fitView
          fitViewOptions={{ padding: 0.1, maxZoom: 1 }}
          minZoom={0.05}
          maxZoom={2}
          onlyRenderVisibleElements
          nodesConnectable={!replaying && !readOnly}
          {...(readOnly ? {} : { onConnect })}
          connectionMode={ConnectionMode.Loose}
          connectionLineType={ConnectionLineType.SmoothStep}
          connectionRadius={28}
          elevateNodesOnSelect={false}
          deleteKeyCode={null}
          zoomOnDoubleClick={false}
          multiSelectionKeyCode="Shift"
          zIndexMode="manual"
        >
          <Background gap={24} size={1} />
          <svg width="0" height="0" className="sketch-defs" aria-hidden="true">
            <filter id="sketch-filter"><feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="7" /><feDisplacementMap in="SourceGraphic" scale="2.6" /></filter>
            {/* Straight lines have an empty bounding box, so their filter region is set in user space instead. */}
            <filter id="sketch-line" filterUnits="userSpaceOnUse" x="-100000" y="-100000" width="200000" height="200000"><feTurbulence type="fractalNoise" baseFrequency="0.035" numOctaves="2" seed="7" /><feDisplacementMap in="SourceGraphic" scale="2.6" /></filter>
          </svg>
          <ZoomTracker onLevel={setLevel} />
          {presenter.publish && <LiveBroadcaster publish={presenter.publish} walkthrough={walking?.id ?? null} step={walking?.step ?? null} />}
        </ReactFlow>
        {ink && !replaying && <DrawLayer tint={ink.tint} width={ink.width} onStroke={addStroke} />}
        {ink && !replaying && (
          <div className="mode-banner ink-bar" role="toolbar" aria-label="Drawing">
            <span>Draw</span>
            {INK_TINTS.map((tint, i) => (
              <button key={tint ?? "ink"} type="button" className={`swatch${ink.tint === tint ? " is-on" : ""}`} data-tint={tint ?? undefined}
                aria-label={`${tint ?? "ink"} (${i + 1})`} title={`${tint ?? "ink"} · ${i + 1}`} onClick={() => setInk({ ...ink, tint })} />
            ))}
            <span className="ink-width" title="Line width: [ and ]">{ink.width}px</span>
            <button type="button" className="quiet small" onClick={() => setInk(null)}>Done <kbd>Esc</kbd></button>
          </div>
        )}
        {replaying && canvas.doc && (
          <Replay canvasId={canvas.doc.meta.id} latest={canvas.doc.version} onState={setPastDoc}
            onRestore={(v) => { setReplaying(false); void canvas.revertTo(v); }} onExit={() => setReplaying(false)} />
        )}
        {quiz && quizzed && (
          <div className="presenter quiz-bar" role="status">
            <span className="presenter-title">Quiz · {doc.regions.find((r) => r.id === quiz.regionId)?.title}</span>
            <span className="presenter-count">Name each one, then click it to check · {quiz.revealed.size} / {quizzed.size}</span>
            <button type="button" className="quiet small" onClick={() => setQuiz({ ...quiz, revealed: new Set() })}>Hide all</button>
            <button type="button" className="quiet small" onClick={() => setQuiz({ ...quiz, revealed: new Set(quizzed) })}>Reveal all</button>
            <button type="button" className="quiet small" onClick={() => setQuiz(null)}>Done <kbd>Esc</kbd></button>
          </div>
        )}
        {legendShown && !introOpen && <Legend entries={legend} open={legendOpen} onToggle={toggleLegend} />}
        {introOpen && !walking && walkthroughs.length > 0 && (
          <Intro doc={doc} walkthroughs={walkthroughs} onStart={startTour} onClose={() => setIntroOpen(false)} />
        )}
        {active && walking && (
          <Player walkthrough={active} steps={play} index={walking.step} box={stepBox}
            onStep={(i) => { setPlaying(false); if (remote) setFollowing(false); walk(active.id, i); }}
            onNext={() => { setPlaying(false); if (remote) setFollowing(false); next(); }} onExit={() => { if (remote) setFollowing(false); walk(null); }}
            {...(!readOnly ? { onPresenter: () => setDesk(true) } : {})}
            {...(!readOnly ? { live: presenter.live ? { viewers: presenter.viewers, onStop: presenter.stop } : undefined, onGoLive: presenter.live ? undefined : presenter.start } : {})}
            playing={playing} onPlay={(on) => { setPlaying(on); if (on && wandered) resume(); }} wandered={wandered} onResume={resume}
            gotoTitle={step?.goto ? walkthroughs.find((w) => w.id === step.goto)?.title ?? null : null}
            returnTitle={(() => {
              const ret = walking.back[walking.back.length - 1];
              return ret && walking.step === play.length - 1 ? walkthroughs.find((w) => w.id === ret.id)?.title ?? null : null;
            })()}
            motion={motion} onMotion={setMotion} />
        )}
        {presenting !== null && steps[presenting] && (
          <div className="presenter" role="status" aria-live="polite">
            <button type="button" className="icon-button" aria-label="Previous region" disabled={presenting === 0} onClick={() => present(presenting - 1)}>‹</button>
            <span className="presenter-title">{steps[presenting]!.title}</span>
            <span className="presenter-count">{presenting + 1} / {steps.length}</span>
            <button type="button" className="icon-button" aria-label="Next region" disabled={presenting === steps.length - 1} onClick={() => present(presenting + 1)}>›</button>
            <button type="button" className="quiet small" onClick={() => present(null)}>Done <kbd>Esc</kbd></button>
          </div>
        )}
        {desk && active && walking && !readOnly && (
          <PresenterWindow walkthrough={active} steps={play} index={walking.step} onClose={closeDesk}
            onNext={() => { setPlaying(false); next(); }} onBack={() => { if (walking.step > 0) walk(active.id, walking.step - 1); }}
            live={presenter.live ? { viewers: presenter.viewers } : null} />
        )}
        {(laser || presenter.live) && !readOnly && <Laser on={laser} publish={presenter.publish} />}
        {remote?.pointer && <RemoteLaser point={remote.pointer} />}
        {remote && (
          <div className="follow-bar" role="status">
            <span className="follow-dot" aria-hidden="true" />
            {following
              ? <>Live · following the presenter</>
              : <>Live · the presenter is {remote.walkthrough ? `on step ${(remote.step ?? 0) + 1}` : "presenting"}</>}
            <button type="button" className="quiet small" onClick={() => setFollowing((f) => !f)}>{following ? "Stop following" : "Follow"}</button>
          </div>
        )}
        {!readOnly && presenter.live && !walking && (
          <div className="follow-bar is-presenting" role="status">
            <span className="follow-dot" aria-hidden="true" />
            Live · {presenter.viewers === 1 ? "1 viewer" : `${presenter.viewers} viewers`} follow your view{laser ? " and laser" : ""} · <kbd>L</kbd> laser
            <button type="button" className="quiet small" onClick={() => { presenter.stop(); setLaser(false); }}>Stop presenting</button>
          </div>
        )}
        {connectFrom && (
          <div className="mode-banner" role="status">Connect <strong>{connectTitle}</strong> to… click a card or region · <kbd>Esc</kbd> cancels</div>
        )}
        {composing && (
          <Composer mode={composing} onCancel={() => setComposing(null)}
            onSubmit={(title, kind) => void (composing.kind === "card" ? createCard(title, kind) : createRegion(title))} />
        )}
        {canvas.notice && (
          <div className="toast" role="status" key={canvas.notice.id}>
            <span>{canvas.notice.text}</span>
            {canvas.notice.focus && <button type="button" onClick={() => { focus(canvas.notice!.focus!); canvas.dismissNotice(); }}>View</button>}
            {canvas.notice.action && <button type="button" onClick={() => { canvas.notice!.action!.run(); canvas.dismissNotice(); }}>{canvas.notice.action.label}</button>}
            <button type="button" className="quiet" aria-label="Dismiss" onClick={canvas.dismissNotice}>×</button>
          </div>
        )}
        {panel?.kind === "card" && <CardPanel doc={doc} cardId={panel.id} write={canvas.write} onClose={() => setPanel(null)} onFocus={openOrFocus} onTag={showTag} />}
        {panel?.kind === "review" && (
          <ReviewPanel canvasId={doc.meta.id} onOpen={openCard} onClose={() => setPanel(null)}
            onAsk={() => void navigator.clipboard.writeText(`Use the Sprawl answer_questions prompt for canvas ${doc.meta.id}: research the open questions due for review and add what you find.`)
              .then(() => canvas.say("Prompt copied: paste it into Claude."), () => canvas.say("Could not copy to the clipboard."))} />
        )}
        {panel?.kind === "insights" && (
          <InsightsPanel canvasId={doc.meta.id} version={doc.version} write={canvas.write} onFocus={focus} onTag={showTag} say={(text) => canvas.say(text)} onClose={() => setPanel(null)} />
        )}
        {panel?.kind === "history" && (
          <HistoryPanel canvasId={doc.meta.id} version={doc.version} onUndo={(v) => void canvas.undoVersion(v)} onRevert={(v) => void canvas.revertTo(v)} onClose={() => setPanel(null)} />
        )}
      </div>
      {palette && (
        <Palette mode={palette} doc={doc} initialQuery={paletteQuery} dynamic={dynamicEntries} actions={actions} onClose={() => setPalette(null)} onFocus={focus} onOpenCard={openCard}
          onOpenCanvas={(id, card) => navigate(`/c/${id}${card ? `?focus=${card}` : ""}`)} />
      )}
      {shortcuts && <Shortcuts onClose={() => setShortcuts(false)} />}
      {sharing && !readOnly && <ShareDialog doc={doc} regionId={(() => { const r = selectedRegion(); return r ? (r.parentId ?? r.id) : null; })()} onClose={() => setSharing(false)} />}
      {mermaidDraft && <MermaidDialog initial={mermaidDraft} onClose={() => setMermaidDraft(null)} onSubmit={(draft) => void drawMermaid({ ...draft, ...(mermaidDraft.near ? { near: mermaidDraft.near } : {}) })} />}
      </DetailContext.Provider>
      </WalkthroughContext.Provider>
      </MarkContext.Provider>
      </LoopContext.Provider>
      </LinkContext.Provider>
    </ZoomLevelContext.Provider>
    </RouteContext.Provider>
    </WidgetUrlContext.Provider>
  );
}

/** Publishes the zoom as a CSS variable (for zoom-compensated region titles) and the semantic level as state. */
function ZoomTracker({ onLevel }: { onLevel: (level: ZoomLevel) => void }) {
  const zoom = useStore((state) => state.transform[2]);
  const current = useRef<ZoomLevel | undefined>(undefined);
  useEffect(() => {
    document.documentElement.style.setProperty("--sprawl-zoom", zoom.toFixed(3));
    const next = levelFor(zoom, current.current);
    if (next !== current.current) {
      current.current = next;
      onLevel(next);
    }
  }, [zoom, onLevel]);
  return null;
}

/** Posts the presenter's view and step while live (the laser posts on its own). */
function LiveBroadcaster({ publish, walkthrough, step }: { publish: (state: Omit<LiveState, "live">) => void; walkthrough: string | null; step: number | null }) {
  const [x, y, zoom] = useStore((state) => state.transform);
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  useEffect(() => {
    if (width === 0 || height === 0) return;
    publish({ walkthrough, step, view: { x: -x / zoom, y: -y / zoom, w: width / zoom, h: height / zoom } });
  }, [height, publish, step, walkthrough, width, x, y, zoom]);
  return null;
}

/** The presenter's laser: a dot that follows the pointer, with a short fading trail; broadcast while live. */
function Laser({ on, publish }: { on: boolean; publish: ((state: Omit<LiveState, "live">) => void) | null }) {
  const flow = useReactFlow();
  const dot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!on) { publish?.({ pointer: null }); return; }
    const move = (event: PointerEvent) => {
      const el = dot.current;
      if (el) { el.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`; el.style.opacity = "1"; }
      publish?.({ pointer: flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
    };
    window.addEventListener("pointermove", move);
    return () => { window.removeEventListener("pointermove", move); publish?.({ pointer: null }); };
  }, [flow, on, publish]);
  if (!on) return null;
  return <div ref={dot} className="laser" aria-hidden="true" style={{ opacity: 0 }} />;
}

/** Where the presenter points, on a viewer's screen. */
function RemoteLaser({ point }: { point: { x: number; y: number } }) {
  const flow = useReactFlow();
  useStore((state) => state.transform); // re-place on every pan and zoom
  const screen = flow.flowToScreenPosition(point);
  return <div className="laser is-remote" aria-hidden="true" style={{ transform: `translate(${screen.x}px, ${screen.y}px)` }} />;
}
