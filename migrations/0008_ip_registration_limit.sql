DROP TRIGGER enforce_registration_limits;

CREATE TRIGGER enforce_registration_limits AFTER INSERT ON users
WHEN NEW.signup_ip IS NOT NULL OR NEW.signup_device IS NOT NULL
BEGIN
  DELETE FROM registration_history WHERE created_at <= unixepoch() - 2592000;
  SELECT CASE WHEN
    (SELECT COUNT(*) FROM registration_history WHERE ip_hash = NEW.signup_ip) >= 3 OR
    (SELECT COUNT(*) FROM registration_history WHERE device_hash = NEW.signup_device) >= 3
    THEN RAISE(ABORT, 'registration_limit_reached') END;
  INSERT INTO registration_history VALUES(NEW.id, NEW.signup_ip, NEW.signup_device, unixepoch());
  UPDATE users SET signup_ip=NULL, signup_device=NULL WHERE id=NEW.id;
END;
