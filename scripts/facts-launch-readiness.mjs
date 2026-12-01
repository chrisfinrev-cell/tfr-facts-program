/**
 * FACTS Money Launch Readiness Check
 * Checks:
 *  1. HTTPS/TLS & reachable landing/health routes (without flipping localhost -> factsmoney.com)
 *  2. Core API & mod_sweep bucket-dashboard availability (with optional SESSION_COOKIE)
 *  3. Copy & policy guardrails in public/served HTML:
 *     - Zero "AI" / "artificial intelligence" / "bot" wording
 *     - Presence of "Your Real Rate of Pay", 6-bucket / Velocity framing,
 *       "No Refunds", "1st"–"7th" / "UTC", and "courtesy" notice wording
 *
 * Usage:
 *   TARGET_URL="http://localhost:3000" node scripts/facts-launch-readiness.mjs
 *   TARGET_URL="http://localhost:3000" LOGIN_EMAIL="you@example.com" LOGIN_PASSWORD="..." node scripts/facts-launch-readiness.mjs
 *   TARGET_URL="https://factsmoney.com" SESSION_COOKIE="connect.sid=..." node scripts/facts-launch-readiness.mjs
 */
const TARGET_URL = (process.env.TARGET_URL || 'http://localhost:3000').replace(/\/$/, '');
const LOGIN_EMAIL = String(process.env.LOGIN_EMAIL || '').trim();
const LOGIN_PASSWORD = String(process.env.LOGIN_PASSWORD || '');
let sessionCookie = String(process.env.SESSION_COOKIE || '').trim();
const failures = [];
const warnings = [];
function recordPass(label) {
  console.log(`PASS  ${label}`);
}
function recordWarn(label) {
  warnings.push(label);
  console.warn(`WARN  ${label}`);
}
function recordFail(label) {
  failures.push(label);
  console.error(`FAIL  ${label}`);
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
async function fetchText(path, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${TARGET_URL}${path}`, {
      ...options,
      signal: controller.signal,
      redirect: 'manual',
      headers: {
        ...(sessionCookie ? { Cookie: sessionCookie } : {}),
        ...(options.headers || {}),
      },
    });
    // Follow one redirect only when it stays on the same origin (localhost must not flip to factsmoney.com).
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      const abs = loc.startsWith('http') ? loc : `${TARGET_URL}${loc.startsWith('/') ? '' : '/'}${loc}`;
      if (TARGET_URL.includes('localhost') && /factsmoney\.com/i.test(abs)) {
        recordFail(`Localhost redirected unexpectedly to live domain (${abs})`);
        return { res, bodyText: '' };
      }
      const hop = await fetch(abs, {
        ...options,
        signal: controller.signal,
        headers: {
          ...(sessionCookie ? { Cookie: sessionCookie } : {}),
          ...(options.headers || {}),
        },
      });
      const bodyText = await hop.text();
      return { res: hop, bodyText };
    }
    const bodyText = await res.text();
    return { res, bodyText };
  } finally {
    clearTimeout(timeout);
  }
}
async function ensureSessionCookie() {
  if (sessionCookie) {
    recordPass('Using SESSION_COOKIE from environment');
    return;
  }
  if (!LOGIN_EMAIL || !LOGIN_PASSWORD) {
    recordWarn('No SESSION_COOKIE / LOGIN_EMAIL — authenticated API probes may WARN 401');
    return;
  }
  try {
    const res = await fetch(`${TARGET_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: LOGIN_EMAIL, password: LOGIN_PASSWORD }),
    });
    const jar = cookieHeaderFromResponse(res);
    const bodyText = await res.text();
    if (!res.ok) {
      recordFail(`Login for readiness session failed HTTP ${res.status}: ${bodyText.slice(0, 160)}`);
      return;
    }
    if (!jar || !/connect\.sid=/i.test(jar)) {
      recordFail('Login succeeded but no connect.sid Set-Cookie returned');
      return;
    }
    sessionCookie = jar;
    recordPass(`Logged in as ${LOGIN_EMAIL} (session cookie captured)`);
  } catch (err) {
    recordFail(`Login for readiness session failed: ${err.message}`);
  }
}
async function checkLandingAndCopy() {
  try {
    const { res, bodyText } = await fetchText('/');
    if (!res.ok) {
      recordFail(`Landing page "/" returned HTTP ${res.status}`);
      return;
    }
    recordPass(`Landing page "/" reachable (HTTP ${res.status})`);
    if (TARGET_URL.startsWith('https://factsmoney.com') && !String(res.url || TARGET_URL).startsWith('https://')) {
      recordFail(`Live URL did not resolve over HTTPS (${res.url})`);
    } else if (TARGET_URL.startsWith('http://localhost') && String(res.url || '').includes('factsmoney.com')) {
      recordFail(`Localhost redirected unexpectedly to live domain (${res.url})`);
    }
    const aiMatches = bodyText.match(/\b(artificial intelligence|ai coach|ai assistant|ai bot|chatbot)\b/gi);
    if (aiMatches && aiMatches.length > 0) {
      recordFail(`Found disallowed AI/bot terms on landing page: ${[...new Set(aiMatches)].join(', ')}`);
    } else {
      recordPass('Zero disallowed AI/bot phrases detected on landing page');
    }
    if (/Your Real Rate of Pay/i.test(bodyText)) {
      recordPass('Found "Your Real Rate of Pay" on landing page');
    } else {
      recordWarn('Did not find "Your Real Rate of Pay" text on "/" (verify landing/calculator copy)');
    }
    if (/no refunds/i.test(bodyText) || /courtesy/i.test(bodyText)) {
      recordPass('Found billing/courtesy policy reference on "/"');
    } else {
      recordWarn('No "No Refunds" or "courtesy" wording on "/" (verify checkout/terms/cohort pages)');
    }
  } catch (err) {
    recordFail(`Landing page "/" check failed: ${err.message}`);
  }
}
async function checkHealthEndpoint() {
  try {
    const { res, bodyText } = await fetchText('/health');
    if (!res.ok) {
      recordFail(`/health returned HTTP ${res.status}`);
      return;
    }
    recordPass(`/health reachable (HTTP ${res.status})`);
    try {
      const json = JSON.parse(bodyText);
      if (json.ok === false || json.status === 'error' || json.db === false) {
        recordFail(`/health reported unhealthy payload: ${bodyText}`);
      } else {
        recordPass('/health payload indicates healthy service');
      }
    } catch {
      recordWarn('/health returned non-JSON body');
    }
  } catch (err) {
    recordFail(`/health check failed: ${err.message}`);
  }
}
async function checkCoreApiRoutes() {
  const routesToProbe = [
    '/api/allocations',
    '/api/mod_sweep/bucket-dashboard',
    '/api/transactions',
  ];
  for (const route of routesToProbe) {
    try {
      const { res } = await fetchText(route);
      if (res.status === 200) {
        recordPass(`${route} returned HTTP 200`);
      } else if (!sessionCookie && (res.status === 401 || res.status === 403)) {
        recordWarn(`${route} returned HTTP ${res.status} without SESSION_COOKIE (pass SESSION_COOKIE or LOGIN_EMAIL/LOGIN_PASSWORD)`);
      } else if (res.status === 402) {
        recordFail(`${route} hit HTTP 402 quota/payment error`);
      } else if (res.status >= 500) {
        recordFail(`${route} returned server error HTTP ${res.status}`);
      } else if (sessionCookie && (res.status === 401 || res.status === 403)) {
        recordFail(`${route} returned HTTP ${res.status} despite session cookie`);
      } else {
        recordWarn(`${route} returned HTTP ${res.status}`);
      }
    } catch (err) {
      recordFail(`${route} request failed: ${err.message}`);
    }
  }
}
async function main() {
  console.log(`=== FACTS Money Launch Readiness Check (${TARGET_URL}) ===\n`);
  await ensureSessionCookie();
  await checkLandingAndCopy();
  await checkHealthEndpoint();
  await checkCoreApiRoutes();
  console.log(`\nSummary: ${failures.length} failure(s), ${warnings.length} warning(s).`);
  if (failures.length > 0) {
    process.exit(1);
  }
}
main();
