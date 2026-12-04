-- RESET-02 — Password recovery by e-mail: enum values only (no new table, no column, no table rewrite, no data change).
-- Rate-limit scopes of the two public recovery routes and the matching security journal events.
-- The values are only ADDED here, never used in this migration (PostgreSQL forbids using a value in the
-- transaction that adds it). The existing "AuthSecurityEvent_check" constraint accepts the new event types.
ALTER TYPE "AuthSecurityEventType" ADD VALUE 'PASSWORD_RESET_REQUESTED';
ALTER TYPE "AuthSecurityEventType" ADD VALUE 'PASSWORD_RESET_SEND_FAILED';
ALTER TYPE "AuthSecurityEventType" ADD VALUE 'PASSWORD_RESET_COMPLETED';
ALTER TYPE "AuthRateLimitScope" ADD VALUE 'PASSWORD_RESET_REQUEST_ACCOUNT';
ALTER TYPE "AuthRateLimitScope" ADD VALUE 'PASSWORD_RESET_REQUEST_IP';
ALTER TYPE "AuthRateLimitScope" ADD VALUE 'PASSWORD_RESET_CONFIRM_IP';
