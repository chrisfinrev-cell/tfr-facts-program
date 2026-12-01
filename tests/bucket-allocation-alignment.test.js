'use strict';

const {
  createGetBucketAllocationAlignmentHandler
} = require('../lib/getBucketAllocationAlignment');

function createMockPool(queryHandler) {
  return {
    query: jest.fn(async (sql, params) => queryHandler(sql, params))
  };
}

function createMockResponse() {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

function createMockRequest(overrides = {}) {
  return {
    user: { id: 101 },
    query: {
      auditMonth: '2026-12' // Derives collectionMonth = '2026-11'
    },
    body: {},
    ...overrides
  };
}

describe('createGetBucketAllocationAlignmentHandler', () => {
  it('returns 401 when userId is missing and 400 when auditMonth/collectionMonth is invalid', async () => {
    const pool = createMockPool(() => ({ rowCount: 0, rows: [] }));
    const handler = createGetBucketAllocationAlignmentHandler(pool);

    const unauthRes = createMockResponse();
    await handler(
      createMockRequest({ user: undefined, query: { auditMonth: '2026-12' } }),
      unauthRes
    );
    expect(unauthRes.statusCode).toBe(401);

    const badMonthRes = createMockResponse();
    await handler(createMockRequest({ query: { auditMonth: '2026-13' } }), badMonthRes);
    expect(badMonthRes.statusCode).toBe(400);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('evaluates against custom user targets rather than default 50/10 numbers', async () => {
    // User customized targets to 40% Necessities, 20% Velocity, 10% each for Reserves/Growth/Lifestyle/Legacy
    // Actual spend matches the custom 40/20/10/10/10/10 split -> zero variance against user targets
    const pool = createMockPool(() => ({
      rowCount: 6,
      rows: [
        {
          bucket_code: 'NECESSITIES',
          target_pct: '40.00',
          is_custom_target: true,
          actual_cents: '400000',
          total_expense_cents: '1000000',
          actual_pct: '40.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'VELOCITY',
          target_pct: '20.00',
          is_custom_target: true,
          actual_cents: '200000',
          total_expense_cents: '1000000',
          actual_pct: '20.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'RESERVES',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'GROWTH',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'LIFESTYLE',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'LEGACY',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        }
      ]
    }));
    const handler = createGetBucketAllocationAlignmentHandler(pool);
    const req = createMockRequest({ query: { auditMonth: '2026-12' } });
    const res = createMockResponse();

    await handler(req, res);

    const [, params] = pool.query.mock.calls[0];
    expect(params).toEqual([101, '2026-11', 2.0]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        userId: 101,
        collectionMonth: '2026-11',
        usesCustomTargets: true,
        hasAllocationVariance: false,
        prompt90PointAdjustmentReview: false,
        outOfAlignmentBuckets: []
      })
    );
  });

  it('does NOT trigger adjustment recommendation before 90 days (e.g., after only 1 or 2 months) even when drift exists', async () => {
    const pool = createMockPool(() => ({
      rowCount: 6,
      rows: [
        {
          bucket_code: 'NECESSITIES',
          target_pct: '45.00',
          is_custom_target: true,
          actual_cents: '530000',
          total_expense_cents: '1000000',
          actual_pct: '53.00',
          variance_pct: '8.00',
          bucket_out_of_alignment: true,
          completed_consistent_months: 2, // Only 60 days — not yet at the 90-day mark
          days_consistent_on_targets: 60
        },
        {
          bucket_code: 'VELOCITY',
          target_pct: '15.00',
          is_custom_target: true,
          actual_cents: '70000',
          total_expense_cents: '1000000',
          actual_pct: '7.00',
          variance_pct: '-8.00',
          bucket_out_of_alignment: true,
          completed_consistent_months: 2,
          days_consistent_on_targets: 60
        },
        {
          bucket_code: 'RESERVES',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 2,
          days_consistent_on_targets: 60
        },
        {
          bucket_code: 'GROWTH',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 2,
          days_consistent_on_targets: 60
        },
        {
          bucket_code: 'LIFESTYLE',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 2,
          days_consistent_on_targets: 60
        },
        {
          bucket_code: 'LEGACY',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 2,
          days_consistent_on_targets: 60
        }
      ]
    }));
    const handler = createGetBucketAllocationAlignmentHandler(pool);
    const req = createMockRequest({ query: { collectionMonth: '2026-11' } });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        completedConsistentMonths: 2,
        daysConsistentOnTargets: 60,
        has90DaysConsistentData: false,
        hasAllocationVariance: true,
        prompt90PointAdjustmentReview: false,
        outOfAlignmentBuckets: ['NECESSITIES', 'VELOCITY']
      })
    );
  });

  it('triggers prompt90PointAdjustmentReview once user has 90 days (3 months) of consistent data AND variance exceeds tolerance', async () => {
    const pool = createMockPool(() => ({
      rowCount: 6,
      rows: [
        {
          bucket_code: 'NECESSITIES',
          target_pct: '45.00',
          is_custom_target: true,
          actual_cents: '520000',
          total_expense_cents: '1000000',
          actual_pct: '52.00',
          variance_pct: '7.00',
          bucket_out_of_alignment: true,
          completed_consistent_months: 3, // Reached 90-day mark
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'VELOCITY',
          target_pct: '15.00',
          is_custom_target: true,
          actual_cents: '150000',
          total_expense_cents: '1000000',
          actual_pct: '15.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'RESERVES',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'GROWTH',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'LIFESTYLE',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '30000',
          total_expense_cents: '1000000',
          actual_pct: '3.00',
          variance_pct: '-7.00',
          bucket_out_of_alignment: true,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        },
        {
          bucket_code: 'LEGACY',
          target_pct: '10.00',
          is_custom_target: true,
          actual_cents: '100000',
          total_expense_cents: '1000000',
          actual_pct: '10.00',
          variance_pct: '0.00',
          bucket_out_of_alignment: false,
          completed_consistent_months: 3,
          days_consistent_on_targets: 90
        }
      ]
    }));
    const handler = createGetBucketAllocationAlignmentHandler(pool);
    const req = createMockRequest({ query: { auditMonth: '2026-12' } });
    const res = createMockResponse();

    await handler(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        ok: true,
        collectionMonth: '2026-11',
        completedConsistentMonths: 3,
        daysConsistentOnTargets: 90,
        has90DaysConsistentData: true,
        hasAllocationVariance: true,
        prompt90PointAdjustmentReview: true,
        outOfAlignmentBuckets: ['NECESSITIES', 'LIFESTYLE']
      })
    );
  });
});
