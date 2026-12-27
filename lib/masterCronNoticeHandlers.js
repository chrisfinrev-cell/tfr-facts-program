'use strict';

/**
 * Master-cron notice orchestration (1st + 7th of month UTC).
 * Depends on createNotificationHelper (email + optional SMS) + NoticeRecipientLookup.
 */

/**
 * Returns "YYYY-MM" for `monthOffset` months relative to `baseDate`.
 * Example: monthOffset = -1 in "2026-12" -> "2026-11".
 * @param {Date} baseDate
 * @param {number} monthOffset
 * @returns {string}
 */
function shiftYearMonthUtc(baseDate, monthOffset) {
  const year = baseDate.getUTCFullYear();
  const month = baseDate.getUTCMonth() + monthOffset;
  const d = new Date(Date.UTC(year, month, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Returns "YYYY-MM-DD" for the 1st of the month after `auditMonth` ("YYYY-MM").
 * @param {string} auditMonth
 * @returns {string}
 */
function getNextMonthFirstDateUtc(auditMonth) {
  const [yStr, mStr] = auditMonth.split('-');
  const d = new Date(Date.UTC(Number(yStr), Number(mStr), 1));
  return d.toISOString().slice(0, 10);
}

/**
 * Resolve notifications helper from deps (supports `notifications` or legacy `notices`).
 * @param {object} deps
 */
function getNotifications(deps) {
  return deps.notifications || deps.notices;
}

/**
 * 1st-of-Month (UTC) Master Cron Handler:
 * 1. Runs core 1st-of-month tasks (if provided).
 * 2. Sends 1st–7th UTC Audit Window courtesy notices (email + SMS) with 24h Hiatus grace.
 * 3. Sends Hiatus Backlog courtesy reminders (email + SMS) ahead of next month's 1st.
 *
 * @param {{
 *   notifications?: object,
 *   notices?: object,
 *   lookup: object,
 *   runFirstOfMonthCore?: Function
 * }} deps
 */
function createFirstOfMonthCronHandler(deps) {
  return async function runFirstOfMonthMasterCron(nowUtc = new Date()) {
    const notifications = getNotifications(deps);
    const runDateUtc = nowUtc.toISOString();
    const auditMonth = shiftYearMonthUtc(nowUtc, 0);
    const collectionMonth = shiftYearMonthUtc(nowUtc, -1);
    const payoutDeliveryDateUtc = getNextMonthFirstDateUtc(auditMonth);
    const hiatusGraceDeadlineUtc = new Date(
      nowUtc.getTime() + 24 * 60 * 60 * 1000
    ).toISOString();

    if (deps.runFirstOfMonthCore) {
      await deps.runFirstOfMonthCore({
        runDateUtc,
        currentMonth: auditMonth,
        previousMonth: collectionMonth
      });
    }

    let auditEmailsSent = 0;
    let auditSmsSent = 0;
    const auditRecipients = await deps.lookup.getAuditNoticeRecipients(auditMonth);
    for (const recipient of auditRecipients) {
      const email = recipient.email ?? undefined;
      const phone = recipient.phone ?? undefined;
      if (!email && !phone) {
        continue;
      }

      const res = await notifications.sendFirstOfMonthAuditNotice({
        email,
        phone,
        userId: recipient.userId,
        firstName: recipient.firstName || undefined,
        auditMonth,
        strikeCount:
          recipient.strikeCount != null ? Number(recipient.strikeCount) : 0,
        collectionMonth: recipient.collectionMonth || collectionMonth,
        payoutDeliveryDateUtc:
          recipient.payoutDeliveryDateUtc || payoutDeliveryDateUtc,
        hiatusGraceDeadlineUtc
      });

      if (res.email && res.email.sent) {
        auditEmailsSent++;
      }
      if (res.sms && res.sms.sent) {
        auditSmsSent++;
      }
    }

    let hiatusEmailsSent = 0;
    let hiatusSmsSent = 0;
    const hiatusReminders = await deps.lookup.getActiveHiatusReminders(auditMonth);
    for (const reminder of hiatusReminders) {
      const email = reminder.email ?? undefined;
      const phone = reminder.phone ?? undefined;
      if (!email && !phone) {
        continue;
      }

      const res = await notifications.sendHiatusBacklogReminder({
        email,
        phone,
        userId: reminder.userId,
        firstName: reminder.firstName || undefined,
        targetAuditMonth: auditMonth,
        auditMonth,
        collectionMonth: reminder.collectionMonth || collectionMonth,
        reconciliationDeadlineUtc: reminder.reconciliationDeadlineUtc,
        deferredCommissionDollars: Number(
          (reminder.deferredCommissionCents / 100).toFixed(2)
        )
      });

      if (res.email && res.email.sent) {
        hiatusEmailsSent++;
      }
      if (res.sms && res.sms.sent) {
        hiatusSmsSent++;
      }
    }

    return {
      auditMonth,
      auditEmailsSent,
      auditSmsSent,
      hiatusEmailsSent,
      hiatusSmsSent
    };
  };
}

/**
 * 7th-of-Month (UTC) Master Cron Handler:
 * Sends audit-miss strike notices (email + SMS) for every strike event.
 * Strike 3 includes permanent waiver revocation copy.
 *
 * @param {{
 *   notifications?: object,
 *   notices?: object,
 *   lookup: object
 * }} deps
 */
function createSeventhOfMonthCronHandler(deps) {
  return async function notifyStrikeUsers(strikeEvents) {
    const notifications = getNotifications(deps);
    let strikeEmailsSent = 0;
    let strikeSmsSent = 0;
    let threeStrikeEmailsSent = 0;
    let threeStrikeSmsSent = 0;

    for (const event of strikeEvents || []) {
      const strikeCount = Number(event.newStrikeCount) || 0;
      if (strikeCount < 1 || event.recorded === false) {
        continue;
      }

      const lookupFn =
        deps.lookup.getUserContactAndForfeitedCents ||
        deps.lookup.getUserEmailAndForfeitedCents;
      const info = await lookupFn.call(deps.lookup, {
        userId: event.userId,
        collectionMonth: event.collectionMonth
      });

      const email = info.email ?? undefined;
      const phone = info.phone ?? undefined;
      if (!email && !phone) {
        continue;
      }

      const [y, m] = String(event.collectionMonth).split('-').map(Number);
      const auditMonthDate = new Date(Date.UTC(y, m, 1));
      const auditMonth = `${auditMonthDate.getUTCFullYear()}-${String(
        auditMonthDate.getUTCMonth() + 1
      ).padStart(2, '0')}`;

      const res = await notifications.sendThreeStrikeWaiverRevokedAlert({
        email,
        phone,
        userId: event.userId,
        firstName: info.firstName || undefined,
        auditMonth: event.auditMonth || auditMonth,
        collectionMonth: event.collectionMonth,
        strikeCount,
        forfeitedCommissionDollars: Number(
          (info.forfeitedCommissionCents / 100).toFixed(2)
        )
      });

      if (res.email && res.email.sent) {
        strikeEmailsSent++;
        if (strikeCount >= 3) {
          threeStrikeEmailsSent++;
        }
      }
      if (res.sms && res.sms.sent) {
        strikeSmsSent++;
        if (strikeCount >= 3) {
          threeStrikeSmsSent++;
        }
      }
    }

    return {
      strikeEmailsSent,
      strikeSmsSent,
      threeStrikeEmailsSent,
      threeStrikeSmsSent
    };
  };
}

/** Build a strike email for transactional storage in the cron outbox. */
async function buildStrikeNotice({ user, auditMonth, collectionMonth, strikeCount, revokedWaiver, forfeitedCommissionCents, reason }) {
  const { escapeHtml, EMAIL_COURTESY_HTML } = require('./createNotificationHelper');
  const firstName = String((user && user.name) || '').trim().split(/\s+/)[0] || 'there';
  const missed = reason === 'MISSED_HIATUS_1ST_BACKLOG_CUTOFF'
    ? `You did not complete the deferred reconciliation for the ${auditMonth} audit window before the hiatus deadline.`
    : `Your audit for ${auditMonth} was not completed within the 1st–7th UTC window.`;
  let consequence;
  if (revokedWaiver) {
    consequence = 'Because your account has reached 3 audit strikes, your subscription waiver is now permanently revoked.';
  } else if (strikeCount >= 3) {
    consequence = 'Your account has reached 3 or more audit strikes.';
  } else {
    consequence = `You have ${3 - strikeCount} strike(s) remaining before permanent waiver revocation occurs at Strike 3. Please complete future audits between the 1st and 7th of each month in UTC.`;
  }
  const forfeited = Number(forfeitedCommissionCents) > 0
    ? ` Commissions forfeited for ${collectionMonth}: $${(Number(forfeitedCommissionCents) / 100).toFixed(2)}.`
    : '';
  const subject = revokedWaiver
    ? 'Audit Strike 3 of 3 — Subscription Waiver Permanently Revoked'
    : `Audit Strike ${strikeCount} of 3 — ${auditMonth} Window Missed`;
  const text = [
    `Hi ${firstName},`,
    '',
    `${missed} This resulted in Strike ${strikeCount} of 3.${forfeited}`,
    '',
    consequence,
    '',
    '— FACTS Money Team'
  ].join('\n');
  const html = `<div style="font-family: Arial, sans-serif; line-height: 1.5;">
    <p>Hi ${escapeHtml(firstName)},</p>
    <p>${escapeHtml(missed)} This resulted in Strike <strong>${escapeHtml(String(strikeCount))} of 3</strong>.${escapeHtml(forfeited)}</p>
    <p>${escapeHtml(consequence)}</p>
    ${EMAIL_COURTESY_HTML}
    <p>— FACTS Money Team</p>
  </div>`;
  return { subject, text, html };
}

module.exports = {
  buildStrikeNotice,
  shiftYearMonthUtc,
  getNextMonthFirstDateUtc,
  createFirstOfMonthCronHandler,
  createSeventhOfMonthCronHandler
};
