import { BaseEdge, getBezierPath, getSmoothStepPath, Position, useInternalNode, type EdgeProps } from "@xyflow/react";
import { curvedPath, floatingEndpoints, type Rect, type Side } from "./geometry";

const POSITION: Record<Side, Position> = { top: Position.Top, right: Position.Right, bottom: Position.Bottom, left: Position.Left };

/** An edge that attaches to the facing sides of its two nodes instead of fixed handles. */
export function FloatingEdge({ id, source, target, markerEnd, markerStart, style, label, interactionWidth, data }: EdgeProps) {
  const from = useInternalNode(source);
  const to = useInternalNode(target);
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
  const [path, labelX, labelY] = curve ? [curve.path, curve.labelX, curve.labelY]
    : data?.["orthogonal"] ? getSmoothStepPath({ ...ends, borderRadius: 10, offset: 18 }) : getBezierPath(ends);
  return (
    <BaseEdge
      id={id}
      path={path}
      {...(markerEnd ? { markerEnd } : {})}
      {...(markerStart ? { markerStart } : {})}
      {...(style ? { style } : {})}
      {...(label ? { label, labelX, labelY, labelBgPadding: [4, 2] as [number, number], labelBgBorderRadius: 4 } : {})}
      interactionWidth={interactionWidth ?? 14}
    />
  );
}

function sideMiddle(r: Rect, side: Side): { x: number; y: number } {
  switch (side) {
    case "top": return { x: r.x + r.w / 2, y: r.y };
    case "bottom": return { x: r.x + r.w / 2, y: r.y + r.h };
    case "left": return { x: r.x, y: r.y + r.h / 2 };
    default: return { x: r.x + r.w, y: r.y + r.h / 2 };
  }
}

export const edgeTypes = { floating: FloatingEdge };
