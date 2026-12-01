'use strict';

const {
  runFirstOfMonthJob,
  runSeventhOfMonthAuditLockJob,
  runDailyAutoModeSweepJob,
  isUserScheduledToday
} = require('../jobs/master-cron');

function createMockDeps() {
  return {
    runMonthlySubscriptionAndUtilityBilling: jest.fn(async () => ({ billedCount: 10 })),
    deliverApprovedPayouts: jest.fn(async () => ({ paidCount: 5, totalDollars: 250 })),
    enforceHiatusFirstOfMonthDeadlines: jest.fn(async () => ({ defaultedUsers: 1 })),
    getAuditCandidatesForCollectionMonth: jest.fn(async () => []),
    approveUserCommissionsForNextFirst: jest.fn(async () => {}),
    deferCommissionsForValidHiatus: jest.fn(async () => {}),
    recordStrikeAndForfeitCommissions: jest.fn(async () => {}),
    getUsersWithCapturedAutoModeFee: jest.fn(async () => []),
    dispatchZeroCustodyTransferInstruction: jest.fn(async () => {})
  };
}

describe('Master Cron Jobs & Scheduling Logic', () => {
  let deps;

  beforeEach(() => {
    deps = createMockDeps();
  });

  describe('runFirstOfMonthJob', () => {
    it('enforces hiatus deadlines, runs monthly billing, and delivers cleared payouts on the 1st UTC', async () => {
      const janFirstUtc = new Date('2027-01-01T00:10:00.000Z');
      await runFirstOfMonthJob(deps, janFirstUtc);
      expect(deps.enforceHiatusFirstOfMonthDeadlines).toHaveBeenCalledWith('2027-01');
      expect(deps.runMonthlySubscriptionAndUtilityBilling).toHaveBeenCalledWith('2027-01');
      expect(deps.deliverApprovedPayouts).toHaveBeenCalledWith('2027-01-01T00:00:00.000Z');
    });
  });

  describe('runSeventhOfMonthAuditLockJob', () => {
    it('approves compliant users for the next 1st payout', async () => {
      const decSeventhUtc = new Date('2026-12-07T23:59:00.000Z');
      deps.getAuditCandidatesForCollectionMonth.mockResolvedValue([
        {
          userId: 'user-compliant',
          collectionMonth: '2026-11',
          reconciledByDeadline: true,
          hasValidHiatus: false,
          currentStrikes: 0,
          hasSubscriptionWaiver: true
        }
      ]);
      await runSeventhOfMonthAuditLockJob(deps, decSeventhUtc);
      expect(deps.getAuditCandidatesForCollectionMonth).toHaveBeenCalledWith('2026-11');
      expect(deps.approveUserCommissionsForNextFirst).toHaveBeenCalledWith(
        'user-compliant',
        '2026-11'
      );
      expect(deps.recordStrikeAndForfeitCommissions).not.toHaveBeenCalled();
    });

    it('defers commissions until the 1st of next month when user has a valid hiatus', async () => {
      const decSeventhUtc = new Date('2026-12-07T23:59:00.000Z');
      deps.getAuditCandidatesForCollectionMonth.mockResolvedValue([
        {
          userId: 'user-on-hiatus',
          collectionMonth: '2026-11',
          reconciledByDeadline: false,
          hasValidHiatus: true,
          currentStrikes: 1,
          hasSubscriptionWaiver: true
        }
      ]);
      await runSeventhOfMonthAuditLockJob(deps, decSeventhUtc);
      expect(deps.deferCommissionsForValidHiatus).toHaveBeenCalledWith(
        'user-on-hiatus',
        '2026-11',
        '2027-01-01T00:00:00.000Z'
      );
      expect(deps.recordStrikeAndForfeitCommissions).not.toHaveBeenCalled();
    });

    it('does NOT permanently revoke waiver on strike 1 or 2, but DOES on strike 3', async () => {
      const decSeventhUtc = new Date('2026-12-07T23:59:00.000Z');
      deps.getAuditCandidatesForCollectionMonth.mockResolvedValue([
        {
          userId: 'user-strike-1',
          collectionMonth: '2026-11',
          reconciledByDeadline: false,
          hasValidHiatus: false,
          currentStrikes: 0,
          hasSubscriptionWaiver: true
        },
        {
          userId: 'user-strike-2',
          collectionMonth: '2026-11',
          reconciledByDeadline: false,
          hasValidHiatus: false,
          currentStrikes: 1,
          hasSubscriptionWaiver: true
        },
        {
          userId: 'user-strike-3',
          collectionMonth: '2026-11',
          reconciledByDeadline: false,
          hasValidHiatus: false,
          currentStrikes: 2,
          hasSubscriptionWaiver: true
        }
      ]);
      await runSeventhOfMonthAuditLockJob(deps, decSeventhUtc);
      expect(deps.recordStrikeAndForfeitCommissions).toHaveBeenNthCalledWith(1, {
        userId: 'user-strike-1',
        collectionMonth: '2026-11',
        newStrikeCount: 1,
        revokeWaiverPermanently: false
      });
      expect(deps.recordStrikeAndForfeitCommissions).toHaveBeenNthCalledWith(2, {
        userId: 'user-strike-2',
        collectionMonth: '2026-11',
        newStrikeCount: 2,
        revokeWaiverPermanently: false
      });
      expect(deps.recordStrikeAndForfeitCommissions).toHaveBeenNthCalledWith(3, {
        userId: 'user-strike-3',
        collectionMonth: '2026-11',
        newStrikeCount: 3,
        revokeWaiverPermanently: true
      });
    });
  });

  describe('runDailyAutoModeSweepJob & isUserScheduledToday', () => {
    it('dispatches only for users with captured $10 Auto Mode fee matching today’s schedule', async () => {
      // 2026-11-27 is a Friday (UTC getUTCDay() === 5)
      const fridayUtc = new Date('2026-11-27T00:05:00.000Z');
      const users = [
        {
          userId: 'weekly-friday-paid',
          autoModeCapturedForCurrentCycle: true,
          frequency: 'weekly',
          dayOfWeek: 5
        },
        {
          userId: 'weekly-friday-unpaid',
          autoModeCapturedForCurrentCycle: false,
          frequency: 'weekly',
          dayOfWeek: 5
        },
        {
          userId: 'weekly-monday-paid',
          autoModeCapturedForCurrentCycle: true,
          frequency: 'weekly',
          dayOfWeek: 1
        },
        {
          userId: 'already-ran-today',
          autoModeCapturedForCurrentCycle: true,
          frequency: 'weekly',
          dayOfWeek: 5,
          lastExecutedDateUtc: '2026-11-27'
        }
      ];
      deps.getUsersWithCapturedAutoModeFee.mockResolvedValue(users);
      await runDailyAutoModeSweepJob(deps, fridayUtc);
      expect(deps.dispatchZeroCustodyTransferInstruction).toHaveBeenCalledTimes(1);
      expect(deps.dispatchZeroCustodyTransferInstruction).toHaveBeenCalledWith(
        'weekly-friday-paid',
        '2026-11-27'
      );
    });

    it('evaluates bi_weekly, semi_monthly (with end-of-month clamping), and monthly schedules', () => {
      const feb28NonLeap = new Date('2027-02-28T00:05:00.000Z');

      const semiMonthlyUser = {
        userId: 'u-semi',
        autoModeCapturedForCurrentCycle: true,
        frequency: 'semi_monthly',
        primaryDayOfMonth: 15,
        secondaryDayOfMonth: 31
      };
      expect(isUserScheduledToday(semiMonthlyUser, feb28NonLeap)).toBe(true);

      const monthlyUser = {
        userId: 'u-monthly',
        autoModeCapturedForCurrentCycle: true,
        frequency: 'monthly',
        primaryDayOfMonth: 28
      };
      expect(isUserScheduledToday(monthlyUser, feb28NonLeap)).toBe(true);

      const biWeeklyDue = {
        userId: 'u-biweekly-due',
        autoModeCapturedForCurrentCycle: true,
        frequency: 'bi_weekly',
        dayOfWeek: 0,
        lastExecutedDateUtc: '2027-02-14'
      };
      const biWeeklyNotDue = {
        userId: 'u-biweekly-wait',
        autoModeCapturedForCurrentCycle: true,
        frequency: 'bi_weekly',
        dayOfWeek: 0,
        lastExecutedDateUtc: '2027-02-21'
      };
      expect(isUserScheduledToday(biWeeklyDue, feb28NonLeap)).toBe(true);
      expect(isUserScheduledToday(biWeeklyNotDue, feb28NonLeap)).toBe(false);
    });
  });
});
