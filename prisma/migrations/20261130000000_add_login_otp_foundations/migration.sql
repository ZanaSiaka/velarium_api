-- DEV-01.2 — Mandatory e-mail 2FA: foundations. PREPARED, NOT APPLIED TO NEON.
-- DEV-01.3 (validated): AuthSecurityEventType extended with OTP_SEND_ACCEPTED, OTP_SEND_UNCERTAIN, OTP_RESEND_REJECTED
-- before any application of this migration (never applied to Neon).
-- DEV-01.4 (validated): AuthRateLimitScope enum + AuthRateLimitHit table appended at the end.
-- Additive only: 5 enums, 4 tables, indexes, foreign keys, CHECKs, 1 partial unique index, triggers
-- on the NEW tables. No INSERT/UPDATE/DELETE/DROP, no ALTER of an existing table ("User" is only
-- referenced). Historical TOTP columns ("twoFactorEnabled", "twoFactorSecret") are untouched.
-- No OTP code, public reference, JWT, password, e-mail or IP is stored in these tables.
-- CreateEnum
CREATE TYPE "LoginChallengeStatus" AS ENUM ('PENDING', 'CONSUMED', 'LOCKED', 'EXPIRED', 'REVOKED');

-- CreateEnum
CREATE TYPE "LoginChallengeEndReason" AS ENUM ('VERIFIED', 'ATTEMPTS_EXHAUSTED', 'EXPIRED', 'SUPERSEDED', 'ABANDONED', 'ACCOUNT_INACTIVE', 'CREDENTIALS_CHANGED', 'DELIVERY_FAILED');

-- CreateEnum
CREATE TYPE "AuthSessionRevocationReason" AS ENUM ('LOGOUT', 'PASSWORD_CHANGED', 'EMAIL_CHANGED', 'ACCOUNT_DEACTIVATED', 'ADMIN_REVOKED', 'SECURITY_DEPLOYMENT');

-- CreateEnum
CREATE TYPE "AuthSecurityEventType" AS ENUM ('LOGIN_REJECTED', 'CHALLENGE_CREATED', 'OTP_SEND_REQUESTED', 'OTP_SEND_ACCEPTED', 'OTP_SEND_FAILED', 'OTP_SEND_UNCERTAIN', 'OTP_RESEND_REJECTED', 'OTP_CODE_REISSUED', 'OTP_VERIFICATION_FAILED', 'CHALLENGE_LOCKED', 'CHALLENGE_EXPIRED', 'CHALLENGE_REVOKED', 'OTP_VERIFIED', 'SESSION_CREATED', 'SESSION_REVOKED', 'LOGOUT', 'SESSIONS_REVOKED_ALL');

-- CreateTable
CREATE TABLE "LoginChallenge" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "referenceHash" VARCHAR(64) NOT NULL,
    "codeHmac" VARCHAR(64) NOT NULL,
    "codeVersion" INTEGER NOT NULL DEFAULT 1,
    "keyVersion" INTEGER NOT NULL,
    "bindingTag" VARCHAR(64) NOT NULL,
    "status" "LoginChallengeStatus" NOT NULL DEFAULT 'PENDING',
    "endReason" "LoginChallengeEndReason",
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "resendCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "lastSentAt" TIMESTAMP(3) NOT NULL,
    "codeExpiresAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LoginChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "challengeId" TEXT NOT NULL,
    "otpVerifiedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" "AuthSessionRevocationReason",

    CONSTRAINT "AuthSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuthSecurityEvent" (
    "id" TEXT NOT NULL,
    "type" "AuthSecurityEventType" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT,
    "challengeId" TEXT,
    "sessionId" TEXT,
    "reason" VARCHAR(64),

    CONSTRAINT "AuthSecurityEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LoginChallenge_referenceHash_key" ON "LoginChallenge"("referenceHash");

-- CreateIndex
CREATE INDEX "LoginChallenge_userId_createdAt_idx" ON "LoginChallenge"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "LoginChallenge_status_expiresAt_idx" ON "LoginChallenge"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "LoginChallenge_id_userId_key" ON "LoginChallenge"("id", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "AuthSession_challengeId_key" ON "AuthSession"("challengeId");

-- CreateIndex
CREATE INDEX "AuthSession_userId_revokedAt_expiresAt_idx" ON "AuthSession"("userId", "revokedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "AuthSession_expiresAt_idx" ON "AuthSession"("expiresAt");

-- CreateIndex
CREATE INDEX "AuthSecurityEvent_userId_occurredAt_idx" ON "AuthSecurityEvent"("userId", "occurredAt");

-- CreateIndex
CREATE INDEX "AuthSecurityEvent_challengeId_idx" ON "AuthSecurityEvent"("challengeId");

-- CreateIndex
CREATE INDEX "AuthSecurityEvent_sessionId_idx" ON "AuthSecurityEvent"("sessionId");

-- CreateIndex
CREATE INDEX "AuthSecurityEvent_type_occurredAt_idx" ON "AuthSecurityEvent"("type", "occurredAt");

-- AddForeignKey
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_challengeId_userId_fkey" FOREIGN KEY ("challengeId", "userId") REFERENCES "LoginChallenge"("id", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSecurityEvent" ADD CONSTRAINT "AuthSecurityEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSecurityEvent" ADD CONSTRAINT "AuthSecurityEvent_challengeId_fkey" FOREIGN KEY ("challengeId") REFERENCES "LoginChallenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuthSecurityEvent" ADD CONSTRAINT "AuthSecurityEvent_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "AuthSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- =====================================================================================
-- Complementary invariants (not representable in schema.prisma).
-- Policy values mirrored here (defence in depth): 5 failed attempts, 3 resends,
-- code validity 5 minutes, absolute challenge lifetime 15 minutes
-- (src/modules/auth/login-security/login-otp-policy.ts).
-- =====================================================================================

-- LoginChallenge: formats.
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_format_check" CHECK (
  "referenceHash" ~ '^[a-f0-9]{64}$' AND "codeHmac" ~ '^[a-f0-9]{64}$' AND "bindingTag" ~ '^[a-f0-9]{64}$'
  AND "keyVersion" BETWEEN 1 AND 1000000
);

-- LoginChallenge: counters. The code version only moves with a resend; LOCKED <=> attempts exhausted.
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_counters_check" CHECK (
  "failedAttempts" BETWEEN 0 AND 5
  AND "resendCount" BETWEEN 0 AND 3
  AND "codeVersion" = "resendCount" + 1
  AND (("failedAttempts" = 5) = ("status" = 'LOCKED'))
);

-- LoginChallenge: temporal consistency.
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_dates_check" CHECK (
  "expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + INTERVAL '15 minutes'
  AND "lastSentAt" >= "createdAt" AND "lastSentAt" < "expiresAt"
  AND "codeExpiresAt" > "lastSentAt" AND "codeExpiresAt" <= "lastSentAt" + INTERVAL '5 minutes'
  AND "codeExpiresAt" <= "expiresAt"
  AND ("endedAt" IS NULL OR "endedAt" >= "createdAt")
);

-- LoginChallenge: lifecycle. One terminal date per terminal status, coherent reason.
ALTER TABLE "LoginChallenge" ADD CONSTRAINT "LoginChallenge_state_check" CHECK (
  (("status" = 'PENDING') = ("endedAt" IS NULL))
  AND (("status" = 'PENDING') = ("endReason" IS NULL))
  AND (("status" = 'CONSUMED') = ("consumedAt" IS NOT NULL))
  AND (("status" = 'REVOKED') = ("revokedAt" IS NOT NULL))
  AND ("consumedAt" IS NULL OR "consumedAt" = "endedAt")
  AND ("revokedAt" IS NULL OR "revokedAt" = "endedAt")
  AND ("status" <> 'CONSUMED' OR ("endReason" = 'VERIFIED' AND "consumedAt" < "codeExpiresAt" AND "consumedAt" < "expiresAt"))
  AND ("status" <> 'LOCKED' OR "endReason" = 'ATTEMPTS_EXHAUSTED')
  AND ("status" <> 'EXPIRED' OR ("endReason" = 'EXPIRED' AND "endedAt" >= "expiresAt"))
  AND ("status" <> 'REVOKED' OR "endReason" IN ('SUPERSEDED', 'ABANDONED', 'ACCOUNT_INACTIVE', 'CREDENTIALS_CHANGED', 'DELIVERY_FAILED'))
);

-- At most ONE usable challenge per user (a new login supersedes the previous one).
CREATE UNIQUE INDEX "LoginChallenge_one_pending_per_user" ON "LoginChallenge" ("userId") WHERE "status" = 'PENDING';

-- A terminal challenge is frozen; identity, absolute expiry and counters never go backwards; no deletion.
CREATE FUNCTION "login_challenge_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'LoginChallenge rows are security evidence and cannot be deleted';
  END IF;
  IF OLD."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'LoginChallenge is terminal and cannot be modified';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."userId" IS DISTINCT FROM OLD."userId"
    OR NEW."referenceHash" IS DISTINCT FROM OLD."referenceHash" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
    OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    RAISE EXCEPTION 'LoginChallenge identity and absolute expiry are immutable';
  END IF;
  IF NEW."failedAttempts" < OLD."failedAttempts" OR NEW."resendCount" < OLD."resendCount"
    OR NEW."codeVersion" < OLD."codeVersion" OR NEW."lastSentAt" < OLD."lastSentAt" THEN
    RAISE EXCEPTION 'LoginChallenge counters cannot decrease';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "LoginChallenge_guard" BEFORE UPDATE OR DELETE ON "LoginChallenge"
  FOR EACH ROW EXECUTE FUNCTION "login_challenge_guard"();
CREATE TRIGGER "LoginChallenge_no_truncate" BEFORE TRUNCATE ON "LoginChallenge"
  FOR EACH STATEMENT EXECUTE FUNCTION "login_challenge_guard"();

-- AuthSession: formats and temporal consistency.
ALTER TABLE "AuthSession" ADD CONSTRAINT "AuthSession_check" CHECK (
  "id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  AND "expiresAt" > "createdAt"
  AND "otpVerifiedAt" <= "createdAt"
  AND (("revokedAt" IS NULL) = ("revokedReason" IS NULL))
  AND ("revokedAt" IS NULL OR "revokedAt" >= "createdAt")
);

-- A session is born ONLY from a CONSUMED challenge of the same user; afterwards only one
-- revocation may happen; no deletion.
CREATE FUNCTION "auth_session_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'AuthSession rows are security evidence and cannot be deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM "LoginChallenge" c WHERE c."id" = NEW."challengeId" AND c."userId" = NEW."userId"
                   AND c."status" = 'CONSUMED' AND c."consumedAt" = NEW."otpVerifiedAt") THEN
      RAISE EXCEPTION 'AuthSession requires a consumed login challenge of the same user';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."revokedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'AuthSession is already revoked';
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."userId" IS DISTINCT FROM OLD."userId"
    OR NEW."challengeId" IS DISTINCT FROM OLD."challengeId" OR NEW."otpVerifiedAt" IS DISTINCT FROM OLD."otpVerifiedAt"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt" OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    RAISE EXCEPTION 'AuthSession: only revocation may change';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "AuthSession_guard" BEFORE INSERT OR UPDATE OR DELETE ON "AuthSession"
  FOR EACH ROW EXECUTE FUNCTION "auth_session_guard"();
CREATE TRIGGER "AuthSession_no_truncate" BEFORE TRUNCATE ON "AuthSession"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_session_guard"();

-- AuthSecurityEvent: controlled reason codes and mandatory references per event type.
ALTER TABLE "AuthSecurityEvent" ADD CONSTRAINT "AuthSecurityEvent_check" CHECK (
  ("reason" IS NULL OR "reason" ~ '^[A-Z][A-Z_]{0,63}$')
  AND ("type" NOT IN ('CHALLENGE_CREATED', 'OTP_SEND_REQUESTED', 'OTP_SEND_ACCEPTED', 'OTP_SEND_FAILED', 'OTP_SEND_UNCERTAIN',
                      'OTP_RESEND_REJECTED', 'OTP_CODE_REISSUED', 'OTP_VERIFICATION_FAILED',
                      'CHALLENGE_LOCKED', 'CHALLENGE_EXPIRED', 'CHALLENGE_REVOKED', 'OTP_VERIFIED')
       OR ("challengeId" IS NOT NULL AND "userId" IS NOT NULL))
  AND ("type" NOT IN ('SESSION_CREATED', 'SESSION_REVOKED', 'LOGOUT') OR ("sessionId" IS NOT NULL AND "userId" IS NOT NULL))
  AND ("type" <> 'SESSIONS_REVOKED_ALL' OR "userId" IS NOT NULL)
  AND ("type" NOT IN ('CHALLENGE_LOCKED', 'CHALLENGE_EXPIRED', 'CHALLENGE_REVOKED', 'SESSION_REVOKED', 'SESSIONS_REVOKED_ALL',
                      'OTP_SEND_FAILED', 'OTP_SEND_UNCERTAIN', 'OTP_RESEND_REJECTED', 'LOGIN_REJECTED')
       OR "reason" IS NOT NULL)
);

-- Append-only journal; the timestamp is ALWAYS the database server time (UTC), never a client value.
CREATE FUNCTION "auth_security_event_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."occurredAt" := (now() AT TIME ZONE 'UTC');
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'AuthSecurityEvent is append-only';
END;
$$;
CREATE TRIGGER "AuthSecurityEvent_guard" BEFORE INSERT OR UPDATE OR DELETE ON "AuthSecurityEvent"
  FOR EACH ROW EXECUTE FUNCTION "auth_security_event_guard"();
CREATE TRIGGER "AuthSecurityEvent_no_truncate" BEFORE TRUNCATE ON "AuthSecurityEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_security_event_guard"();

-- =====================================================================================
-- DEV-01.4 (D-03 / D-08, validated) — persistent rate limiting.
-- Sliding-window occurrences. keyTag = HMAC (HKDF sub-key of the OTP keyring) of the canonical
-- identity, the user id or the client IP: no e-mail and no IP in clear. Technical, PURGEABLE table
-- (no foreign key, no append-only trigger), distinct from the immutable security journal.
-- =====================================================================================
CREATE TYPE "AuthRateLimitScope" AS ENUM ('PASSWORD_FAILURE_ACCOUNT_IP', 'PASSWORD_FAILURE_ACCOUNT', 'CHALLENGE_CREATION_ACCOUNT', 'OTP_SEND_ACCOUNT', 'OTP_FAILURE_ACCOUNT', 'LOGIN_ATTEMPT_IP', 'CHALLENGE_CREATION_IP', 'OTP_VERIFY_IP', 'OTP_RESEND_IP');

CREATE TABLE "AuthRateLimitHit" (
    "id" BIGSERIAL NOT NULL,
    "scope" "AuthRateLimitScope" NOT NULL,
    "keyTag" VARCHAR(64) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AuthRateLimitHit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AuthRateLimitHit_scope_keyTag_occurredAt_idx" ON "AuthRateLimitHit"("scope", "keyTag", "occurredAt");

CREATE INDEX "AuthRateLimitHit_occurredAt_idx" ON "AuthRateLimitHit"("occurredAt");

ALTER TABLE "AuthRateLimitHit" ADD CONSTRAINT "AuthRateLimitHit_keyTag_check" CHECK ("keyTag" ~ '^[a-f0-9]{64}$');
