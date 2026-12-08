import { useSyncExternalStore } from "react";

/**
 * Three routes: "/" (canvas list), "/c/<id>" (a canvas) and "/s/<token>" (a read-only share link, opened without signing in).
 * The API's SPA fallback serves index.html for all of them.
 */
export type Route = { name: "home" } | { name: "canvas"; id: string } | { name: "share"; token: string };

export function parseRoute(path: string): Route {
  const share = /^\/s\/([A-Za-z0-9_-]{43})\/?$/.exec(path);
  if (share) return { name: "share", token: share[1]! };
  const match = /^\/c\/(cv_[0-9a-z]{8})\/?$/.exec(path);
  return match ? { name: "canvas", id: match[1]! } : { name: "home" };
}

const listeners = new Set<() => void>();

export function navigate(path: string) {
  if (path !== location.pathname) history.pushState(null, "", path);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

export function usePath() {
  return useSyncExternalStore(subscribe, () => location.pathname);
}
