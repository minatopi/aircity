CREATE TABLE users (
  slot INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  dome TEXT NOT NULL DEFAULT '{"transparent":false,"objects":[]}',
  avatar_version TEXT
);
CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  uid TEXT NOT NULL REFERENCES users(id),
  expires INTEGER NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires);
CREATE TABLE invites (
  token TEXT PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES users(id),
  expires INTEGER NOT NULL
);
CREATE INDEX invites_expiry ON invites(expires);
CREATE TABLE auth_limits (
  client TEXT PRIMARY KEY, window INTEGER NOT NULL, hits INTEGER NOT NULL
);
