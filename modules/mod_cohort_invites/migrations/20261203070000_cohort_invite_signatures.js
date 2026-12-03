'use strict';

const { ensureTables } = require('../store');

module.exports = {
  name: 'cohort_invite_signatures',
  up: async (client) => {
    await ensureTables(client);
  }
};
