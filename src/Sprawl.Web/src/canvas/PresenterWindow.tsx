import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Walkthrough } from "../api/types";
import { Body } from "./parts";
import { chapterAt, type PlayStep } from "./story";

interface Props {
  walkthrough: Walkthrough;
  steps: PlayStep[];
  index: number;
  onNext: () => void;
  onBack: () => void;
  onClose: () => void;
  live: { viewers: number } | null;
}

/**
 * The presenter's own window: this step, its notes, what comes next and the time, on the laptop while the audience sees
 * only the canvas. A second browser window rendered from this page (same state, no sync needed); closing it ends nothing.
 */
export function PresenterWindow(props: Props) {
  const { onClose } = props;
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [started] = useState(() => Date.now());
  useEffect(() => {
    const popup = window.open("", "sprawl-presenter", "width=880,height=620");
    if (!popup) { onClose(); return; }
    popup.document.title = "Presenter · Sprawl";
    popup.document.body.innerHTML = "";
    // Carry the app's styles and theme over, so the window looks like Sprawl.
    for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style')) popup.document.head.appendChild(node.cloneNode(true));
    popup.document.documentElement.dataset["theme"] = document.documentElement.dataset["theme"] ?? "";
    const root = popup.document.createElement("div");
    root.className = "presenter-window";
    popup.document.body.appendChild(root);
    setHost(root);
    const closed = window.setInterval(() => { if (popup.closed) onClose(); }, 500);
    const unload = () => popup.close();
    window.addEventListener("pagehide", unload);
    return () => { window.clearInterval(closed); window.removeEventListener("pagehide", unload); popup.close(); };
  }, [onClose]);
  if (!host) return null;
  return createPortal(<Desk {...props} started={started} win={host.ownerDocument.defaultView!} />, host);
}

function Desk({ walkthrough, steps, index, onNext, onBack, live, started, win }: Props & { started: number; win: Window }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = win.setInterval(() => setNow(Date.now()), 1000);
    const keys = (event: KeyboardEvent) => {
      if (["ArrowRight", "ArrowDown", "PageDown", " ", "Enter"].includes(event.key)) { event.preventDefault(); onNext(); }
      if (["ArrowLeft", "ArrowUp", "PageUp"].includes(event.key)) { event.preventDefault(); onBack(); }
    };
    win.addEventListener("keydown", keys);
    return () => { win.clearInterval(tick); win.removeEventListener("keydown", keys); };
  }, [onBack, onNext, win]);
  const step = steps[index];
  const following = steps[index + 1];
  const chapter = chapterAt(walkthrough, steps, index);
  const elapsed = useMemo(() => {
    const s = Math.floor((now - started) / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }, [now, started]);
  if (!step) return null;
  return (
    <div className="desk">
      <header className="desk-head">
        <span className="desk-title">{walkthrough.title}{chapter ? ` · ${chapter.title}` : ""}</span>
        <span className="desk-count">{index + 1} / {steps.length}</span>
        <span className="desk-clock">{elapsed}</span>
        {live && <span className="desk-live">Live · {live.viewers}</span>}
      </header>
      <Section label="Now">
        <div className="desk-now"><Body markdown={step.text} /></div>
      </Section>
      <Section label="Notes">
        {step.notes ? <div className="desk-notes"><Body markdown={step.notes} /></div> : <p className="desk-empty">No notes for this step.</p>}
      </Section>
      <Section label="Next">
        {following ? <div className="desk-next"><Body markdown={following.text} /></div> : <p className="desk-empty">This is the last step.</p>}
      </Section>
      <footer className="desk-foot">
        <button type="button" className="quiet" disabled={index === 0} onClick={onBack}>← Back</button>
        <button type="button" className="primary" onClick={onNext}>{following ? "Next →" : "Finish"}</button>
      </footer>
    </div>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="desk-section">
      <h2>{label}</h2>
      {children}
    </section>
  );
}
