'use strict';

/**
 * Idempotent schema ensure for admin Beta NDA / Agreement Status + cohort sign flows.
 * Safe on every boot / request (IF NOT EXISTS).
 */
async function ensureNdaAgreementSchema(db) {
  if (!db) return { skipped: true };

  await db.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS referred_by_user_id INTEGER
  `);

  // Self-FK only when missing (Neon may already have the column without the constraint).
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'users_referred_by_user_id_fkey'
      ) THEN
        BEGIN
          ALTER TABLE users
            ADD CONSTRAINT users_referred_by_user_id_fkey
            FOREIGN KEY (referred_by_user_id) REFERENCES users(id) ON DELETE SET NULL;
        EXCEPTION WHEN others THEN
          -- Column may already reference users via another constraint name.
          NULL;
        END;
      END IF;
    END $$
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS users_referred_by_user_id_idx
      ON users (referred_by_user_id)
      WHERE referred_by_user_id IS NOT NULL
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS nda_acceptances (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nda_version VARCHAR(64) NOT NULL,
      accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ip_address VARCHAR(64),
      UNIQUE (user_id, nda_version)
    )
  `);
  await db.query(`
    ALTER TABLE nda_acceptances
      ADD COLUMN IF NOT EXISTS nda_version VARCHAR(64),
      ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS nda_acceptances_user_idx ON nda_acceptances (user_id)
  `);

  await db.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS referral_code VARCHAR(20),
      ADD COLUMN IF NOT EXISTS promo_code_used VARCHAR(64),
      ADD COLUMN IF NOT EXISTS is_creator BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS nda_accepted_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS nda_version VARCHAR(64)
  `);

  try {
    const { ensureSignatureTable } = require('./cohortBenefitSign');
    await ensureSignatureTable(db);
  } catch (err) {
    console.warn('[ensureNdaAgreementSchema] cohort signature ensure skipped', {
      code: err && err.code,
      detail: err && err.detail,
      message: err && err.message
    });
  }

  return { ok: true };
}

module.exports = { ensureNdaAgreementSchema };
