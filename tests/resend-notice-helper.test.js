'use strict';

const {
  createResendNoticeHelper,
  escapeHtml,
  COURTESY_TEXT_NOTE
} = require('../lib/createResendNoticeHelper');

describe('escapeHtml', () => {
  it('escapes reserved HTML characters', () => {
    expect(escapeHtml(`<&"'`)).toBe('&lt;&amp;&quot;&#39;');
  });
});

describe('createResendNoticeHelper', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('skips send when RESEND_API_KEY is missing', async () => {
    const helper = createResendNoticeHelper({
      apiKey: '',
      fromAddress: 'FACTS Money <notices@factsmoney.com>',
      portalBaseUrl: 'https://factsmoney.com'
    });

    const result = await helper.sendFirstOfMonthAuditNotice({
      to: 'user@example.com',
      userId: '42',
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      payoutDeliveryDateUtc: '2027-01-01',
      hiatusGraceDeadlineUtc: '2026-12-02T06:00:00.000Z'
    });

    expect(result).toEqual({
      sent: false,
      error: 'Missing RESEND_API_KEY'
    });
  });

  it('sends audit notice with idempotency key and portal links', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email_audit_1' })
    }));

    const helper = createResendNoticeHelper({
      apiKey: 're_test',
      fromAddress: 'FACTS Money <notices@factsmoney.com>',
      replyToAddress: 'support@factsmoney.com',
      portalBaseUrl: 'https://factsmoney.com/'
    });

    const result = await helper.sendFirstOfMonthAuditNotice({
      to: 'user@example.com',
      userId: 42,
      auditMonth: '2026-12',
      collectionMonth: '2026-11',
      payoutDeliveryDateUtc: '2027-01-01',
      hiatusGraceDeadlineUtc: '2026-12-02T06:00:00.000Z'
    });

    expect(result).toEqual({ sent: true, emailId: 'email_audit_1' });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer re_test',
          'Idempotency-Key': 'audit-notice-42-2026-12-email'
        })
      })
    );

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.from).toBe('FACTS Money <notices@factsmoney.com>');
    expect(body.reply_to).toBe('support@factsmoney.com');
    expect(body.subject).toContain('2026-12');
    expect(body.text).toContain(
      'https://factsmoney.com/reconcile?month=2026-12'
    );
    expect(body.text).toContain(COURTESY_TEXT_NOTE);
    expect(body.text).toContain('Current Audit Strikes: 0 of 3');
    expect(body.html).toContain('Confirm Audit Details');
    expect(body.html).toContain('Courtesy Notice Disclaimer');
  });

  it('sends hiatus backlog reminder with deferred amount', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email_hiatus_1' })
    }));

    const helper = createResendNoticeHelper({
      apiKey: 're_test',
      fromAddress: 'FACTS Money <notices@factsmoney.com>',
      portalBaseUrl: 'https://factsmoney.com'
    });

    const result = await helper.sendHiatusBacklogReminder({
      to: 'user@example.com',
      userId: '42',
      firstName: 'Casey',
      targetAuditMonth: '2026-12',
      collectionMonth: '2026-11',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z',
      deferredCommissionDollars: 24
    });

    expect(result.sent).toBe(true);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.subject).toContain('2026-12');
    expect(body.text).toContain('Hi Casey,');
    expect(body.text).toContain(
      'reconcile against collection month 2026-11'
    );
    expect(body.text).toContain('7th-of-month (23:59 UTC)');
    expect(body.text).toContain('hiatus=true');
    expect(global.fetch.mock.calls[0][1].headers['Idempotency-Key']).toBe(
      'hiatus-reminder-42-2026-12-email'
    );
  });

  it('sends three-strike waiver revocation alert', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 'email_strike_1' })
    }));

    const helper = createResendNoticeHelper({
      apiKey: 're_test',
      fromAddress: 'FACTS Money <notices@factsmoney.com>',
      portalBaseUrl: 'https://app.factsmoney.com'
    });

    const result = await helper.sendThreeStrikeWaiverRevokedAlert({
      to: 'user@example.com',
      userId: '42',
      firstName: 'Riley',
      collectionMonth: '2026-11',
      strikeCount: 3,
      forfeitedCommissionDollars: 59.5
    });

    expect(result).toEqual({ sent: true, emailId: 'email_strike_1' });
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.subject).toContain('Strike 3');
    expect(body.text).toContain('Hi Riley,');
    expect(body.text).toContain('Your audit for 2026-12');
    expect(body.text).toContain('PERMANENT WAIVER REVOCATION');
    expect(body.text).toContain('CLEARING commissions');
    expect(body.html).toContain('https://app.factsmoney.com/account/billing');
    expect(global.fetch.mock.calls[0][1].headers['Idempotency-Key']).toBe(
      'strike-revocation-42-2026-11-3-email'
    );
  });

  it('returns Resend API errors without throwing', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 422,
      json: async () => ({ message: 'Invalid `to` field' })
    }));

    const helper = createResendNoticeHelper({
      apiKey: 're_test',
      fromAddress: 'FACTS Money <notices@factsmoney.com>'
    });

    const result = await helper.sendHiatusBacklogReminder({
      to: 'bad',
      userId: '1',
      targetAuditMonth: '2026-12',
      reconciliationDeadlineUtc: '2027-01-01T00:00:00.000Z',
      deferredCommissionDollars: 10
    });

    expect(result).toEqual({
      sent: false,
      error: 'Invalid `to` field'
    });
  });
});
