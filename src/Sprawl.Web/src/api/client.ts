import type { LiveState, CreatedShare, ShareLink, BatchRequest, BatchResult, CanvasDocument, CanvasInsights, CardContext, LinkTarget, ReviewGrade, ReviewQueue, ReviewState, CanvasSummary, HistoryEntry, SearchResult, Session } from "./types";

/** A refused request, carrying the API's stable problem `code` (see ErrorCodes in Sprawl.Contracts). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly currentVersion: number | null = null,
    readonly entities: string[] = [],
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Fetch = typeof fetch;

/**
 * Thin client for /api/v1. Every unsafe request carries `X-Sprawl-Request: 1` (the API's cross-site guard) and,
 * when the caller knows the version it based its change on, `If-Match`.
 */
export class SprawlClient {
  constructor(private readonly fetcher: Fetch = (input, init) => fetch(input, init)) {}

  session = () => this.json<Session>("GET", "/api/v1/session");
  signIn = (password: string, code?: string) => this.json<void>("POST", "/api/v1/session", { password, code });
  devSignIn = () => this.json<void>("POST", "/api/v1/session/dev");
  signOut = () => this.json<void>("DELETE", "/api/v1/session");

  listCanvases = (query: { q?: string; tag?: string; archived?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.tag) params.set("tag", query.tag);
    if (query.archived) params.set("archived", "true");
    const suffix = params.size > 0 ? `?${params}` : "";
    return this.json<CanvasSummary[]>("GET", `/api/v1/canvases${suffix}`);
  };

  createCanvas = (title: string, description?: string) =>
    this.json<BatchResult>("POST", "/api/v1/canvases", { title, description, requestId: crypto.randomUUID() });

  canvas = (id: string) => this.json<CanvasDocument>("GET", `/api/v1/canvases/${encodeURIComponent(id)}`);

  batch = (id: string, request: BatchRequest, ifMatch?: number) =>
    this.json<BatchResult>("POST", `/api/v1/canvases/${encodeURIComponent(id)}/batches`, { requestId: crypto.randomUUID(), ...request }, ifMatch);

  resolveLink = (id: string, target: string) =>
    this.json<LinkTarget>("GET", `/api/v1/canvases/${encodeURIComponent(id)}/links/resolve?target=${encodeURIComponent(target)}`);

  stateAt = (id: string, version: number) => this.json<CanvasDocument>("GET", `/api/v1/canvases/${encodeURIComponent(id)}/state?version=${version}`);

  mermaid = async (id: string, region: string) => {
    const response = await this.fetcher(`/api/v1/canvases/${encodeURIComponent(id)}/regions/${encodeURIComponent(region)}/mermaid`, { credentials: "same-origin" });
    if (!response.ok) throw toError(response.status, await response.text());
    return response.text();
  };

  insights = (id: string) => this.json<CanvasInsights>("GET", `/api/v1/canvases/${encodeURIComponent(id)}/insights`);

  cardContext = (id: string, cardId: string) =>
    this.json<CardContext>("GET", `/api/v1/canvases/${encodeURIComponent(id)}/cards/${encodeURIComponent(cardId)}/context`);

  /** A same-origin download URL (the session cookie authorizes it). */
  exportUrl = (id: string, format: "markdown" | "json-canvas") => `/api/v1/canvases/${encodeURIComponent(id)}/export?format=${format}`;

  exportMarkdown = async (id: string) => {
    const response = await this.fetcher(this.exportUrl(id, "markdown"), { credentials: "same-origin", headers: { Accept: "text/markdown" } });
    if (!response.ok) throw toError(response.status, await response.text());
    return response.text();
  };

  importCanvas = (title: string, canvas: unknown) =>
    this.json<BatchResult>("POST", "/api/v1/canvases/import", { title, canvas, requestId: crypto.randomUUID() });

  shares = (canvasId: string) => this.json<ShareLink[]>("GET", `/api/v1/canvases/${encodeURIComponent(canvasId)}/shares`);
  createShare = (canvasId: string, request: { region?: string; expiresInDays?: number; label?: string }) =>
    this.json<CreatedShare>("POST", `/api/v1/canvases/${encodeURIComponent(canvasId)}/shares`, request);
  /** Live presenting: broadcast a moment to share-link viewers (returns how many follow), or end it. */
  goLive = (canvasId: string, state: LiveState) => this.json<{ viewers: number }>("POST", `/api/v1/canvases/${encodeURIComponent(canvasId)}/live`, state);
  endLive = (canvasId: string) => this.json<void>("DELETE", `/api/v1/canvases/${encodeURIComponent(canvasId)}/live`);
  revokeShare = (canvasId: string, shareId: string) =>
    this.json<void>("DELETE", `/api/v1/canvases/${encodeURIComponent(canvasId)}/shares/${encodeURIComponent(shareId)}`);

  /**
   * A share viewer reached a written step (counted, never identified). Fire and forget: it must never slow or break viewing.
   * Not sent under Do Not Track or Global Privacy Control.
   */
  reached = (token: string, walkthroughId: string, step: number) => {
    const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
    if (nav.doNotTrack === "1" || nav.globalPrivacyControl) return;
    void fetch(`/api/v1/shared/${encodeURIComponent(token)}/reached`, {
      method: "POST", keepalive: true, credentials: "omit",
      headers: { "Content-Type": "application/json", "X-Sprawl-Request": "1" },
      body: JSON.stringify({ walkthroughId, step }),
    }).catch(() => undefined);
  };

  /** A shared canvas by its link's token; null when it has not changed since `etag`. Needs no session. */
  shared = async (token: string, etag?: string): Promise<{ doc: CanvasDocument; etag: string | null } | null> => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (etag) headers["If-None-Match"] = etag;
    const response = await this.fetcher(`/api/v1/shared/${encodeURIComponent(token)}`, { headers, credentials: "omit" });
    if (response.status === 304) return null;
    const text = await response.text();
    if (!response.ok) throw toError(response.status, text);
    return { doc: JSON.parse(text) as CanvasDocument, etag: response.headers.get("ETag") };
  };

  reviews = (canvas?: string, limit = 50) =>
    this.json<ReviewQueue>("GET", `/api/v1/reviews?limit=${limit}${canvas ? `&canvas=${encodeURIComponent(canvas)}` : ""}`);

  grade = (cardId: string, grade: ReviewGrade) =>
    this.json<{ cardId: string; review: ReviewState }>("POST", `/api/v1/reviews/${encodeURIComponent(cardId)}`, { grade });

  undo = (id: string, version: number) =>
    this.json<BatchResult>("POST", `/api/v1/canvases/${encodeURIComponent(id)}/batches/${version}/undo`);

  revert = (id: string, toVersion: number, ifMatch: number) =>
    this.json<BatchResult>("POST", `/api/v1/canvases/${encodeURIComponent(id)}/revert`, { toVersion }, ifMatch);

  history = (id: string, limit = 100) => this.json<HistoryEntry[]>("GET", `/api/v1/canvases/${encodeURIComponent(id)}/history?limit=${limit}`);

  search = (q: string, canvas?: string) =>
    this.json<SearchResult>("GET", `/api/v1/search?q=${encodeURIComponent(q)}${canvas ? `&canvas=${encodeURIComponent(canvas)}` : ""}&limit=30`);

  backupNow = () => this.json<{ file: string }>("POST", "/api/v1/backups");

  eventsUrl = (id: string) => `/api/v1/canvases/${encodeURIComponent(id)}/events`;

  private async json<T>(method: string, path: string, body?: unknown, ifMatch?: number): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (method !== "GET") headers["X-Sprawl-Request"] = "1";
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (ifMatch !== undefined) headers["If-Match"] = `"${ifMatch}"`;
    const init: RequestInit = { method, headers, credentials: "same-origin" };
    if (body !== undefined) init.body = JSON.stringify(body);
    const response = await this.fetcher(path, init);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    if (!response.ok) throw toError(response.status, text);
    return (text.length > 0 ? JSON.parse(text) : undefined) as T;
  }
}

export function toError(status: number, text: string): ApiError {
  try {
    const problem = JSON.parse(text) as { code?: string; detail?: string; title?: string; currentVersion?: number; entities?: string[] };
    return new ApiError(status, problem.code ?? `http_${status}`, problem.detail ?? problem.title ?? `Request failed (${status}).`,
      problem.currentVersion ?? null, problem.entities ?? []);
  } catch {
    return new ApiError(status, `http_${status}`, status === 401 ? "Sign in first." : `Request failed (${status}).`);
  }
}

export const api = new SprawlClient();
