import { useEffect, useRef } from "react";
import type { CanvasDocument, Walkthrough } from "../api/types";
import { minutesFor } from "./story";

interface Props {
  doc: CanvasDocument;
  walkthroughs: Walkthrough[];
  onStart: (walkthroughId: string, step?: number) => void;
  onClose: () => void;
}

/** The tour a share link opens on: the one with chapters, else the longest. */
export function featured(walkthroughs: readonly Walkthrough[]): Walkthrough | null {
  return [...walkthroughs].sort((a, b) => (b.chapters?.length ?? 0) - (a.chapters?.length ?? 0) || b.steps.length - a.steps.length || a.id.localeCompare(b.id))[0] ?? null;
}

/**
 * What a share link opens on when the canvas has walkthroughs: the tour's title, one sentence, its chapters with step
 * counts and minutes, one action to start, and the way to just look around. A panel docked to the left edge over the
 * canvas's own map (the picture is the canvas, not an illustration), never a gate: the canvas is already there behind it.
 */
export function Intro({ doc, walkthroughs, onStart, onClose }: Props) {
  const tour = featured(walkthroughs);
  const start = useRef<HTMLButtonElement>(null);
  useEffect(() => { start.current?.focus({ preventScroll: true }); }, []);
  if (!tour) return null;
  const region = doc.regions.find((r) => r.id === tour.regionId)?.title;
  const chapters = tour.chapters ?? [];
  const others = walkthroughs.filter((w) => w.id !== tour.id);
  const minutes = minutesFor(tour);
  return (
    <aside className="intro" aria-labelledby="intro-title">
      <h2 id="intro-title">{tour.title}</h2>
      <p className="intro-summary">{tour.summary ?? `A guided tour of ${region ?? "this canvas"}, step by step.`}</p>
      <p className="intro-meta">{tour.steps.length} steps · about {minutes} min{chapters.length > 0 ? ` · ${chapters.length} chapters` : ""}</p>
      {chapters.length > 0 && (
        <ol className="intro-chapters">
          {chapters.map((c, i) => {
            const end = chapters[i + 1]?.step ?? tour.steps.length;
            return (
              <li key={`${c.step}`}>
                <button type="button" onClick={() => onStart(tour.id, c.step)}>
                  <span className="intro-n">{i + 1}</span>
                  <span className="intro-label">{c.title}</span>
                  <span className="intro-count">{end - c.step} {end - c.step === 1 ? "step" : "steps"}</span>
                </button>
              </li>
            );
          })}
        </ol>
      )}
      <div className="intro-actions">
        <button ref={start} type="button" className="primary" onClick={() => onStart(tour.id)}>Start the tour <kbd>Enter</kbd></button>
        <button type="button" className="quiet" onClick={onClose}>Explore freely</button>
      </div>
      {others.length > 0 && (
        <>
          <h3 className="intro-more">More walkthroughs</h3>
          <ul className="intro-others">
            {others.map((w) => (
              <li key={w.id}>
                <button type="button" onClick={() => onStart(w.id)}>
                  <span className="intro-label">{w.title}</span>
                  <span className="intro-count">{w.steps.length} steps · {minutesFor(w)} min</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="intro-keys">Step with <kbd>←</kbd> <kbd>→</kbd>. Wander off any time; one click brings you back.</p>
    </aside>
  );
}

/** "just now", "4 min ago", "3 h ago", "2 days ago". */
export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  const days = Math.floor(seconds / 86400);
  return days === 1 ? "yesterday" : `${days} days ago`;
}
