'use strict';

/**
 * Single boot helper for every Node entrypoint.
 *   require('../config/loadEnv');
 *   require('../config/loadEnv')({ surface: 'financial_revolution' });
 *
 * Loads .env then applies seamless DB URL aliases. Safe to require more than once.
 */

const path = require('path');

let loaded = false;

function loadEnv(opts = {}) {
  if (!loaded) {
    // Prefer cwd .env (server/jobs). Allow override via DOTENV_CONFIG_PATH.
    require('dotenv').config(
      opts.dotenvPath
        ? { path: opts.dotenvPath }
        : undefined
    );
    loaded = true;
  }

  const dbUrls = require('./dbUrls');
  if (opts.surface === dbUrls.TFR_SURFACE || opts.tfrJob) {
    dbUrls.applyTfrJobDatabaseUrl(process.env, { quiet: opts.quiet });
  } else {
    dbUrls.applyDatabaseUrlAliases(process.env, {
      quiet: opts.quiet,
      surface: opts.surface,
      force: Boolean(opts.force)
    });
  }

  return process.env;
}

// Allow `require('./loadEnv')` with no call, and `require('./loadEnv')({...})`.
module.exports = loadEnv;
module.exports.loadEnv = loadEnv;
module.exports.default = loadEnv;

// Side-effect default: when required as a bare path from -r preload.
if (require.main !== module && process.env.LOAD_ENV_NO_AUTO !== '1') {
  // Only auto-run when this file is the preload target (-r), not when required
  // as a function factory. Detect preload via argv or explicit env.
  const preload = process.execArgv.some((a) => a.includes('config/loadEnv'));
  if (preload) {
    loadEnv();
  }
}
