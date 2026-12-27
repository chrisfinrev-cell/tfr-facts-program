'use strict';

const {
  createMasterCronPgRepository
} = require('../jobs/master-cron-pg-repository');

function createMockPool(queryHandler) {
  const client = {
    query: jest.fn(async (sql, params) => queryHandler(sql, params)),
    release: jest.fn()
  };
  const pool = {
    connect: jest.fn(async () => client),
    query: jest.fn(async (sql, params) => queryHandler(sql, params))
  };
  return { pool, client };
}

describe('createMasterCronPgRepository', () => {
  let dispatcher;

  beforeEach(() => {
    dispatcher = {
      sendBatchPayout: jest.fn(async () => ({ payoutReferenceId: 'po_test_123' })),
      dispatchTransferInstruction: jest.fn(async () => undefined),
      billMonthlyCycle: jest.fn(async () => ({ billedCount: 0 }))
    };
  });

  describe('deliverApprovedPayouts', () => {
    it('batches multiple allocations for the same recipient into one payout and keeps separate recipients distinct', async () => {
      const { pool, client } = createMockPool((sql) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          return { rowCount: 0, rows: [] };
        }
        if (
          sql.includes(
            'SELECT id, recipient_user_id, is_company_recipient, amount_cents'
          )
        ) {
          return {
            rowCount: 4,
            rows: [
              {
                id: 'alloc-1',
                recipient_user_id: '101',
                is_company_recipient: false,
                amount_cents: 1600
              },
              {
                id: 'alloc-2',
                recipient_user_id: '101',
                is_company_recipient: false,
                amount_cents: 800
              },
              {
                id: 'alloc-3',
                recipient_user_id: '202',
                is_company_recipient: false,
                amount_cents: 400
              },
              {
                id: 'alloc-4',
                recipient_user_id: 'root-company',
                is_company_recipient: true,
                amount_cents: 3100
              }
            ]
          };
        }
        if (
          sql.includes('UPDATE commission_allocations') &&
          sql.includes("status = 'PAID'")
        ) {
          return { rowCount: 2, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      });

      const repo = createMasterCronPgRepository(pool, dispatcher);
      const payoutCutoffUtc = '2027-01-01T00:00:00.000Z';
      const result = await repo.deliverApprovedPayouts(payoutCutoffUtc);

      expect(dispatcher.sendBatchPayout).toHaveBeenCalledTimes(3);
      expect(dispatcher.sendBatchPayout).toHaveBeenNthCalledWith(1, {
        recipientUserId: '101',
        isCompanyRecipient: false,
        payoutDeliveryUtc: payoutCutoffUtc,
        totalAmountCents: 2400,
        allocationIds: ['alloc-1', 'alloc-2']
      });
      expect(dispatcher.sendBatchPayout).toHaveBeenNthCalledWith(2, {
        recipientUserId: '202',
        isCompanyRecipient: false,
        payoutDeliveryUtc: payoutCutoffUtc,
        totalAmountCents: 400,
        allocationIds: ['alloc-3']
      });
      expect(dispatcher.sendBatchPayout).toHaveBeenNthCalledWith(3, {
        recipientUserId: 'root-company',
        isCompanyRecipient: true,
        payoutDeliveryUtc: payoutCutoffUtc,
        totalAmountCents: 3100,
        allocationIds: ['alloc-4']
      });
      expect(result).toEqual({
        paidCount: 6,
        totalDollars: 59
      });
      expect(client.query).toHaveBeenCalledWith('BEGIN');
      expect(client.query).toHaveBeenCalledWith('COMMIT');
      expect(client.release).toHaveBeenCalledTimes(1);
    });

    it('passes the 1st-of-month payout cutoff timestamp and returns zero when no payouts are due', async () => {
      const { pool, client } = createMockPool((sql) => {
        if (
          sql.includes(
            'SELECT id, recipient_user_id, is_company_recipient, amount_cents'
          )
        ) {
          return { rowCount: 0, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      });

      const repo = createMasterCronPgRepository(pool, dispatcher);
      const cutoff = '2027-01-01T00:00:00.000Z';
      const result = await repo.deliverApprovedPayouts(cutoff);

      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('payout_delivery_utc <= $1::timestamptz'),
        [cutoff]
      );
      expect(dispatcher.sendBatchPayout).not.toHaveBeenCalled();
      expect(result).toEqual({ paidCount: 0, totalDollars: 0 });
    });
  });

  describe('recordStrikeAndForfeitCommissions', () => {
    function strikePool(currentStrikes, duplicate = false) {
      return createMockPool((sql) => {
        if (sql.includes("to_regclass('mod_official_launch.settings')")) {
          return { rowCount: 1, rows: [{ settings: true, events: true }] };
        }
        if (sql.includes('FROM mod_official_launch.settings')) {
          return { rowCount: 1, rows: [{ enabled: true, updated_at: '2026-10-01T00:00:00Z' }] };
        }
        if (sql.includes('FROM mod_official_launch.admin_events')) {
          return { rowCount: 1, rows: [{ launched_at: '2026-10-01T00:00:00Z' }] };
        }
        if (sql.includes('SELECT strike_count, has_subscription_waiver')) {
          return {
            rowCount: 1,
            rows: [{ strike_count: currentStrikes, has_subscription_waiver: true }]
          };
        }
        if (sql.includes('INSERT INTO user_strike_logs')) {
          return duplicate
            ? { rowCount: 0, rows: [] }
            : { rowCount: 1, rows: [{ id: 'strike-1' }] };
        }
        return { rowCount: 1, rows: [] };
      });
    }

    it('permanently revokes subscription waiver at strike 3 and forfeits clearing commissions', async () => {
      const { pool, client } = strikePool(2);

      const repo = createMasterCronPgRepository(pool, dispatcher);
      await repo.recordStrikeAndForfeitCommissions({
        userId: '303',
        collectionMonth: '2026-11',
        newStrikeCount: 3,
        revokeWaiverPermanently: true
      });

      expect(client.query).toHaveBeenCalledWith('BEGIN');
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO user_strike_logs'),
        ['303', '2026-11', 3, true, 'MISSED_7TH_AUDIT_DEADLINE']
      );
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('waiver_revoked_permanently = CASE'),
        ['303', 3, true]
      );
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE users SET subscription_waived = FALSE'),
        ['303']
      );
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining("status = 'FORFEITED'"),
        ['303', '2026-11']
      );
      expect(client.query).toHaveBeenCalledWith('COMMIT');
      expect(client.release).toHaveBeenCalledTimes(1);
    });

    it('records strike 2 without permanently revoking waiver', async () => {
      const { pool, client } = strikePool(1);
      const repo = createMasterCronPgRepository(pool, dispatcher);

      await repo.recordStrikeAndForfeitCommissions({
        userId: '304',
        collectionMonth: '2026-11',
        newStrikeCount: 2,
        revokeWaiverPermanently: false
      });

      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO user_strike_logs'),
        ['304', '2026-11', 2, false, 'MISSED_7TH_AUDIT_DEADLINE']
      );
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining('waiver_revoked_permanently = CASE'),
        ['304', 2, false]
      );
      expect(client.query).toHaveBeenCalledWith('COMMIT');
    });

    it('stops without changing governance or commissions when the strike already exists', async () => {
      const { pool, client } = strikePool(2, true);
      const repo = createMasterCronPgRepository(pool, dispatcher);
      const result = await repo.recordStrikeAndForfeitCommissions({
        userId: '305',
        collectionMonth: '2026-11',
        newStrikeCount: 3,
        revokeWaiverPermanently: true
      });
      expect(result).toEqual({ recorded: false });
      expect(client.query.mock.calls.some(([sql]) => /^\s*UPDATE/.test(sql))).toBe(false);
      expect(client.query).toHaveBeenCalledWith('COMMIT');
    });

    it('recomputes the strike count from the locked governance profile', async () => {
      const { pool } = strikePool(2);
      const repo = createMasterCronPgRepository(pool, dispatcher);
      const result = await repo.recordStrikeAndForfeitCommissions({
        userId: '306',
        collectionMonth: '2026-11',
        newStrikeCount: 1,
        revokeWaiverPermanently: false
      });
      expect(result).toEqual({
        recorded: true,
        newStrikeCount: 3,
        revokeWaiverPermanently: true
      });
    });
  });
});
