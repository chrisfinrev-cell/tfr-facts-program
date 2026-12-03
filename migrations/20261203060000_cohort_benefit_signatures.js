/**
 * Signature record for the Founder and Prime 100 benefit letters.
 * The waiver is granted only after the matching letter is signed.
 */
module.exports = {
  name: 'cohort_benefit_signatures',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS cohort_benefit_signatures (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        cohort TEXT NOT NULL CHECK (cohort IN ('founder', 'prime_100')),
        terms_version TEXT NOT NULL,
        typed_signature TEXT NOT NULL,
        signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ip_address TEXT,
        user_agent TEXT,
        UNIQUE (user_id, cohort, terms_version)
      )
    `);
  }
};
