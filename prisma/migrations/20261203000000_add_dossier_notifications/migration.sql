-- DEV-03: notifications of dossier assignment (additive).
-- 1) new notification type, reusing the DEV-02 notification table and e-mail outbox as is;
-- 2) assignation number of a dossier: 1 at creation, +1 each time a lead lawyer or a collaborator is added.
--    It identifies the assignment event (deduplication key). 0 = dossier older than DEV-03 (no retroactive notification).
ALTER TYPE "TypeNotification" ADD VALUE 'DOSSIER_ASSIGNE';

ALTER TABLE "Dossier" ADD COLUMN "assignationVersion" INTEGER NOT NULL DEFAULT 0;
