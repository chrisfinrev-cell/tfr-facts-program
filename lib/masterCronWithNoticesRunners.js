'use strict';

/**
 * Named runners matching master-cron-with-notices orchestration.
 * Composes createNoticeAwareCronRunners around PG repo + notification helper.
 */

const {
  createNoticeAwareCronRunners
} = require('../jobs/master-cron');

/**
 * @param {import('../jobs/master-cron').MasterCronDependencies} repo
 * @param {object} notifications createNotificationHelper instance
 * @param {object} lookup createNoticeRecipientLookupPgRepo instance
 * @param {Date} [nowUtc]
 */
async function runFirstOfMonthMasterCronWithNotices(
  repo,
  notifications,
  lookup,
  nowUtc = new Date()
) {
  const { runFirst } = createNoticeAwareCronRunners(repo, {
    notifications,
    lookup
  });
  return runFirst(nowUtc);
}

/**
 * @param {import('../jobs/master-cron').MasterCronDependencies} repo
 * @param {object} notifications
 * @param {object} lookup
 * @param {Date} [nowUtc]
 */
async function runSeventhOfMonthMasterCronWithNotices(
  repo,
  notifications,
  lookup,
  nowUtc = new Date()
) {
  const { runSeventh } = createNoticeAwareCronRunners(repo, {
    notifications,
    lookup
  });
  return runSeventh(nowUtc);
}

module.exports = {
  runFirstOfMonthMasterCronWithNotices,
  runSeventhOfMonthMasterCronWithNotices
};
