/**
 * Idempotent Sign-and-unlock schema + Account type alignment.
 * Vercel production uses legacy builds (no migrate.js on deploy), so
 * lib/cohortBenefitSign.ensureSignatureTable also applies this at runtime.
 */
module.exports = {
  name: 'ensure_sign_unlock_account_type',
  up: async (client) => {
    const {
      ensureSignatureTable,
      syncAccountTypeAfterSign
    } = require('../lib/cohortBenefitSign');

    await ensureSignatureTable(client);

    // Backfill Founder / Prime 100 seat users who signed but still show STANDARD cohort.
    const signedUsers = await client.query(`
      SELECT DISTINCT ON (a.user_id) a.user_id, a.cohort_type
      FROM cohort_agreements_signed a
      WHERE a.user_id IS NOT NULL
      ORDER BY a.user_id,
               CASE a.cohort_type WHEN 'FOUNDER' THEN 0 ELSE 1 END,
               a.id DESC
    `);

    for (const row of signedUsers.rows) {
      try {
        await syncAccountTypeAfterSign(client, row.user_id, row.cohort_type);
      } catch (err) {
        console.warn('[migration ensure_sign_unlock_account_type] sync skipped', {
          userId: row.user_id,
          message: err && err.message
        });
      }
    }
  }
};
