-- How far share-link viewers get through walkthroughs: a count per link, walkthrough and written step. Nothing about who:
-- no address, no cookie, no visitor id. Viewers' browsers report a step once per visit, never during autoplay, and not at all
-- under Do Not Track or Global Privacy Control. Revoking or deleting a link drops its counts with it.
CREATE TABLE share_reach (
    share_id       TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    walkthrough_id TEXT NOT NULL,
    step           INTEGER NOT NULL,
    viewers        INTEGER NOT NULL,
    PRIMARY KEY (share_id, walkthrough_id, step)
) WITHOUT ROWID;
