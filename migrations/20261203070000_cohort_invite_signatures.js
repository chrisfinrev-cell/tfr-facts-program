/**
 * Founder and Prime 100 invite codes plus signed agreement records.
 * Seat lock / onboarding / referral unlock require a matching signature.
 *
 * Runs one DDL statement at a time so Neon pooler endpoints accept it.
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
    const statements = sql
      .split(';')
      .map((part) => part.replace(/--[^\n]*/g, '').trim())
      .filter(Boolean);
    for (const statement of statements) {
      await client.query(statement);
    }
  }
};
