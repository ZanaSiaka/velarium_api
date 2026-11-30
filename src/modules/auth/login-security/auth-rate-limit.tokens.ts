import { RateLimitTable } from './auth-rate-limit-policy';

/** DEV-01.4 — injection token of the effective (defaults + validated overrides) rate-limit table. */
export const AUTH_RATE_LIMITS = Symbol('AUTH_RATE_LIMITS');
export type AuthRateLimitTableToken = RateLimitTable;
