-- Private, unscored research threads. No dependency on corpus import/cleanup.
CREATE TABLE ai_research_dialogs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_hash TEXT NOT NULL,
  release_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  revision TEXT NOT NULL,
  turns_json TEXT NOT NULL,
  question TEXT NOT NULL DEFAULT '',
  pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1)),
  updated_at INTEGER NOT NULL
);
CREATE INDEX ai_research_by_owner ON ai_research_dialogs(owner_hash, release_id, scope, id DESC);
