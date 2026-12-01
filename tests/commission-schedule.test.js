'use strict';

const {
  getCommissionSchedule,
  getCommissionLedgerStatus
} = require('../lib/commissionSchedule');

describe('getCommissionSchedule', () => {
  it('maps November 2026 capture → Dec 1–7 audit → Jan 1 2027 payout', () => {
    const captured = new Date('2026-11-15T18:30:00.000Z');
    expect(getCommissionSchedule(captured)).toEqual({
      collectionMonth: '2026-11',
      auditWindowStartUtc: '2026-12-01T00:00:00.000Z',
      auditWindowEndUtc: '2026-12-07T23:59:59.999Z',
      payoutDeliveryUtc: '2027-01-01T00:00:00.000Z'
    });
  });

  it('rolls year when capture is in November (month+2 = January next year)', () => {
    const captured = new Date(Date.UTC(2026, 10, 1, 0, 0, 0, 0)); // Nov 1
    const schedule = getCommissionSchedule(captured);
    expect(schedule.collectionMonth).toBe('2026-11');
    expect(schedule.payoutDeliveryUtc).toBe('2027-01-01T00:00:00.000Z');
  });

  it('rolls year when capture is in December', () => {
    const captured = new Date('2026-12-31T23:59:59.000Z');
    expect(getCommissionSchedule(captured)).toEqual({
      collectionMonth: '2026-12',
      auditWindowStartUtc: '2027-01-01T00:00:00.000Z',
      auditWindowEndUtc: '2027-01-07T23:59:59.999Z',
      payoutDeliveryUtc: '2027-02-01T00:00:00.000Z'
    });
  });

  it('uses UTC calendar month, not local timezone', () => {
    // Late evening Nov 30 US could be Dec 1 UTC — we key off UTC
    const captured = new Date('2026-11-30T23:00:00.000Z');
    expect(getCommissionSchedule(captured).collectionMonth).toBe('2026-11');
  });

  it('rejects invalid dates', () => {
    expect(() => getCommissionSchedule(new Date('nope'))).toThrow(TypeError);
    expect(() => getCommissionSchedule(null)).toThrow(TypeError);
  });
});

describe('getCommissionLedgerStatus', () => {
  const captured = new Date('2026-11-15T12:00:00.000Z');

  it('CLEARING before audit window ends', () => {
    expect(
      getCommissionLedgerStatus(captured, new Date('2026-12-07T12:00:00.000Z'))
    ).toBe('CLEARING');
  });

  it('APPROVED_FOR_PAYOUT after audit end and before payout delivery', () => {
    expect(
      getCommissionLedgerStatus(captured, new Date('2026-12-08T00:00:00.000Z'))
    ).toBe('APPROVED_FOR_PAYOUT');
  });

  it('PAID on or after payout delivery date', () => {
    expect(
      getCommissionLedgerStatus(captured, new Date('2027-01-01T00:00:00.000Z'))
    ).toBe('PAID');
  });
});
