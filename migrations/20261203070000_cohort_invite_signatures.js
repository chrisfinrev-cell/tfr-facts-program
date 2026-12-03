/**
 * Founder and Prime 100 invite codes plus signed agreement records.
 * Seat lock / onboarding / referral unlock require a matching signature.
 */
const fs = require('fs');
const path = require('path');

module.exports = {
  name: 'cohort_invite_signatures',
  up: async (client) => {
    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'db', '003_cohort_invite_signatures.sql'),
      'utf8'
    );
    await client.query(sql);
  }
};
