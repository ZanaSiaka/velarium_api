-- DEV-01.6d.3a — Removal of the historical TOTP columns of "User" (DEV-01.6d.2 removed every use).
-- Exclusively these two columns: no other table, column, index, constraint or data is touched.
-- No CASCADE and no IF EXISTS: an unexpected schema divergence must fail loudly, never be masked.
-- Dependent objects verified on Neon (read-only audit): only the column default and the NOT NULL
-- constraint "User_twoFactorEnabled_not_null" (automatic dependencies, dropped with their column).
-- IRREVERSIBLE for the values: re-creating the columns would NOT restore the former values.

ALTER TABLE "User" DROP COLUMN "twoFactorEnabled",
DROP COLUMN "twoFactorSecret";
