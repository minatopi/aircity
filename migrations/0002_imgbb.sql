ALTER TABLE users ADD COLUMN avatar_config TEXT;
CREATE INDEX users_avatar_version ON users(avatar_version);
