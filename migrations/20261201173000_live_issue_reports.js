/**
 * Private live issue reports and crash logs. The API also creates these on first use.
 */
const { ensureLiveIssueTables } = require('../modules/mod_live_issues');

module.exports = {
  name: 'live_issue_reports',
  up: async (client) => {
    await ensureLiveIssueTables(client);
  }
};
