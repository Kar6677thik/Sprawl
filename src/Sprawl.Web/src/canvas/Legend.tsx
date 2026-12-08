import type { LegendEntry } from "./legendEntries";
import { shapeOutline } from "./shapes";

const DASH: Record<string, string | undefined> = { dashed: "6 4", dotted: "1 4" };

/** The diagram's key, written from what is on screen. Collapses to its heading; the choice is remembered. */
export function Legend({ entries, open, onToggle }: { entries: LegendEntry[]; open: boolean; onToggle: () => void }) {
  if (entries.length === 0) return null;
  return (
    <aside className={`legend${open ? " is-open" : ""}`} aria-label="Legend">
      <button type="button" className="legend-head" aria-expanded={open} onClick={onToggle} title="Legend · K">
        Legend <span className="legend-count">{entries.length}</span>
      </button>
      {open && (
        <ul className="legend-list">
          {entries.map((entry) => (
            <li key={`${entry.kind}:${entry.label}`} className="legend-row">
              <span className="legend-swatch" aria-hidden="true">{swatch(entry)}</span>
              <span className="legend-text">
                <span className="legend-label">{entry.label}</span>
                {entry.examples.length > 0 && <span className="legend-examples">{entry.examples.join(", ")}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

function swatch(entry: LegendEntry) {
  switch (entry.kind) {
    case "shape":
      return <svg width="30" height="20" viewBox="0 0 30 20" className="legend-shape">{shapeOutline(entry.shape, 30, 20, 1.25)}</svg>;
    case "line":
      return (
        <svg width="30" height="20" viewBox="0 0 30 20" className="legend-line">
          <line x1="2" y1="10" x2="28" y2="10" strokeWidth={entry.line === "thick" ? 2.75 : 1.5} strokeDasharray={DASH[entry.line]} strokeLinecap={entry.line === "dotted" ? "round" : "butt"} />
        </svg>
      );
    case "mark":
      return <span className={`legend-dot mark-tag-${entry.state}`} />;
  }
}
