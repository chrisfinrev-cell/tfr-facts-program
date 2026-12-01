'use strict';

/**
 * Dual-project Neon URL resolution — seamless / zero-downtime by default.
 *
 * FACTS Money     → FACTS_DATABASE_URL
 * Financial Rev.  → FINANCIAL_REVOLUTION_DATABASE_URL
 * Runtime pool    → DATABASE_URL (what almost every file already reads)
 *
 * Cutover policy (minimal interruption):
 *   1. If DATABASE_URL is already set → keep it (legacy hosts keep working).
 *   2. Named URLs can be staged ahead of time without switching traffic.
 *   3. Opt in with USE_FACTS_DATABASE_URL=1 (or APP_SURFACE=financial_revolution
 *      + FINANCIAL_REVOLUTION_DATABASE_URL) when ready to flip.
 *
 * Call applyDatabaseUrlAliases() once at process boot (before Pool creation).
 */

const FACTS_SURFACE = 'facts_money';
const TFR_SURFACE = 'financial_revolution';

/** Known endpoint host fragments for soft warnings only (never hard-fail). */
const TFR_HOST_HINTS = [
  'ep-jolly-dust',
  'ep-bitter-cake',
  'little-wildflower'
];
const FACTS_HOST_HINTS = [
  'ep-cool-breeze',
  'ep-misty-recipe',
  'ep-lively-sound',
  'plain-surf'
];

let applied = false;

function blank(v) {
  return v == null || String(v).trim() === '';
}

function truthy(v) {
  const s = String(v || '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function hostHint(url) {
  const s = String(url || '');
  const m = s.match(/@(ep-[a-z0-9-]+)/i);
  if (m) return m[1];
  if (s.includes('localhost')) return 'localhost';
  return blank(s) ? 'unset' : 'configured';
}

function urlLooksLike(url, hints) {
  const lower = String(url || '').toLowerCase();
  return hints.some((h) => lower.includes(h.toLowerCase()));
}

function resolveAppSurface(env = process.env) {
  const raw = String(env.APP_SURFACE || '').trim().toLowerCase();
  if (raw === TFR_SURFACE || raw === 'tfr' || raw === 'financial-revolution') {
    return TFR_SURFACE;
  }
  // Affiliate / commission workers often set this instead of APP_SURFACE.
  if (truthy(env.USE_TFR_DATABASE_URL) || truthy(env.USE_FINANCIAL_REVOLUTION_DATABASE_URL)) {
    return TFR_SURFACE;
  }
  return FACTS_SURFACE;
}

function resolveFactsDatabaseUrl(env = process.env) {
  return String(env.FACTS_DATABASE_URL || '').trim()
    || String(env.DATABASE_URL || '').trim();
}

function resolveFinancialRevolutionDatabaseUrl(env = process.env) {
  return String(env.FINANCIAL_REVOLUTION_DATABASE_URL || '').trim()
    || (
      // Legacy single-DB installs: TFR surface may only have DATABASE_URL.
      resolveAppSurface(env) === TFR_SURFACE
        ? String(env.DATABASE_URL || '').trim()
        : ''
    );
}

function shouldForceFactsUrl(env = process.env) {
  return truthy(env.USE_FACTS_DATABASE_URL) || truthy(env.FORCE_FACTS_DATABASE_URL);
}

/**
 * Mutates env so DATABASE_URL matches the active surface — without breaking
 * hosts that only have DATABASE_URL today.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ force?: boolean, quiet?: boolean, surface?: string }} [opts]
 * @returns {string} resolved DATABASE_URL
 */
function applyDatabaseUrlAliases(env = process.env, opts = {}) {
  const quiet = opts.quiet || truthy(env.DB_URLS_QUIET);
  const force = opts.force === true;
  if (applied && !force) {
    return String(env.DATABASE_URL || '').trim();
  }

  if (opts.surface) {
    env.APP_SURFACE = opts.surface;
  }

  const surface = resolveAppSurface(env);
  const existingDb = String(env.DATABASE_URL || '').trim();
  const factsExplicit = String(env.FACTS_DATABASE_URL || '').trim();
  const tfrExplicit = String(env.FINANCIAL_REVOLUTION_DATABASE_URL || '').trim();

  // Stage named aliases without necessarily flipping runtime traffic.
  if (blank(env.FACTS_DATABASE_URL) && !blank(existingDb) && surface === FACTS_SURFACE) {
    // Only mirror into FACTS alias when it doesn't look like a known TFR host,
    // or when it's the only URL available (legacy single-project).
    if (!urlLooksLike(existingDb, TFR_HOST_HINTS) || blank(factsExplicit)) {
      if (!urlLooksLike(existingDb, TFR_HOST_HINTS)) {
        env.FACTS_DATABASE_URL = existingDb;
      }
    }
  }
  if (blank(env.FINANCIAL_REVOLUTION_DATABASE_URL) && !blank(existingDb) && surface === TFR_SURFACE) {
    env.FINANCIAL_REVOLUTION_DATABASE_URL = existingDb;
  }

  let resolved = existingDb;
  let mode = 'legacy_database_url';

  if (surface === TFR_SURFACE) {
    if (!blank(tfrExplicit)) {
      resolved = tfrExplicit;
      mode = 'financial_revolution_url';
    } else if (!blank(existingDb)) {
      resolved = existingDb;
      mode = 'legacy_database_url_tfr_surface';
    }
  } else if (shouldForceFactsUrl(env) && !blank(factsExplicit)) {
    resolved = factsExplicit;
    mode = 'facts_url_opt_in';
  } else if (!blank(existingDb)) {
    // Zero-downtime default: keep whatever DATABASE_URL the host already has.
    resolved = existingDb;
    mode = 'legacy_database_url';
  } else if (!blank(factsExplicit)) {
    resolved = factsExplicit;
    mode = 'facts_url_fallback';
  }

  if (!blank(resolved)) {
    env.DATABASE_URL = resolved;
  }

  // If FACTS URL was never set but we're opted in later, keep alias populated.
  if (blank(env.FACTS_DATABASE_URL) && !blank(factsExplicit)) {
    env.FACTS_DATABASE_URL = factsExplicit;
  }

  if (!quiet) {
    const warnings = [];
    if (surface === FACTS_SURFACE && urlLooksLike(resolved, TFR_HOST_HINTS) && !blank(factsExplicit) && !shouldForceFactsUrl(env)) {
      warnings.push('FACTS_DATABASE_URL is staged but unused — set USE_FACTS_DATABASE_URL=1 when ready to cut over');
    }
    if (surface === FACTS_SURFACE && shouldForceFactsUrl(env) && urlLooksLike(resolved, TFR_HOST_HINTS)) {
      warnings.push('USE_FACTS_DATABASE_URL set but resolved host still looks like TFR — check FACTS_DATABASE_URL');
    }
    if (surface === TFR_SURFACE && blank(tfrExplicit) && blank(existingDb)) {
      warnings.push('TFR surface has no FINANCIAL_REVOLUTION_DATABASE_URL or DATABASE_URL');
    }

    console.log(
      `[dbUrls] surface=${surface} mode=${mode} database_host=${hostHint(resolved)}` +
        (warnings.length ? ` | ${warnings.join('; ')}` : '')
    );
  }

  applied = true;
  return String(env.DATABASE_URL || '').trim();
}

/**
 * Prefer TFR URL for affiliate/commission workers without breaking if unset.
 * Call instead of (or after) applyDatabaseUrlAliases for TFR-only jobs.
 */
function applyTfrJobDatabaseUrl(env = process.env, opts = {}) {
  return applyDatabaseUrlAliases(env, Object.assign({}, opts, {
    force: true,
    surface: TFR_SURFACE
  }));
}

function assertNoCrossProjectLedgerWrite(targetSurface, env = process.env) {
  const active = resolveAppSurface(env);
  if (targetSurface && targetSurface !== active) {
    throw new Error(
      `[dbUrls] Refusing cross-project ledger write: active=${active} target=${targetSurface}`
    );
  }
}

/** Test helper */
function _resetAppliedForTests() {
  applied = false;
}

module.exports = {
  FACTS_SURFACE,
  TFR_SURFACE,
  TFR_HOST_HINTS,
  FACTS_HOST_HINTS,
  resolveAppSurface,
  resolveFactsDatabaseUrl,
  resolveFinancialRevolutionDatabaseUrl,
  shouldForceFactsUrl,
  applyDatabaseUrlAliases,
  applyTfrJobDatabaseUrl,
  assertNoCrossProjectLedgerWrite,
  _resetAppliedForTests
};
