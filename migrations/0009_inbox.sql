CREATE TABLE message_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('near','group','dm')),
  author TEXT NOT NULL,
  peer TEXT,
  peer_name TEXT,
  outgoing INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(owner,id)
);
CREATE INDEX message_owner_seq ON message_history(owner,seq DESC);
CREATE TRIGGER cap_message_history AFTER INSERT ON message_history BEGIN
  DELETE FROM message_history WHERE owner=NEW.owner AND seq <= (
    SELECT seq FROM message_history WHERE owner=NEW.owner ORDER BY seq DESC LIMIT 1 OFFSET 100
  );
END;

CREATE TABLE notifications (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('dm','report','invite')),
  subject TEXT NOT NULL,
  reference TEXT,
  created_at INTEGER NOT NULL,
  seen INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner,id)
);
CREATE INDEX notification_owner_seq ON notifications(owner,seq DESC);
CREATE TRIGGER cap_notifications AFTER INSERT ON notifications BEGIN
  DELETE FROM notifications WHERE owner=NEW.owner AND seq <= (
    SELECT seq FROM notifications WHERE owner=NEW.owner ORDER BY seq DESC LIMIT 1 OFFSET 100
  );
END;

CREATE TABLE report_replies (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id TEXT NOT NULL REFERENCES moderation_reports(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK(sender IN ('reporter','moderator')),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX report_reply_order ON report_replies(report_id,seq DESC);
