// PERM-05.1 — what the activity journal may show of an entry's `metadata`.
//
// Stored metadata is written by many modules for audit and idempotence (proofs, storage keys, account identifiers, rates,
// identifiers of related rows…). None of it is returned as is. A journal entry exposes ONLY the keys explicitly allowed for
// ITS action below, each with a strict primitive type and length. Everything else — unknown actions, unknown keys, nested
// values, long or opaque strings — is dropped. Rows are already filtered by the journal's own permissions (category, scope,
// assignment), so the allowlist only decides what a visible row may display.
//
// Never allowed, whatever the action: secrets, passwords, OTP codes, tokens, storage keys, signed URLs, bank identifiers,
// suspicion / declaration / KYC content, e-mail addresses, telephone numbers, hashes, idempotence proofs.

type Kind = 'text' | 'number' | 'boolean';

const REFERENCE_ONLY = { reference: 'text' } as const;

const ALLOWLIST: Readonly<Record<string, Readonly<Record<string, Kind>>>> = {
  DOSSIER_CREE: REFERENCE_ONLY,
  DOSSIER_MODIFIE: REFERENCE_ONLY,
  DOSSIER_ARCHIVE: REFERENCE_ONLY,
  DOSSIER_DESARCHIVE: REFERENCE_ONLY,
  CLIENT_CREE: { nom: 'text' },
  FRAIS_OUVERTURE_ENCAISSES: { montantExact: 'text', devise: 'text', numeroRecu: 'text', moyenPaiement: 'text' },
  FRAIS_OUVERTURE_REGULARISES: { numero: 'text', montantExact: 'text', devise: 'text' },
  FACTURE_CREEE: { numero: 'text', montantTTCExact: 'text', devise: 'text' },
  FACTURE_TAUX_AFFICHAGE_CORRIGE: { numero: 'text', operation: 'text' },
  PAIEMENT_ENREGISTRE: { numero: 'text', montantExact: 'text', devise: 'text', numeroRecu: 'text', moyenPaiement: 'text' },
  PROVISION_ENCAISSEE: { montantExact: 'text', devise: 'text', numeroRecu: 'text' },
  PROVISION_IMPUTEE: { factureNumero: 'text', montantExact: 'text' },
  IMPUTATION_PROVISION_RETIREE: { factureNumero: 'text', montantExact: 'text' },
  CAISSE_CREEE: { nom: 'text', type: 'text', devise: 'text' },
  CAISSE_MODIFIEE: { nom: 'text', type: 'text', devise: 'text', active: 'boolean' },
  CONTRAT_UTILISATEUR_AJOUTE: { intitule: 'text', taille: 'number' },
  USER_ROLE_CHANGED: { previousRole: 'text', newRole: 'text' },
  ACCES_REFUSE: { operation: 'text' },
  JOURNAL_EXPORTE: { lignes: 'number' },
};

/** Defence in depth: even an allowed key is dropped when its NAME or its VALUE looks confidential. */
const FORBIDDEN_KEY = /secret|token|otp|pass(word)?|key|cle\b|storage|hash|soupcon|declaration|kyc|code|mail|phone|telephone|identifiant|iban|signature|url|idempot/i;
const FORBIDDEN_VALUE = /:\/\/|[?&](sig|signature|token|key)=|^(?:[A-Za-z0-9+/_-]{40,}={0,2})$|bearer\s/i;
const MAX_TEXT = 120;

export type SafeMetadata = Record<string, string | number | boolean>;

export function projectJournalMetadata(action: string, metadata: unknown): SafeMetadata | null {
  const allowed = Object.prototype.hasOwnProperty.call(ALLOWLIST, action) ? ALLOWLIST[action] : undefined;
  if (!allowed || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const source = metadata as Record<string, unknown>;
  const result: SafeMetadata = {};
  for (const [key, kind] of Object.entries(allowed)) {
    if (FORBIDDEN_KEY.test(key) && !ALLOWED_DESPITE_NAME.has(`${action}.${key}`)) continue;
    const value = Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined;
    if (kind === 'text') {
      if (typeof value !== 'string') continue;
      const text = value.trim();
      // eslint-disable-next-line no-control-regex
      if (!text || text.length > MAX_TEXT || /[\u0000-\u001f\u007f]/.test(text) || FORBIDDEN_VALUE.test(text)) continue;
      result[key] = text;
    } else if (kind === 'number') {
      if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
    } else if (typeof value === 'boolean') {
      result[key] = value;
    }
  }
  return Object.keys(result).length ? result : null;
}

/** Business labels whose NAME matches a forbidden pattern but is plainly harmless (an invoice number, a receipt number). */
const ALLOWED_DESPITE_NAME: ReadonlySet<string> = new Set<string>();
