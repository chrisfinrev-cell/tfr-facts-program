'use client';

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import PlaidLinkButton, { type PlaidLinkButtonHandle } from '@/components/PlaidLinkButton';
import { api, apiRoutes } from '@/lib/api';
import { normalizeBuckets } from '@/lib/buckets';
import type { BucketSlug } from '@/lib/types';

const BUCKET_META: Record<BucketSlug, { icon: string; label: string }> = {
  necessities: { icon: '🏠', label: 'Necessities' },
  velocity: { icon: '⚡', label: 'Velocity' },
  reserve: { icon: '🛡️', label: 'Reserve' },
  lifestyle: { icon: '🌿', label: 'Lifestyle' },
  growth: { icon: '📈', label: 'Growth' },
  legacy: { icon: '👑', label: 'Legacy' }
};

function formatUsd(amount: number): string {
  return amount.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function statusForBucket(actualPct: number, targetPct: number, notSet: boolean) {
  if (notSet) return 'Ø Not Set';
  const diff = actualPct - targetPct;
  if (Math.abs(diff) <= 2) return '✓ On Target';
  if (diff > 2) return `▲ +${diff.toFixed(1)}% Over`;
  return `▼ ${Math.abs(diff).toFixed(1)}% Under`;
}

export default function Dashboard() {
  const queryClient = useQueryClient();
  const plaidRef = useRef<PlaidLinkButtonHandle>(null);
  const [bankLinkedMsg, setBankLinkedMsg] = useState<string | null>(null);

  const bucketsQuery = useQuery({
    queryKey: ['buckets', 'dashboard'],
    queryFn: async () => {
      const { data } = await api.get(apiRoutes.buckets);
      return normalizeBuckets(data);
    },
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true
  });

  const workspacesQuery = useQuery({
    queryKey: ['workspaces', 'dashboard'],
    queryFn: async () => {
      const { data } = await api.get('/api/workspaces');
      return data as { workspaces?: Array<{ kind?: string; status?: string }> };
    },
    staleTime: 0,
    refetchOnMount: 'always'
  });

  const hasBusinessWorkspace = (workspacesQuery.data?.workspaces || []).some(
    (workspace) => workspace.kind === 'BUSINESS' && workspace.status === 'ACTIVE'
  );

  const rows = bucketsQuery.data || [];
  const loadError = bucketsQuery.isError
    ? ((bucketsQuery.error as { response?: { data?: { error?: string } }; message?: string })
        ?.response?.data?.error ||
        (bucketsQuery.error as { message?: string })?.message ||
        'Could not load bucket balances.')
    : null;

  const financials = useMemo(() => {
    const totalIncome = rows.reduce((sum, b) => sum + (b.deposited_cents || 0), 0) / 100;
    const totalExpenses = rows.reduce((sum, b) => sum + (b.spent_cents || 0), 0) / 100;
    return {
      totalIncome,
      totalExpenses,
      netBalance: totalIncome - totalExpenses
    };
  }, [rows]);

  const buckets = useMemo(() => {
    return rows.map((bucket) => {
      const meta = BUCKET_META[bucket.slug];
      const setAside = (bucket.deposited_cents || 0) / 100;
      const spent = (bucket.spent_cents || 0) / 100;
      const notSet = setAside === 0 && spent === 0;
      const actualPct =
        financials.totalIncome > 0
          ? Math.round((setAside / financials.totalIncome) * 1000) / 10
          : 0;
      const usedPct =
        setAside > 0 ? Math.round((spent / setAside) * 1000) / 10 : 0;

      return {
        slug: bucket.slug,
        name: meta.label,
        icon: meta.icon,
        target: `${bucket.target_pct}%`,
        actual: `${actualPct.toFixed(1)}%`,
        used: `${usedPct.toFixed(1)}%`,
        status: statusForBucket(actualPct, bucket.target_pct, notSet),
        setAside,
        spent
      };
    });
  }, [rows, financials.totalIncome]);

  function handleAccountLinked() {
    setBankLinkedMsg('Bank linked. Syncing balances and transactions…');
    void queryClient.invalidateQueries({ queryKey: ['buckets', 'dashboard'] });
    void queryClient.invalidateQueries({ queryKey: ['plaid'] });
    void queryClient.invalidateQueries({ queryKey: ['transactions'] });
  }

  return (
    <div className="flex min-h-screen min-w-0 flex-col overflow-x-hidden bg-slate-950 font-sans text-slate-100">
      <Navbar />

      <main className="mx-auto w-full min-w-0 max-w-7xl flex-1 space-y-6 px-4 py-6 sm:space-y-8 sm:px-6 sm:py-8">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">Dashboard</h1>
            <p className="mt-1 text-sm text-slate-400">
              Monitor your cash-flow allocations and connected financial institutions.
            </p>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
            <Link
              href="/accounts"
              className="rounded-lg border border-slate-600 px-3 py-2 text-center text-sm text-slate-200 hover:bg-slate-800"
            >
              Accounts
            </Link>
            {hasBusinessWorkspace ? (
              <a
                href="/business-pro-dashboard.html"
                className="rounded-lg border border-slate-600 px-3 py-2 text-center text-sm text-slate-200 hover:bg-slate-800"
              >
                Workspace panels
              </a>
            ) : null}
            <a
              href="/receipt-scanner"
              className="rounded-lg border border-slate-600 px-3 py-2 text-center text-sm text-slate-200 hover:bg-slate-800"
            >
              Receipt scanner
            </a>
            <PlaidLinkButton
              ref={plaidRef}
              onAccountLinked={handleAccountLinked}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-facts-action px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-800 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
            />
          </div>
        </div>

        {bankLinkedMsg ? (
          <p className="text-sm text-emerald-300">{bankLinkedMsg}</p>
        ) : null}

        {loadError ? (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
            {loadError}{' '}
            <button
              type="button"
              className="underline hover:text-amber-100"
              onClick={() => void bucketsQuery.refetch()}
            >
              Retry
            </button>
          </div>
        ) : null}

        {bucketsQuery.isFetching && !bucketsQuery.data ? (
          <p className="text-sm text-slate-400">Loading live bucket balances…</p>
        ) : null}

        {/* Top Summary Cards — sourced from /api/mod_sweep/bucket-dashboard (current month) */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 sm:gap-6">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 shadow-lg">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Total Income
            </span>
            <div className="mt-2 text-3xl font-bold text-white">
              {formatUsd(financials.totalIncome)}
            </div>
          </div>
          <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 shadow-lg">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Total Expenses
            </span>
            <div className="mt-2 text-3xl font-bold text-white">
              {formatUsd(financials.totalExpenses)}
            </div>
          </div>
          <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 shadow-lg">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Net Balance
            </span>
            <div className="mt-2 text-3xl font-bold text-emerald-400">
              {financials.netBalance >= 0
                ? `+${formatUsd(financials.netBalance)}`
                : `-${formatUsd(Math.abs(financials.netBalance))}`}
            </div>
          </div>
        </div>

        {/* Interactive Clickable Bucket Cards */}
        <div
          id="buckets"
          className="grid scroll-mt-24 grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-6 lg:grid-cols-3"
        >
          {buckets.map((bucket) => (
            <Link
              key={bucket.slug}
              href={`/transactions?bucket=${encodeURIComponent(bucket.name)}`}
              className="group block cursor-pointer space-y-4 rounded-2xl border border-slate-800 bg-slate-900/80 p-6 shadow-lg transition-all hover:border-emerald-500/50 hover:bg-slate-900"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-lg font-bold text-white transition-colors group-hover:text-emerald-400">
                  <span>{bucket.icon}</span> {bucket.name}
                </h3>
                <span className="rounded-md border border-slate-700/60 bg-slate-800 px-2.5 py-1 font-mono text-xs text-indigo-300">
                  {bucket.status}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-xs font-medium">
                <span className="text-slate-400">
                  Target: <strong className="text-emerald-400">{bucket.target}</strong>
                </span>
                <span className="text-slate-400">
                  Actual: <strong className="text-indigo-400">{bucket.actual}</strong>
                </span>
                <span className="text-slate-400">
                  Used: <strong className="text-emerald-400">{bucket.used}</strong>
                </span>
              </div>

              <div className="grid grid-cols-2 divide-x divide-slate-800 border-t border-slate-800 pt-4 text-center">
                <div>
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Set Aside
                  </span>
                  <span className="mt-1 block text-lg font-bold text-white">
                    {formatUsd(bucket.setAside)}
                  </span>
                </div>
                <div>
                  <span className="block text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Spent
                  </span>
                  <span className="mt-1 block text-lg font-bold text-white">
                    {formatUsd(bucket.spent)}
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      </main>

      <footer className="border-t border-slate-800 py-6 text-center text-xs text-slate-500">
        Educational only — not financial, legal, tax, lending, or credit-repair advice. We do
        not hold user funds.
      </footer>
    </div>
  );
}
