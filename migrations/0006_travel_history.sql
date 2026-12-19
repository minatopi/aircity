CREATE TABLE travel_history (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('takeoff','landing','dome')),
  origin TEXT,
  destination TEXT,
  lane INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX travel_history_time ON travel_history(created_at DESC);
CREATE INDEX travel_history_kind ON travel_history(kind,created_at DESC);
