'use client';

import Link from 'next/link';
import { Fragment, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import { api, apiRoutes } from '@/lib/api';

type TxType = 'Expense' | 'Income';

interface AllocationLine {
  name: string;
  amount: number | null;
  percentage: number | null;
}

interface TransactionItem {
  id: string;
  date: string;
  type: TxType;
  bucket: string;
  buckets: string[];
  subcategory: string;
  allocations: AllocationLine[];
  amount: number;
  note: string;
}

type ApiAllocation = {
  category_name?: string | null;
  category_slug?: string | null;
  amount?: number | string | null;
  percentage?: number | string | null;
};

type ApiTransaction = {
  id?: number | string;
  transaction_date?: string | null;
  created_at?: string | null;
  type?: string | null;
  category_name?: string | null;
  category_slug?: string | null;
  subcategory?: string | null;
  amount?: number | string | null;
  description?: string | null;
  note?: string | null;
  is_split?: boolean | null;
  allocations?: ApiAllocation[] | null;
};

const BUCKET_OPTIONS = [
  'All',
  'Necessities',
  'Reserve',
  'Velocity',
  'Lifestyle',
  'Growth',
  'Legacy'
] as const;

function formatBucketLabel(names: string[]): string {
  if (names.length === 0) return 'Uncategorized';
  if (names.length <= 3) return names.join(' · ');
  return `${names.slice(0, 2).join(' · ')} +${names.length - 2}`;
}

function mapApiRow(row: ApiTransaction & { amount_cents?: number | string | null }): TransactionItem | null {
  const rawType = String(row.type || '').toLowerCase();
  if (rawType !== 'income' && rawType !== 'expense') return null;

  const amount =
    Number(row.amount) ||
    (row.amount_cents != null ? Number(row.amount_cents) / 100 : NaN);
  if (!Number.isFinite(amount)) return null;

  const date =
    (row.transaction_date && String(row.transaction_date).slice(0, 10)) ||
    (row.created_at && String(row.created_at).slice(0, 10)) ||
    '—';

  const allocations: AllocationLine[] = (row.allocations || [])
    .map((a) => {
      const name = String(a.category_name || '').trim();
      if (!name) return null;
      const lineAmount = a.amount != null ? Number(a.amount) : NaN;
      const pct = a.percentage != null ? Number(a.percentage) : NaN;
      return {
        name,
        amount: Number.isFinite(lineAmount) ? Math.abs(lineAmount) : null,
        percentage: Number.isFinite(pct) ? pct : null
      };
    })
    .filter((line): line is AllocationLine => Boolean(line));

  const allocationNames = allocations.map((a) => a.name);
  const buckets = row.category_name
    ? [String(row.category_name)]
    : allocationNames;

  return {
    id: String(row.id ?? `${date}-${row.category_slug || 'tx'}-${amount}`),
    date,
    type: rawType === 'income' ? 'Income' : 'Expense',
    bucket: row.category_name || formatBucketLabel(allocationNames),
    buckets,
    subcategory: String(row.subcategory || '').trim(),
    allocations,
    amount: Math.abs(amount),
    note: String(row.description || row.note || '').trim()
  };
}

export default function HistoryLogPage() {
  const [filterBucket, setFilterBucket] = useState<string>('All');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const historyQuery = useQuery({
    queryKey: ['transactions', 'history'],
    queryFn: async () => {
      // Use the shared axios client (withCredentials + session cookies) — same auth as Navbar /me
      const { data } = await api.get<ApiTransaction[]>(apiRoutes.transactions, {
        params: { limit: 200, offset: 0 }
      });
      const rows = Array.isArray(data) ? data : [];
      return rows.map(mapApiRow).filter((row): row is TransactionItem => Boolean(row));
    }
  });

  const transactions = historyQuery.data || [];

  const filteredTransactions = useMemo(() => {
    if (filterBucket === 'All') return transactions;
    return transactions.filter(
      (t) => t.bucket === filterBucket || t.buckets.includes(filterBucket)
    );
  }, [transactions, filterBucket]);

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 font-sans text-slate-100">
      <Navbar />

      <main className="mx-auto w-full max-w-5xl flex-1 space-y-6 px-6 py-8">
        <div className="flex flex-col justify-between gap-4 border-b border-slate-800 pb-5 md:flex-row md:items-center">
          <div>
            <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
              Audit &amp; Records
            </span>
            <h1 className="mt-1 text-3xl font-bold tracking-tight text-white">History Log</h1>
            <p className="mt-1 text-sm text-slate-400">
              Complete chronological record of all recorded transactions and bucket movements.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-slate-400">Filter Bucket:</span>
            <select
              value={filterBucket}
              onChange={(e) => setFilterBucket(e.target.value)}
              className="rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-white focus:border-emerald-500 focus:outline-none"
            >
              {BUCKET_OPTIONS.map((bucket) => (
                <option key={bucket} value={bucket}>
                  {bucket === 'All' ? 'All Buckets' : bucket}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="overflow-hidden rounded-2xl border border-slate-800 bg-slate-900/80 shadow-xl">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/50 text-xs font-semibold uppercase tracking-wider text-slate-400">
                  <th className="px-6 py-3.5">Date</th>
                  <th className="px-6 py-3.5">Type</th>
                  <th className="px-6 py-3.5">Bucket</th>
                  <th className="px-6 py-3.5">Note</th>
                  <th className="px-6 py-3.5 text-right">Amount</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800 text-sm">
                {historyQuery.isLoading ? (
                  <tr>
                    <td colSpan={5} className="px-6 py-8 text-center text-sm text-slate-500">
                      Loading transaction history…
                    </td>
                  </tr>
                ) : historyQuery.isError ? (
                  <tr>
                    <td colSpan={5} className="px-6 py-8 text-center text-sm text-amber-300">
                      {(() => {
                        const err = historyQuery.error as {
                          response?: { status?: number; data?: { error?: string } };
                          message?: string;
                        };
                        const status = err?.response?.status;
                        const apiMessage = err?.response?.data?.error || err?.message;
                        if (status === 401) {
                          return (
                            <>
                              Session expired.{' '}
                              <Link href="/login" className="underline hover:text-amber-200">
                                Sign in
                              </Link>
                            </>
                          );
                        }
                        return apiMessage || 'Could not load history. Try refreshing the page.';
                      })()}
                    </td>
                  </tr>
                ) : filteredTransactions.length > 0 ? (
                  filteredTransactions.map((tx) => {
                    const canExpand = tx.allocations.length > 1;
                    const isOpen = expandedId === tx.id;
                    return (
                      <Fragment key={tx.id}>
                        <tr
                          className={`transition hover:bg-slate-800/40 ${canExpand ? 'cursor-pointer' : ''}`}
                          onClick={() => {
                            if (!canExpand) return;
                            setExpandedId(isOpen ? null : tx.id);
                          }}
                          aria-expanded={canExpand ? isOpen : undefined}
                        >
                          <td className="px-6 py-4 font-mono text-xs text-slate-300">{tx.date}</td>
                          <td className="px-6 py-4">
                            <span
                              className={`rounded-full px-2.5 py-1 text-xs font-bold ${
                                tx.type === 'Income'
                                  ? 'border border-emerald-500/20 bg-emerald-500/10 text-emerald-400'
                                  : 'border border-rose-500/20 bg-rose-500/10 text-rose-400'
                              }`}
                            >
                              {tx.type}
                            </span>
                          </td>
                          <td className="px-6 py-4 font-medium text-white">
                            <span className="inline-flex flex-col gap-0.5">
                              <span className="inline-flex items-center gap-2">
                                {canExpand ? (
                                  <span className="text-xs text-slate-500" aria-hidden>
                                    {isOpen ? '▾' : '▸'}
                                  </span>
                                ) : null}
                                {tx.bucket}
                              </span>
                              {tx.subcategory ? (
                                <span className="pl-5 text-xs font-normal text-slate-400">
                                  {tx.subcategory}
                                </span>
                              ) : null}
                            </span>
                          </td>
                          <td className="px-6 py-4 text-slate-400">{tx.note || '—'}</td>
                          <td
                            className={`px-6 py-4 text-right font-mono font-bold ${
                              tx.type === 'Income' ? 'text-emerald-400' : 'text-slate-100'
                            }`}
                          >
                            {tx.type === 'Income' ? '+' : '-'}${tx.amount.toFixed(2)}
                          </td>
                        </tr>
                        {canExpand && isOpen ? (
                          <tr className="bg-slate-950/60">
                            <td colSpan={5} className="px-6 py-3">
                              <div className="ml-4 space-y-1.5 border-l border-slate-700 pl-4">
                                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                                  {tx.type === 'Income' ? 'Allocation snapshot' : 'Split breakdown'}
                                </p>
                                {tx.allocations.map((line) => (
                                  <div
                                    key={`${tx.id}-${line.name}`}
                                    className="flex items-center justify-between gap-4 text-sm"
                                  >
                                    <span className="text-slate-200">{line.name}</span>
                                    <span className="font-mono text-slate-300">
                                      {line.amount != null
                                        ? `${tx.type === 'Income' ? '+' : '-'}$${line.amount.toFixed(2)}`
                                        : '—'}
                                      {line.percentage != null ? (
                                        <span className="ml-2 text-xs text-slate-500">
                                          {line.percentage.toFixed(0)}%
                                        </span>
                                      ) : null}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan={5} className="px-6 py-8 text-center text-sm text-slate-500">
                      No transaction records found for this filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="flex items-center space-x-6 pt-2 text-xs text-slate-400">
          <Link href="/transactions" className="transition hover:text-white">
            ← Add New Transaction
          </Link>
          <Link href="/dashboard" className="transition hover:text-white">
            Dashboard Overview
          </Link>
        </div>
      </main>
    </div>
  );
}
