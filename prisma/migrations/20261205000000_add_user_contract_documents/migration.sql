-- DEV-09 — Contrats PDF des utilisateurs (documents privés, séparés des documents ordinaires).
-- Additif : une table, aucune colonne ajoutée ailleurs, aucune donnée existante touchée (les anciens
-- "ContratUtilisateur" et "PieceUtilisateur" restent tels quels). Ajout seulement : un déclencheur interdit
-- toute modification ou suppression (aucune suppression définitive).

-- CreateTable
CREATE TABLE "ContratUtilisateurDocument" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "intitule" TEXT NOT NULL,
    "nomFichier" TEXT NOT NULL,
    "cleStockage" TEXT NOT NULL,
    "taille" INTEGER NOT NULL,
    "typeMime" TEXT NOT NULL DEFAULT 'application/pdf',
    "empreinteSha256" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContratUtilisateurDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ContratUtilisateurDocument_cleStockage_key" ON "ContratUtilisateurDocument"("cleStockage");

-- CreateIndex
CREATE UNIQUE INDEX "ContratUtilisateurDocument_userId_empreinteSha256_key" ON "ContratUtilisateurDocument"("userId", "empreinteSha256");

-- CreateIndex
CREATE INDEX "ContratUtilisateurDocument_userId_createdAt_idx" ON "ContratUtilisateurDocument"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "ContratUtilisateurDocument" ADD CONSTRAINT "ContratUtilisateurDocument_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContratUtilisateurDocument" ADD CONSTRAINT "ContratUtilisateurDocument_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Garde-fous : PDF seulement, taille positive, clé dans l'espace réservé aux contrats.
ALTER TABLE "ContratUtilisateurDocument" ADD CONSTRAINT "ContratUtilisateurDocument_pdf_check" CHECK ("typeMime" = 'application/pdf' AND "taille" > 0);
ALTER TABLE "ContratUtilisateurDocument" ADD CONSTRAINT "ContratUtilisateurDocument_cle_check" CHECK ("cleStockage" LIKE 'user-contracts/v1/%');

-- Ajout seulement : ni modification, ni suppression, ni troncature.
CREATE FUNCTION velarium_user_contract_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'User contract documents are append-only';
END;
$$;
CREATE TRIGGER user_contract_no_mutation BEFORE UPDATE OR DELETE ON "ContratUtilisateurDocument"
  FOR EACH ROW EXECUTE FUNCTION velarium_user_contract_immutable();
CREATE TRIGGER user_contract_no_truncate BEFORE TRUNCATE ON "ContratUtilisateurDocument"
  FOR EACH STATEMENT EXECUTE FUNCTION velarium_user_contract_immutable();
