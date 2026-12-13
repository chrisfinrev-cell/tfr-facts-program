/**
 * Billing module — Auto Mode utility preference & alternative pay.
 * Mounted at /api/billing via mountRoot.
 *
 * The $10 Auto Mode utility fee is NEVER included in the 31% affiliate pool.
 */

'use strict';

const express = require('express');
const { pool } = require('../../db/pool');
const { asyncRoute } = require('../../module-error-boundary');
const { requireAuth } = require('../../routes/auth');
const { createAutoModePreferenceHandler } = require('../../lib/createAutoModePreferenceHandler');
const {
  createAlternativeUtilityPaymentHandler,
  AUTO_MODE_UTILITY_CENTS
} = require('../../lib/createAlternativeUtilityPaymentHandler');
const { createBillingPreferenceRepo } = require('./billingPreferenceRepo');
const { createStripeAltPaymentGateway } = require('./altPaymentGateway');
const { createAltPaymentRepo } = require('./altPaymentRepo');
const { createCancelSubscriptionHandler } = require('../../lib/createCancelSubscriptionHandler');
const { createSubscriptionCancellationRepo } = require('./subscriptionCancellationRepo');
const {
  createStripeSubscriptionCancellationGateway
} = require('./subscriptionCancellationGateway');
const { createRequestHiatusModeHandler } = require('../../lib/createRequestHiatusModeHandler');
const { createHiatusModeRepo } = require('./hiatusModeRepo');
const {
  createReconcileHiatusBacklogHandler
} = require('../../lib/reconcileHiatusBacklog');
const {
  createSaveCheckoutTermsHandler,
  normalizeE164Phone,
  E164_REGEX
} = require('../../lib/createSaveCheckoutTermsHandler');
const {
  createInboundSmsOptOutHandler
} = require('../../lib/createInboundSmsOptOutHandler');

const APP_BASE_URL = (
  process.env.APP_BASE_URL ||
  process.env.PUBLIC_APP_URL ||
  'https://app.factsmoney.com'
).replace(/\/$/, '');

const billingPreferenceRepo = createBillingPreferenceRepo(pool);
const altPaymentGateway = createStripeAltPaymentGateway();
const altPaymentRepo = createAltPaymentRepo(pool);

const postAutoModePreference = createAutoModePreferenceHandler(billingPreferenceRepo);
const postAlternativeUtilityPayment = createAlternativeUtilityPaymentHandler(
  altPaymentGateway,
  altPaymentRepo,
  {
    successUrl:
      process.env.AUTO_MODE_ALT_PAY_SUCCESS_URL ||
      `${APP_BASE_URL}/settings?auto_mode=success`,
    cancelUrl:
      process.env.AUTO_MODE_ALT_PAY_CANCEL_URL ||
      `${APP_BASE_URL}/settings?auto_mode=cancel`
  }
);

const postCancelSubscription = createCancelSubscriptionHandler(
  createStripeSubscriptionCancellationGateway(),
  createSubscriptionCancellationRepo(pool)
);

const postRequestHiatusMode = createRequestHiatusModeHandler(
  createHiatusModeRepo(pool)
);
const postReconcileHiatusBacklog = createReconcileHiatusBacklogHandler(pool);
const postSaveCheckoutTerms = createSaveCheckoutTermsHandler(pool);
const postInboundSmsOptOut = createInboundSmsOptOutHandler(pool);

const router = express.Router();

router.get('/health', asyncRoute(async function (_req, res) {
  res.json({
    status: 'ok',
    module: 'mod_billing',
    auto_mode_utility_cents: AUTO_MODE_UTILITY_CENTS,
    note: 'Auto Mode utility is excluded from affiliate commissions'
  });
}));

/**
 * GET /api/billing/auto-mode-status
 */
router.get(
  '/auto-mode-status',
  requireAuth,
  asyncRoute(async function (req, res) {
    const userId = req.userId;
    const result = await pool.query(
      `SELECT auto_mode_active, auto_mode_payment_choice, auto_mode_include_on_statement,
              auto_mode_statement_id, auto_mode_updated_at
       FROM users WHERE id = $1`,
      [userId]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'User not found' });

    const row = result.rows[0];
    let lastCapturedAmountDollars = 0;
    try {
      const audit = await pool.query(
        `SELECT auto_mode_utility_dollars
         FROM statement_commission_audits
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 1`,
        [String(userId)]
      );
      if (audit.rows[0]) {
        lastCapturedAmountDollars = Number(audit.rows[0].auto_mode_utility_dollars) || 0;
      }
    } catch (_) {
      /* migration may not have run yet */
    }

    const method =
      row.auto_mode_payment_choice === 'alternative_payment'
        ? 'alternative_payment'
        : 'system_auto';

    return res.json({
      isAutoModeActive: !!row.auto_mode_active,
      method,
      paymentChoice: method,
      includeUtilityOnStatement:
        row.auto_mode_include_on_statement != null
          ? !!row.auto_mode_include_on_statement
          : method === 'system_auto',
      lastCapturedAmountDollars,
      statementId: row.auto_mode_statement_id || null,
      updatedAt: row.auto_mode_updated_at || null
    });
  })
);

/**
 * POST /api/billing/auto-mode-preference
 * Body: { method: 'system_auto' | 'alternative_payment' }
 */
router.post('/auto-mode-preference', requireAuth, postAutoModePreference);

/**
 * POST /api/billing/auto-mode-alt-pay
 * Body may include amountCents/kind from client — ignored; server fixes $10 non-commissionable.
 */
router.post('/auto-mode-alt-pay', requireAuth, postAlternativeUtilityPayment);

/**
 * POST /api/billing/checkout-consent
 * Alias: POST /api/billing/save-checkout-terms
 * Body: { termsAccepted: true, smsCourtesyOptIn?: boolean, phoneE164?: string }
 * Persists terms acceptance + optional SMS courtesy opt-in on users.
 */
router.post('/checkout-consent', requireAuth, postSaveCheckoutTerms);
router.post('/save-checkout-terms', requireAuth, postSaveCheckoutTerms);

/**
 * Inbound SMS webhook aliases under /api/billing (Twilio-style From/Body).
 * Canonical provider URL is registered in mountRoot as /api/webhooks/sms/opt-status.
 */
router.post('/sms-opt', postInboundSmsOptOut);
router.post('/inbound-sms', postInboundSmsOptOut);

/**
 * POST /api/billing/checkout-terms-accept
 * Records affirmative checkout disclosure acceptance before redirecting to payment.
 */
router.post(
  '/checkout-terms-accept',
  requireAuth,
  asyncRoute(async function (req, res) {
    const userId = req.userId;
    const body = req.body || {};
    if (body.acceptedTerms !== true) {
      return res.status(400).json({ error: 'acceptedTerms must be true' });
    }
    const termsVersion = String(body.termsVersion || '2026-11-v1').slice(0, 64);
    const acceptedAtUtc = body.acceptedAtUtc
      ? new Date(body.acceptedAtUtc)
      : new Date();
    if (Number.isNaN(acceptedAtUtc.getTime())) {
      return res.status(400).json({ error: 'acceptedAtUtc must be a valid ISO timestamp' });
    }

    const planKey = String(body.planKey || '').slice(0, 64) || null;
    const includeAutoModeUtility = !!body.includeAutoModeUtility;
    const smsCourtesyOptIn = body.smsCourtesyOptIn === true;
    const normalizedPhone = normalizeE164Phone(body.phoneE164);
    const phoneE164 =
      smsCourtesyOptIn && normalizedPhone && E164_REGEX.test(normalizedPhone)
        ? normalizedPhone
        : null;

    if (smsCourtesyOptIn && !phoneE164) {
      return res.status(400).json({
        error:
          'A valid mobile number in E.164 format (e.g., +17605550199) is required when opting into courtesy SMS reminders.'
      });
    }

    const nowIso = acceptedAtUtc.toISOString();
    const smsOptInTimestampUtc = smsCourtesyOptIn ? nowIso : null;

    try {
      await pool.query(
        `INSERT INTO checkout_terms_acceptances
           (user_id, terms_version, accepted_at, plan_key, include_auto_mode_utility, payload, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())`,
        [
          String(userId),
          termsVersion,
          nowIso,
          planKey,
          includeAutoModeUtility,
          JSON.stringify({
            ...body,
            termsAccepted: true,
            smsCourtesyOptIn,
            phoneE164
          })
        ]
      );

      // Persist terms + SMS courtesy channel prefs for governance notice fan-out
      await pool.query(
        `
        UPDATE users
        SET
          terms_accepted_at_utc = COALESCE(terms_accepted_at_utc, $2::timestamptz),
          sms_courtesy_opt_in = $3::boolean,
          phone_e164 = COALESCE($4::text, phone_e164),
          sms_courtesy_opted_in_at_utc = $5::timestamptz,
          updated_at = NOW()
        WHERE id = $1
        `,
        [userId, nowIso, smsCourtesyOptIn, phoneE164, smsOptInTimestampUtc]
      );
    } catch (err) {
      // Soft-fail if migration not applied yet — still allow checkout redirect
      console.warn('[mod_billing] checkout terms persist skipped:', err.message);
    }

    // Prefer plan-specific Stripe link when configured; otherwise client falls back to pricing.html
    const linkEnvKey = planKey
      ? `STRIPE_${String(planKey).toUpperCase()}_MONTHLY_LINK`
      : null;
    const checkoutUrl =
      (linkEnvKey && process.env[linkEnvKey]) ||
      process.env.STRIPE_CHECKOUT_FALLBACK_LINK ||
      null;

    return res.json({
      ok: true,
      termsVersion,
      acceptedAtUtc: acceptedAtUtc.toISOString(),
      checkoutUrl
    });
  })
);

/**
 * POST /api/billing/cancel-subscription
 * Cancel at month-end (no refund). Access through last day of current UTC month.
 */
router.post('/cancel-subscription', requireAuth, postCancelSubscription);

/**
 * POST /api/billing/request-hiatus
 * Body: { targetAuditMonth?: "YYYY-MM" }
 * Allowed before 1st UTC of audit month OR within 24h of audit notice. Max 30 days.
 */
router.post('/request-hiatus', requireAuth, postRequestHiatusMode);

/**
 * POST /api/billing/reconcile-hiatus
 * Body: { targetAuditMonth: "YYYY-MM" }
 * Must be strictly before reconciliation_deadline_utc (1st of next month).
 * Releases PENDING_HIATUS_RECONCILIATION → APPROVED_FOR_PAYOUT.
 */
router.post('/reconcile-hiatus', requireAuth, postReconcileHiatusBacklog);

function mountRoot(app) {
  app.use('/api/billing', router);
  // Linked Personal Elite checkout is mounted from server.js AFTER express.json()
  // (see routes/billingEliteUpgrade.js) so auth/session JSON body parsing works.
  // Canonical Twilio/provider callback — no auth; matches users by phone_e164
  app.post('/api/webhooks/sms/opt-status', postInboundSmsOptOut);
}

module.exports = {
  metadata: {
    name: 'Billing',
    version: '1.2.0',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true
  },
  routes: router,
  mountRoot,
  createAutoModePreferenceHandler,
  createAlternativeUtilityPaymentHandler,
  createCancelSubscriptionHandler,
  createRequestHiatusModeHandler,
  createHiatusModeRepo,
  createBillingPreferenceRepo,
  createStripeAltPaymentGateway,
  createAltPaymentRepo,
  createSubscriptionCancellationRepo,
  createStripeSubscriptionCancellationGateway,
  healthCheck: async function () {
    return {
      module: 'mod_billing',
      status: 'ok',
      auto_mode_utility_cents: AUTO_MODE_UTILITY_CENTS,
      timestamp: new Date().toISOString()
    };
  }
};
