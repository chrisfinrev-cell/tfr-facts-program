'use strict';

const {
  createNoticeRecipientLookupPgRepo
} = require('../jobs/master-cron-notice-lookup');

function createMockPool(queryHandler) {
  return {
    query: jest.fn(async (sql, params) => queryHandler(sql, params))
  };
}

describe('createNoticeRecipientLookupPgRepo', () => {
  describe('getAuditNoticeRecipients', () => {
    it('queries active/waived users excluding active hiatuses, enforces SMS opt-in gating, and maps rows', async () => {
      const pool = createMockPool(() => ({
        rowCount: 2,
        rows: [
          {
            user_id: 101,
            first_name: 'Jordan',
            email: 'forger@example.com',
            phone: '+17605550101',
            strike_count: 1,
            collection_month: '2026-11',
            payout_delivery_date_utc: '2027-01-01'
          },
          {
            user_id: 102,
            first_name: null,
            email: 'prime.no.sms@example.com',
            phone: null,
            strike_count: 0,
            collection_month: '2026-11',
            payout_delivery_date_utc: '2027-01-01'
          }
        ]
      }));

      const repo = createNoticeRecipientLookupPgRepo(pool);
      const recipients = await repo.getAuditNoticeRecipients('2026-12');

      expect(pool.query).toHaveBeenCalledTimes(1);
      const [sql, params] = pool.query.mock.calls[0];
      expect(params).toEqual(['2026-12']);
      expect(sql).toContain('COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE');
      expect(sql).toContain('AND hp.id IS NULL');
      expect(sql).toContain('gp.strike_count');
      expect(sql).toContain("split_part(TRIM(COALESCE(u.name, '')), ' ', 1)");
      expect(recipients).toEqual([
        {
          userId: 101,
          firstName: 'Jordan',
          email: 'forger@example.com',
          phone: '+17605550101',
          strikeCount: 1,
          collectionMonth: '2026-11',
          payoutDeliveryDateUtc: '2027-01-01'
        },
        {
          userId: 102,
          firstName: null,
          email: 'prime.no.sms@example.com',
          phone: null,
          strikeCount: 0,
          collectionMonth: '2026-11',
          payoutDeliveryDateUtc: '2027-01-01'
        }
      ]);
    });
  });

  describe('getActiveHiatusReminders', () => {
    it('aggregates PENDING_HIATUS_RECONCILIATION cents for active hiatus users and normalizes ISO deadline', async () => {
      const pool = createMockPool(() => ({
        rowCount: 1,
        rows: [
          {
            user_id: 205,
            first_name: 'Casey',
            email: 'hiatus.user@example.com',
            phone: '+17605550205',
            collection_month: '2026-11',
            reconciliation_deadline_utc: '2027-01-01 00:00:00+00',
            deferred_commission_cents: '3250'
          }
        ]
      }));

      const repo = createNoticeRecipientLookupPgRepo(pool);
      const reminders = await repo.getActiveHiatusReminders('2026-12');

      expect(pool.query).toHaveBeenCalledTimes(1);
      const [sql, params] = pool.query.mock.calls[0];
      expect(params).toEqual(['2026-12']);
      expect(sql).toContain("hp.status = 'ACTIVE'");
      expect(sql).toContain("ca.status = 'PENDING_HIATUS_RECONCILIATION'");
      expect(sql).toContain("INTERVAL '1 month'");
      expect(sql).toContain("split_part(TRIM(COALESCE(u.name, '')), ' ', 1)");
      expect(reminders).toEqual([
        {
          userId: 205,
          firstName: 'Casey',
          email: 'hiatus.user@example.com',
          phone: '+17605550205',
          collectionMonth: '2026-11',
          reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z',
          deferredCommissionCents: 3250
        }
      ]);
    });
  });

  describe('getUserContactAndForfeitedCents', () => {
    it('returns email, opted-in phone, and forfeited commission cents for the target collection month', async () => {
      const pool = createMockPool(() => ({
        rowCount: 1,
        rows: [
          {
            first_name: 'Riley',
            email: 'strike3@example.com',
            phone: '+17605550503',
            forfeited_commission_cents: '6400'
          }
        ]
      }));

      const repo = createNoticeRecipientLookupPgRepo(pool);
      const contact = await repo.getUserContactAndForfeitedCents({
        userId: '503',
        collectionMonth: '2026-11'
      });

      expect(pool.query).toHaveBeenCalledTimes(1);
      const [sql, params] = pool.query.mock.calls[0];
      expect(params).toEqual([503, '2026-11']);
      expect(sql).toContain("ca.status = 'FORFEITED'");
      expect(sql).toContain('COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE');
      expect(sql).toContain("split_part(TRIM(COALESCE(u.name, '')), ' ', 1)");
      expect(contact).toEqual({
        firstName: 'Riley',
        email: 'strike3@example.com',
        phone: '+17605550503',
        forfeitedCommissionCents: 6400
      });
    });

    it('returns null contact fields and zero forfeited cents when the user is not found', async () => {
      const pool = createMockPool(() => ({
        rowCount: 0,
        rows: []
      }));

      const repo = createNoticeRecipientLookupPgRepo(pool);
      const contact = await repo.getUserContactAndForfeitedCents({
        userId: 9999,
        collectionMonth: '2026-11'
      });

      expect(contact).toEqual({
        firstName: null,
        email: null,
        phone: null,
        forfeitedCommissionCents: 0
      });
    });
  });
});
