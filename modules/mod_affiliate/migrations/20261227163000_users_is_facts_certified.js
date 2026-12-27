'use strict';

const SQL = `
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_facts_certified BOOLEAN DEFAULT FALSE;
`;

module.exports = {
  name: 'users_is_facts_certified',
  sql: SQL,
  up: async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(SQL);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
};
