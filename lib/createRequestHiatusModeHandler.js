'use strict';

/**
 * Hiatus Mode request handler.
 * Allowed before 1st of audit month (UTC) OR within 24h of audit notice.
 * Max 30-day pause; backlog due 1st of next month UTC.
 */

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Formats a UTC Date into "YYYY-MM".
 * @param {Date} date
 * @returns {string}
 */
function toYearMonthUtc(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/**
 * Computes 00:00:00.000 UTC on the 1st of the month following `targetAuditMonth` ("YYYY-MM").
 * Example: targetAuditMonth = "2026-12" → "2027-01-01T00:00:00.000Z"
 * @param {string} targetAuditMonth
 * @returns {string}
 */
function getFirstOfNextMonthUtc(targetAuditMonth) {
  const [yearStr, monthStr] = targetAuditMonth.split('-');
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1; // 0-indexed
  return new Date(Date.UTC(year, monthIndex + 1, 1, 0, 0, 0, 0)).toISOString();
}

/**
 * Validates whether `requestedAt` falls before the 1st of `targetAuditMonth` (UTC)
 * OR within 24 hours after `auditNoticeSentAtUtc`.
 * @param {{
 *   requestedAt: Date,
 *   auditMonthFirstUtc: string,
 *   auditNoticeSentAtUtc: string|null
 * }} params
 * @returns {{ allowed: boolean, reason?: string }}
 */
function isWithinHiatusRequestWindow(params) {
  const reqMs = params.requestedAt.getTime();
  const firstOfMonthMs = new Date(params.auditMonthFirstUtc).getTime();

  // Allowed before the 1st of the month (UTC)
  if (reqMs < firstOfMonthMs) {
    return { allowed: true };
  }

  // On or after the 1st: must have an audit notice timestamp and be within 24 hours of it
  if (!params.auditNoticeSentAtUtc) {
    return {
      allowed: false,
      reason:
        'Hiatus Mode must be turned on before the 1st of the month (UTC) or within 24 hours of the audit notice.'
    };
  }

  const noticeMs = new Date(params.auditNoticeSentAtUtc).getTime();
  const graceDeadlineMs = noticeMs + TWENTY_FOUR_HOURS_MS;
  if (reqMs <= graceDeadlineMs) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason:
      'The 24-hour grace window after the audit notice has closed. Hiatus Mode cannot be enabled for this cycle.'
  };
}

/**
 * @typedef {Object} HiatusModeRepo
 * @property {(targetAuditMonth: string) => Promise<{
 *   targetAuditMonth: string,
 *   auditMonthFirstUtc: string,
 *   auditNoticeSentAtUtc: string|null
 * }>} getAuditNoticeForMonth
 * @property {(userId: string, targetAuditMonth: string) => Promise<{
 *   id: string,
 *   status: 'ACTIVE'|'RECONCILED_ON_TIME'|'DEFAULTED',
 *   hiatusStartUtc: string,
 *   hiatusEndUtc: string,
 *   reconciliationDeadlineUtc: string
 * }|null>} getExistingHiatusForMonth
 * @property {(params: {
 *   userId: string,
 *   targetAuditMonth: string,
 *   auditNoticeSentAtUtc: string,
 *   requestedAtUtc: string,
 *   hiatusStartUtc: string,
 *   hiatusEndUtc: string,
 *   reconciliationDeadlineUtc: string
 * }) => Promise<{
 *   id: string,
 *   status: 'ACTIVE'|'RECONCILED_ON_TIME'|'DEFAULTED',
 *   hiatusStartUtc: string,
 *   hiatusEndUtc: string,
 *   reconciliationDeadlineUtc: string
 * }>} createHiatusPeriod
 */

/**
 * @param {HiatusModeRepo} repo
 */
function createRequestHiatusModeHandler(repo) {
  return async function postRequestHiatusMode(req, res) {
    try {
      const sessionUserId = req.userId != null ? String(req.userId) : null;
      const authUserId =
        req.user && req.user.id != null ? String(req.user.id) : null;
      const bodyUserId =
        req.body && req.body.userId != null ? String(req.body.userId) : null;
      const userId = sessionUserId || authUserId || bodyUserId;

      if (!userId || typeof userId !== 'string') {
        res.status(401).json({ error: 'Authenticated user is required.' });
        return;
      }

      const nowUtc = new Date();
      const body = req.body || {};
      const targetAuditMonth =
        typeof body.targetAuditMonth === 'string' &&
        /^\d{4}-\d{2}$/.test(body.targetAuditMonth)
          ? body.targetAuditMonth
          : toYearMonthUtc(nowUtc);

      const existing = await repo.getExistingHiatusForMonth(
        userId,
        targetAuditMonth
      );
      if (existing) {
        res.status(200).json({
          ok: true,
          alreadyExists: true,
          hiatus: existing
        });
        return;
      }

      const noticeInfo = await repo.getAuditNoticeForMonth(targetAuditMonth);
      const windowCheck = isWithinHiatusRequestWindow({
        requestedAt: nowUtc,
        auditMonthFirstUtc: noticeInfo.auditMonthFirstUtc,
        auditNoticeSentAtUtc: noticeInfo.auditNoticeSentAtUtc
      });

      if (!windowCheck.allowed) {
        res.status(409).json({
          error: windowCheck.reason,
          targetAuditMonth,
          auditNoticeSentAtUtc: noticeInfo.auditNoticeSentAtUtc
        });
        return;
      }

      const hiatusStartUtc = nowUtc.toISOString();
      const hiatusEndUtc = new Date(nowUtc.getTime() + THIRTY_DAYS_MS).toISOString();
      const reconciliationDeadlineUtc = getFirstOfNextMonthUtc(targetAuditMonth);
      const effectiveNoticeTimestamp =
        noticeInfo.auditNoticeSentAtUtc || noticeInfo.auditMonthFirstUtc;

      const created = await repo.createHiatusPeriod({
        userId,
        targetAuditMonth,
        auditNoticeSentAtUtc: effectiveNoticeTimestamp,
        requestedAtUtc: hiatusStartUtc,
        hiatusStartUtc,
        hiatusEndUtc,
        reconciliationDeadlineUtc
      });

      res.status(201).json({
        ok: true,
        hiatus: created,
        rules: {
          maxPauseDays: 30,
          reconciliationDeadlineUtc,
          note:
            'Deferred payouts remain held in unearned/pending state until backlog and current reconciliation are completed by the 1st of next month.'
        }
      });
    } catch (error) {
      console.error('Error requesting Hiatus Mode:', error);
      res.status(500).json({ error: 'Failed to enable Hiatus Mode.' });
    }
  };
}

module.exports = {
  TWENTY_FOUR_HOURS_MS,
  THIRTY_DAYS_MS,
  toYearMonthUtc,
  getFirstOfNextMonthUtc,
  isWithinHiatusRequestWindow,
  createRequestHiatusModeHandler
};
