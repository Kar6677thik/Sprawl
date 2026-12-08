import { useMemo } from "react";
import { CanvasView } from "./CanvasView";
import { useSharedCanvas } from "./useSharedCanvas";
import { ThemeButton } from "../theme/ThemeButton";

/** A canvas opened from a share link: read-only, no sign-in, nothing but what was shared. */
export function SharePage({ token }: { token: string }) {
  const canvas = useSharedCanvas(token);
  const { doc } = canvas;
  const widgetUrl = useMemo(() => (cardId: string, theme: string) =>
    `/api/v1/shared/${encodeURIComponent(token)}/widgets/${encodeURIComponent(cardId)}?theme=${theme}`, [token]);
  return (
    <div className="canvas-page is-shared">
      <header className="bar">
        <div className="bar-title">
          <h1>{doc?.meta.title ?? (canvas.error ? "Link not available" : "Loading…")}</h1>
          {doc && <span className="bar-meta">Read-only · {doc.cards.length} cards</span>}
        </div>
        <span className="share-badge" title="You are viewing a read-only copy shared from Sprawl">Shared with you</span>
        <ThemeButton />
      </header>
      {canvas.error && !doc && <p className="empty">This link doesn't open anything. It may have been revoked or have expired.</p>}
      {doc && <CanvasView canvas={canvas} readOnly widgetUrl={widgetUrl} />}
    </div>
  );
}
