import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { CanvasDocument, ShareLink, WalkthroughReach } from "../api/types";

const EXPIRY = [
  { label: "Never (until revoked)", days: 0 },
  { label: "1 day", days: 1 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
];

/**
 * Make a read-only link to this canvas or one region of it, and see and revoke the links that still work. The link is shown once:
 * Sprawl keeps only a fingerprint of it, so a lost link is revoked and made again, never recovered.
 */
export function ShareDialog({ doc, regionId, onClose }: { doc: CanvasDocument; regionId: string | null; onClose: () => void }) {
  const [scope, setScope] = useState<string>(regionId ?? "");
  const [days, setDays] = useState(0);
  const [label, setLabel] = useState("");
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [made, setMade] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canvasId = doc.meta.id;
  const sheet = useRef<HTMLDivElement>(null);

  // A modal: focus moves in, Tab stays inside, and focus returns to where it was when the dialog closes.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sheet.current?.querySelector<HTMLElement>("select, input, button")?.focus();
    return () => before?.focus();
  }, []);
  const trap = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
    if (event.key !== "Tab" || !sheet.current) return;
    const items = [...sheet.current.querySelectorAll<HTMLElement>("button, input, select, textarea, [href]")].filter((el) => !el.hasAttribute("disabled"));
    if (items.length === 0) return;
    const [first, last] = [items[0]!, items[items.length - 1]!];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  const tops = doc.regions.filter((r) => !r.parentId);

  const refresh = useCallback(() => { api.shares(canvasId).then(setLinks, (e: Error) => setError(e.message)); }, [canvasId]);
  useEffect(refresh, [refresh]);

  const create = async () => {
    setError(null); setCopied(false);
    try {
      const created = await api.createShare(canvasId, { ...(scope ? { region: scope } : {}), ...(days ? { expiresInDays: days } : {}), ...(label.trim() ? { label: label.trim() } : {}) });
      setMade(created.url);
      refresh();
    } catch (failure) { setError(failure instanceof Error ? failure.message : "The link could not be made."); }
  };
  const copy = async () => { if (made) { try { await navigator.clipboard.writeText(made); setCopied(true); } catch { setCopied(false); } } };
  const revoke = async (link: ShareLink) => {
    try { await api.revokeShare(canvasId, link.id); refresh(); } catch (failure) { setError(failure instanceof Error ? failure.message : "Could not revoke."); }
  };
  const when = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

  return (
    <div className="overlay" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={sheet} className="sheet share-sheet" role="dialog" aria-modal="true" aria-label="Share read-only" onKeyDown={trap}>
        <header className="panel-header">
          <span className="panel-title">Share read-only</span>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </header>
        <div className="panel-body">
          <p className="share-note">Anyone with the link can view, without signing in. They can't edit, see history or open your other canvases.</p>
          <label className="field"><span>What to share</span>
            <select value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="">The whole canvas</option>
              {tops.map((r) => <option key={r.id} value={r.id}>Only: {r.title}</option>)}
            </select>
          </label>
          <label className="field"><span>Link stops working</span>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {EXPIRY.map((x) => <option key={x.days} value={x.days}>{x.label}</option>)}
            </select>
          </label>
          <label className="field"><span>Note to self <em>(optional, e.g. who it's for)</em></span>
            <input value={label} maxLength={80} placeholder="For the review with Asha" onChange={(e) => setLabel(e.target.value)} />
          </label>
          <footer className="dialog-actions"><button type="button" className="primary" onClick={() => void create()}>Make link</button></footer>
          {made && (
            <div className="share-made" role="status">
              <input readOnly value={made} onFocus={(e) => e.currentTarget.select()} aria-label="Share link" />
              <button type="button" className="small" onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</button>
              <p className="share-note">Copy it now: it is shown only once.{new URL(made).host === location.host
                ? " This link is on your private address, so it opens only on your own devices until the public share address is set up." : ""}</p>
            </div>
          )}
          {error && <p className="share-error" role="alert">{error}</p>}
          <h3 className="share-heading">Links that work now {links.length > 0 && <span>{links.length}</span>}</h3>
          {links.length === 0 ? <p className="share-note">None.</p> : (
            <ul className="share-list">
              {links.map((link) => (
                <li key={link.id}>
                  <span className="share-what">{link.regionTitle ? `Only: ${link.regionTitle}` : "Whole canvas"}{link.label ? ` · ${link.label}` : ""}</span>
                  <span className="share-when">made {when(link.createdAt)} · {link.expiresAt ? `until ${when(link.expiresAt)}` : "no expiry"}</span>
                  <button type="button" className="quiet small" onClick={() => void revoke(link)}>Revoke</button>
                  {(link.reach ?? []).filter((r) => r.steps.some((n) => n > 0)).map((r) => <Funnel key={r.walkthroughId} reach={r} title={doc.walkthroughs?.find((w) => w.id === r.walkthroughId)?.title ?? "A walkthrough"} />)}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * How far this link's viewers got through one walkthrough: a bar per written step, from how many started to how many reached
 * the end. Counts only: viewers are never identified, autoplay is not counted, and Do Not Track is respected.
 */
function Funnel({ reach, title }: { reach: WalkthroughReach; title: string }) {
  const max = Math.max(1, ...reach.steps);
  const started = reach.steps[0] ?? 0, finished = reach.steps[reach.steps.length - 1] ?? 0;
  const summary = `${title}: ${started} started, ${finished} reached the last step`;
  return (
    <div className="funnel" aria-label={summary}>
      <span className="funnel-title">{title}</span>
      <span className="funnel-bars" aria-hidden="true">
        {reach.steps.map((n, i) => <span key={i} className="funnel-bar" style={{ height: `${Math.max(2, (n / max) * 100)}%` }} title={`Step ${i + 1}: ${n}`} />)}
      </span>
      <span className="funnel-meta">{started} started · {finished} finished</span>
    </div>
  );
}
