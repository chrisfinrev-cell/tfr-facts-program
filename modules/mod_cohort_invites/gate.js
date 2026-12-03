'use strict';

const { requireSignedCohortGate } = require('./handlers');

function cohortGateMiddleware(pool) {
  return async function cohortGate(req, res, next) {
    try {
      const userId = (req.session && req.session.userId) || req.userId;
      const gate = await requireSignedCohortGate(pool, userId);
      if (!gate.allowed) {
        return res.status(403).json({
          error: gate.reason || gate.error,
          code: gate.code || 'COHORT_AGREEMENT_REQUIRED',
          redirect: '/beta-benefits.html'
        });
      }
      return next();
    } catch (err) {
      console.error('[cohort-gate] check failed');
      return res.status(500).json({ error: 'Could not check the agreement.' });
    }
  };
}

module.exports = {
  requireSignedCohortGate,
  cohortGateMiddleware
};
