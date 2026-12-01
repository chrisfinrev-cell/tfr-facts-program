'use client';

import { Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import CheckoutTermsDisclosure from '@/components/CheckoutTermsDisclosure';

const PLAN_CATALOG: Record<
  string,
  { planName: string; monthlyPriceDollars: number }
> = {
  individual_pro: { planName: 'Individual Pro', monthlyPriceDollars: 25 },
  tfr_pro: { planName: 'TFR Pro / Family', monthlyPriceDollars: 25 },
  business_bundle: { planName: 'Business Bundle', monthlyPriceDollars: 49 },
  tfr_elite: { planName: 'TFR Elite', monthlyPriceDollars: 99 }
};

function CheckoutInner() {
  const params = useSearchParams();
  const planKey = params.get('plan') || 'individual_pro';
  const includeAutoMode = params.get('autoMode') === '1';
  const plan = PLAN_CATALOG[planKey] || PLAN_CATALOG.individual_pro;

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const returnToPricing = useMemo(() => '/pricing.html', []);

  async function onConfirmAndSubscribe(acceptance: {
    acceptedTerms: true;
    acceptedAtUtc: string;
    termsVersion: string;
    smsCourtesyOptIn: boolean;
    phoneE164: string | null;
  }) {
    setIsSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/billing/checkout-terms-accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          ...acceptance,
          termsAccepted: true,
          planKey,
          includeAutoModeUtility: includeAutoMode,
          monthlyPriceDollars: plan.monthlyPriceDollars
        })
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Unable to record terms acceptance.');
      }
      const data = await res.json();
      if (data.checkoutUrl) {
        window.location.assign(data.checkoutUrl);
        return;
      }
      window.location.assign(
        `${returnToPricing}?plan=${encodeURIComponent(planKey)}&terms=${encodeURIComponent(acceptance.termsVersion)}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed.');
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <>
      <header className="mb-8">
        <p className="text-sm uppercase tracking-wide text-slate-400">Checkout</p>
        <h1 className="text-3xl font-semibold text-white">Confirm your plan</h1>
        <p className="mt-1 text-slate-400">
          Affirmative consent required before billing begins.
        </p>
      </header>

      <CheckoutTermsDisclosure
        planName={plan.planName}
        monthlyPriceDollars={plan.monthlyPriceDollars}
        includeAutoModeUtility={includeAutoMode}
        isSubmitting={isSubmitting}
        onConfirmAndSubscribe={onConfirmAndSubscribe}
      />

      {error ? (
        <p role="alert" className="mt-4 text-sm text-red-400">
          {error}
        </p>
      ) : null}
    </>
  );
}

export default function CheckoutPage() {
  return (
    <AppShell>
      <main className="mx-auto w-full max-w-3xl px-4 py-10 md:px-8">
        <Suspense
          fallback={
            <p className="text-sm text-slate-400">Loading checkout…</p>
          }
        >
          <CheckoutInner />
        </Suspense>
      </main>
    </AppShell>
  );
}
