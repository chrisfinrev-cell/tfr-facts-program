/**
 * FACTS Money Code & Route Verification Runner
 * Usage:
 *   BASE_URL="http://localhost:3000" node scripts/verify-site-code.mjs
 *   BASE_URL="http://localhost:3000" SESSION_COOKIE="connect.sid=..." node scripts/verify-site-code.mjs
 *   BASE_URL="http://localhost:3000" LOGIN_EMAIL="..." LOGIN_PASSWORD="..." node scripts/verify-site-code.mjs
 */
import assert from 'node:assert/strict';
const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const LOGIN_EMAIL = String(process.env.LOGIN_EMAIL || '').trim();
const LOGIN_PASSWORD = String(process.env.LOGIN_PASSWORD || '');
let SESSION_COOKIE = process.env.SESSION_COOKIE || '';
const results = { passed: 0, warned: 0, failed: 0 };
function pass(msg) {
  results.passed += 1;
  console.log(`PASS  ${msg}`);
}
function warn(msg) {
  results.warned += 1;
  console.warn(`WARN  ${msg}`);
}
function fail(msg) {
  results.failed += 1;
  console.error(`FAIL  ${msg}`);
}
function cookieHeaderFromResponse(res) {
  const raw = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [];
  const list = raw.length
    ? raw
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  const pairs = [];
  for (const line of list) {
    const first = String(line || '').split(';')[0].trim();
    if (first.includes('=')) pairs.push(first);
  }
  return pairs.join('; ');
}
async function ensureSessionCookie() {
  if (SESSION_COOKIE) return;
  if (!LOGIN_EMAIL || !LOGIN_PASSWORD) return;
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: LOGIN_EMAIL, password: LOGIN_PASSWORD }),
  });
  const jar = cookieHeaderFromResponse(res);
  if (!res.ok || !/connect\.sid=/i.test(jar)) {
    fail(`Could not obtain session via LOGIN_EMAIL (HTTP ${res.status})`);
    return;
  }
  SESSION_COOKIE = jar;
  pass(`Logged in as ${LOGIN_EMAIL} (session cookie captured)`);
}
async function getRoute(path) {
  const res = await fetch(`${BASE_URL}${path}`, {
    redirect: 'manual',
    headers: SESSION_COOKIE ? { Cookie: SESSION_COOKIE } : {},
  });
  const text = await res.text();
  return { res, text };
}
async function runTests() {
  console.log(`Verifying FACTS Money code & routes at ${BASE_URL}...\n`);
  await ensureSessionCookie();
  // 1. Landing route & no unexpected redirect to live factsmoney.com
  try {
    const { res, text } = await getRoute('/');
    const location = res.headers.get('location') || '';
    if (location.includes('factsmoney.com')) {
      fail(`Landing "/" issued redirect to live domain: ${location}`);
    } else if (res.status >= 200 && res.status < 400) {
      pass(`Landing "/" responded with HTTP ${res.status} without live-domain redirect`);
    } else {
      fail(`Landing "/" returned unexpected HTTP ${res.status}`);
    }
    const aiHit = text.match(/\b(artificial intelligence|ai coach|ai assistant|ai bot|chatbot)\b/gi);
    if (aiHit) {
      fail(`Disallowed AI/bot text found on "/": ${[...new Set(aiHit)].join(', ')}`);
    } else {
      pass('No disallowed AI/bot phrases found on "/"');
    }
  } catch (err) {
    fail(`Landing "/" check error: ${err.message}`);
  }
  // 2. Health endpoint
  try {
    const { res, text } = await getRoute('/health');
    assert.equal(res.status, 200, `Expected /health 200, got ${res.status}`);
    const parsed = JSON.parse(text);
    assert.notEqual(parsed.ok, false, '/health reported ok: false');
    pass('/health returned HTTP 200 with healthy status');
  } catch (err) {
    fail(`/health check error: ${err.message}`);
  }
  // 3. Core API endpoints (allocations, mod_sweep dashboard, transactions)
  for (const route of ['/api/allocations', '/api/mod_sweep/bucket-dashboard', '/api/transactions']) {
    try {
      const { res } = await getRoute(route);
      if (res.status === 200) {
        pass(`${route} returned HTTP 200`);
      } else if (!SESSION_COOKIE && (res.status === 401 || res.status === 403)) {
        warn(`${route} returned HTTP ${res.status} (set SESSION_COOKIE to verify authenticated payload)`);
      } else if (res.status === 402) {
        fail(`${route} returned HTTP 402 quota/billing error`);
      } else {
        fail(`${route} returned unexpected HTTP ${res.status}`);
      }
    } catch (err) {
      fail(`${route} error: ${err.message}`);
    }
  }
  console.log(`\nDone: ${results.passed} passed, ${results.warned} warning(s), ${results.failed} failed.`);
  if (results.failed > 0) {
    process.exitCode = 1;
  }
}
runTests();
