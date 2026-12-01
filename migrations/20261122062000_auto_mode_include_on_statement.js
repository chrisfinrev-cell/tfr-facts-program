/**
 * Track whether Auto Mode $10 utility is included on the recurring statement.
 */
module.exports = {
  name: 'auto_mode_include_on_statement',
  up: async (client) => {
    await client.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS auto_mode_include_on_statement BOOLEAN NOT NULL DEFAULT FALSE
    `);
  }
};
