'use strict';

const {
  canAutoRunReview,
  isInternalDomainExcluded,
  getReserveStepDownState,
  buildMonthlyPulsePayload,
  BUSINESS_TARGETS,
  PERSONAL_TARGETS,
} = require('../modules/mod_reviews/reviewEngine');
const {
  isLocalhostOnlyMode,
  tickReviewScheduler,
} = require('../modules/mod_reviews/reviewScheduler');

describe('tiered reviews', () => {
  it('blocks free-tier automatic reviews unless an eligible cohort is active', () => {
    expect(canAutoRunReview({ tier: 'free' })).toBe(false);
    expect(canAutoRunReview({ pricing_tier: 'free', cohort: 'STANDARD' })).toBe(false);
    expect(canAutoRunReview({
      tier: 'free',
      cohort_active: true,
      cohort_name: 'founders',
    })).toBe(true);
    expect(canAutoRunReview({ tier: 'pro' })).toBe(true);
    expect(canAutoRunReview({ pricing_tier: 'individual_pro' })).toBe(true);
  });

  it('excludes internal affiliate domains from the freedom summary', () => {
    expect(isInternalDomainExcluded('ops@factsmoney.com')).toBe(true);
    expect(isInternalDomainExcluded('lead@thefinancialrevolution.net')).toBe(true);
    expect(isInternalDomainExcluded('member@example.com')).toBe(false);

    const blocked = buildMonthlyPulsePayload({
      user: { email: 'ops@factsmoney.com', account_type: 'personal', real_rate_of_pay: 25 },
      ledger: { closed_by_7th_utc: true, streak_months: 2 },
      bucketActuals: { NEC: 50, VEL_dollars: 100 },
      freedomStats: { active_nodes: 4, monthly_commissions: 80, strikes: 0 },
    });
    expect(blocked.freedomSummary).toBeNull();

    const open = buildMonthlyPulsePayload({
      user: { email: 'member@example.com', account_type: 'personal', real_rate_of_pay: 25 },
      ledger: { closed_by_7th_utc: true, streak_months: 2 },
      bucketActuals: { NEC: 50, VEL_dollars: 100 },
      freedomStats: { active_nodes: 4, monthly_commissions: 80, strikes: 0 },
    });
    expect(open.freedomSummary.activeMatrixNodes).toBe(4);
  });

  it('keeps the earned reserve step-down unless traction is lost', () => {
    const held = getReserveStepDownState(7.2, { resPct: 6, runwayMonths: 6 }, false);
    expect(held.resPct).toBe(6);
    expect(held.regressionDetected).toBe(false);

    const dropped = getReserveStepDownState(4.1, { resPct: 6, runwayMonths: 6 }, true);
    expect(dropped.regressionDetected).toBe(true);
    expect(dropped.resPct).toBe(8);
  });

  it('pauses the scheduler on localhost unless the cron flag is set', async () => {
    const previousEnv = process.env.NODE_ENV;
    const previousFlag = process.env.ENABLE_LOCALHOST_REVIEW_CRON;
    process.env.NODE_ENV = 'development';
    delete process.env.ENABLE_LOCALHOST_REVIEW_CRON;
    try {
      expect(isLocalhostOnlyMode()).toBe(true);
      const paused = await tickReviewScheduler({ query: async () => ({ rows: [] }) }, new Date('2026-12-08T00:00:00Z'), {
        monthly: async () => ({ full: {}, privacy: {} }),
      });
      expect(paused.status).toBe('paused_localhost_mode');

      process.env.ENABLE_LOCALHOST_REVIEW_CRON = 'true';
      expect(isLocalhostOnlyMode()).toBe(false);
    } finally {
      process.env.NODE_ENV = previousEnv;
      if (previousFlag == null) delete process.env.ENABLE_LOCALHOST_REVIEW_CRON;
      else process.env.ENABLE_LOCALHOST_REVIEW_CRON = previousFlag;
    }
  });

  it('uses personal 50/10 and business 40/30 review targets', () => {
    expect(PERSONAL_TARGETS).toEqual({ NEC: 50, VEL: 10, RES: 10, GRO: 10, LIF: 10, LEG: 10 });
    expect(BUSINESS_TARGETS).toEqual({ NEC: 40, VEL: 30, RES: 10, GRO: 10, LIF: 10 });
    const business = buildMonthlyPulsePayload({
      user: { email: 'biz@example.com', account_type: 'business' },
      bucketActuals: { NEC: 42 },
    });
    expect(business.necTargetPct).toBe(40);
    expect(business.targets.VEL).toBe(30);
  });
});
