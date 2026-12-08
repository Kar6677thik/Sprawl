import { useEffect, useRef, useState } from "react";
import { useStore } from "@xyflow/react";
import type { Walkthrough } from "../api/types";
import { Body } from "./parts";
import { chapterAt, type PlayStep } from "./story";

export interface Box { x: number; y: number; w: number; h: number }

interface Props {
  walkthrough: Walkthrough;
  steps: PlayStep[];
  index: number;
  /** The lit items' bounds in canvas coordinates: the caption sits beside them. */
  box: Box | null;
  /** Jump to a step (the menu, Back). */
  onStep: (index: number) => void;
  /** Next: enters a goto, returns from one at the end, finishes at the very end. */
  onNext: () => void;
  onExit: () => void;
  /** Autoplay: on, and its toggle. Any interaction pauses it. */
  playing: boolean;
  onPlay: (on: boolean) => void;
  /** The viewer wandered off (panned or zoomed): one control brings them back to the step. */
  wandered: boolean;
  onResume: () => void;
  /** A goto step's target, and where a goto returns to. */
  gotoTitle: string | null;
  returnTitle: string | null;
  /** Owner only: open the presenter window (notes, next step, timer). */
  onPresenter?: (() => void) | undefined;
  /** Live presenting: shown in the strip while the audience follows; or the way to start. */
  live?: { viewers: number; onStop: () => void } | undefined;
  onGoLive?: (() => void) | undefined;
  motion: boolean;
  onMotion: (on: boolean) => void;
}

const CAPTION_W = 340;
const GAP = 28;

/**
 * The words beside the picture (spatial contiguity: words next to what they name) and the controls docked to the bottom
 * edge. The caption follows the lit items as the camera moves; on narrow screens, or with no room beside them, it docks
 * above the strip. The strip is flat: one surface, one top rule, no shadow, nothing floating.
 */
export function Player(props: Props) {
  const { walkthrough, steps, index, box, onStep, onNext, onExit, playing, onPlay, wandered, onResume, gotoTitle, returnTitle, onPresenter, live, onGoLive, motion, onMotion } = props;
  const step = steps[index];
  const [menu, setMenu] = useState(false);
  const [transcript, setTranscript] = useState(false);
  const narrow = useNarrow();
  const chapter = chapterAt(walkthrough, steps, index);
  const total = steps.length;
  const last = index === total - 1;
  if (!step) return null;
  const nextLabel = step.kind === "goto" && gotoTitle ? `Open ${gotoTitle}` : last && returnTitle ? `Back to ${returnTitle}` : last ? "Finish" : "Next";
  return (
    <>
      {narrow
        ? <Deck steps={steps} index={index} onStep={onStep} motion={motion} />
        : !transcript && <Caption key={`${walkthrough.id}:${index}`} step={step} box={box} />}
      {transcript && !narrow && <Transcript walkthrough={walkthrough} steps={steps} index={index} onStep={onStep} onClose={() => setTranscript(false)} />}
      <div className="player" role="region" aria-label={`Walkthrough: ${walkthrough.title}`}>
        <div className="player-where">
          <span className="player-title">{walkthrough.title}</span>
          <button type="button" className="quiet small player-menu-button" aria-expanded={menu} aria-haspopup="true" onClick={() => setMenu((m) => !m)}>
            {chapter ? `${chapter.title}` : "Steps"} <span aria-hidden="true">▾</span>
          </button>
          {menu && <StepMenu walkthrough={walkthrough} steps={steps} index={index} onPick={(i) => { setMenu(false); onStep(i); }} onClose={() => setMenu(false)} />}
        </div>
        <div className="player-moves">
          <button type="button" className="quiet small" disabled={index === 0} onClick={() => onStep(index - 1)} aria-label="Previous step"><kbd>←</kbd> Back</button>
          <span className="player-count" aria-live="polite">
            {chapter ? <>Chapter {chapter.index + 1} · {chapter.position} / {chapter.count}</> : <>{index + 1} / {total}</>}
          </span>
          <button type="button" className="primary small" onClick={onNext}>{nextLabel} <kbd>→</kbd></button>
          {step.kind === "goto" && gotoTitle && !last && <button type="button" className="quiet small" onClick={() => onStep(index + 1)}>Skip</button>}
        </div>
        <div className="player-tools">
          {wandered && <button type="button" className="small" onClick={onResume}>Resume at step {index + 1}</button>}
          {live && <span className="player-live">Live · {live.viewers === 1 ? "1 viewer" : `${live.viewers} viewers`} <button type="button" className="quiet small" onClick={live.onStop}>Stop</button></span>}
          {!narrow && <button type="button" className="quiet small" aria-pressed={transcript} title="The whole walkthrough as text" onClick={() => setTranscript((t) => !t)}>Transcript</button>}
          <button type="button" className="quiet small" aria-pressed={playing} onClick={() => onPlay(!playing)}>{playing ? "Pause" : "Autoplay"}</button>
          <button type="button" className="quiet small" aria-pressed={!motion} title="Motion: camera moves and travelling colour" onClick={() => onMotion(!motion)}>{motion ? "Still" : "Motion"}</button>
          {onGoLive && <button type="button" className="quiet small" title="Everyone with a share link follows your steps, view and laser" onClick={onGoLive}>Go live</button>}
          {onPresenter && <button type="button" className="quiet small" onClick={onPresenter}>Presenter view</button>}
          <button type="button" className="quiet small" onClick={onExit}>Exit <kbd>Esc</kbd></button>
        </div>
      </div>
    </>
  );
}

/** The step's caption: beside the lit items when there is room on either side, else docked above the strip. */
function Caption({ step, box }: { step: PlayStep; box: Box | null }) {
  const [x, y, zoom] = useStore((s) => s.transform);
  const width = useStore((s) => s.width);
  const height = useStore((s) => s.height);
  let place: { left: number; top: number } | null = null;
  if (box && width >= 760) {
    const left = box.x * zoom + x, right = (box.x + box.w) * zoom + x;
    const mid = (box.y + box.h / 2) * zoom + y;
    const top = Math.max(16, Math.min(height - 160, mid - 60));
    if (right + GAP + CAPTION_W <= width - 16) place = { left: Math.max(16, right + GAP), top };
    else if (left - GAP - CAPTION_W >= 16) place = { left: left - GAP - CAPTION_W, top };
  }
  return (
    <div className={`caption${place ? " is-beside" : " is-docked"}${step.kind ? ` kind-${step.kind}` : ""}`} aria-live="polite"
      style={place ? { left: place.left, top: place.top, width: CAPTION_W } : undefined}>
      <Body markdown={step.text} />
      {step.marks.some((m) => m.note) && (
        <ul className="caption-marks">
          {step.marks.filter((m) => m.note).map((m) => <li key={m.target} className={`mark-${m.state}`}><span className="caption-mark-state">{m.state}</span> {m.note}</li>)}
        </ul>
      )}
    </div>
  );
}

/**
 * The walkthrough as text, chapter by chapter: for reading at one's own pace, for a screen reader, or to find a step.
 * It takes the caption's place; the current step is marked and kept in view.
 */
function Transcript({ walkthrough, steps, index, onStep, onClose }: { walkthrough: Walkthrough; steps: PlayStep[]; index: number; onStep: (i: number) => void; onClose: () => void }) {
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    list.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
  }, [index]);
  const chapters = chapterAt(walkthrough, steps, 0)?.chapters ?? [];
  return (
    <aside className="transcript" aria-label={`Transcript: ${walkthrough.title}`}>
      <header className="transcript-head">
        <h2>{walkthrough.title}</h2>
        <button type="button" className="icon-button" aria-label="Close the transcript" onClick={onClose}>×</button>
      </header>
      {walkthrough.summary && <p className="transcript-summary">{walkthrough.summary}</p>}
      <ol ref={list} className="transcript-steps">
        {steps.map((s, i) => {
          const chapter = chapters.find((c) => c.start === i);
          return (
            <li key={i} {...(i === index ? { "aria-current": "step" as const } : {})}>
              {chapter && <h3 className="transcript-chapter">{chapter.title}</h3>}
              <button type="button" className="transcript-step" onClick={() => onStep(i)}>
                <span className="transcript-n">{i + 1}</span>
                <span className="transcript-text"><Body markdown={s.text} /></span>
              </button>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}

/** Phone width: the story is a deck of cards to swipe, not a caption over a canvas too small to hold one beside it. */
function useNarrow(): boolean {
  const query = "(max-width: 640px)";
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setNarrow(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return narrow;
}

/**
 * Every step as a card in a horizontal, snapping row under the canvas (the scrollytelling pattern turned sideways, so the
 * picture stays in view). A card that settles in view becomes the step; a step chosen elsewhere (Next, a key, a live
 * presenter) scrolls its card into view.
 */
function Deck({ steps, index, onStep, motion }: { steps: PlayStep[]; index: number; onStep: (i: number) => void; motion: boolean }) {
  const deck = useRef<HTMLOListElement>(null);
  const steering = useRef<number | null>(null);
  const current = useRef(index);
  current.current = index;
  useEffect(() => {
    const card = deck.current?.children[index] as HTMLElement | undefined;
    if (!card || !deck.current) return;
    const left = card.offsetLeft - (deck.current.clientWidth - card.clientWidth) / 2;
    if (Math.abs(deck.current.scrollLeft - left) < 4) return;
    steering.current = index;
    deck.current.scrollTo({ left, behavior: motion ? "smooth" : "auto" });
  }, [index, motion]);
  useEffect(() => {
    const root = deck.current;
    if (!root) return;
    let settle = 0;
    const onScroll = () => {
      window.clearTimeout(settle);
      // Wait for the snap to land, then take whichever card is centred.
      settle = window.setTimeout(() => {
        const middle = root.scrollLeft + root.clientWidth / 2;
        let best = 0, distance = Infinity;
        Array.from(root.children).forEach((child, i) => {
          const el = child as HTMLElement;
          const d = Math.abs(el.offsetLeft + el.clientWidth / 2 - middle);
          if (d < distance) { distance = d; best = i; }
        });
        const steered = steering.current;
        steering.current = null;
        if (steered !== null && steered === best) return;
        if (best !== current.current) onStep(best);
      }, 120);
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => { root.removeEventListener("scroll", onScroll); window.clearTimeout(settle); };
  }, [onStep]);
  return (
    <ol ref={deck} className="deck" aria-label="Steps">
      {steps.map((s, i) => (
        <li key={i} className={`deck-card${i === index ? " is-current" : ""}${s.kind ? ` kind-${s.kind}` : ""}`} aria-current={i === index ? "step" : undefined}>
          <span className="deck-n">{i + 1} / {steps.length}</span>
          <Body markdown={s.text} />
        </li>
      ))}
    </ol>
  );
}

/** Chapters (or, without them, the steps) on demand: a list, not a row of dots that cannot hold 34 steps. */
function StepMenu({ walkthrough, steps, index, onPick, onClose }: { walkthrough: Walkthrough; steps: PlayStep[]; index: number; onPick: (i: number) => void; onClose: () => void }) {
  const ref = useRef<HTMLOListElement>(null);
  const chapter = chapterAt(walkthrough, steps, index);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("[aria-current] button, button")?.focus();
    const away = (event: PointerEvent) => { if (!ref.current?.parentElement?.contains(event.target as Node)) onClose(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", escape, true);
    return () => { window.removeEventListener("pointerdown", away); window.removeEventListener("keydown", escape, true); };
  }, [onClose]);
  if (chapter) {
    return (
      <ol ref={ref} className="player-menu" aria-label="Chapters">
        {chapter.chapters.map((c, i) => {
          const end = i + 1 < chapter.chapters.length ? chapter.chapters[i + 1]!.start : steps.length;
          return (
            <li key={c.title + i} {...(i === chapter.index ? { "aria-current": "true" as const } : {})}>
              <button type="button" onClick={() => onPick(c.start)}>
                <span className="player-menu-n">{i + 1}</span><span className="player-menu-label">{c.title}</span><span className="player-menu-meta">{end - c.start} steps</span>
              </button>
            </li>
          );
        })}
      </ol>
    );
  }
  return (
    <ol ref={ref} className="player-menu" aria-label="Steps">
      {steps.map((s, i) => (
        <li key={i} {...(i === index ? { "aria-current": "true" as const } : {})}>
          <button type="button" onClick={() => onPick(i)}>
            <span className="player-menu-n">{i + 1}</span><span className="player-menu-label">{firstLine(s.text)}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function firstLine(text: string): string {
  const plain = text.replace(/[*_`#>[\]]/g, "").replace(/\s+/g, " ").trim();
  return plain.length > 72 ? `${plain.slice(0, 70)}…` : plain;
}
