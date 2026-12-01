'use client';

import Link from 'next/link';
import { useCallback, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import PlaidLinkButton from '@/components/PlaidLinkButton';
import { api, apiRoutes } from '@/lib/api';

type PlaidAccountRow = {
  id?: number | string;
  account_id?: string;
  institution_name?: string | null;
  account_name?: string | null;
  account_type?: string | null;
  account_subtype?: string | null;
  available_balance?: number | string | null;
  current_balance?: number | string | null;
  last_synced_at?: string | null;
  mask?: string | null;
};

function formatUsd(amount: number): string {
  return amount.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function formatWhen(iso?: string | null): string {
  if (!iso) return 'Not synced yet';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not synced yet';
  return d.toLocaleString();
}

function titleCase(value?: string | null): string {
  if (!value) return 'Account';
  return value
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export default function ConnectedAccountsPage() {
  const queryClient = useQueryClient();
  const [note, setNote] = useState<string | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accountsQuery = useQuery({
    queryKey: ['plaid', 'accounts'],
    queryFn: async () => {
      try {
        const { data } = await api.get<{ accounts?: PlaidAccountRow[] }>(apiRoutes.plaidAccounts);
        return data.accounts || [];
      } catch (err) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        // Missing alias/route or empty install should not block the connect UI.
        if (status === 404) return [];
        throw err;
      }
    },
    staleTime: 0,
    refetchOnMount: 'always'
  });

  const statusQuery = useQuery({
    queryKey: ['plaid', 'status'],
    queryFn: async () => {
      const { data } = await api.get<{
        plaid_configured?: boolean;
        can_access_plaid?: boolean;
        can_auto_dump?: boolean;
        plaid_mode?: 'none' | 'manual' | 'auto';
        active_connections?: number;
        last_sync_at?: string | null;
      }>(apiRoutes.plaidStatus);
      return data;
    },
    staleTime: 30_000
  });

  const accounts = accountsQuery.data || [];
  const loadError =
    accountsQuery.isError
      ? ((accountsQuery.error as { response?: { data?: { error?: string; message?: string } }; message?: string })
          ?.response?.data?.message ||
          (accountsQuery.error as { response?: { data?: { error?: string } } })?.response?.data?.error ||
          (accountsQuery.error as { message?: string })?.message ||
          'Could not load linked accounts.')
      : error;

  const connectionCount = useMemo(
    () => statusQuery.data?.active_connections ?? accounts.length,
    [statusQuery.data?.active_connections, accounts.length]
  );

  const refreshAll = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['plaid'] }),
      queryClient.invalidateQueries({ queryKey: ['buckets', 'dashboard'] }),
      queryClient.invalidateQueries({ queryKey: ['transactions'] })
    ]);
  }, [queryClient]);

  const handleAccountLinked = useCallback(async () => {
    setNote('Bank linked. Syncing balances and recent transactions…');
    setError(null);
    await refreshAll();
  }, [refreshAll]);

  const handleSyncNow = useCallback(async () => {
    setSyncBusy(true);
    setError(null);
    try {
      const { data } = await api.post<{
        synced?: number;
        balances_updated?: number;
        message?: string;
      }>(apiRoutes.plaidSyncTransactions, {});
      setNote(
        `Synced ${data.balances_updated ?? 0} balance(s) · ${data.synced ?? 0} transaction(s)` +
          (data.message ? ` — ${data.message}` : '')
      );
      await refreshAll();
    } catch (err) {
      setError(
        (err as { response?: { data?: { message?: string; error?: string } }; message?: string })
          ?.response?.data?.message ||
          (err as { response?: { data?: { error?: string } } })?.response?.data?.error ||
          (err as { message?: string })?.message ||
          'Sync failed'
      );
    } finally {
      setSyncBusy(false);
    }
  }, [refreshAll]);

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 font-sans text-slate-100">
      <Navbar />

      <main className="mx-auto w-full max-w-5xl flex-1 space-y-6 px-6 py-8">
        <div className="flex flex-col justify-between gap-4 border-b border-slate-800 pb-5 md:flex-row md:items-center">
          <div>
            <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
              Core tracking
            </span>
            <h1 className="mt-1 text-3xl font-bold tracking-tight text-white">
              Connected Accounts
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              Free: no Plaid. Individual/Family: manual Sync Now (no auto-dump).
              Elite/Business/Sovereign: auto dump included. FACTS never moves money.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={syncBusy || connectionCount === 0}
              onClick={() => void handleSyncNow()}
              className="rounded-xl border border-slate-600 px-4 py-2.5 text-sm font-semibold text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {syncBusy ? 'Syncing…' : 'Sync now'}
            </button>
            <PlaidLinkButton
              onAccountLinked={() => void handleAccountLinked()}
              className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
        </div>

        {statusQuery.data?.plaid_configured === false ? (
          <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
            Plaid is not configured on this server (missing PLAID_CLIENT_ID / PLAID_SECRET).
          </p>
        ) : null}

        {statusQuery.data?.plaid_mode === 'manual' ? (
          <p className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-3 text-sm text-sky-100">
            Your plan is <strong>manual Plaid</strong>: use Sync Now when you want updates.
            Transactions are not auto-dumped into your FACTS ledger.
          </p>
        ) : null}

        {statusQuery.data?.plaid_mode === 'auto' ? (
          <p className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-100">
            Your plan includes <strong>auto-dump</strong>: linked banks can sync into your FACTS
            ledger automatically.
          </p>
        ) : null}

        {note ? (
          <p className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
            {note}
          </p>
        ) : null}

        {loadError ? (
          <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {loadError}
          </p>
        ) : null}

        <div className="overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-xl">
          <div className="hidden items-center justify-between border-b border-slate-800 bg-slate-950/40 p-4 text-xs font-semibold uppercase tracking-wider text-slate-400 sm:grid sm:grid-cols-4">
            <span>Linked Institution</span>
            <span>Type</span>
            <span>Balance</span>
            <span className="text-right">Last sync</span>
          </div>

          {accountsQuery.isFetching && accounts.length === 0 ? (
            <p className="p-6 text-sm text-slate-400">Loading linked accounts…</p>
          ) : accounts.length === 0 ? (
            <div className="space-y-3 p-8 text-center">
              <p className="text-sm text-slate-300">No banks linked yet.</p>
              <p className="text-xs text-slate-500">
                Connect a checking, savings, or credit card account to pull balances and
                transactions into FACTS.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-800">
              {accounts.map((acc) => {
                const balance = Number(acc.current_balance ?? acc.available_balance ?? 0);
                const key = String(acc.id || acc.account_id || `${acc.institution_name}-${acc.account_name}`);
                return (
                  <div
                    key={key}
                    className="flex flex-col gap-3 p-4 transition hover:bg-slate-800/40 sm:grid sm:grid-cols-4 sm:items-center sm:gap-0"
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-slate-700 bg-slate-800 text-lg">
                        🏛️
                      </div>
                      <div>
                        <h4 className="text-sm font-bold text-white">
                          {acc.institution_name || 'Linked institution'}
                        </h4>
                        <p className="text-xs text-slate-400">
                          {acc.account_name || 'Account'}
                        </p>
                      </div>
                    </div>

                    <div className="font-mono text-xs text-slate-300">
                      {titleCase(acc.account_subtype || acc.account_type)}
                    </div>

                    <div className="font-mono text-sm font-bold text-white">
                      {formatUsd(balance)}
                    </div>

                    <div className="text-xs text-slate-400 sm:text-right">
                      {formatWhen(acc.last_synced_at)}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="pt-2">
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-1 text-xs text-slate-400 transition hover:text-white"
          >
            ← Back to Dashboard
          </Link>
        </div>
      </main>
    </div>
  );
}
