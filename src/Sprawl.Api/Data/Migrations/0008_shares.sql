-- Read-only share links. Not canvas content, so not in the op log. Only a SHA-256 of each link's token is kept: the token
-- itself is shown once, when the link is made. A link can be scoped to one region, can expire, and can be revoked.
CREATE TABLE shares (
    id           TEXT PRIMARY KEY,
    canvas_id    TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
    region_id    TEXT NULL,
    label        TEXT NULL,
    token_sha256 TEXT NOT NULL UNIQUE,
    created_at   TEXT NOT NULL,
    expires_at   TEXT NULL,
    revoked_at   TEXT NULL
);
CREATE INDEX shares_canvas ON shares(canvas_id);
