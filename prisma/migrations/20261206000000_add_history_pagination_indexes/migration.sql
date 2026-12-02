-- DEV-12 — Indexes for the keyset pagination of the histories (journals and financial movements).
-- Additive and non-destructive: four indexes, no column, no data touched, nothing dropped. Each page is read in
-- (date DESC, id DESC) order with a bounded LIMIT, so PostgreSQL walks the index instead of sorting the table.

-- CreateIndex
CREATE INDEX "ActivityLog_createdAt_id_idx" ON "ActivityLog"("createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "ActivityLog_dossierId_createdAt_id_idx" ON "ActivityLog"("dossierId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "ActivityLog_userId_createdAt_id_idx" ON "ActivityLog"("userId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "MouvementFinance_date_id_idx" ON "MouvementFinance"("date" DESC, "id" DESC);
