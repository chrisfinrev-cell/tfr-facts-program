'use strict';

/**
 * Backward-compatible Resend-only wrapper around createNotificationHelper.
 * Prefer createNotificationHelper for email + SMS DispatchResult.
 */

const {
  EMAIL_COURTESY_TEXT,
  EMAIL_COURTESY_HTML,
  escapeHtml,
  createNotificationHelper,
  createDefaultNotificationHelper
} = require('./createNotificationHelper');

/** @deprecated Use EMAIL_COURTESY_TEXT */
const COURTESY_TEXT_NOTE = EMAIL_COURTESY_TEXT;
/** @deprecated Use EMAIL_COURTESY_HTML */
const COURTESY_HTML_NOTE = EMAIL_COURTESY_HTML;

/**
 * @param {{
 *   apiKey?: string,
 *   fromAddress: string,
 *   replyToAddress?: string,
 *   portalBaseUrl?: string,
 *   sendSms?: Function
 * }} config
 */
function createResendNoticeHelper(config) {
  const multi = createNotificationHelper({
    resendApiKey: config.apiKey,
    fromEmail: config.fromAddress,
    replyToEmail: config.replyToAddress,
    portalBaseUrl: config.portalBaseUrl,
    sendSms: config.sendSms
  });

  return {
    async sendFirstOfMonthAuditNotice(params) {
      const result = await multi.sendFirstOfMonthAuditNotice({
        email: params.to || params.email,
        phone: params.phone,
        userId: params.userId,
        firstName: params.firstName,
        auditMonth: params.auditMonth,
        strikeCount: params.strikeCount,
        collectionMonth: params.collectionMonth,
        payoutDeliveryDateUtc: params.payoutDeliveryDateUtc,
        hiatusGraceDeadlineUtc: params.hiatusGraceDeadlineUtc
      });
      return (
        result.email || {
          sent: false,
          error: params.to || params.email ? undefined : 'Missing email'
        }
      );
    },

    async sendHiatusBacklogReminder(params) {
      const result = await multi.sendHiatusBacklogReminder({
        email: params.to || params.email,
        phone: params.phone,
        userId: params.userId,
        firstName: params.firstName,
        targetAuditMonth: params.targetAuditMonth,
        auditMonth: params.auditMonth || params.targetAuditMonth,
        collectionMonth: params.collectionMonth,
        reconciliationDeadlineUtc: params.reconciliationDeadlineUtc,
        deferredCommissionDollars: params.deferredCommissionDollars
      });
      return (
        result.email || {
          sent: false,
          error: params.to || params.email ? undefined : 'Missing email'
        }
      );
    },

    async sendThreeStrikeWaiverRevokedAlert(params) {
      const result = await multi.sendThreeStrikeWaiverRevokedAlert({
        email: params.to || params.email,
        phone: params.phone,
        userId: params.userId,
        firstName: params.firstName,
        auditMonth: params.auditMonth,
        collectionMonth: params.collectionMonth,
        strikeCount: params.strikeCount,
        forfeitedCommissionDollars: params.forfeitedCommissionDollars
      });
      return (
        result.email || {
          sent: false,
          error: params.to || params.email ? undefined : 'Missing email'
        }
      );
    }
  };
}

function createDefaultResendNoticeHelper() {
  return createResendNoticeHelper({
    fromAddress:
      process.env.RESEND_FROM ||
      process.env.EMAIL_FROM ||
      'FACTS Money <notices@factsmoney.com>',
    replyToAddress: process.env.RESEND_REPLY_TO || undefined,
    portalBaseUrl:
      process.env.APP_BASE_URL ||
      process.env.APP_URL ||
      'https://factsmoney.com',
    apiKey: process.env.RESEND_API_KEY
  });
}

module.exports = {
  COURTESY_TEXT_NOTE,
  COURTESY_HTML_NOTE,
  EMAIL_COURTESY_TEXT,
  EMAIL_COURTESY_HTML,
  escapeHtml,
  createResendNoticeHelper,
  createDefaultResendNoticeHelper,
  createNotificationHelper,
  createDefaultNotificationHelper // multi-channel (email + optional SMS)
};
