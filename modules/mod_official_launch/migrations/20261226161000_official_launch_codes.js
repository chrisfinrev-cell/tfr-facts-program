'use strict';

// Additive schema only. Existing invite codes and their usage history are unchanged.
module.exports = {
  name: 'official_launch_codes',
  up: async (client) => {
    const { createSchema } = require('../store');
    await client.query('BEGIN');
    try {
      await createSchema(client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
};
