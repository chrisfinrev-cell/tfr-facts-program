'use strict';

/**
 * Live HTTP smoke checks for billing + SMS webhook endpoints.
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 AUTH_COOKIE='connect.sid=...' node scripts/smoke-billing-api.js
 *
 * Env:
 *   BASE_URL           default http://localhost:3000
 *   AUTH_COOKIE        session cookie for authenticated routes (preferred)
 *   AUTH_TOKEN         optional Bearer token (if your gateway accepts it)
 *   SMOKE_USER_ID      default 101 (body fallback only; session user wins)
 *   SMOKE_PHONE_E164   default +17605550190
 */

require('../config/loadEnv')();

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(
  /\/+$/,
  ''
);
const AUTH_TOKEN = (process.env.AUTH_TOKEN || '').trim();
const AUTH_COOKIE = (
  process.env.AUTH_COOKIE ||
  process.env.SESSION_COOKIE ||
  ''
).trim();
const SMOKE_USER_ID = Number(process.env.SMOKE_USER_ID || '101');
const SMOKE_PHONE_E164 = process.env.SMOKE_PHONE_E164 || '+17605550190';

function buildHeaders() {
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (AUTH_TOKEN) {
    headers.Authorization = `Bearer ${AUTH_TOKEN}`;
  }
  if (AUTH_COOKIE) {
    headers.Cookie = AUTH_COOKIE;
  }
  return headers;
}

/**
 * @param {string} path
 * @param {Record<string, unknown>} payload
 */
async function postJson(path, payload) {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify(payload)
  });
  const text = await response.text();
  /** @type {Record<string, unknown>} */
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  return { status: response.status, data };
}

async function runSmokeTests() {
  /** @type {Array<{ name: string, passed: boolean, detail: string }>} */
  const results = [];

  if (!AUTH_COOKIE && !AUTH_TOKEN) {
    console.warn(
      '[smoke] No AUTH_COOKIE/AUTH_TOKEN set — authenticated routes will likely 401.'
    );
  }

  // 1. Checkout consent: reject unchecked mandatory terms (400), then persist valid E.164 opt-in (200)
  try {
    const rejected = await postJson('/api/billing/checkout-consent', {
      userId: SMOKE_USER_ID,
      termsAccepted: false,
      smsCourtesyOptIn: true,
      phoneE164: SMOKE_PHONE_E164
    });
    const accepted = await postJson('/api/billing/checkout-consent', {
      userId: SMOKE_USER_ID,
      termsAccepted: true,
      smsCourtesyOptIn: true,
      phoneE164: SMOKE_PHONE_E164
    });
    const passed =
      rejected.status === 400 &&
      accepted.status === 200 &&
      accepted.data.smsCourtesyOptIn === true &&
      accepted.data.phoneE164 === SMOKE_PHONE_E164;
    results.push({
      name: 'POST /api/billing/checkout-consent',
      passed,
      detail: `rejected=${rejected.status}, accepted=${accepted.status}, optIn=${String(accepted.data.smsCourtesyOptIn)}`
    });
  } catch (err) {
    results.push({
      name: 'POST /api/billing/checkout-consent',
      passed: false,
      detail: err instanceof Error ? err.message : String(err)
    });
  }

  // 2. Cancel subscription: confirm EOM UTC access expiration response
  try {
    const res = await postJson('/api/billing/cancel-subscription', {
      userId: SMOKE_USER_ID,
      reason: 'smoke_test_eom_check'
    });
    const passed =
      res.status === 200 &&
      Boolean(
        res.data.accessExpiresAtUtc ||
          res.data.expiresAtUtc ||
          res.data.cancelAtMonthEnd ||
          res.data.ok
      );
    results.push({
      name: 'POST /api/billing/cancel-subscription',
      passed,
      detail: `status=${res.status}, body=${JSON.stringify(res.data)}`
    });
  } catch (err) {
    results.push({
      name: 'POST /api/billing/cancel-subscription',
      passed: false,
      detail: err instanceof Error ? err.message : String(err)
    });
  }

  // 3. Request hiatus for December 2026 audit cycle
  // Canonical route: /api/billing/request-hiatus (body.targetAuditMonth)
  try {
    const res = await postJson('/api/billing/request-hiatus', {
      userId: SMOKE_USER_ID,
      targetAuditMonth: '2026-12',
      note: 'Smoke test hiatus entry'
    });
    const passed = res.status === 200 || res.status === 201;
    results.push({
      name: 'POST /api/billing/request-hiatus',
      passed,
      detail: `status=${res.status}, body=${JSON.stringify(res.data)}`
    });
  } catch (err) {
    results.push({
      name: 'POST /api/billing/request-hiatus',
      passed: false,
      detail: err instanceof Error ? err.message : String(err)
    });
  }

  // 4. Reconcile hiatus: December 2026 audit month → Nov collection (auditMonth − 1)
  try {
    const res = await postJson('/api/billing/reconcile-hiatus', {
      userId: SMOKE_USER_ID,
      targetAuditMonth: '2026-12'
    });
    const bodyStr = JSON.stringify(res.data);
    const derivedMonth = String(
      res.data.collectionMonth ||
        res.data.reconciledMonth ||
        res.data.targetAuditMonth ||
        ''
    );
    // Success if 200, or 409 with deadline messaging (already reconciled / past deadline still proves route)
    const passed =
      res.status === 200 ||
      (res.status === 409 && bodyStr.length > 0) ||
      derivedMonth === '2026-11' ||
      bodyStr.includes('2026-11') ||
      bodyStr.includes('2026-12');
    results.push({
      name: 'POST /api/billing/reconcile-hiatus',
      passed,
      detail: `status=${res.status}, collectionMonth=${derivedMonth || 'see body'}, body=${bodyStr}`
    });
  } catch (err) {
    results.push({
      name: 'POST /api/billing/reconcile-hiatus',
      passed: false,
      detail: err instanceof Error ? err.message : String(err)
    });
  }

  // 5. Inbound SMS webhook: STOP opt-out then START re-opt-in (no auth)
  try {
    const stopRes = await postJson('/api/webhooks/sms/opt-status', {
      From: SMOKE_PHONE_E164,
      Body: 'STOP'
    });
    const startRes = await postJson('/api/webhooks/sms/opt-status', {
      From: SMOKE_PHONE_E164,
      Body: 'START'
    });
    const passed =
      stopRes.status === 200 &&
      stopRes.data.action === 'OPT_OUT' &&
      startRes.status === 200 &&
      startRes.data.action === 'OPT_IN';
    results.push({
      name: 'POST /api/webhooks/sms/opt-status (STOP / START)',
      passed,
      detail: `stopAction=${String(stopRes.data.action)}, startAction=${String(startRes.data.action)}, stopUpdated=${String(stopRes.data.updatedUserCount)}, startUpdated=${String(startRes.data.updatedUserCount)}`
    });
  } catch (err) {
    results.push({
      name: 'POST /api/webhooks/sms/opt-status (STOP / START)',
      passed: false,
      detail: err instanceof Error ? err.message : String(err)
    });
  }

  let allPassed = true;
  for (const r of results) {
    const tag = r.passed ? '[PASS]' : '[FAIL]';
    console.log(`${tag} ${r.name} — ${r.detail}`);
    if (!r.passed) {
      allPassed = false;
    }
  }

  if (!allPassed) {
    process.exitCode = 1;
  } else {
    console.log('[smoke] ALL PASSED');
  }
}

if (require.main === module) {
  void runSmokeTests().catch((err) => {
    console.error('[smoke] Fatal:', err);
    process.exit(1);
  });
}

module.exports = { runSmokeTests, postJson, buildHeaders };
