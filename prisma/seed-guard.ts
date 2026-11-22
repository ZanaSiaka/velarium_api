// AUTH-02.3.4 — mandatory guard for every seed script that writes to a database.
// NODE_ENV is NOT relied upon alone: the target must be a LOOPBACK PostgreSQL server AND the
// operator must restate the exact database name and declare the local environment.
//   SEED_ENVIRONMENT=local
//   SEED_TARGET_DATABASE=<database name of DATABASE_URL>
// Messages never print DATABASE_URL, passwords or other secrets.
import { canonicalInvitationEmail } from '../src/modules/auth/invitations/invitation-policy';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class SeedRefusedError extends Error {
    constructor(reason: string) {
        super(`Seed refusé : ${reason}. Aucune écriture effectuée.`);
        this.name = 'SeedRefusedError';
    }
}

/** Returns DATABASE_URL only after the target has been proven local and explicitly confirmed. */
export function assertLocalSeedTarget(): string {
    if (process.env.SEED_ENVIRONMENT !== 'local') {
        throw new SeedRefusedError('SEED_ENVIRONMENT doit valoir exactement "local"');
    }
    if (process.env.NODE_ENV === 'production') {
        throw new SeedRefusedError('NODE_ENV=production');
    }
    const raw = process.env.DATABASE_URL;
    let url: URL;
    try {
        url = new URL(raw ?? '');
    } catch {
        throw new SeedRefusedError('DATABASE_URL absente ou invalide');
    }
    if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
        throw new SeedRefusedError('DATABASE_URL doit cibler PostgreSQL');
    }
    const host = url.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(host) || host.includes('neon')) {
        throw new SeedRefusedError('la base cible n’est pas un serveur local (loopback)');
    }
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (!database || process.env.SEED_TARGET_DATABASE !== database) {
        throw new SeedRefusedError('SEED_TARGET_DATABASE doit reprendre exactement le nom de la base locale ciblée');
    }
    return raw as string;
}

/** Secret read from the environment only: no default, no fixed value, never printed. */
export function requireSeedSecret(name: string): string {
    const value = process.env[name] ?? '';
    if (value.trim().length < 12 || Buffer.byteLength(value, 'utf8') > 72) {
        throw new SeedRefusedError(`${name} doit être fourni (12 caractères minimum, 72 octets maximum)`);
    }
    return value;
}

export function requireSeedValue(name: string, maxLength = 255): string {
    const value = (process.env[name] ?? '').trim();
    if (!value || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new SeedRefusedError(`${name} doit être fourni`);
    }
    return value;
}

/** Same canonical identity rule as invitations: lower(btrim(email)). No second rule. */
export function requireSeedEmail(name: string): string {
    const email = canonicalInvitationEmail(requireSeedValue(name, 254));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new SeedRefusedError(`${name} n’est pas une adresse email valide`);
    }
    return email;
}
