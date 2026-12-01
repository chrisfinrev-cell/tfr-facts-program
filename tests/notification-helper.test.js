'use strict';

const {
  createNotificationHelper,
  EMAIL_COURTESY_TEXT
} = require('../lib/createNotificationHelper');

describe('createNotificationHelper', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('sends audit email + SMS with courtesy footers and channel idempotency keys', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email_1' })
    }));
    const sendSms = jest.fn(async () => ({
      sent: true,
      messageId: 'sms_1'
    }));

    const helper = createNotificationHelper({
      resendApiKey: 're_test',
      fromEmail: 'FACTS Money <notices@factsmoney.com>',
      portalBaseUrl: 'https://factsmoney.com',
      sendSms
    });

    const result = await helper.sendFirstOfMonthAuditNotice({
      email: 'user@example.com',
      phone: '+15551234567',
      userId: 42,
      firstName: 'Alex',
      auditMonth: '2026-12',
      strikeCount: 1,
      collectionMonth: '2026-11',
      payoutDeliveryDateUtc: '2027-01-01',
      hiatusGraceDeadlineUtc: '2026-12-02T00:05:00.000Z'
    });

    expect(result.email).toEqual({ sent: true, emailId: 'email_1' });
    expect(result.sms).toEqual({ sent: true, messageId: 'sms_1' });

    const emailBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(emailBody.text).toContain('Hi Alex,');
    expect(emailBody.text).toContain(
      'Your FACTS Money audit window for 2026-12 is open'
    );
    expect(emailBody.text).toContain('Current Audit Strikes: 1 of 3');
    expect(emailBody.text).toContain('$10/month Auto Mode utility fee');
    expect(emailBody.text).toContain(EMAIL_COURTESY_TEXT);
    expect(emailBody.html).toContain('Courtesy Notice Disclaimer');
    expect(global.fetch.mock.calls[0][1].headers['Idempotency-Key']).toBe(
      'audit-notice-42-2026-12-email'
    );

    expect(sendSms).toHaveBeenCalledWith(
      expect.objectContaining({
        toPhone: '+15551234567',
        idempotencyKey: 'audit-notice-42-2026-12-sms'
      })
    );
    expect(sendSms.mock.calls[0][0].body).toBe(
      'FACTS Money (2026-12): Audit window is open 1st–7th UTC (locks 7th 23:59 UTC). Strikes: 1/3. Courtesy reminder only—no delivery guarantee; does not excuse missed deadlines or 3-strike waiver revocation. Reply STOP to opt out.'
    );
  });

  it('sends hiatus SMS with collectionMonth (audit − 1) and STOP opt-out copy', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email_2' })
    }));
    const sendSms = jest.fn(async () => ({
      sent: true,
      messageId: 'sms_hiatus_1'
    }));

    const helper = createNotificationHelper({
      resendApiKey: 're_test',
      fromEmail: 'FACTS Money <notices@factsmoney.com>',
      sendSms
    });

    const result = await helper.sendHiatusBacklogReminder({
      email: 'user@example.com',
      phone: '+15551234567',
      userId: '42',
      firstName: 'Casey',
      targetAuditMonth: '2026-12',
      collectionMonth: '2026-11',
      deferredCommissionDollars: 32.5
    });

    expect(result.email.sent).toBe(true);
    expect(result.sms).toEqual({ sent: true, messageId: 'sms_hiatus_1' });
    expect(sendSms.mock.calls[0][0].body).toBe(
      'FACTS Money: 2026-12 hiatus logged; reconciles collection month 2026-11 (audit - 1). Courtesy reminder only—not a guarantee and does not excuse missed deadlines or 3-strike revocation. Reply STOP to opt out.'
    );
  });

  it('skips SMS when sendSms is not configured and returns email-only result', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email_2' })
    }));

    const helper = createNotificationHelper({
      resendApiKey: 're_test',
      fromEmail: 'FACTS Money <notices@factsmoney.com>'
    });

    const result = await helper.sendHiatusBacklogReminder({
      email: 'user@example.com',
      phone: '+15551234567',
      userId: '42',
      targetAuditMonth: '2026-12',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z',
      deferredCommissionDollars: 32.5
    });

    expect(result.email.sent).toBe(true);
    expect(result.sms).toBeUndefined();
  });

  it('returns Missing RESEND_API_KEY for email without throwing', async () => {
    const helper = createNotificationHelper({
      resendApiKey: '',
      fromEmail: 'FACTS Money <notices@factsmoney.com>'
    });

    const result = await helper.sendThreeStrikeWaiverRevokedAlert({
      email: 'user@example.com',
      userId: '42',
      collectionMonth: '2026-11',
      strikeCount: 3,
      forfeitedCommissionDollars: 64
    });

    expect(result.email).toEqual({
      sent: false,
      error: 'Missing RESEND_API_KEY'
    });
  });

  it('branches strike email/SMS copy for strike 1 vs strike 3', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email_strike' })
    }));
    const sendSms = jest.fn(async () => ({
      sent: true,
      messageId: 'sms_strike'
    }));

    const helper = createNotificationHelper({
      resendApiKey: 're_test',
      fromEmail: 'FACTS Money <notices@factsmoney.com>',
      portalBaseUrl: 'https://factsmoney.com',
      sendSms
    });

    await helper.sendThreeStrikeWaiverRevokedAlert({
      email: 'user@example.com',
      phone: '+15551234567',
      userId: '42',
      firstName: 'Ava',
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      strikeCount: 1
    });
    const strike1 = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(strike1.text).toContain('Strike 1 of 3');
    expect(strike1.text).toContain('2 strike(s) remaining');
    expect(strike1.text).not.toContain('PERMANENT WAIVER REVOCATION');
    expect(sendSms.mock.calls[0][0].body).toBe(
      'FACTS Money: Strike 1/3 for 2026-12; CLEARING commissions forfeited. Courtesy notice only—no guarantee; does not excuse missed deadlines or revocations. Reply STOP to opt out.'
    );

    await helper.sendThreeStrikeWaiverRevokedAlert({
      email: 'user@example.com',
      phone: '+15551234567',
      userId: '42',
      firstName: 'Riley',
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      strikeCount: 3
    });
    const strike3 = JSON.parse(global.fetch.mock.calls[1][1].body);
    expect(strike3.text).toContain('PERMANENT WAIVER REVOCATION (STRIKE 3 REACHED)');
    expect(strike3.text).toContain('$10/month Auto Mode utility fee');
    expect(sendSms.mock.calls[1][0].body).toBe(
      'FACTS Money: Strike 3/3 for 2026-12; CLEARING commissions forfeited. Subscription waiver is PERMANENTLY REVOKED at Strike 3. Courtesy notice only—no guarantee; does not excuse missed deadlines or revocations. Reply STOP to opt out.'
    );
  });
});
