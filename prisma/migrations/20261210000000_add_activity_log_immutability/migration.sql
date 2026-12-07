BEGIN;

-- PERM-05.1 — the activity journal becomes append-only AT THE DATABASE LEVEL (additive: no table rewrite, no data change,
-- nothing deleted). Insertions (every legitimate write: ActivityLogService, createMany of the client import…) are untouched;
-- UPDATE, DELETE and TRUNCATE are refused, whoever issues them (application bug, SQL injection, maintenance script).
--
-- Relational constraints already in place stay valid:
--   * "ActivityLog_userId_fkey"   ON DELETE RESTRICT  → a user with journal entries can never be deleted (unchanged);
--   * "ActivityLog_dossierId_fkey" ON DELETE SET NULL → deleting a dossier would UPDATE its entries; the trigger now refuses that
--     too, which is intended: the history of a dossier is never detached or lost (dossiers are not deletable by the application).
-- A TRUNCATE ... CASCADE issued on a referenced table (User, Dossier) is refused as well (statement trigger on this table).
--
-- Operational note (shared databases): a deliberate correction of the journal, if ever required, must be a reviewed maintenance
-- operation that disables the trigger explicitly (ALTER TABLE "ActivityLog" DISABLE TRIGGER ...), never an application path.

CREATE FUNCTION velarium_activity_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Activity journal entries are append-only' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER activity_log_no_mutation BEFORE UPDATE OR DELETE ON "ActivityLog"
  FOR EACH ROW EXECUTE FUNCTION velarium_activity_log_append_only();

CREATE TRIGGER activity_log_no_truncate BEFORE TRUNCATE ON "ActivityLog"
  FOR EACH STATEMENT EXECUTE FUNCTION velarium_activity_log_append_only();

COMMIT;
