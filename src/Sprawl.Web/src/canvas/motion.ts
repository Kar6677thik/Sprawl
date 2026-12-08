import { useCallback, useEffect, useState } from "react";

const KEY = "sprawl.motion";

/**
 * Whether presentations move (camera glides, travelling colour, packets) or cut. Follows the system's reduced-motion
 * setting until the viewer flips the toggle, which then wins in either direction (WCAG 2.3.3, technique C39).
 */
export function useMotion(): [boolean, (on: boolean) => void] {
  const [system, setSystem] = useState(() => !reduced());
  const [choice, setChoice] = useState<boolean | null>(() => readChoice());
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!query) return;
    const change = () => setSystem(!query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  const set = useCallback((on: boolean) => {
    setChoice(on);
    try { localStorage.setItem(KEY, on ? "on" : "off"); } catch { /* blocked storage: the choice lasts this visit */ }
  }, []);
  return [choice ?? system, set];
}

function reduced(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function readChoice(): boolean | null {
  try {
    const value = localStorage.getItem(KEY);
    return value === "on" ? true : value === "off" ? false : null;
  } catch { return null; }
}
