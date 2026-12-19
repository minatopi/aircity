ALTER TABLE invites ADD COLUMN recipient TEXT;
CREATE INDEX invites_recipient ON invites(recipient);
