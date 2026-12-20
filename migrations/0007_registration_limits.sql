ALTER TABLE users ADD COLUMN signup_ip TEXT;
ALTER TABLE users ADD COLUMN signup_device TEXT;

CREATE TABLE registration_history (
  uid TEXT PRIMARY KEY,
  ip_hash TEXT,
  device_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX registration_ip_idx ON registration_history(ip_hash, created_at);
CREATE INDEX registration_device_idx ON registration_history(device_hash, created_at);
CREATE INDEX registration_time_idx ON registration_history(created_at);

CREATE TRIGGER enforce_registration_limits AFTER INSERT ON users
WHEN NEW.signup_ip IS NOT NULL OR NEW.signup_device IS NOT NULL
BEGIN
  DELETE FROM registration_history WHERE created_at <= unixepoch() - 2592000;
  SELECT CASE WHEN
    (SELECT COUNT(*) FROM registration_history WHERE ip_hash = NEW.signup_ip) >= 10 OR
    (SELECT COUNT(*) FROM registration_history WHERE device_hash = NEW.signup_device) >= 3
    THEN RAISE(ABORT, 'registration_limit_reached') END;
  INSERT INTO registration_history VALUES(NEW.id, NEW.signup_ip, NEW.signup_device, unixepoch());
  UPDATE users SET signup_ip=NULL, signup_device=NULL WHERE id=NEW.id;
END;
