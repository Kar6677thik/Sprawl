import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { LiveState } from "../api/types";

const HEARTBEAT_MS = 10_000;
const THROTTLE_MS = 120;

/**
 * The presenter's side: while live, every moment (step, view, laser) is posted, at most every 120 ms, plus a heartbeat so
 * viewers know the presenter is still there. Stopping ends the session for everyone.
 */
export function useLivePublisher(canvasId: string) {
  const [live, setLive] = useState(false);
  const [viewers, setViewers] = useState(0);
  const latest = useRef<LiveState | null>(null);
  // Read by timers and cleanups that may outlive a stop: nothing is posted once the presentation has ended.
  const liveRef = useRef(false);
  const sentAt = useRef(0);
  const timer = useRef<number | null>(null);

  const flush = useCallback(() => {
    timer.current = null;
    const state = latest.current;
    if (!state || !liveRef.current) return;
    sentAt.current = Date.now();
    void api.goLive(canvasId, state).then((ack) => setViewers(ack.viewers), () => undefined);
  }, [canvasId]);

  // Moments arrive in parts (the step and view from the canvas, the pointer from the laser): each part updates only its own
  // fields, so a laser move never wipes the step viewers are on.
  const publish = useCallback((state: Partial<Omit<LiveState, "live">>) => {
    if (!liveRef.current) return;
    latest.current = { ...(latest.current ?? {}), ...state, live: true } as LiveState;
    if (timer.current !== null) return;
    const wait = Math.max(0, THROTTLE_MS - (Date.now() - sentAt.current));
    timer.current = window.setTimeout(flush, wait);
  }, [flush]);

  useEffect(() => {
    if (!live) return;
    const beat = window.setInterval(() => { if (Date.now() - sentAt.current > HEARTBEAT_MS / 2) flush(); }, HEARTBEAT_MS);
    const leave = () => { void fetch(`/api/v1/canvases/${encodeURIComponent(canvasId)}/live`, { method: "DELETE", headers: { "X-Sprawl-Request": "1" }, keepalive: true }); };
    window.addEventListener("pagehide", leave);
    return () => { window.clearInterval(beat); window.removeEventListener("pagehide", leave); };
  }, [canvasId, flush, live]);

  const start = useCallback(() => { liveRef.current = true; setLive(true); setViewers(0); }, []);
  const stop = useCallback(() => {
    liveRef.current = false;
    setLive(false);
    latest.current = null;
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
    void api.endLive(canvasId).catch(() => undefined);
  }, [canvasId]);
  return { live, viewers, start, stop, publish: live ? publish : null };
}

/**
 * A share-link viewer's side: one event stream, reconnecting by itself (and reopened with backoff when refused). Returns the presenter's latest moment while a
 * presentation is live, else null.
 */
export function useLiveViewer(token: string | null): LiveState | null {
  const [state, setState] = useState<LiveState | null>(null);
  useEffect(() => {
    if (!token || typeof EventSource === "undefined") return;
    // EventSource retries dropped connections itself, but gives up for good on an HTTP error (a 429 from the share rate
    // limiter, say). Then open a fresh one after a growing pause; a revoked link just keeps failing quietly and slowly.
    let source: EventSource | null = null;
    let retry: number | null = null;
    let pause = 5_000;
    const connect = () => {
      retry = null;
      const current = new EventSource(`/api/v1/shared/${encodeURIComponent(token)}/live`);
      source = current;
      current.onopen = () => { pause = 5_000; };
      current.onmessage = (event) => {
        try {
          const next = JSON.parse(event.data as string) as LiveState;
          setState(next.live ? next : null);
        } catch { /* a garbled event: keep the last good one */ }
      };
      current.onerror = () => {
        if (current.readyState !== EventSource.CLOSED) return;
        setState(null);
        retry = window.setTimeout(connect, pause);
        pause = Math.min(pause * 2, 300_000);
      };
    };
    connect();
    return () => { if (retry !== null) window.clearTimeout(retry); source?.close(); };
  }, [token]);
  return state;
}
