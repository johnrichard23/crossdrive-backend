-- Giving integrity (app security §3.2), enforced by the database so it holds
-- for every way a channel can change: the admin API, a script or the Neon console.

-- A new channel, or an edit to its details, starts as pending and unchecked.
-- Verifying is a separate update that changes only status and last_checked_at.
CREATE FUNCTION giving_channel_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' OR (NEW.kind, NEW.number, NEW.account_name, NEW.bank_name)
      IS DISTINCT FROM (OLD.kind, OLD.number, OLD.account_name, OLD.bank_name) THEN
    NEW.status := 'pending';
    NEW.last_checked_at := NULL;
  END IF;
  -- A check in the future would keep a number showing for years without a re-check.
  IF NEW.last_checked_at > now() THEN
    RAISE EXCEPTION 'giving_channel.last_checked_at can''t be in the future';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER giving_channel_guard BEFORE INSERT OR UPDATE ON giving_channel
  FOR EACH ROW EXECUTE FUNCTION giving_channel_guard();
--> statement-breakpoint

-- Every change is written to the audit log: who (the app.actor setting, else the
-- database user), what (the row before and after) and when.
CREATE FUNCTION giving_channel_audit_write() RETURNS trigger AS $$
BEGIN
  INSERT INTO giving_channel_audit (channel_id, action, actor, before, after)
  VALUES (
    coalesce(NEW.id, OLD.id),
    lower(TG_OP),
    coalesce(nullif(current_setting('app.actor', true), ''), session_user),
    CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
    CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END
  );
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER giving_channel_audit_write AFTER INSERT OR UPDATE OR DELETE ON giving_channel
  FOR EACH ROW EXECUTE FUNCTION giving_channel_audit_write();
--> statement-breakpoint

-- The audit log is append-only.
CREATE FUNCTION giving_channel_audit_frozen() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'giving_channel_audit is append-only';
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER giving_channel_audit_frozen BEFORE UPDATE OR DELETE ON giving_channel_audit
  FOR EACH ROW EXECUTE FUNCTION giving_channel_audit_frozen();
--> statement-breakpoint
-- Row triggers don't fire on TRUNCATE, so it needs its own.
CREATE TRIGGER giving_channel_audit_no_truncate BEFORE TRUNCATE ON giving_channel_audit
  FOR EACH STATEMENT EXECUTE FUNCTION giving_channel_audit_frozen();
