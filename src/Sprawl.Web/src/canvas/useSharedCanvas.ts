import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/client";
import type { CanvasDocument } from "../api/types";
import type { CanvasController } from "./useCanvas";

const POLL_MS = 60_000;

/**
 * A canvas opened from a read-only share link: the same shape as useCanvas, so CanvasView renders it unchanged, but every write
 * is a no-op. Live: while the tab is visible it checks for changes every minute (an unchanged canvas costs a 304).
 */
export function useSharedCanvas(token: string): CanvasController {
  const [doc, setDoc] = useState<CanvasDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<CanvasController["notice"]>(null);
  const etag = useRef<string | undefined>(undefined);
  const noticeId = useRef(0);
  const request = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++request.current;
    try {
      const result = await api.shared(token, etag.current);
      if (mine !== request.current) return; // a newer check has already answered
      if (result) { setDoc(result.doc); etag.current = result.etag ?? undefined; }
      setError(null);
    } catch (failure) {
      if (mine !== request.current) return;
      // 404: revoked, expired or gone. Stop showing the canvas. Anything else (offline, 429) keeps it and retries next time.
      if (failure instanceof ApiError && failure.status === 404) { setDoc(null); etag.current = undefined; }
      setError(failure instanceof Error ? failure.message : "This link could not be opened.");
    }
  }, [token]);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void reload(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [reload]);

  const say = useCallback((text: string) => setNotice({ id: ++noticeId.current, text }), []);
  const nothing = useCallback(async () => undefined, []);
  return {
    doc, error, fresh: new Set<string>(), notice, live: doc !== null, reload, say,
    write: async () => null, move: nothing, undo: nothing, redo: nothing, undoVersion: nothing, tidy: nothing, revertTo: nothing,
    dismissNotice: () => setNotice(null),
  } as unknown as CanvasController;
}
