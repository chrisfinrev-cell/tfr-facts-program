'use client';

import React, { useState } from 'react';

export type AutoModeBillingMethod = 'system_auto' | 'alternative_payment';

export interface AutoModeBillingProps {
  initialMethod?: AutoModeBillingMethod;
  isAutoModeActive: boolean;
  lastCapturedAmountDollars?: number;
  onSaveMethod: (method: AutoModeBillingMethod) => Promise<void>;
  onStartAlternativePayment: () => Promise<{
    checkoutUrl?: string;
    paidAndCaptured?: boolean;
  }>;
}

export default function AutoModeBillingSettings({
  initialMethod = 'system_auto',
  isAutoModeActive,
  lastCapturedAmountDollars = 0,
  onSaveMethod,
  onStartAlternativePayment
}: AutoModeBillingProps) {
  const [selectedMethod, setSelectedMethod] =
    useState<AutoModeBillingMethod>(initialMethod);
  const [isSaving, setIsSaving] = useState(false);
  const [isPayingAlt, setIsPayingAlt] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSelectMethod(method: AutoModeBillingMethod) {
    setSelectedMethod(method);
    setStatusMessage(null);
    setErrorMessage(null);
    setIsSaving(true);
    try {
      await onSaveMethod(method);
      setStatusMessage(
        method === 'system_auto'
          ? 'Saved: The $10.00/month Auto Mode utility fee will be included on your statement cycle.'
          : 'Saved: Automatic statement deduction is off. Use the Pay Another Way option below to settle the $10.00 utility fee.'
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Unable to save your billing preference right now.'
      );
    } finally {
      setIsSaving(false);
    }
  }

  async function handleAlternativePaymentClick() {
    setStatusMessage(null);
    setErrorMessage(null);
    setIsPayingAlt(true);
    try {
      const result = await onStartAlternativePayment();
      if (result.checkoutUrl) {
        window.location.assign(result.checkoutUrl);
        return;
      }
      if (result.paidAndCaptured) {
        setStatusMessage(
          'Payment captured. Your $10.00/month Auto Mode utility fee is settled and Auto Mode is active.'
        );
      } else {
        setStatusMessage(
          'Alternative payment initiated. Auto Mode will activate as soon as the $10.00 payment is captured.'
        );
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Could not start the alternative payment flow.'
      );
    } finally {
      setIsPayingAlt(false);
    }
  }

  return (
    <section
      aria-labelledby="auto-mode-billing-heading"
      className="rounded-xl border border-facts-line bg-facts-card p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-facts-line pb-4">
        <div>
          <h2
            id="auto-mode-billing-heading"
            className="text-lg font-semibold text-white"
          >
            Auto Mode Utility Billing ($10.00 / month)
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Covers automated transfer orchestration. This $10.00 monthly utility
            fee is separate from your core subscription and is excluded from
            affiliate commissions.
          </p>
        </div>
        <span
          className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-medium ${
            isAutoModeActive
              ? 'bg-emerald-500/10 text-emerald-300 ring-1 ring-inset ring-emerald-500/30'
              : 'bg-amber-500/10 text-amber-200 ring-1 ring-inset ring-amber-500/30'
          }`}
        >
          {isAutoModeActive ? 'Auto Mode Active' : 'Auto Mode Inactive'}
        </span>
      </div>

      <div
        className="mt-5 space-y-3"
        role="radiogroup"
        aria-label="Choose how to pay Auto Mode"
      >
        <label
          className={`flex cursor-pointer items-start gap-3 rounded-lg border p-4 transition ${
            selectedMethod === 'system_auto'
              ? 'border-sky-500/50 bg-slate-900/60'
              : 'border-facts-line hover:border-slate-500'
          }`}
        >
          <input
            type="radio"
            name="autoModeBillingMethod"
            value="system_auto"
            checked={selectedMethod === 'system_auto'}
            disabled={isSaving}
            onChange={() => handleSelectMethod('system_auto')}
            className="mt-1 h-4 w-4 accent-sky-400"
          />
          <div className="flex-1">
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium text-white">
                Let the system take it on my statement
              </span>
              <span className="shrink-0 text-sm font-semibold text-slate-200">
                $10.00/mo
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Automatically includes the $10.00 Auto Mode utility line item on
              your billing statement. Once captured, automated transfers stay
              enabled.
            </p>
          </div>
        </label>

        <label
          className={`flex cursor-pointer items-start gap-3 rounded-lg border p-4 transition ${
            selectedMethod === 'alternative_payment'
              ? 'border-sky-500/50 bg-slate-900/60'
              : 'border-facts-line hover:border-slate-500'
          }`}
        >
          <input
            type="radio"
            name="autoModeBillingMethod"
            value="alternative_payment"
            checked={selectedMethod === 'alternative_payment'}
            disabled={isSaving}
            onChange={() => handleSelectMethod('alternative_payment')}
            className="mt-1 h-4 w-4 accent-sky-400"
          />
          <div className="flex-1">
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium text-white">Pay another way</span>
              <span className="shrink-0 text-sm font-semibold text-slate-200">
                $10.00/mo
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Opt out of automatic statement deduction and settle the $10.00
              utility fee separately (such as through a separate checkout link
              or an alternate payment method).
            </p>
            {selectedMethod === 'alternative_payment' && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-facts-line bg-slate-950/50 p-3">
                <div className="text-xs text-slate-300">
                  Current period captured utility:{' '}
                  <strong className="font-semibold text-white">
                    ${lastCapturedAmountDollars.toFixed(2)}
                  </strong>
                </div>
                <button
                  type="button"
                  onClick={handleAlternativePaymentClick}
                  disabled={isPayingAlt || isSaving}
                  className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isPayingAlt ? 'Opening Payment...' : 'Pay $10.00 Another Way'}
                </button>
              </div>
            )}
          </div>
        </label>
      </div>

      {isSaving && (
        <p className="mt-3 text-xs text-slate-500">Saving billing preference...</p>
      )}
      {statusMessage && (
        <div
          role="status"
          className="mt-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200"
        >
          {statusMessage}
        </div>
      )}
      {errorMessage && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-200"
        >
          {errorMessage}
        </div>
      )}
    </section>
  );
}
