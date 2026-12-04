// DEPLOY-02 — hosted (Vercel) vs local behaviour, in ONE place. No secret is read here.

/** True on a Vercel deployment (the platform sets VERCEL=1). */
export function isVercel(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.VERCEL && env.VERCEL !== '0' && env.VERCEL !== 'false';
}

/** Hosted environment: Vercel, or explicitly flagged (HOSTED=true) for another host. */
export function isHosted(env: NodeJS.ProcessEnv = process.env): boolean {
  return isVercel(env) || env.HOSTED === 'true';
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * Public origin of the web application (WEB_URL): https only (http accepted for localhost), no credentials, path,
 * query or fragment. null when absent or invalid — callers must then refuse, never fall back to a hard-coded domain.
 */
export function webOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const url = new URL(env.WEB_URL ?? '');
    const local = LOCAL_HOSTS.includes(url.hostname);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) return null;
    return url.origin;
  } catch { return null; }
}

/** CORS: the web application origin only; the local origins are added OUTSIDE hosted environments. */
export function allowedCorsOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const origins = new Set<string>();
  const web = webOrigin(env);
  if (web) origins.add(web);
  if (!isHosted(env)) for (const local of ['http://localhost:3000', 'http://127.0.0.1:3000']) origins.add(local);
  return [...origins];
}

/** Swagger documents the whole API: never exposed on a hosted environment (opt-in with SWAGGER_ENABLED=true elsewhere). */
export function swaggerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isHosted(env)) return false;
  return env.SWAGGER_ENABLED !== 'false';
}

/** PostgreSQL pool size per function instance: 3 when hosted (serverless), 10 locally; DATABASE_POOL_MAX overrides (1–20). */
export function databasePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DATABASE_POOL_MAX;
  if (raw !== undefined && raw !== '') {
    const value = Number(raw);
    if (Number.isInteger(value) && value >= 1 && value <= 20) return value;
  }
  return isHosted(env) ? 3 : 10;
}
