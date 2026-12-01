'use client';

import { useCallback, useEffect, useState } from 'react';
import { Landmark } from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import AutoModeBillingSettings, {
  type AutoModeBillingMethod
} from '@/components/AutoModeBillingSettings';
import { AccountSecurity } from '@/components/AccountSecurity';
import { IdleTimeoutSetting } from '@/components/IdleTimeoutSetting';
import { PlaidLinkButton } from '@/components/PlaidLinkButton';
import { useAuth } from '@/hooks/useAuth';

type AutoModeStatus = {
  isAutoModeActive: boolean;
  paymentChoice: AutoModeBillingMethod;
  lastCapturedAmountDollars: number;
};

export default function SettingsPage() {
  const { user } = useAuth();
  const [linkedNote, setLinkedNote] = useState<string | null>(null);
  const [autoMode, setAutoMode] = useState<AutoModeStatus>({
    isAutoModeActive: false,
    paymentChoice: 'system_auto',
    lastCapturedAmountDollars: 0
  });
  const [autoModeReady, setAutoModeReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/billing/auto-mode-status', {
          credentials: 'include'
        });
        if (!res.ok) throw new Error('status unavailable');
        const data = await res.json();
        if (cancelled) return;
        setAutoMode({
          isAutoModeActive: !!data.isAutoModeActive,
          paymentChoice:
            data.method === 'alternative_payment' ||
            data.paymentChoice === 'alternative_payment'
              ? 'alternative_payment'
              : 'system_auto',
          lastCapturedAmountDollars: Number(data.lastCapturedAmountDollars) || 0
        });
      } catch {
        /* keep defaults until session/API ready */
      } finally {
        if (!cancelled) setAutoModeReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSaveMethod = useCallback(async (method: AutoModeBillingMethod) => {
    const res = await fetch('/api/billing/auto-mode-preference', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ method })
    });
    if (!res.ok) {
      throw new Error('Failed to update Auto Mode payment preference.');
    }
    setAutoMode((prev) => ({ ...prev, paymentChoice: method }));
  }, []);

  const handleStartAlternativePayment = useCallback(async () => {
    const res = await fetch('/api/billing/auto-mode-alt-pay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ amountCents: 1000, kind: 'auto_mode_utility' })
    });
    if (!res.ok) {
      throw new Error('Unable to initiate alternative $10.00 utility payment.');
    }
    const data = (await res.json()) as {
      checkoutUrl?: string;
      paidAndCaptured?: boolean;
    };
    if (data.paidAndCaptured) {
      setAutoMode((prev) => ({
        ...prev,
        isAutoModeActive: true,
        paymentChoice: 'alternative_payment',
        lastCapturedAmountDollars: 10
      }));
    }
    return data;
  }, []);

  return (
    <AppShell>
      <main className="mx-auto w-full max-w-3xl px-4 py-10 md:px-8">
        <header className="mb-8">
          <p className="text-sm uppercase tracking-wide text-slate-400">Account</p>
          <h1 className="text-3xl font-semibold text-white">Settings</h1>
          <p className="mt-1 text-slate-400">{user?.email}</p>
        </header>

        <div className="space-y-6">
          <IdleTimeoutSetting />
          <AccountSecurity />
          <section
            id="bank-accounts"
            className="rounded-xl border border-facts-line bg-facts-card p-6"
          >
            <div className="mb-4 flex items-start gap-3">
              <div className="rounded-lg bg-emerald-500/10 p-2 text-emerald-400">
                <Landmark className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-white">Bank connections</h2>
                <p className="mt-1 text-sm text-slate-400">
                  Link a checking, savings, or credit account with Plaid. Read-only —
                  FACTS never moves money or stores account/routing numbers.
                </p>
              </div>
            </div>

            <PlaidLinkButton
              onAccountLinked={() =>
                setLinkedNote(
                  'Bank linked successfully. Balances will appear after the next sync.'
                )
              }
            />

            {linkedNote ? (
              <p className="mt-3 text-sm text-emerald-300">{linkedNote}</p>
            ) : null}
          </section>

          {autoModeReady ? (
            <AutoModeBillingSettings
              initialMethod={autoMode.paymentChoice}
              isAutoModeActive={autoMode.isAutoModeActive}
              lastCapturedAmountDollars={autoMode.lastCapturedAmountDollars}
              onSaveMethod={handleSaveMethod}
              onStartAlternativePayment={handleStartAlternativePayment}
            />
          ) : (
            <section className="rounded-xl border border-facts-line bg-facts-card p-6 text-sm text-slate-400">
              Loading Auto Mode billing…
            </section>
          )}
        </div>
      </main>
    </AppShell>
  );
}
