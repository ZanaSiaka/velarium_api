// PERM-03.4 — explicit field policy of a dossier update (single place, no implicit "everything else is operational").

/**
 * Operational fields that ANY profile allowed to update a dossier operationally may change — COLLABORATEUR_ASSOCIE,
 * AVOCAT_STAGIAIRE and JURISTE (assigned) included. Closing or reopening (status entering/leaving CLOTURE) is NOT covered by
 * `statut` here: it remains DOSSIER_CLOSE (principal, responsible lawyer).
 */
export const OPERATIONAL_DOSSIER_FIELDS: readonly string[] = Object.freeze([
  'natureAffaire', 'typeDossier', 'statut', 'juridiction', 'partieAdverse',
  'avocatClientNom', 'avocatClientEmail', 'avocatClientTelephone',
]);

/** Fields with their own, stricter rule (checked field by field against the CURRENT values). */
export const GOVERNED_DOSSIER_FIELDS: readonly string[] = Object.freeze([
  'clientId',            // DOSSIER_UPDATE (principal, assigned lawyers)
  'avocatResponsableId', // DOSSIER_ASSIGN (principal, responsible lawyer)
  'collaborateurIds',    // DOSSIER_ASSIGN
  'kycSoupcon',          // DOSSIER_SUSPICION_WRITE (principal, responsible lawyer)
  'declarationSoupcon',  // DOSSIER_SUSPICION_WRITE
]);

/**
 * KYC inventory (verified in the Prisma schema): the only dossier fields carrying the KYC name are the suspicion flag
 * `kycSoupcon` and the declaration `declarationSoupcon`; they are governed by the SUSPICION permissions above. There is NO
 * other KYC field in the model (no risk level, no identity-verification status, no beneficial-owner data): those business
 * fields are ABSENT and are deliberately not invented here.
 */
export const KYC_DOSSIER_FIELDS: readonly string[] = Object.freeze(['kycSoupcon', 'declarationSoupcon']);

/** Keys of an update that no rule covers: refused to profiles that only hold the operational update right. */
export function uncoveredUpdateFields(dto: Record<string, unknown>): string[] {
  return Object.entries(dto)
    .filter(([key, value]) => value !== undefined && !OPERATIONAL_DOSSIER_FIELDS.includes(key) && !GOVERNED_DOSSIER_FIELDS.includes(key))
    .map(([key]) => key);
}
