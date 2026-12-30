'use client';

import React, { useState } from 'react';

export interface CheckoutTermsState {
  termsAccepted: boolean;
  smsCourtesyOptIn: boolean;
  phoneE164: string;
}

export interface CheckoutTermsAcceptancePayload {
  acceptedTerms: true;
  acceptedAtUtc: string;
  termsVersion: string;
  smsCourtesyOptIn: boolean;
  phoneE164: string | null;
}

export interface CheckoutTermsDisclosureProps {
  planName: string;
  monthlyPriceDollars: number;
  includeAutoModeUtility?: boolean;
  isSubmitting?: boolean;
  onConfirmAndSubscribe: (
    acceptancePayload: CheckoutTermsAcceptancePayload
  ) => Promise<void> | void;
  termsVersion?: string;
  initialSmsOptIn?: boolean;
  initialPhoneE164?: string;
  onChange?: (state: CheckoutTermsState) => void;
  onAcceptChange?: (accepted: boolean) => void;
  disabled?: boolean;
}

function normalizePhoneE164(value: string): string {
  return value.replace(/[^\d+]/g, '').trim();
}

export default function CheckoutTermsDisclosure({
  planName,
  monthlyPriceDollars,
  includeAutoModeUtility = false,
  isSubmitting = false,
  onConfirmAndSubscribe,
  termsVersion = '2026-11-v2',
  initialSmsOptIn = false,
  initialPhoneE164 = '',
  onChange,
  onAcceptChange,
  disabled = false
}: CheckoutTermsDisclosureProps) {
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [smsCourtesyOptIn, setSmsCourtesyOptIn] = useState(initialSmsOptIn);
  const [phoneE164, setPhoneE164] = useState(initialPhoneE164);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [showFullTermsModal, setShowFullTermsModal] = useState(false);

  const totalMonthlyRecurring = includeAutoModeUtility
    ? monthlyPriceDollars + 10
    : monthlyPriceDollars;

  const formDisabled = disabled || isSubmitting;

  const emitChange = (
    nextTermsAccepted: boolean,
    nextSmsOptIn: boolean,
    nextPhone: string
  ) => {
    onChange?.({
      termsAccepted: nextTermsAccepted,
      smsCourtesyOptIn: nextSmsOptIn,
      phoneE164: nextPhone
    });
    onAcceptChange?.(nextTermsAccepted);
  };

  const handleTermsToggle = (checked: boolean) => {
    setTermsAccepted(checked);
    if (checked) setValidationError(null);
    emitChange(checked, smsCourtesyOptIn, phoneE164);
  };

  const handleSmsOptInToggle = (checked: boolean) => {
    setSmsCourtesyOptIn(checked);
    emitChange(termsAccepted, checked, phoneE164);
  };

  const handlePhoneChange = (value: string) => {
    setPhoneE164(value);
    emitChange(termsAccepted, smsCourtesyOptIn, value);
  };

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!termsAccepted) {
      setValidationError(
        'Please check the box to agree to the 1st-of-the-month billing, No Refunds, and audit/payout terms before subscribing.'
      );
      return;
    }

    const normalizedPhone = normalizePhoneE164(phoneE164);
    if (smsCourtesyOptIn) {
      if (!normalizedPhone || !/^\+[1-9]\d{7,14}$/.test(normalizedPhone)) {
        setValidationError(
          'Enter a valid mobile number in E.164 format (e.g., +17605550199) to enable courtesy SMS.'
        );
        return;
      }
    }

    setValidationError(null);
    await onConfirmAndSubscribe({
      acceptedTerms: true,
      acceptedAtUtc: new Date().toISOString(),
      termsVersion,
      smsCourtesyOptIn,
      phoneE164: smsCourtesyOptIn ? normalizedPhone : null
    });
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="max-w-2xl rounded-xl border border-facts-line bg-facts-card p-6"
      noValidate
      aria-label="Checkout Terms and Disclosures"
    >
      <div className="border-b border-facts-line pb-4">
        <h2 className="text-lg font-semibold text-white">
          Review Subscription &amp; Billing Terms
        </h2>
        <div className="mt-2 flex flex-wrap items-baseline justify-between gap-2 text-sm text-slate-300">
          <span>
            Plan: <strong className="font-semibold text-white">{planName}</strong>
            {includeAutoModeUtility && ' + Auto Mode Utility ($10.00/mo)'}
          </span>
          <span className="text-base font-bold text-white">
            ${totalMonthlyRecurring.toFixed(2)} / month
          </span>
        </div>
      </div>

      <div className="mt-4 rounded-lg border border-facts-line bg-slate-950/50 p-4 text-xs leading-relaxed text-slate-300">
        <p className="font-semibold uppercase tracking-wide text-slate-100">
          Required Terms &amp; Operational Disclosures
        </p>
        <ul className="mt-2.5 list-disc space-y-2 pl-4">
          <li>
            <strong className="text-slate-100">
              Billing Cycle, No Refunds &amp; End-of-Month Cancellation:
            </strong>{' '}
            Recurring charges occur on the <strong>1st of each month (UTC)</strong>. All
            charges are <strong>final and non-refundable except where required by law</strong>.
            Canceling a subscription stops future renewals. Access continues through the end
            of the already-paid billing period.
          </li>
          <li>
            <strong className="text-slate-100">Auto Mode Utility Fee ($10/month):</strong>{' '}
            Automated execution requires a separate{' '}
            <strong>$10/month Auto Mode utility fee</strong> (excluded from affiliate
            commissions) and is not included free with any cohort or subscription waiver.
            {includeAutoModeUtility
              ? ' This fee is included in your checkout total above.'
              : ' If you enable Auto Mode later, this fee applies separately.'}
          </li>
          <li>
            <strong className="text-slate-100">
              Zero Custody &amp; Read-Only Connectivity:
            </strong>{' '}
            The platform operates a zero-custody instruction-generation model, uses
            read-only account connectivity/verification, and does not hold or custody user
            funds directly.
          </li>
          <li>
            <strong className="text-slate-100">
              Reconciliation Windows, Hiatus Mode &amp; 3-Strike Policy:
            </strong>{' '}
            Reconciliation audits run on the <strong>1st–7th (UTC)</strong>. Hiatus Mode
            (up to 30 days) must be requested before the 1st UTC or within a strict 24-hour
            post-notice grace window, with backlogs reconciled before{' '}
            <strong>00:00:00.000Z on the 1st of the following month</strong>. Reaching{' '}
            <strong>3 strikes</strong> permanently revokes any subscription fee waiver and
            forfeits pending clearing commissions for the missed cycle.
          </li>
          <li>
            <strong className="text-slate-100">
              Courtesy Notices Are Not a Company Obligation:
            </strong>{' '}
            Any email, SMS/text message, or reminder regarding audit windows, Hiatus Mode
            deadlines, billing dates, or payout schedules is provided strictly as a{' '}
            <strong>courtesy</strong>. Delivery, timing, or receipt is not guaranteed, and
            the company has no obligation to remind or keep users compliant. Delayed,
            missed, or spam-filtered notices do not excuse missed deadlines, waive strikes
            or waiver revocations, or extend cutoff windows.
          </li>
          <li>
            <strong className="text-slate-100">Payout Schedule:</strong> Commissions
            collected in a calendar month clear the following month, lock after the{' '}
            <strong>1st–7th (UTC) audit</strong>, and pay out on the{' '}
            <strong>1st of the month after that</strong> (e.g., November payments are
            audited Dec 1–7 and delivered Jan 1).
          </li>
        </ul>
        <div className="mt-3 border-t border-facts-line pt-2.5">
          <button
            type="button"
            onClick={() => setShowFullTermsModal(true)}
            className="font-medium text-sky-300 underline underline-offset-2 hover:text-sky-200"
          >
            Read full Terms of Service &amp; Payout Schedule
          </button>
        </div>
      </div>

      <div className="mt-4 space-y-4">
        <label className="flex cursor-pointer items-start gap-3 select-none">
          <input
            type="checkbox"
            checked={termsAccepted}
            disabled={formDisabled}
            onChange={(e) => handleTermsToggle(e.target.checked)}
            required
            aria-invalid={Boolean(validationError)}
            className="mt-0.5 h-4 w-4 rounded border-slate-600 accent-sky-400"
          />
          <span className="text-xs leading-snug text-slate-200">
            <strong>Required:</strong> I acknowledge and agree to these terms, including
            the No Refunds policy, 1st-of-month UTC billing and reconciliation rules, and
            that email/text reminders are a courtesy only and not a company obligation.
          </span>
        </label>

        <div className="space-y-2.5 border-t border-facts-line pt-4">
          <label className="flex cursor-pointer items-start gap-3 select-none">
            <input
              type="checkbox"
              checked={smsCourtesyOptIn}
              disabled={formDisabled}
              onChange={(e) => handleSmsOptInToggle(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-600 accent-sky-400"
            />
            <span className="text-xs leading-snug text-slate-300">
              <strong className="text-slate-100">Optional:</strong> Send me courtesy
              SMS/text reminders for audit windows, Hiatus Mode deadlines, and 3-strike
              alerts. Message &amp; data rates may apply; reply STOP to opt out. SMS
              reminders are a courtesy only, not a company obligation or delivery
              guarantee, and do not excuse missed deadlines.
            </span>
          </label>

          {smsCourtesyOptIn && (
            <div className="pl-7">
              <label
                htmlFor="checkout-sms-phone"
                className="mb-1 block text-xs font-medium text-slate-300"
              >
                Mobile Number (E.164 format, e.g., +17605550199)
              </label>
              <input
                id="checkout-sms-phone"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder="+17605550199"
                value={phoneE164}
                disabled={formDisabled}
                onChange={(e) => handlePhoneChange(e.target.value)}
                className="w-full rounded-lg border border-facts-line bg-slate-950/60 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500"
                aria-describedby="checkout-sms-phone-help"
              />
              <p id="checkout-sms-phone-help" className="mt-1 text-[11px] text-slate-500">
                Include country code. Used only for optional courtesy SMS if opted in.
              </p>
            </div>
          )}
        </div>

        {validationError && (
          <p role="alert" className="text-xs font-medium text-red-400">
            {validationError}
          </p>
        )}
      </div>

      <div className="mt-5">
        <button
          type="submit"
          disabled={formDisabled}
          className="w-full rounded-lg bg-sky-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isSubmitting
            ? 'Processing Subscription...'
            : `Agree & Subscribe ($${totalMonthlyRecurring.toFixed(2)}/mo)`}
        </button>
      </div>

      {showFullTermsModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="full-terms-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4"
        >
          <div className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-xl border border-facts-line bg-facts-card p-6 shadow-xl">
            <div className="flex items-center justify-between border-b border-facts-line pb-3">
              <h3
                id="full-terms-modal-title"
                className="text-base font-semibold text-white"
              >
                Billing, Cancellation &amp; Payout Terms ({termsVersion})
              </h3>
              <button
                type="button"
                onClick={() => setShowFullTermsModal(false)}
                className="rounded-md px-2 py-1 text-xs font-medium text-slate-300 hover:bg-slate-800"
              >
                Close
              </button>
            </div>
            <div className="mt-4 space-y-3 text-xs leading-relaxed text-slate-300">
              <p>
                <strong className="text-slate-100">1. 1st-of-the-Month Billing:</strong>{' '}
                Recurring charges process on the 1st of each calendar month (UTC). Any
                separate $10.00/mo Auto Mode utility fee covers automated transfer
                orchestration and is excluded from affiliate commission calculations.
              </p>
              <p>
                <strong className="text-slate-100">2. No Refunds &amp; Cancellation:</strong>{' '}
                All charges are final and non-refundable except where required by law.
                Canceling a subscription stops future renewals. Access continues through the
                end of the already-paid billing period.
              </p>
              <p>
                <strong className="text-slate-100">3. 1st–7th Audit &amp; Strikes:</strong>{' '}
                Monthly ledger reconciliation must be completed between the 1st and 7th
                (UTC). Missing the deadline without an approved pause logs a strike and
                forfeits that period&apos;s pending commission payout. Three (3) strikes
                permanently revoke any subscription waiver.
              </p>
              <p>
                <strong className="text-slate-100">4. Payout Clearing Schedule:</strong>{' '}
                Payments collected during Month 1 are audited between the 1st and 7th of
                Month 2 and paid out on the 1st of Month 3 (UTC).
              </p>
              <p>
                <strong className="text-slate-100">5. Courtesy Notices:</strong> Email and
                SMS reminders are optional conveniences only. They are not a company
                obligation or delivery guarantee and never extend deadlines or waive
                strikes.
              </p>
              <p className="text-slate-500">Terms version: {termsVersion}</p>
            </div>
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setShowFullTermsModal(false)}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </form>
  );
}
