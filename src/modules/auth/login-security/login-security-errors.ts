/**
 * DEV-01.2 — business outcomes of the challenge lifecycle. Not HTTP exceptions: the mapping to
 * status codes and public messages belongs to the future routes (DEV-01.4). Messages never carry
 * a code, a reference, a digest or an e-mail address.
 */
export type LoginChallengeErrorCode =
  | 'CHALLENGE_CLOSED'      // unknown reference, consumed or revoked challenge
  | 'CHALLENGE_EXPIRED'     // absolute expiry (15 min) reached
  | 'CODE_EXPIRED'          // code validity (5 min) reached, challenge still alive: resend possible
  | 'INVALID_CODE_FORMAT'   // not 6 digits: rejected before any lookup, not counted
  | 'INVALID_CODE'          // wrong code: attempt counted and committed
  | 'ATTEMPTS_EXHAUSTED'    // 5 failed attempts: challenge LOCKED
  | 'RESEND_TOO_EARLY'      // < 60 s since the last emission
  | 'RESEND_LIMIT'          // 3 resends already used
  | 'ACCOUNT_UNAVAILABLE';  // inactive account, or e-mail/password changed since the challenge

export type LoginChallengeErrorDetails = Readonly<{
  attemptsRemaining?: number;
  retryAfterSeconds?: number;
  /** DEV-01.4 — CHALLENGE_CLOSED only: why it is closed (the holder of a reference may know it). */
  state?: 'UNKNOWN' | 'CONSUMED' | 'REVOKED';
  /** DEV-01.4 — true only when THIS call counted a wrong code (drives the per-account OTP failure limit). */
  attemptCounted?: boolean;
}>;

export class LoginChallengeError extends Error {
  constructor(readonly code: LoginChallengeErrorCode, readonly details: LoginChallengeErrorDetails = {}) {
    super(`Login challenge rejected (${code}).`);
    this.name = 'LoginChallengeError';
  }
}
