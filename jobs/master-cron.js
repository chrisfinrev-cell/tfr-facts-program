'use strict';

/**
 * Master cron orchestration for:
 *  - 1st-of-month billing + payout delivery + hiatus cutoff
 *  - 7th-of-month audit lock (prior collection month)
 *  - Daily Auto Mode zero-custody transfer dispatch (fee-captured users only)
 *
 * Usage:
 *   const { startMasterCronSchedulers, createNoopMasterCronDeps } = require('./jobs/master-cron');
 *   startMasterCronSchedulers(createNoopMasterCronDeps());
 *
 * Or inject real deps from DB / Stripe / transfer services.
 */

const cron = require('node-cron');

/**
 * @typedef {'weekly'|'bi_weekly'|'semi_monthly'|'monthly'} PayoutFrequency
 * @typedef {'system_auto'|'alternative_payment'} AutoModeBillingMethod
 *
 * @typedef {Object} ActiveAutoModeUser
 * @property {string} userId
 * @property {boolean} autoModeCapturedForCurrentCycle True ONLY when $10 utility fee is captured
 * @property {PayoutFrequency} frequency
 * @property {number} [dayOfWeek] 0 = Sun … 6 = Sat
 * @property {number} [primaryDayOfMonth]
 * @property {number} [secondaryDayOfMonth]
 * @property {string} [lastExecutedDateUtc] YYYY-MM-DD
 *
 * @typedef {Object} AuditCandidate
 * @property {string} userId
 * @property {string} collectionMonth
 * @property {boolean} reconciledByDeadline
 * @property {boolean} hasValidHiatus
 * @property {number} currentStrikes
 * @property {boolean} hasSubscriptionWaiver
 *
 * @typedef {Object} MasterCronDependencies
 * @property {(billingMonth: string) => Promise<{ billedCount: number }>} runMonthlySubscriptionAndUtilityBilling
 * @property {(targetPayoutMonth: string) => Promise<{ paidCount: number, totalDollars: number }>} deliverApprovedPayouts
 * @property {(currentMonth: string) => Promise<{ defaultedUsers: number }>} enforceHiatusFirstOfMonthDeadlines
 * @property {(collectionMonth: string) => Promise<AuditCandidate[]>} getAuditCandidatesForCollectionMonth
 * @property {(userId: string, collectionMonth: string) => Promise<void>} approveUserCommissionsForNextFirst
 * @property {(userId: string, collectionMonth: string, deadlineUtc: string) => Promise<void>} deferCommissionsForValidHiatus
 * @property {(params: {
 *   userId: string,
 *   collectionMonth: string,
 *   newStrikeCount: number,
 *   revokeWaiverPermanently: boolean
 * }) => Promise<void>} recordStrikeAndForfeitCommissions
 * @property {(currentMonth: string) => Promise<ActiveAutoModeUser[]>} getUsersWithCapturedAutoModeFee
 * @property {(userId: string, runDateUtc: string) => Promise<void>} dispatchZeroCustodyTransferInstruction
 */

/**
 * Format YYYY-MM shifted by monthOffset from a given UTC Date.
 * @param {Date} dateUtc
 * @param {number} monthOffset
 * @returns {string}
 */
function getShiftedYearMonth(dateUtc, monthOffset) {
  const shifted = new Date(
    Date.UTC(dateUtc.getUTCFullYear(), dateUtc.getUTCMonth() + monthOffset, 1)
  );
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Determines whether a user's Auto Mode schedule is due today (UTC).
 * @param {ActiveAutoModeUser} user
 * @param {Date} nowUtc
 * @returns {boolean}
 */
function isUserScheduledToday(user, nowUtc) {
  const todayStr = nowUtc.toISOString().slice(0, 10);
  if (user.lastExecutedDateUtc === todayStr) {
    return false; // Prevent duplicate same-day execution
  }

  const dayOfWeek = nowUtc.getUTCDay();
  const dayOfMonth = nowUtc.getUTCDate();
  const lastDayOfMonth = new Date(
    Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth() + 1, 0)
  ).getUTCDate();

  switch (user.frequency) {
    case 'weekly':
      return user.dayOfWeek === dayOfWeek;

    case 'bi_weekly': {
      if (user.dayOfWeek != null && user.dayOfWeek !== dayOfWeek) {
        return false;
      }
      if (!user.lastExecutedDateUtc) return user.dayOfWeek === dayOfWeek;
      const last = new Date(`${user.lastExecutedDateUtc}T00:00:00.000Z`);
      const diffDays = Math.floor(
        (nowUtc.getTime() - last.getTime()) / (1000 * 60 * 60 * 24)
      );
      return diffDays >= 14;
    }

    case 'semi_monthly': {
      const pDay = Math.min(user.primaryDayOfMonth ?? 1, lastDayOfMonth);
      const sDay = Math.min(user.secondaryDayOfMonth ?? 15, lastDayOfMonth);
      return dayOfMonth === pDay || dayOfMonth === sDay;
    }

    case 'monthly':
    default: {
      const targetDay = Math.min(user.primaryDayOfMonth ?? 1, lastDayOfMonth);
      return dayOfMonth === targetDay;
    }
  }
}

/**
 * JOB 1: 1st of every month at 00:10 UTC.
 * @param {MasterCronDependencies} deps
 * @param {Date} [nowUtc]
 */
async function runFirstOfMonthJob(deps, nowUtc = new Date()) {
  const currentMonth = getShiftedYearMonth(nowUtc, 0);
  const payoutDeliveryIso = new Date(
    Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), 1, 0, 0, 0, 0)
  ).toISOString();

  console.log(`[MasterCron] First-of-month job start month=${currentMonth}`);

  // 1. Enforce 1st-of-next-month reconciliation cutoff for prior hiatus users
  const hiatus = await deps.enforceHiatusFirstOfMonthDeadlines(currentMonth);
  console.log(`[MasterCron] Hiatus defaults=${hiatus?.defaultedUsers ?? 0}`);

  // 2. Bill recurring subscriptions + system_auto $10 utility fees
  const billed = await deps.runMonthlySubscriptionAndUtilityBilling(currentMonth);
  console.log(`[MasterCron] Billed count=${billed?.billedCount ?? 0}`);

  // 3. Deliver cleared payouts scheduled for this 1st-of-month release
  const paid = await deps.deliverApprovedPayouts(payoutDeliveryIso);
  console.log(
    `[MasterCron] Payouts paid=${paid?.paidCount ?? 0} dollars=${paid?.totalDollars ?? 0}`
  );
}

/**
 * JOB 2: 7th of every month at 23:59 UTC — lock prior collection month audit.
 * @param {MasterCronDependencies} deps
 * @param {Date} [nowUtc]
 */
async function runSeventhOfMonthAuditLockJob(deps, nowUtc = new Date()) {
  const priorCollectionMonth = getShiftedYearMonth(nowUtc, -1);
  const nextFirstDeadlineUtc = new Date(
    Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth() + 1, 1, 0, 0, 0, 0)
  ).toISOString();

  console.log(
    `[MasterCron] 7th audit lock collectionMonth=${priorCollectionMonth}`
  );

  const candidates = await deps.getAuditCandidatesForCollectionMonth(
    priorCollectionMonth
  );

  let approved = 0;
  let deferred = 0;
  let forfeited = 0;
  /** @type {Array<{ userId: string, collectionMonth: string, newStrikeCount: number, revokedWaiverPermanently: boolean }>} */
  const strikeEvents = [];

  for (const user of candidates) {
    if (user.reconciledByDeadline) {
      // Passed 1st–7th UTC audit → release on the 1st of next month
      await deps.approveUserCommissionsForNextFirst(
        user.userId,
        priorCollectionMonth
      );
      approved++;
      continue;
    }

    if (user.hasValidHiatus) {
      // Valid pre-notice / 24h-grace hiatus → reconcile backlog by 1st of next month
      await deps.deferCommissionsForValidHiatus(
        user.userId,
        priorCollectionMonth,
        nextFirstDeadlineUtc
      );
      deferred++;
      continue;
    }

    // Non-compliant: strike + forfeit this collection month's commissions
    const newStrikeCount = (Number(user.currentStrikes) || 0) + 1;
    const revokeWaiverPermanently =
      newStrikeCount >= 3 && !!user.hasSubscriptionWaiver;

    const recorded = await deps.recordStrikeAndForfeitCommissions({
      userId: user.userId,
      collectionMonth: priorCollectionMonth,
      newStrikeCount,
      revokeWaiverPermanently
    });
    if (recorded && recorded.recorded === false) continue;
    strikeEvents.push({
      userId: user.userId,
      collectionMonth: priorCollectionMonth,
      newStrikeCount: recorded && recorded.recorded ? recorded.newStrikeCount : newStrikeCount,
      revokedWaiverPermanently: recorded && recorded.recorded
        ? recorded.revokeWaiverPermanently
        : revokeWaiverPermanently
    });
    forfeited++;
  }

  console.log(
    `[MasterCron] Audit complete approved=${approved} deferred=${deferred} forfeited=${forfeited}`
  );

  return {
    collectionMonth: priorCollectionMonth,
    approved,
    deferred,
    forfeited,
    strikeEvents
  };
}

/**
 * Governance-only monthly reconciliation for Vercel Cron.
 * Never runs billing, payout delivery, Auto Mode transfers, or heartbeat escrow.
 */
function monthlyReconciliationSchedule(nowUtc = new Date()) {
  const { FIRST_AUDIT_MONTH, windowFor } = require('./master-cron-monthly-repository');
  const currentMonth = getShiftedYearMonth(nowUtc, 0);
  const auditOpen = currentMonth >= FIRST_AUDIT_MONTH && nowUtc.getUTCDate() >= 8;
  return {
    currentMonth,
    date: nowUtc.toISOString().slice(0, 10),
    enabled: currentMonth >= FIRST_AUDIT_MONTH,
    audit: auditOpen ? windowFor(currentMonth) : null
  };
}

async function runMonthlyReconciliationJob(monthly, db, nowUtc, options = {}) {
  const schedule = monthlyReconciliationSchedule(nowUtc);
  const summary = {
    month: schedule.currentMonth,
    auditMonth: schedule.audit ? schedule.audit.auditMonth : null,
    collectionMonth: schedule.audit ? schedule.audit.collectionMonth : null,
    auditPending: !schedule.audit,
    reconciled: 0,
    hiatusDeferred: 0,
    strikes: 0,
    hiatusStrikes: 0,
    waiversRevoked: 0,
    excluded: 0,
    excludedByReason: {},
    duplicates: 0,
    failed: 0,
    remaining: 0,
    failedUserIds: []
  };
  if (!schedule.enabled) return summary;
  await monthly.checkSchema(db);

  const live = options.execute === true;
  const limit = options.limit || 500;
  let processed = 0;
  let stopped = false;

  function count(item, result) {
    switch (result.action) {
      case 'reconciled':
        summary.reconciled++;
        break;
      case 'hiatus':
        summary.hiatusDeferred++;
        break;
      case 'strike':
        if (item.type === 'hiatus') summary.hiatusStrikes++;
        else summary.strikes++;
        if (live ? result.strike.revokeWaiverPermanently : result.revokeWaiver) {
          summary.waiversRevoked++;
        }
        break;
      case 'excluded':
        summary.excluded++;
        summary.excludedByReason[result.excluded] = (summary.excludedByReason[result.excluded] || 0) + 1;
        break;
      case 'duplicate':
      case 'already_processed':
        summary.duplicates++;
        break;
      default:
        throw new Error('Unknown reconciliation result');
    }
  }

  async function processItems(items) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (live && (stopped || processed >= limit || (options.shouldStop && options.shouldStop()))) {
        stopped = true;
        summary.remaining += items.length - i;
        return;
      }
      try {
        let result;
        if (live) {
          processed++;
          result = await options.fenced(async (client) => {
            const current = options.clock ? options.clock() : nowUtc;
            if (options.shouldStop && options.shouldStop()) {
              const err = new Error('Monthly reconciliation stopped');
              err.code = 'monthly_job_stopped';
              throw err;
            }
            const context = { now: current, runId: options.runId };
            return item.type === 'hiatus'
              ? monthly.applyHiatus(client, item.row, context)
              : monthly.applyAudit(client, item.userId, item.auditMonth, context);
          });
        } else if (item.type === 'hiatus') {
          result = await monthly.evaluateHiatus(db, item.row.id, item.userId, nowUtc, false);
        } else {
          result = await monthly.evaluateAudit(db, item.userId, item.auditMonth, false);
        }
        count(item, result);
      } catch (err) {
        if (err && ['lease_lost', 'monthly_job_stopped'].includes(err.code)) {
          if (err.code === 'lease_lost') throw err;
          stopped = true;
          summary.remaining += items.length - i;
          return;
        }
        summary.failed++;
        if (summary.failedUserIds.length < 50) summary.failedUserIds.push(Number(item.userId));
        if (!live) throw err;
        const code = err && typeof err.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(err.code)
          ? err.code : 'cron_error';
        console.error(`[MasterCron] Monthly reconciliation failed for user ${item.userId}: ${code}`);
      }
    }
  }

  const hiatus = (await monthly.listOverdueHiatus(db, nowUtc))
    .map((row) => ({ type: 'hiatus', row, userId: String(row.user_id) }));
  await processItems(hiatus);

  if (schedule.audit) {
    const audit = (await monthly.listAuditCandidates(db, schedule.audit.auditMonth))
      .map((userId) => ({ type: 'audit', userId, auditMonth: schedule.audit.auditMonth }));
    await processItems(audit);
  }
  return summary;
}

/**
 * JOB 3: Daily Auto Mode sweep (UTC).
 * Only users with captured $10 utility for the current cycle are eligible.
 * @param {MasterCronDependencies} deps
 * @param {Date} [nowUtc]
 */
async function runDailyAutoModeSweepJob(deps, nowUtc = new Date()) {
  const currentMonth = getShiftedYearMonth(nowUtc, 0);
  const runDateUtc = nowUtc.toISOString().slice(0, 10);

  const users = await deps.getUsersWithCapturedAutoModeFee(currentMonth);
  let dispatched = 0;
  let skipped = 0;

  for (const user of users) {
    if (!user.autoModeCapturedForCurrentCycle) {
      skipped++;
      continue;
    }
    if (!isUserScheduledToday(user, nowUtc)) {
      skipped++;
      continue;
    }
    await deps.dispatchZeroCustodyTransferInstruction(user.userId, runDateUtc);
    dispatched++;
  }

  console.log(
    `[MasterCron] Daily Auto Mode sweep dispatched=${dispatched} skipped=${skipped} month=${currentMonth}`
  );
}

/** @deprecated Use runDailyAutoModeSweepJob */
const runDailyAutoModeTransferJob = runDailyAutoModeSweepJob;

/**
 * No-op deps for boot / dry-run until real services are wired.
 * @returns {MasterCronDependencies}
 */
function createNoopMasterCronDeps() {
  const noop = async () => ({});
  return {
    runMonthlySubscriptionAndUtilityBilling: async () => ({ billedCount: 0 }),
    deliverApprovedPayouts: async () => ({ paidCount: 0, totalDollars: 0 }),
    enforceHiatusFirstOfMonthDeadlines: async () => ({ defaultedUsers: 0 }),
    getAuditCandidatesForCollectionMonth: async () => [],
    approveUserCommissionsForNextFirst: noop,
    deferCommissionsForValidHiatus: noop,
    recordStrikeAndForfeitCommissions: noop,
    getUsersWithCapturedAutoModeFee: async () => [],
    dispatchZeroCustodyTransferInstruction: noop
  };
}

/**
 * Register UTC cron schedules. Returns stop() to cancel all tasks.
 * @param {MasterCronDependencies} deps
 * @param {{ enableDaily?: boolean, enableMonthly?: boolean }} [opts]
 */
function startMasterCronSchedulers(deps, opts = {}) {
  const enableDaily = opts.enableDaily !== false;
  const enableMonthly = opts.enableMonthly !== false;
  const noticeDeps = opts.noticeDeps || null;
  const runners = createNoticeAwareCronRunners(deps, noticeDeps);
  const tasks = [];

  if (enableMonthly) {
    // 1st of month 00:10 UTC
    tasks.push(
      cron.schedule(
        '10 0 1 * *',
        () => {
          Promise.resolve(runners.runFirst())
            .then((result) => {
              if (result && result.auditEmailsSent != null) {
                console.log(
                  `[MasterCron] Notices audit email=${result.auditEmailsSent} sms=${result.auditSmsSent} hiatus email=${result.hiatusEmailsSent} sms=${result.hiatusSmsSent}`
                );
              }
            })
            .catch((err) =>
              console.error('[MasterCron] First-of-month failed:', err)
            );
        },
        { timezone: 'UTC' }
      )
    );

    // 7th of month 23:59 UTC
    tasks.push(
      cron.schedule(
        '59 23 7 * *',
        () => {
          Promise.resolve(runners.runSeventh()).catch((err) =>
            console.error('[MasterCron] Seventh audit lock failed:', err)
          );
        },
        { timezone: 'UTC' }
      )
    );
  }

  if (enableDaily) {
    // Daily 00:05 UTC — Auto Mode transfer sweep
    tasks.push(
      cron.schedule(
        '5 0 * * *',
        () => {
          runDailyAutoModeSweepJob(deps).catch((err) =>
            console.error('[MasterCron] Daily Auto Mode sweep failed:', err)
          );
        },
        { timezone: 'UTC' }
      )
    );
  }

  console.log(
    `[MasterCron] Schedulers started (monthly=${enableMonthly}, daily=${enableDaily})`
  );

  return function stopMasterCronSchedulers() {
    for (const task of tasks) {
      if (task && typeof task.stop === 'function') task.stop();
    }
  };
}

/**
 * Builds notice-aware 1st/7th handlers around core master-cron jobs.
 * @param {MasterCronDependencies} deps
 * @param {{ notifications?: object, notices?: object, lookup: object }|null|undefined} noticeDeps
 */
function createNoticeAwareCronRunners(deps, noticeDeps) {
  const {
    createFirstOfMonthCronHandler,
    createSeventhOfMonthCronHandler
  } = require('../lib/masterCronNoticeHandlers');

  const notifications =
    noticeDeps && (noticeDeps.notifications || noticeDeps.notices);
  if (!noticeDeps || !notifications || !noticeDeps.lookup) {
    return {
      runFirst: (nowUtc) => runFirstOfMonthJob(deps, nowUtc),
      runSeventh: (nowUtc) => runSeventhOfMonthAuditLockJob(deps, nowUtc)
    };
  }

  const runFirst = createFirstOfMonthCronHandler({
    notifications,
    lookup: noticeDeps.lookup,
    runFirstOfMonthCore: async ({ runDateUtc }) => {
      await runFirstOfMonthJob(deps, new Date(runDateUtc));
    }
  });

  const notifyThreeStrike = createSeventhOfMonthCronHandler({
    notifications,
    lookup: noticeDeps.lookup
  });

  const runSeventh = async (nowUtc = new Date()) => {
    const auditResult = await runSeventhOfMonthAuditLockJob(deps, nowUtc);
    const noticeResult = await notifyThreeStrike(auditResult.strikeEvents || []);
    console.log(
      `[MasterCron] Strike alerts email=${noticeResult.strikeEmailsSent} sms=${noticeResult.strikeSmsSent} (strike3 email=${noticeResult.threeStrikeEmailsSent} sms=${noticeResult.threeStrikeSmsSent})`
    );
    return { ...auditResult, ...noticeResult };
  };

  return { runFirst, runSeventh };
}

module.exports = {
  getShiftedYearMonth,
  monthlyReconciliationSchedule,
  runMonthlyReconciliationJob,
  isUserScheduledToday,
  runFirstOfMonthJob,
  runSeventhOfMonthAuditLockJob,
  runDailyAutoModeSweepJob,
  runDailyAutoModeTransferJob,
  createNoopMasterCronDeps,
  createNoticeAwareCronRunners,
  startMasterCronSchedulers,
  createMasterCronPgRepository: (...args) =>
    require('./master-cron-pg-repository').createMasterCronPgRepository(...args),
  createMasterCronNoticeLookup: (...args) =>
    require('./master-cron-notice-lookup').createMasterCronNoticeLookup(...args),
  createNoticeRecipientLookupPgRepo: (...args) =>
    require('./master-cron-notice-lookup').createNoticeRecipientLookupPgRepo(
      ...args
    ),
  createNoopPayoutBatchDispatcher: (...args) =>
    require('./payout-batch-dispatcher').createNoopPayoutBatchDispatcher(...args),
  runFirstOfMonthMasterCronWithNotices: (...args) =>
    require('../lib/masterCronWithNoticesRunners').runFirstOfMonthMasterCronWithNotices(
      ...args
    ),
  runSeventhOfMonthMasterCronWithNotices: (...args) =>
    require('../lib/masterCronWithNoticesRunners').runSeventhOfMonthMasterCronWithNotices(
      ...args
    )
};

// Standalone: node jobs/master-cron.js --once-daily
if (require.main === module) {
  const deps = createNoopMasterCronDeps();
  const arg = process.argv[2];
  (async () => {
    if (arg === '--once-first') await runFirstOfMonthJob(deps);
    else if (arg === '--once-seventh') await runSeventhOfMonthAuditLockJob(deps);
    else if (arg === '--once-daily') await runDailyAutoModeSweepJob(deps);
    else {
      startMasterCronSchedulers(deps);
      console.log('[MasterCron] Running with noop deps — Ctrl+C to exit');
    }
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
