'use strict';

/**
 * Allow cohort_invites.status = 'CLAIMED' for invites consumed at signup.
 * Existing statuses and rows remain valid. The same idempotent change runs
 * at runtime because Vercel production deploys may not run migrate.js.
 */
module.exports = {
  name: 'cohort_invites_claimed_status',
  up: async (client) => {
    const { ensureClaimedCohortStatus } = require('../lib/cohortNormalization');
    await ensureClaimedCohortStatus(client);
  }
};
