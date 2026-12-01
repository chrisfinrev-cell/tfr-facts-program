'use strict';

/**
 * Multi-channel governance notices (Resend email + optional SMS).
 * Courtesy-only — delivery is not guaranteed; deadlines still apply.
 */

const EMAIL_COURTESY_TEXT =
  'Courtesy Notice Disclaimer: This reminder is provided as a courtesy only and is not a company obligation or delivery guarantee. It does not excuse missed deadlines, late audits, or 3-strike waiver revocations. All charges are final with no refunds.';

const EMAIL_COURTESY_HTML = `
  <p style="font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 10px; margin-top: 16px;">
    <strong>Courtesy Notice Disclaimer:</strong> This reminder is provided as a courtesy only and is not a company obligation or delivery guarantee. It does not excuse missed deadlines, late audits, or 3-strike waiver revocations. All charges are final with no refunds.
  </p>
`;

const SMS_COURTESY_FOOTER =
  'Courtesy notice only—not a company obligation or delivery guarantee; deadlines, late audits & 3-strike revocations still apply. All charges final.';

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** @param {string} yyyyMm @returns {string} */
function priorYearMonth(yyyyMm) {
  const [y, m] = String(yyyyMm).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** @param {string} yyyyMm @returns {string} */
function nextYearMonth(yyyyMm) {
  const [y, m] = String(yyyyMm).split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const STRIKE_COURTESY_TEXT =
  'Courtesy Notice Disclaimer: This notice is provided as a courtesy only and is not a company obligation or delivery guarantee. It does not excuse missed deadlines, late audits, or 3-strike waiver revocations. All charges are final with no refunds.';

const STRIKE_COURTESY_HTML = `
  <p style="font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 10px; margin-top: 16px;">
    <strong>Courtesy Notice Disclaimer:</strong> This notice is provided as a courtesy only and is not a company obligation or delivery guarantee. It does not excuse missed deadlines, late audits, or 3-strike waiver revocations. All charges are final with no refunds.
  </p>
`;

/**
 * @typedef {Object} NotificationConfig
 * @property {string} [resendApiKey]
 * @property {string} fromEmail
 * @property {string} [replyToEmail]
 * @property {string} [portalBaseUrl]
 * @property {(params: { toPhone: string, body: string, idempotencyKey: string }) => Promise<{ sent: boolean, messageId?: string, error?: string }>} [sendSms]
 */

/**
 * @typedef {Object} DispatchResult
 * @property {{ sent: boolean, emailId?: string, error?: string }} [email]
 * @property {{ sent: boolean, messageId?: string, error?: string }} [sms]
 */

/**
 * @param {NotificationConfig} config
 */
function createNotificationHelper(config) {
  const apiKey = config.resendApiKey ?? process.env.RESEND_API_KEY;
  const portalUrl = (
    config.portalBaseUrl ??
    process.env.APP_BASE_URL ??
    process.env.APP_URL ??
    'https://factsmoney.com'
  ).replace(/\/+$/, '');

  /**
   * @param {{
   *   to: string,
   *   subject: string,
   *   html: string,
   *   text: string,
   *   idempotencyKey: string
   * }} params
   */
  async function sendEmail(params) {
    if (!apiKey) {
      return { sent: false, error: 'Missing RESEND_API_KEY' };
    }

    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': params.idempotencyKey
      },
      body: JSON.stringify({
        from: config.fromEmail,
        to: [params.to],
        ...(config.replyToEmail ? { reply_to: config.replyToEmail } : {}),
        subject: params.subject,
        html: params.html,
        text: params.text
      })
    });

    const data = /** @type {{ id?: string, message?: string, error?: string }} */ (
      await response.json().catch(() => ({}))
    );

    if (!response.ok) {
      return {
        sent: false,
        error: data.message ?? data.error ?? `Resend HTTP ${response.status}`
      };
    }

    return { sent: true, emailId: data.id };
  }

  return {
    /**
     * 1. 1st-of-Month Audit Window Notice (Email + SMS)
     * @param {{
     *   email?: string,
     *   phone?: string,
     *   userId: string|number,
     *   firstName?: string,
     *   auditMonth: string,
     *   strikeCount?: number,
     *   collectionMonth?: string,
     *   payoutDeliveryDateUtc?: string,
     *   hiatusGraceDeadlineUtc?: string
     * }} params
     * @returns {Promise<DispatchResult>}
     */
    async sendFirstOfMonthAuditNotice(params) {
      const firstName =
        (typeof params.firstName === 'string' && params.firstName.trim()) ||
        'there';
      const strikeCount = Number.isFinite(Number(params.strikeCount))
        ? Number(params.strikeCount)
        : 0;
      const reconcileLink = `${portalUrl}/reconcile?month=${encodeURIComponent(
        params.auditMonth
      )}`;
      const idempotencyBase = `audit-notice-${params.userId}-${params.auditMonth}`;
      /** @type {DispatchResult} */
      const result = {};

      if (params.email) {
        const subject = `FACTS Money Audit Window Open: ${params.auditMonth} (1st–7th UTC)`;
        const text = [
          `Hi ${firstName},`,
          '',
          `Your FACTS Money audit window for ${params.auditMonth} is open from the 1st through the 7th of the month in UTC (locking at 23:59 UTC on the 7th).`,
          '',
          'Please review your cash-flow allocation buckets and confirm your audit details before the window closes so your account stays in good standing and eligible commissions can clear. (Remember: the $10/month Auto Mode utility fee is billed separately from subscriptions and is excluded from affiliate commissions.)',
          '',
          `Current Audit Strikes: ${strikeCount} of 3`,
          '',
          EMAIL_COURTESY_TEXT,
          '',
          '— FACTS Money Team',
          '',
          `Confirm audit: ${reconcileLink}`
        ].join('\n');

        const html = `
          <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #0f172a; max-width: 600px;">
            <p>Hi ${escapeHtml(firstName)},</p>
            <p>Your FACTS Money audit window for <strong>${escapeHtml(
              params.auditMonth
            )}</strong> is open from the 1st through the 7th of the month in UTC (locking at 23:59 UTC on the 7th).</p>
            <p>Please review your cash-flow allocation buckets and confirm your audit details before the window closes so your account stays in good standing and eligible commissions can clear. (Remember: the $10/month Auto Mode utility fee is billed separately from subscriptions and is excluded from affiliate commissions.)</p>
            <p><strong>Current Audit Strikes: ${escapeHtml(
              String(strikeCount)
            )} of 3</strong></p>
            <p>
              <a href="${escapeHtml(
                reconcileLink
              )}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">
                Confirm Audit Details
              </a>
            </p>
            ${EMAIL_COURTESY_HTML}
            <p style="font-size: 13px; color: #475569;">— FACTS Money Team</p>
          </div>
        `;

        result.email = await sendEmail({
          to: params.email,
          subject,
          html,
          text,
          idempotencyKey: `${idempotencyBase}-email`
        });
      }

      if (params.phone && config.sendSms) {
        const smsBody = `FACTS Money (${params.auditMonth}): Audit window is open 1st–7th UTC (locks 7th 23:59 UTC). Strikes: ${strikeCount}/3. Courtesy reminder only—no delivery guarantee; does not excuse missed deadlines or 3-strike waiver revocation. Reply STOP to opt out.`;
        result.sms = await config.sendSms({
          toPhone: params.phone,
          body: smsBody,
          idempotencyKey: `${idempotencyBase}-sms`
        });
      }

      return result;
    },

    /**
     * 2. Hiatus Backlog Reminder (Email + SMS)
     * @param {{
     *   email?: string,
     *   phone?: string,
     *   userId: string|number,
     *   firstName?: string,
     *   targetAuditMonth: string,
     *   auditMonth?: string,
     *   collectionMonth?: string,
     *   reconciliationDeadlineUtc?: string,
     *   deferredCommissionDollars?: number
     * }} params
     * @returns {Promise<DispatchResult>}
     */
    async sendHiatusBacklogReminder(params) {
      const firstName =
        (typeof params.firstName === 'string' && params.firstName.trim()) ||
        'there';
      const auditMonth = params.auditMonth || params.targetAuditMonth;
      const collectionMonth =
        (typeof params.collectionMonth === 'string' &&
          /^\d{4}-\d{2}$/.test(params.collectionMonth) &&
          params.collectionMonth) ||
        priorYearMonth(auditMonth);
      const reconcileLink = `${portalUrl}/reconcile?month=${encodeURIComponent(
        auditMonth
      )}&hiatus=true`;
      const formattedAmount = `$${Number(
        params.deferredCommissionDollars || 0
      ).toFixed(2)}`;
      const idempotencyBase = `hiatus-reminder-${params.userId}-${auditMonth}`;
      /** @type {DispatchResult} */
      const result = {};

      if (params.email) {
        const subject = `Hiatus On Record: ${auditMonth} Audit Cycle`;
        const text = [
          `Hi ${firstName},`,
          '',
          `Your hiatus request for the ${auditMonth} audit cycle is on record. Any deferred items tied to this cycle reconcile against collection month ${collectionMonth} (audit month minus one month).`,
          '',
          'Please verify your ledger entries and allocation rules before the 7th-of-month (23:59 UTC) audit lock.',
          '',
          EMAIL_COURTESY_TEXT,
          '',
          '— FACTS Money Team',
          '',
          `Verify ledger: ${reconcileLink}`
        ].join('\n');

        const html = `
          <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #0f172a; max-width: 600px;">
            <p>Hi ${escapeHtml(firstName)},</p>
            <p>Your hiatus request for the <strong>${escapeHtml(
              auditMonth
            )}</strong> audit cycle is on record. Any deferred items tied to this cycle reconcile against collection month <strong>${escapeHtml(
              collectionMonth
            )}</strong> (audit month minus one month).</p>
            <p>Please verify your ledger entries and allocation rules before the 7th-of-month (23:59 UTC) audit lock.</p>
            <p>
              <a href="${escapeHtml(
                reconcileLink
              )}" style="display:inline-block;padding:10px 16px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">
                Verify Ledger Entries
              </a>
            </p>
            ${EMAIL_COURTESY_HTML}
            <p style="font-size: 13px; color: #475569;">— FACTS Money Team</p>
          </div>
        `;

        result.email = await sendEmail({
          to: params.email,
          subject,
          html,
          text,
          idempotencyKey: `${idempotencyBase}-email`
        });
      }

      if (params.phone && config.sendSms) {
        const smsBody = `FACTS Money: ${auditMonth} hiatus logged; reconciles collection month ${collectionMonth} (audit - 1). Courtesy reminder only—not a guarantee and does not excuse missed deadlines or 3-strike revocation. Reply STOP to opt out.`;
        result.sms = await config.sendSms({
          toPhone: params.phone,
          body: smsBody,
          idempotencyKey: `${idempotencyBase}-sms`
        });
      }

      return result;
    },

    /**
     * 3. Audit-miss strike notice (Email + SMS).
     * Strike 3 includes permanent waiver revocation copy.
     * @param {{
     *   email?: string,
     *   phone?: string,
     *   userId: string|number,
     *   firstName?: string,
     *   auditMonth?: string,
     *   collectionMonth: string,
     *   strikeCount: number,
     *   forfeitedCommissionDollars?: number
     * }} params
     * @returns {Promise<DispatchResult>}
     */
    async sendThreeStrikeWaiverRevokedAlert(params) {
      const firstName =
        (typeof params.firstName === 'string' && params.firstName.trim()) ||
        'there';
      const strikeCount = Number(params.strikeCount) || 0;
      const isStrikeThree = strikeCount >= 3;
      const strikesRemaining = Math.max(0, 3 - strikeCount);
      const auditMonth =
        (typeof params.auditMonth === 'string' &&
          /^\d{4}-\d{2}$/.test(params.auditMonth) &&
          params.auditMonth) ||
        nextYearMonth(params.collectionMonth);
      const billingLink = `${portalUrl}/account/billing`;
      const idempotencyBase = `strike-revocation-${params.userId}-${params.collectionMonth}-${strikeCount}`;
      /** @type {DispatchResult} */
      const result = {};

      const strikeBranchText = isStrikeThree
        ? 'PERMANENT WAIVER REVOCATION (STRIKE 3 REACHED): Because your account has reached 3 audit strikes, your subscription waiver is now permanently revoked. Future subscription access requires active paid terms with no refunds, and the $10/month Auto Mode utility fee continues to apply separately whenever Auto Mode is used.'
        : `You have ${strikesRemaining} strike(s) remaining before permanent waiver revocation occurs at Strike 3. Please complete future audits between the 1st and 7th of each month in UTC.`;

      const strikeBranchHtml = isStrikeThree
        ? `<p><strong>PERMANENT WAIVER REVOCATION (STRIKE 3 REACHED):</strong> Because your account has reached 3 audit strikes, your subscription waiver is now permanently revoked. Future subscription access requires active paid terms with no refunds, and the $10/month Auto Mode utility fee continues to apply separately whenever Auto Mode is used.</p>`
        : `<p>You have <strong>${escapeHtml(
            String(strikesRemaining)
          )} strike(s) remaining</strong> before permanent waiver revocation occurs at Strike 3. Please complete future audits between the 1st and 7th of each month in UTC.</p>`;

      if (params.email) {
        const subject = isStrikeThree
          ? `Audit Strike 3 of 3 — Subscription Waiver Permanently Revoked`
          : `Audit Strike ${strikeCount} of 3 — ${auditMonth} Window Missed`;
        const text = [
          `Hi ${firstName},`,
          '',
          `Your audit for ${auditMonth} was not completed within the 1st–7th UTC window, resulting in Strike ${strikeCount} of 3. Any CLEARING commissions associated with this non-compliant audit cycle have been forfeited.`,
          '',
          strikeBranchText,
          '',
          STRIKE_COURTESY_TEXT,
          '',
          '— FACTS Money Team',
          '',
          `Billing: ${billingLink}`
        ].join('\n');

        const html = `
          <div style="font-family: Arial, sans-serif; line-height: 1.5; color: #0f172a; max-width: 600px;">
            <p>Hi ${escapeHtml(firstName)},</p>
            <p>Your audit for <strong>${escapeHtml(
              auditMonth
            )}</strong> was not completed within the 1st–7th UTC window, resulting in Strike <strong>${escapeHtml(
              String(strikeCount)
            )} of 3</strong>. Any CLEARING commissions associated with this non-compliant audit cycle have been forfeited.</p>
            ${strikeBranchHtml}
            <p>
              <a href="${escapeHtml(
                billingLink
              )}" style="display:inline-block;padding:10px 16px;background:${
          isStrikeThree ? '#991b1b' : '#0f172a'
        };color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold;">
                View Billing &amp; Account Status
              </a>
            </p>
            ${STRIKE_COURTESY_HTML}
            <p style="font-size: 13px; color: #475569;">— FACTS Money Team</p>
          </div>
        `;

        result.email = await sendEmail({
          to: params.email,
          subject,
          html,
          text,
          idempotencyKey: `${idempotencyBase}-email`
        });
      }

      if (params.phone && config.sendSms) {
        const smsBody = `FACTS Money: Strike ${strikeCount}/3 for ${auditMonth}; CLEARING commissions forfeited.${
          isStrikeThree
            ? ' Subscription waiver is PERMANENTLY REVOKED at Strike 3.'
            : ''
        } Courtesy notice only—no guarantee; does not excuse missed deadlines or revocations. Reply STOP to opt out.`;
        result.sms = await config.sendSms({
          toPhone: params.phone,
          body: smsBody,
          idempotencyKey: `${idempotencyBase}-sms`
        });
      }

      return result;
    }
  };
}

/**
 * Default factory using env + optional SMS sender.
 * @param {{ sendSms?: NotificationConfig['sendSms'] }} [opts]
 */
function createDefaultNotificationHelper(opts = {}) {
  return createNotificationHelper({
    fromEmail:
      process.env.RESEND_FROM ||
      process.env.EMAIL_FROM ||
      'FACTS Money <notices@factsmoney.com>',
    replyToEmail: process.env.RESEND_REPLY_TO || undefined,
    portalBaseUrl:
      process.env.APP_BASE_URL ||
      process.env.APP_URL ||
      'https://factsmoney.com',
    sendSms: opts.sendSms
  });
}

/** @param {DispatchResult} result */
function wasAnyChannelSent(result) {
  return !!(result && ((result.email && result.email.sent) || (result.sms && result.sms.sent)));
}

module.exports = {
  EMAIL_COURTESY_TEXT,
  EMAIL_COURTESY_HTML,
  SMS_COURTESY_FOOTER,
  escapeHtml,
  createNotificationHelper,
  createDefaultNotificationHelper,
  wasAnyChannelSent
};
