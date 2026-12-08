import { useMemo } from "react";
import { CanvasView } from "./CanvasView";
import { useSharedCanvas } from "./useSharedCanvas";
import { ThemeButton } from "../theme/ThemeButton";
import { ago } from "./Intro";

/** A canvas opened from a share link: read-only, no sign-in, nothing but what was shared. */
export function SharePage({ token }: { token: string }) {
  const canvas = useSharedCanvas(token);
  const { doc } = canvas;
  const widgetUrl = useMemo(() => (cardId: string, theme: string) =>
    `/api/v1/shared/${encodeURIComponent(token)}/widgets/${encodeURIComponent(cardId)}?theme=${theme}`, [token]);
  // ?embed=1: framed in another page (where the owner allows it). No bar and no intro panel, just the canvas and a way out.
  const embed = useMemo(() => new URLSearchParams(window.location.search).get("embed") === "1", []);
  if (embed) {
    const full = `${window.location.origin}${window.location.pathname}`;
    return (
      <div className="canvas-page is-shared is-embed">
        {canvas.error && !doc && <p className="empty">This link doesn't open anything. It may have been revoked or have expired.</p>}
        {doc && <CanvasView canvas={canvas} readOnly widgetUrl={widgetUrl} follow={token} />}
        {doc && (
          <a className="embed-open" href={full} target="_blank" rel="noopener noreferrer" title="Open the full canvas in a new tab">
            <span className="embed-title">{doc.meta.title}</span> <span aria-hidden="true">↗</span>
          </a>
        )}
      </div>
    );
  }
  return (
    <div className="canvas-page is-shared">
      <header className="bar">
        <div className="bar-title">
          <h1>{doc?.meta.title ?? (canvas.error ? "Link not available" : "Loading…")}</h1>
          {doc && <span className="bar-meta" title="A live, read-only copy: it follows the owner's changes">Read-only · updated {ago(doc.updatedAt)}</span>}
        </div>
        <ThemeButton />
      </header>
      {canvas.error && !doc && <p className="empty">This link doesn't open anything. It may have been revoked or have expired.</p>}
      {doc && <CanvasView canvas={canvas} readOnly widgetUrl={widgetUrl} intro follow={token} />}
    </div>
  );
}
