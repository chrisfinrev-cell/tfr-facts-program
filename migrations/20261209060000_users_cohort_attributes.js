/**
 * Additive users attributes for cohort + Elite/Business authorization,
 * waiver, ledger strikes, and Auto Mode fee defaults.
 */
const fs = require('fs');
const path = require('path');

module.exports = {
  name: 'users_cohort_attributes',
  up: async (client) => {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'db', '004_users_cohort_attributes.sql'),
      'utf8'
    );
    await client.query(sql);
  }
};
