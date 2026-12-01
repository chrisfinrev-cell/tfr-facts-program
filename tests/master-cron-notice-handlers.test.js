'use strict';

const {
  createFirstOfMonthCronHandler,
  createSeventhOfMonthCronHandler,
  shiftYearMonthUtc,
  getNextMonthFirstDateUtc
} = require('../lib/masterCronNoticeHandlers');

function createMockNotifications() {
  return {
    sendFirstOfMonthAuditNotice: jest.fn(async (params) => ({
      ...(params.email ? { email: { sent: true, emailId: 'em_audit_1' } } : {}),
      ...(params.phone ? { sms: { sent: true, messageId: 'sms_audit_1' } } : {})
    })),
    sendHiatusBacklogReminder: jest.fn(async (params) => ({
      ...(params.email ? { email: { sent: true, emailId: 'em_hiatus_1' } } : {}),
      ...(params.phone ? { sms: { sent: true, messageId: 'sms_hiatus_1' } } : {})
    })),
    sendThreeStrikeWaiverRevokedAlert: jest.fn(async (params) => ({
      ...(params.email ? { email: { sent: true, emailId: 'em_strike_3' } } : {}),
      ...(params.phone ? { sms: { sent: true, messageId: 'sms_strike_3' } } : {})
    }))
  };
}

function createMockLookup() {
  return {
    getAuditNoticeRecipients: jest.fn(async () => []),
    getActiveHiatusReminders: jest.fn(async () => []),
    getUserContactAndForfeitedCents: jest.fn(async () => ({
      email: 'member@example.com',
      phone: '+17605550199',
      forfeitedCommissionCents: 4800
    }))
  };
}

describe('masterCronWithNotices helpers', () => {
  it('shifts UTC year-months across year boundaries and resolves next month first date', () => {
    const janFirst = new Date('2027-01-01T00:00:00.000Z');
    expect(shiftYearMonthUtc(janFirst, 0)).toBe('2027-01');
    expect(shiftYearMonthUtc(janFirst, -1)).toBe('2026-12');
    expect(getNextMonthFirstDateUtc('2026-12')).toBe('2027-01-01');
  });
});

describe('createFirstOfMonthCronHandler', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-01T00:05:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('passes both email and phone for audit notices and hiatus reminders and tracks email/SMS counts separately', async () => {
    const notifications = createMockNotifications();
    const lookup = createMockLookup();
    const runFirstOfMonthCore = jest.fn(async () => undefined);

    lookup.getAuditNoticeRecipients.mockResolvedValueOnce([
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
        firstName: 'Sam',
        email: 'prime.emailonly@example.com',
        phone: null,
        strikeCount: 0,
        collectionMonth: '2026-11',
        payoutDeliveryDateUtc: '2027-01-01'
      },
      {
        userId: 103,
        firstName: null,
        email: null,
        phone: null,
        strikeCount: 2,
        collectionMonth: '2026-11',
        payoutDeliveryDateUtc: '2027-01-01'
      }
    ]);
    lookup.getActiveHiatusReminders.mockResolvedValueOnce([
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

    const runFirstOfMonth = createFirstOfMonthCronHandler({
      notifications,
      lookup,
      runFirstOfMonthCore
    });
    const summary = await runFirstOfMonth(new Date('2026-12-01T00:05:00.000Z'));

    expect(runFirstOfMonthCore).toHaveBeenCalledTimes(1);
    expect(runFirstOfMonthCore).toHaveBeenCalledWith({
      runDateUtc: '2026-12-01T00:05:00.000Z',
      currentMonth: '2026-12',
      previousMonth: '2026-11'
    });
    expect(notifications.sendFirstOfMonthAuditNotice).toHaveBeenCalledTimes(2);
    expect(notifications.sendFirstOfMonthAuditNotice).toHaveBeenNthCalledWith(1, {
      email: 'forger@example.com',
      phone: '+17605550101',
      userId: 101,
      firstName: 'Jordan',
      auditMonth: '2026-12',
      strikeCount: 1,
      collectionMonth: '2026-11',
      payoutDeliveryDateUtc: '2027-01-01',
      hiatusGraceDeadlineUtc: '2026-12-02T00:05:00.000Z'
    });
    expect(notifications.sendFirstOfMonthAuditNotice).toHaveBeenNthCalledWith(2, {
      email: 'prime.emailonly@example.com',
      phone: undefined,
      userId: 102,
      firstName: 'Sam',
      auditMonth: '2026-12',
      strikeCount: 0,
      collectionMonth: '2026-11',
      payoutDeliveryDateUtc: '2027-01-01',
      hiatusGraceDeadlineUtc: '2026-12-02T00:05:00.000Z'
    });
    expect(notifications.sendHiatusBacklogReminder).toHaveBeenCalledTimes(1);
    expect(notifications.sendHiatusBacklogReminder).toHaveBeenCalledWith({
      email: 'hiatus.user@example.com',
      phone: '+17605550205',
      userId: 205,
      firstName: 'Casey',
      targetAuditMonth: '2026-12',
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z',
      deferredCommissionDollars: 32.5
    });
    expect(summary).toEqual({
      auditMonth: '2026-12',
      auditEmailsSent: 2,
      auditSmsSent: 1,
      hiatusEmailsSent: 1,
      hiatusSmsSent: 1
    });
  });

  it('does not increment counters when email or SMS delivery returns sent: false', async () => {
    const notifications = createMockNotifications();
    const lookup = createMockLookup();
    notifications.sendFirstOfMonthAuditNotice.mockResolvedValueOnce({
      email: { sent: false, error: 'Missing RESEND_API_KEY' },
      sms: { sent: false, error: 'SMS provider disabled' }
    });
    lookup.getAuditNoticeRecipients.mockResolvedValueOnce([
      {
        userId: 101,
        email: 'forger@example.com',
        phone: '+17605550101',
        collectionMonth: '2026-11',
        payoutDeliveryDateUtc: '2027-01-01'
      }
    ]);

    const runFirstOfMonth = createFirstOfMonthCronHandler({
      notifications,
      lookup
    });
    const summary = await runFirstOfMonth(new Date('2026-12-01T00:05:00.000Z'));

    expect(summary).toEqual({
      auditMonth: '2026-12',
      auditEmailsSent: 0,
      auditSmsSent: 0,
      hiatusEmailsSent: 0,
      hiatusSmsSent: 0
    });
  });
});

describe('createSeventhOfMonthCronHandler', () => {
  it('sends strike notices for every strike event and skips users with no contact channels', async () => {
    const notifications = createMockNotifications();
    const lookup = createMockLookup();
    lookup.getUserContactAndForfeitedCents
      .mockResolvedValueOnce({
        firstName: 'Ava',
        email: 'strike1@example.com',
        phone: null,
        forfeitedCommissionCents: 800
      })
      .mockResolvedValueOnce({
        firstName: 'Ben',
        email: 'strike2@example.com',
        phone: '+17605550502',
        forfeitedCommissionCents: 2400
      })
      .mockResolvedValueOnce({
        firstName: 'Riley',
        email: 'strike3@example.com',
        phone: '+17605550503',
        forfeitedCommissionCents: 6400
      })
      .mockResolvedValueOnce({
        firstName: null,
        email: null,
        phone: '+17605550504',
        forfeitedCommissionCents: 1600
      })
      .mockResolvedValueOnce({
        firstName: null,
        email: null,
        phone: null,
        forfeitedCommissionCents: 1200
      });

    const notifyStrikeUsers = createSeventhOfMonthCronHandler({
      notifications,
      lookup
    });
    const result = await notifyStrikeUsers([
      {
        userId: 501,
        collectionMonth: '2026-11',
        newStrikeCount: 1,
        revokedWaiverPermanently: false
      },
      {
        userId: 502,
        collectionMonth: '2026-11',
        newStrikeCount: 2,
        revokedWaiverPermanently: false
      },
      {
        userId: 503,
        collectionMonth: '2026-11',
        newStrikeCount: 3,
        revokedWaiverPermanently: true
      },
      {
        userId: 504,
        collectionMonth: '2026-11',
        newStrikeCount: 3,
        revokedWaiverPermanently: true
      },
      {
        userId: 505,
        collectionMonth: '2026-11',
        newStrikeCount: 3,
        revokedWaiverPermanently: true
      }
    ]);

    expect(lookup.getUserContactAndForfeitedCents).toHaveBeenCalledTimes(5);
    expect(notifications.sendThreeStrikeWaiverRevokedAlert).toHaveBeenCalledTimes(
      4
    );
    expect(notifications.sendThreeStrikeWaiverRevokedAlert).toHaveBeenNthCalledWith(
      1,
      {
        email: 'strike1@example.com',
        phone: undefined,
        userId: 501,
        firstName: 'Ava',
        auditMonth: '2026-12',
        collectionMonth: '2026-11',
        strikeCount: 1,
        forfeitedCommissionDollars: 8
      }
    );
    expect(notifications.sendThreeStrikeWaiverRevokedAlert).toHaveBeenNthCalledWith(
      3,
      {
        email: 'strike3@example.com',
        phone: '+17605550503',
        userId: 503,
        firstName: 'Riley',
        auditMonth: '2026-12',
        collectionMonth: '2026-11',
        strikeCount: 3,
        forfeitedCommissionDollars: 64
      }
    );
    expect(notifications.sendThreeStrikeWaiverRevokedAlert).toHaveBeenNthCalledWith(
      4,
      {
        email: undefined,
        phone: '+17605550504',
        userId: 504,
        firstName: undefined,
        auditMonth: '2026-12',
        collectionMonth: '2026-11',
        strikeCount: 3,
        forfeitedCommissionDollars: 16
      }
    );
    expect(result).toEqual({
      strikeEmailsSent: 3,
      strikeSmsSent: 3,
      threeStrikeEmailsSent: 1,
      threeStrikeSmsSent: 2
    });
  });
});
