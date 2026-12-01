'use strict';

/**
 * Persists checkout terms acceptance + optional SMS courtesy opt-in on users.
 */

const E164_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * @param {string} [raw]
 * @returns {string|null}
 */
function normalizeE164Phone(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const stripped = raw.trim().replace(/[\s().-]/g, '');
  return stripped.length > 0 ? stripped : null;
}

/**
 * @param {import('pg').Pool} pool
 */
function createSaveCheckoutTermsHandler(pool) {
  return async function postSaveCheckoutTerms(req, res) {
    const sessionUserId = req.userId != null ? req.userId : null;
    const authUserId =
      req.user && req.user.id != null ? req.user.id : null;
    const bodyUserId =
      req.body && req.body.userId != null ? req.body.userId : null;
    const rawUserId = sessionUserId ?? authUserId ?? bodyUserId;

    const userId =
      typeof rawUserId === 'number'
        ? rawUserId
        : typeof rawUserId === 'string' && /^\d+$/.test(rawUserId.trim())
          ? Number(rawUserId.trim())
          : NaN;

    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(401).json({ error: 'Authenticated user is required.' });
      return;
    }

    const body = req.body || {};
    if (body.termsAccepted !== true && body.acceptedTerms !== true) {
      res.status(400).json({
        error:
          'You must acknowledge and accept the required terms, No Refunds policy, and courtesy-only notice disclosures before continuing.'
      });
      return;
    }

    const smsCourtesyOptIn = body.smsCourtesyOptIn === true;
    const normalizedPhone = normalizeE164Phone(body.phoneE164);

    if (smsCourtesyOptIn) {
      if (!normalizedPhone || !E164_REGEX.test(normalizedPhone)) {
        res.status(400).json({
          error:
            'A valid mobile number in E.164 format (e.g., +17605550199) is required when opting into courtesy SMS reminders.'
        });
        return;
      }
    } else if (normalizedPhone && !E164_REGEX.test(normalizedPhone)) {
      res.status(400).json({
        error:
          'Phone number must be in valid E.164 format (e.g., +17605550199).'
      });
      return;
    }

    const nowUtc = new Date().toISOString();
    const smsOptInTimestampUtc = smsCourtesyOptIn ? nowUtc : null;

    try {
      const updateRes = await pool.query(
        `
        UPDATE users
        SET
          terms_accepted_at_utc = COALESCE(terms_accepted_at_utc, $2::timestamptz),
          sms_courtesy_opt_in = $3::boolean,
          phone_e164 = COALESCE($4::text, phone_e164),
          sms_courtesy_opted_in_at_utc = $5::timestamptz,
          updated_at = NOW()
        WHERE id = $1::int
        RETURNING
          id,
          phone_e164,
          sms_courtesy_opt_in,
          terms_accepted_at_utc::text AS terms_accepted_at_utc,
          sms_courtesy_opted_in_at_utc::text AS sms_courtesy_opted_in_at_utc
        `,
        [
          userId,
          nowUtc,
          smsCourtesyOptIn,
          normalizedPhone,
          smsOptInTimestampUtc
        ]
      );

      if (!updateRes.rowCount) {
        res.status(404).json({ error: 'User account not found.' });
        return;
      }

      const row = updateRes.rows[0];
      res.status(200).json({
        ok: true,
        userId: row.id,
        termsAccepted: true,
        termsAcceptedAtUtc: new Date(row.terms_accepted_at_utc).toISOString(),
        smsCourtesyOptIn: row.sms_courtesy_opt_in,
        phoneE164: row.phone_e164,
        smsCourtesyOptedInAtUtc: row.sms_courtesy_opted_in_at_utc
          ? new Date(row.sms_courtesy_opted_in_at_utc).toISOString()
          : null
      });
    } catch (error) {
      console.error('Error persisting checkout terms and SMS consent:', error);
      res.status(500).json({
        error: 'Failed to save checkout terms and SMS preferences.'
      });
    }
  };
}

module.exports = {
  E164_REGEX,
  normalizeE164Phone,
  createSaveCheckoutTermsHandler
};
