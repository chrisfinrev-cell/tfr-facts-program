/**
 * Persist Auto Mode payment choice (system_auto vs alternative_payment).
 */
module.exports = {
  name: 'auto_mode_payment_choice',
  up: async (client) => {
    await client.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS auto_mode_payment_choice TEXT
    `);

    await client.query(`
      ALTER TABLE statement_commission_audits
        ADD COLUMN IF NOT EXISTS payment_choice TEXT
    `);
  }
};
