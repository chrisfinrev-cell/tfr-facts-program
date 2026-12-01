'use strict';

/**
 * Commission ledger payout schedule helpers.
 *
 * Capture in Month M → audit 1st–7th of Month M+1 → payout on 1st of Month M+2.
 */

/**
 * @typedef {'CLEARING'|'APPROVED_FOR_PAYOUT'|'PAID'|'FORFEITED'} CommissionLedgerStatus
 */

/**
 * @typedef {Object} PayoutScheduleDates
 * @property {string} collectionMonth e.g. "2026-11"
 * @property {string} auditWindowStartUtc e.g. "2026-12-01T00:00:00.000Z"
 * @property {string} auditWindowEndUtc e.g. "2026-12-07T23:59:59.999Z"
 * @property {string} payoutDeliveryUtc e.g. "2027-01-01T00:00:00.000Z"
 */

/**
 * Given the UTC timestamp when a subscription payment was captured,
 * computes the audit window (1st–7th of Month + 1) and payout delivery date (1st of Month + 2).
 *
 * @param {Date} capturedAtUtc
 * @returns {PayoutScheduleDates}
 */
function getCommissionSchedule(capturedAtUtc) {
  if (!(capturedAtUtc instanceof Date) || Number.isNaN(capturedAtUtc.getTime())) {
    throw new TypeError('capturedAtUtc must be a valid Date');
  }

  const year = capturedAtUtc.getUTCFullYear();
  const month = capturedAtUtc.getUTCMonth(); // 0-indexed (0 = Jan, 10 = Nov)

  const collectionMonth = `${year}-${String(month + 1).padStart(2, '0')}`;

  // Audit runs 1st through 7th of the following month (Month + 1)
  const auditStart = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));
  const auditEnd = new Date(Date.UTC(year, month + 1, 7, 23, 59, 59, 999));

  // Payout delivers on the 1st of the month after audit (Month + 2)
  const payoutDate = new Date(Date.UTC(year, month + 2, 1, 0, 0, 0, 0));

  return {
    collectionMonth,
    auditWindowStartUtc: auditStart.toISOString(),
    auditWindowEndUtc: auditEnd.toISOString(),
    payoutDeliveryUtc: payoutDate.toISOString()
  };
}

/**
 * Derive ledger status from capture time and current clock (UTC).
 * Does not replace heartbeat forfeiture rules — those set FORFEITED explicitly.
 *
 * @param {Date} capturedAtUtc
 * @param {Date} [nowUtc]
 * @returns {CommissionLedgerStatus}
 */
function getCommissionLedgerStatus(capturedAtUtc, nowUtc = new Date()) {
  const schedule = getCommissionSchedule(capturedAtUtc);
  const nowMs = nowUtc.getTime();
  const auditEndMs = Date.parse(schedule.auditWindowEndUtc);
  const payoutMs = Date.parse(schedule.payoutDeliveryUtc);

  if (nowMs < auditEndMs) return 'CLEARING';
  if (nowMs < payoutMs) return 'APPROVED_FOR_PAYOUT';
  return 'PAID';
}

module.exports = {
  getCommissionSchedule,
  getCommissionLedgerStatus
};
