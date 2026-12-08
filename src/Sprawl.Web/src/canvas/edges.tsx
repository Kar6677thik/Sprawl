import { useContext, useEffect, useRef } from "react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, getSmoothStepPath, Position, useInternalNode, useReactFlow, type EdgeProps } from "@xyflow/react";
import { curvedPath, floatingEndpoints, type Rect, type Side } from "./geometry";
import { roundedPath } from "./route";
import { RouteContext } from "./routing";

const POSITION: Record<Side, Position> = { top: Position.Top, right: Position.Right, bottom: Position.Bottom, left: Position.Left };

/** An edge that attaches to the facing sides of its two nodes instead of fixed handles. */
export function FloatingEdge({ id, source, target, markerEnd, markerStart, style, label, interactionWidth, data }: EdgeProps) {
  const from = useInternalNode(source);
  const to = useInternalNode(target);
  const routes = useContext(RouteContext);
  if (!from || !to || from.hidden || to.hidden) return null;
  const rect = (node: NonNullable<typeof from>): Rect => ({
    x: node.internals.positionAbsolute.x,
    y: node.internals.positionAbsolute.y,
    w: node.measured.width ?? node.width ?? 0,
    h: node.measured.height ?? node.height ?? 0,
  });
  const floating = floatingEndpoints(rect(from), rect(to));
  const { sourceSide, targetSide } = floating;
  // Diagram edges leave and enter at the middle of a side, as in draw.io: that is where a diamond, circle or hexagon actually has
  // an edge (its tips). The point where the line between centres crosses the bounding box can be empty space beside the shape.
  const { x: sx, y: sy } = data?.["orthogonal"] ? sideMiddle(rect(from), sourceSide) : { x: floating.sx, y: floating.sy };
  const { x: tx, y: ty } = data?.["orthogonal"] ? sideMiddle(rect(to), targetSide) : { x: floating.tx, y: floating.ty };
  const ends = {
    sourceX: sx, sourceY: sy, sourcePosition: POSITION[sourceSide],
    targetX: tx, targetY: ty, targetPosition: POSITION[targetSide],
  };
  // Diagram edges run at right angles with rounded corners, as in draw.io; everything else stays a soft curve.
  // Causal links curve around their loop; other diagram edges run at right angles with rounded corners, as in draw.io;
  // everything else stays a soft curve.
  const curve = data?.["curved"] ? curvedPath(rect(from), rect(to)) : null;
  // A diagram edge takes its routed path (around every shape) unless one of its ends has moved since it was routed,
  // e.g. mid-drag; then it falls back to a plain right-angled line until the move lands and the diagram reroutes.
  const routed = data?.["orthogonal"] ? routes.get(id) : undefined;
  const fresh = routed && same(routed.from, rect(from)) && same(routed.to, rect(to)) ? routed : undefined;
  const [path, labelX, labelY] = curve ? [curve.path, curve.labelX, curve.labelY]
    : fresh ? [roundedPath(fresh.points), fresh.label.x, fresh.label.y]
    : data?.["orthogonal"] ? getSmoothStepPath({ ...ends, borderRadius: 10, offset: 18 }) : getBezierPath(ends);
  const cue = data?.["cue"] as Cue | undefined;
  return (
    <>
      {/* Under the edge's own path and label: the label stays readable; the lit path itself is drawn transparent. */}
      {cue && <CueLine key={cue.key} path={path} cue={cue} />}
      <BaseEdge
        id={id}
        path={path}
        {...(markerEnd ? { markerEnd } : {})}
        {...(markerStart ? { markerStart } : {})}
        {...(style ? { style } : {})}
        {...(label ? { label, labelX, labelY, labelBgPadding: [4, 2] as [number, number], labelBgBorderRadius: 4 } : {})}
        interactionWidth={interactionWidth ?? 14}
      />
    </>
  );
}

/** A walkthrough's cue on one lit connection: colour that travels once from source to target, and maybe a packet riding it. */
export interface Cue {
  /** Changes every step, so the cue replays when a step is shown again. */
  key: string;
  delay: number;
  packet: boolean;
  motion: boolean;
}

const PACKET_MS = 760;

/**
 * The travelling colour is a second stroke over the edge, drawn on with a dash offset (pathLength=1 makes the dash the
 * whole length). It plays once and then holds: a static lit state, never a looping march. Without motion it is simply lit.
 */
function CueLine({ path, cue }: { path: string; cue: Cue }) {
  const line = useRef<SVGPathElement>(null);
  const dot = useRef<SVGCircleElement>(null);
  useEffect(() => {
    if (!cue.packet || !cue.motion) return;
    const el = line.current, packet = dot.current;
    if (!el || !packet) return;
    const length = el.getTotalLength();
    let frame = 0;
    const start = performance.now() + cue.delay;
    const tick = (now: number) => {
      const t = (now - start) / PACKET_MS;
      if (t < 0) { frame = requestAnimationFrame(tick); return; }
      if (t >= 1) { packet.style.opacity = "0"; return; }
      // Ease in and out: the packet leaves, travels, and arrives.
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const p = el.getPointAtLength(e * length);
      packet.setAttribute("cx", String(p.x));
      packet.setAttribute("cy", String(p.y));
      packet.style.opacity = "1";
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [cue]);
  return (
    <g className="edge-cue-group" aria-hidden="true">
      <path d={path} className="edge-cue-track" />
      <path ref={line} d={path} className={`edge-cue${cue.motion ? "" : " is-still"}`} pathLength={1} style={{ animationDelay: `${cue.delay}ms` }} />
      {cue.packet && cue.motion && <circle ref={dot} className="edge-packet" r={5} cx={-9999} cy={-9999} style={{ opacity: 0 }} />}
    </g>
  );
}

function same(a: Rect, b: Rect): boolean {
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.w - b.w) < 1 && Math.abs(a.h - b.h) < 1;
}

function sideMiddle(r: Rect, side: Side): { x: number; y: number } {
  switch (side) {
    case "top": return { x: r.x + r.w / 2, y: r.y };
    case "bottom": return { x: r.x + r.w / 2, y: r.y + r.h };
    case "left": return { x: r.x, y: r.y + r.h / 2 };
    default: return { x: r.x + r.w, y: r.y + r.h / 2 };
  }
}

/**
 * The zoomed-out map's bundle: every connection between two regions as one line whose weight grows with their number, and
 * a count that zooms to the pair. Line and count are sized against the zoom, so they read the same at any distance.
 */
export function BundleEdge({ id, source, target, markerEnd, markerStart, data }: EdgeProps) {
  const from = useInternalNode(source);
  const to = useInternalNode(target);
  const flow = useReactFlow();
  if (!from || !to || from.hidden || to.hidden) return null;
  const rect = (node: NonNullable<typeof from>): Rect => ({
    x: node.internals.positionAbsolute.x,
    y: node.internals.positionAbsolute.y,
    w: node.measured.width ?? node.width ?? 0,
    h: node.measured.height ?? node.height ?? 0,
  });
  const f = floatingEndpoints(rect(from), rect(to));
  const [path, labelX, labelY] = getBezierPath({
    sourceX: f.sx, sourceY: f.sy, sourcePosition: POSITION[f.sourceSide],
    targetX: f.tx, targetY: f.ty, targetPosition: POSITION[f.targetSide],
  });
  const total = Number(data?.["total"] ?? 1);
  const labels = (data?.["labels"] as string[] | undefined) ?? [];
  const summary = labels.length ? `${labels.slice(0, 4).join(", ")}${labels.length > 4 ? ` and ${labels.length - 4} more` : ""}` : "";
  const title = `${total} connection${total === 1 ? "" : "s"}${summary ? `: ${summary}` : ""}. Click to look closer.`;
  // Weight on a log scale: 1 → 1.5px, 2 → 2.5px, 4 → 3.5px, 8 → 4.5px, as seen on screen.
  const weight = 1.5 + Math.log2(total);
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        {...(markerEnd ? { markerEnd } : {})}
        {...(markerStart ? { markerStart } : {})}
        style={{ strokeWidth: `calc(${weight}px / max(var(--sprawl-zoom, 1), 0.05))` }}
        interactionWidth={0}
      />
      <EdgeLabelRenderer>
        <button
          type="button"
          className="bundle-count nodrag nopan"
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          title={title}
          aria-label={title}
          onClick={() => void flow.fitView({ nodes: [{ id: source }, { id: target }], padding: 0.15, duration: 400, maxZoom: 0.6 })}
        >
          {labels.length === 1 && total === 1 ? labels[0] : total}
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

export const edgeTypes = { floating: FloatingEdge, bundle: BundleEdge };
