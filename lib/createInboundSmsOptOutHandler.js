'use strict';

const { normalizeE164Phone } = require('./createSaveCheckoutTermsHandler');

/** @typedef {'OPT_OUT'|'OPT_IN'|'IGNORED'} SmsOptAction */

const STOP_KEYWORDS = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT'
]);

const START_KEYWORDS = new Set(['START', 'UNSTOP', 'YES']);

/**
 * @param {unknown} [rawText]
 * @returns {SmsOptAction}
 */
function parseSmsOptKeyword(rawText) {
  if (typeof rawText !== 'string') {
    return 'IGNORED';
  }
  const normalized = rawText.trim().toUpperCase();
  if (!normalized) {
    return 'IGNORED';
  }
  const firstToken = normalized.split(/\s+/)[0];
  if (STOP_KEYWORDS.has(normalized) || STOP_KEYWORDS.has(firstToken)) {
    return 'OPT_OUT';
  }
  if (START_KEYWORDS.has(normalized) || START_KEYWORDS.has(firstToken)) {
    return 'OPT_IN';
  }
  return 'IGNORED';
}

/**
 * @param {import('express').Request} req
 * @returns {{ rawPhone?: string, rawBody?: string }}
 */
function extractPhoneAndBody(req) {
  const bodyObj = req.body || {};
  const queryObj = req.query || {};
  const rawPhoneCandidate =
    bodyObj.From ??
    bodyObj.from ??
    bodyObj.phoneE164 ??
    bodyObj.phone_e164 ??
    bodyObj.phone ??
    queryObj.From ??
    queryObj.from;
  const rawBodyCandidate =
    bodyObj.Body ??
    bodyObj.body ??
    bodyObj.text ??
    bodyObj.message ??
    bodyObj.keyword ??
    queryObj.Body ??
    queryObj.body;

  return {
    rawPhone: typeof rawPhoneCandidate === 'string' ? rawPhoneCandidate : undefined,
    rawBody: typeof rawBodyCandidate === 'string' ? rawBodyCandidate : undefined
  };
}

/**
 * Twilio/provider inbound SMS webhook for STOP/START courtesy opt status.
 * @param {import('pg').Pool} pool
 */
function createInboundSmsOptOutHandler(pool) {
  return async function postInboundSmsOptOut(req, res) {
    const { rawPhone, rawBody } = extractPhoneAndBody(req);
    const phoneE164 = normalizeE164Phone(rawPhone);
    const action = parseSmsOptKeyword(rawBody);

    if (!phoneE164 || action === 'IGNORED') {
      res.status(200).json({
        ok: true,
        action: 'IGNORED',
        phoneE164,
        updatedUserCount: 0
      });
      return;
    }

    const nowUtc = new Date().toISOString();
    const nextOptIn = action === 'OPT_IN';
    const nextOptedInAtUtc = nextOptIn ? nowUtc : null;

    try {
      const updateRes = await pool.query(
        `
        UPDATE users
        SET
          sms_courtesy_opt_in = $2::boolean,
          sms_courtesy_opted_in_at_utc = $3::timestamptz,
          updated_at = NOW()
        WHERE phone_e164 = $1::text
        `,
        [phoneE164, nextOptIn, nextOptedInAtUtc]
      );

      res.status(200).json({
        ok: true,
        action,
        phoneE164,
        updatedUserCount: updateRes.rowCount ?? 0
      });
    } catch (error) {
      console.error(
        'Error processing inbound SMS opt-out/opt-in webhook:',
        error
      );
      res.status(500).json({
        error: 'Failed to process inbound SMS opt status.'
      });
    }
  };
}

module.exports = {
  STOP_KEYWORDS,
  START_KEYWORDS,
  parseSmsOptKeyword,
  extractPhoneAndBody,
  createInboundSmsOptOutHandler
};
