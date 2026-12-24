/**
 * Missed Payment Warnings
 *
 * Daily companion to the inactivity job.
 * Current paid accounts are unchanged.
 * Missed payments get three weekly warnings, then convert to free one week later.
 */

const { runMissedPaymentWarnings } = require('../lib/missedPaymentWarnings');

async function runMissedPaymentJob(pool, options = {}) {
  console.log('[MissedPayment] Starting missed-payment warning job');
  return runMissedPaymentWarnings(pool, options);
}

module.exports = { runMissedPaymentJob, runMissedPaymentWarnings };
