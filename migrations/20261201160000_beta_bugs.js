/**
 * Beta bug board tables. The API also creates these on first use.
 */
const { ensureBetaBugTables } = require('../routes/betaBugs');

module.exports = {
  name: 'beta_bugs',
  up: async (client) => {
    await ensureBetaBugTables(client);
  }
};
