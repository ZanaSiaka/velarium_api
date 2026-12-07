BEGIN;

-- PERM-03.4 — additive foundations only (no table rewrite, no data change, nothing deleted).

-- 1) Internal notification asked of the responsible lawyer when an open task is still assigned to somebody who was removed from
--    the dossier (created in-app only, deduplicated by the existing unique "dedupeKey"). The value is only ADDED here, never used
--    in this migration (PostgreSQL forbids using a value in the transaction that adds it).
ALTER TYPE "TypeNotification" ADD VALUE 'TACHE_REAFFECTATION_REQUISE';

-- 2) Concurrency-proof uniqueness of an administrative piece reference ("PieceUtilisateur"."url"): two simultaneous registrations
--    of the same stored file can no longer both succeed. PARTIAL index: it only covers rows created from 2026-12-07 on, so that
--    historical duplicates (if any) are neither deleted nor made to fail the migration; earlier rows are still caught by the
--    service-level check (advisory lock + lookup). Before applying on a shared database, run:
--      SELECT "url", count(*) FROM "PieceUtilisateur" WHERE "createdAt" >= '2026-12-07' GROUP BY "url" HAVING count(*) > 1;
--    (any row returned must be handled manually first; the CREATE UNIQUE INDEX would fail safely and change nothing).
CREATE UNIQUE INDEX "PieceUtilisateur_url_recent_key" ON "PieceUtilisateur" ("url") WHERE "createdAt" >= TIMESTAMP '2026-12-07 00:00:00';

COMMIT;
