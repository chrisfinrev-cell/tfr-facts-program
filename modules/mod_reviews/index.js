'use strict';

/**
 * Tiered reviews — monthly pulse, quarterly calibration, annual audit.
 *
 * Mounted at /api/mod_reviews
 * Alias: /api/reviews
 *
 * Page: /reviews → public/reviews.html
 */

const { pool } = require('../../db/pool');
const router = require('./reviews');
const { startReviewScheduler } = require('./reviewScheduler');

startReviewScheduler(pool);

module.exports = {
  metadata: {
    name: 'Tiered Reviews',
    version: '1.0.0',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true,
  },
  routes: router,
  aliasPath: '/api/reviews',
  aliasRouter: router,
  healthCheck: async (dbPool) => {
    const p = dbPool || pool;
    let tablesReady = false;
    try {
      const r = await p.query(
        `SELECT to_regclass('public.user_reviews') AS reviews,
                to_regclass('public.user_annual_calibrations') AS calibrations`
      );
      tablesReady = Boolean(r.rows[0] && r.rows[0].reviews && r.rows[0].calibrations);
    } catch (_) { /* ignore */ }
    return {
      module: 'mod_reviews',
      status: tablesReady ? 'ok' : 'degraded',
      tables_ready: tablesReady,
      timestamp: new Date().toISOString(),
    };
  },
};
