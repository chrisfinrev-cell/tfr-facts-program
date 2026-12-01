'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';

type SectionId =
  | 'transactions'
  | 'locked'
  | 'snapshots'
  | 'resources'
  | 'exports'
  | 'search';

type Section = {
  id: SectionId;
  label: string;
  hint: string;
};

type ArchiveYear = {
  year: number;
  has_snapshot?: boolean;
  is_current?: boolean;
  is_visible?: boolean;
  is_collapsed?: boolean;
  is_eligible_for_deletion?: boolean;
  is_locked?: boolean;
  is_in_grace_period?: boolean;
  grace_period_ends?: string | null;
  scheduled_deletion_at?: string | null;
  snapshot_created_at?: string | null;
};

type YearSummary = {
  income?: number;
  expense?: number;
  income_count?: number;
  expense_count?: number;
  net?: number;
};

type ArchiveTxn = {
  id: number | string;
  transaction_date?: string;
  type?: string;
  amount?: number | string;
  description?: string | null;
  category_name?: string | null;
  bank_account_name?: string | null;
};

type SnapshotPayload = {
  year?: number;
  is_live?: boolean;
  is_locked?: boolean;
  created_at?: string | null;
  transaction_count?: number;
  transactions_summary?: { income?: number; expense?: number; net?: number };
  balance_data?: {
    transactions_summary?: { income?: number; expense?: number; net?: number };
    bank_accounts?: Array<{ name?: string; balance?: number }>;
    debts?: Array<{ name?: string; balance?: number }>;
  };
};

const SECTIONS: Section[] = [
  {
    id: 'transactions',
    label: '🗄️ Closed-period transaction archives',
    hint: 'Browse income and expenses by archived year.'
  },
  {
    id: 'locked',
    label: '🔐 Vault-locked historical records',
    hint: 'Years that are locked read-only after grace period ends.'
  },
  {
    id: 'snapshots',
    label: '🗓️ Period close snapshots',
    hint: 'Year-end balance snapshots and close status.'
  },
  {
    id: 'resources',
    label: '📦 Legacy resource storage',
    hint: 'Document vault, knowledge vault, and resource center.'
  },
  {
    id: 'exports',
    label: '📑 Exportable audit packets',
    hint: 'Download a year of transactions as CSV for audits.'
  },
  {
    id: 'search',
    label: '🔍 Searchable historical ledgers',
    hint: 'Filter archived transactions by type or keyword.'
  }
];

function money(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '$0.00';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function errorText(err: unknown, fallback: string) {
  const data = (err as { response?: { data?: { error?: string; message?: string; code?: string } } })
    ?.response?.data;
  return data?.error || data?.message || fallback;
}

function openLegacy(href: string) {
  window.location.assign(href);
}

function yearBadge(y: ArchiveYear) {
  if (y.is_current) return { text: 'Current', className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300' };
  if (y.is_in_grace_period) return { text: 'Grace', className: 'border-amber-500/30 bg-amber-500/10 text-amber-200' };
  if (y.is_eligible_for_deletion) return { text: 'Deletion pending', className: 'border-rose-500/30 bg-rose-500/10 text-rose-300' };
  if (y.is_locked) return { text: 'Locked', className: 'border-slate-600 bg-slate-800 text-slate-300' };
  return { text: 'Archive', className: 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300' };
}

export default function ArchiveHub() {
  const [section, setSection] = useState<SectionId>('transactions');
  const [years, setYears] = useState<ArchiveYear[]>([]);
  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [summaries, setSummaries] = useState<Record<number, YearSummary>>({});
  const [txns, setTxns] = useState<ArchiveTxn[]>([]);
  const [snapshot, setSnapshot] = useState<SnapshotPayload | null>(null);
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | 'income' | 'expense'>('all');
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const active = useMemo(() => SECTIONS.find((s) => s.id === section)!, [section]);

  const lockedYears = useMemo(() => years.filter((y) => y.is_locked), [years]);
  const snapshotYears = useMemo(() => years.filter((y) => y.has_snapshot), [years]);

  const filteredTxns = useMemo(() => {
    const q = query.trim().toLowerCase();
    return txns.filter((t) => {
      if (typeFilter !== 'all' && t.type !== typeFilter) return false;
      if (!q) return true;
      const hay = `${t.description || ''} ${t.category_name || ''} ${t.bank_account_name || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [txns, query, typeFilter]);

  const loadYears = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { data } = await api.get<{ success?: boolean; years?: ArchiveYear[]; current_year?: number }>(
        '/api/year-archive/years'
      );
      const list = data.years || [];
      setYears(list);
      const preferred =
        list.find((y) => y.is_current)?.year ||
        list.find((y) => y.is_visible)?.year ||
        list[0]?.year ||
        null;
      setSelectedYear((prev) => prev ?? preferred);
    } catch (err) {
      setError(errorText(err, 'Failed to load archive years.'));
      setYears([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadYears();
  }, [loadYears]);

  useEffect(() => {
    if (!selectedYear) return;
    let cancelled = false;

    async function loadDetail(year: number) {
      setDetailLoading(true);
      setNotice(null);
      try {
        const [summaryRes, txnRes, snapRes] = await Promise.all([
          api.get<{ summary?: YearSummary }>(`/api/year-archive/summary/${year}`),
          api.get<{ transactions?: ArchiveTxn[] }>(`/api/year-archive/transactions/${year}`, {
            params: { limit: 200, offset: 0 }
          }),
          api.get<{ snapshot?: SnapshotPayload; is_live?: boolean }>(
            `/api/year-archive/snapshot/${year}`
          )
        ]);
        if (cancelled) return;
        setSummaries((prev) => ({ ...prev, [year]: summaryRes.data.summary || {} }));
        setTxns(txnRes.data.transactions || []);
        setSnapshot(snapRes.data.snapshot || null);
      } catch (err) {
        if (!cancelled) {
          setError(errorText(err, `Failed to load ${year} archive detail.`));
          setTxns([]);
          setSnapshot(null);
        }
      } finally {
        if (!cancelled) setDetailLoading(false);
      }
    }

    void loadDetail(selectedYear);
    return () => {
      cancelled = true;
    };
  }, [selectedYear]);

  async function closeYear(year: number) {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      await api.post(`/api/year-archive/close/${year}`);
      setNotice(`Snapshot saved for ${year}.`);
      await loadYears();
      const { data } = await api.get<{ snapshot?: SnapshotPayload }>(`/api/year-archive/snapshot/${year}`);
      setSnapshot(data.snapshot || null);
    } catch (err) {
      setError(errorText(err, `Could not close ${year}.`));
    } finally {
      setBusy(false);
    }
  }

  async function exportYear(year: number) {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const res = await api.get(`/api/year-archive/export/${year}`, { responseType: 'blob' });
      const blob = new Blob([res.data], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `facts_transactions_${year}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice(`Downloaded facts_transactions_${year}.csv`);
    } catch (err) {
      const ax = err as { response?: { data?: Blob | { error?: string; code?: string } } };
      if (ax.response?.data instanceof Blob) {
        try {
          const text = await ax.response.data.text();
          const parsed = JSON.parse(text) as { error?: string; code?: string };
          if (parsed.code === 'PRO_REQUIRED') {
            setError(parsed.error || 'CSV export requires a paid plan.');
          } else {
            setError(parsed.error || `Export failed for ${year}.`);
          }
        } catch {
          setError(`Export failed for ${year}.`);
        }
      } else {
        setError(errorText(err, `Export failed for ${year}.`));
      }
    } finally {
      setBusy(false);
    }
  }

  const summary = selectedYear ? summaries[selectedYear] : null;
  const snapSummary =
    snapshot?.transactions_summary || snapshot?.balance_data?.transactions_summary || null;

  return (
    <div className="mt-8 space-y-4">
      <div className="grid gap-2 sm:grid-cols-2">
        {SECTIONS.map((item) => {
          const on = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={
                on
                  ? 'rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-left transition'
                  : 'rounded-xl border border-slate-800 bg-slate-900/40 px-4 py-3 text-left transition hover:border-slate-600'
              }
            >
              <p className="text-sm font-semibold text-white">{item.label}</p>
              <p className="mt-1 text-xs text-slate-400">{item.hint}</p>
            </button>
          );
        })}
      </div>

      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-white">{active.label}</h2>
            <p className="mt-1 text-sm text-slate-400">{active.hint}</p>
          </div>
          {years.length > 0 ? (
            <label className="text-xs text-slate-400">
              Year
              <select
                className="ml-2 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-white"
                value={selectedYear ?? ''}
                onChange={(e) => setSelectedYear(Number(e.target.value))}
              >
                {years.map((y) => (
                  <option key={y.year} value={y.year}>
                    {y.year}
                    {y.is_current ? ' (current)' : ''}
                    {y.is_locked ? ' · locked' : ''}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>

        {loading ? <p className="mt-4 text-sm text-slate-400">Loading archive…</p> : null}
        {error ? (
          <p className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm text-emerald-200">
            {notice}
          </p>
        ) : null}

        {!loading && years.length === 0 && !error ? (
          <p className="mt-4 text-sm text-slate-400">
            No archive years yet. Activity will appear here as you log transactions and close periods.
          </p>
        ) : null}

        {section === 'transactions' && selectedYear ? (
          <div className="mt-5 space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 px-4 py-3">
                <p className="text-xs text-slate-500">Income</p>
                <p className="mt-1 text-lg font-semibold text-emerald-300">{money(summary?.income)}</p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 px-4 py-3">
                <p className="text-xs text-slate-500">Expenses</p>
                <p className="mt-1 text-lg font-semibold text-rose-300">{money(summary?.expense)}</p>
              </div>
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 px-4 py-3">
                <p className="text-xs text-slate-500">Transactions</p>
                <p className="mt-1 text-lg font-semibold text-white">
                  {(summary?.income_count || 0) + (summary?.expense_count || 0)}
                </p>
              </div>
            </div>
            {detailLoading ? <p className="text-sm text-slate-400">Loading {selectedYear}…</p> : null}
            <ul className="divide-y divide-slate-800 rounded-xl border border-slate-800">
              {txns.slice(0, 25).map((t) => (
                <li key={String(t.id)} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
                  <div>
                    <p className="font-medium text-white">{t.description || t.category_name || 'Transaction'}</p>
                    <p className="text-xs text-slate-500">
                      {t.transaction_date ? String(t.transaction_date).slice(0, 10) : '—'} ·{' '}
                      {t.category_name || 'Uncategorized'}
                      {t.bank_account_name ? ` · ${t.bank_account_name}` : ''}
                    </p>
                  </div>
                  <span
                    className={
                      t.type === 'income' ? 'font-semibold text-emerald-300' : 'font-semibold text-rose-300'
                    }
                  >
                    {t.type === 'income' ? '+' : '-'}
                    {money(t.amount)}
                  </span>
                </li>
              ))}
              {!detailLoading && txns.length === 0 ? (
                <li className="px-4 py-6 text-sm text-slate-500">No transactions for {selectedYear}.</li>
              ) : null}
            </ul>
            <Link href="/history" className="inline-block text-sm text-emerald-400 hover:text-emerald-300">
              Open full History log →
            </Link>
          </div>
        ) : null}

        {section === 'locked' ? (
          <div className="mt-5 space-y-3">
            {lockedYears.length === 0 ? (
              <p className="text-sm text-slate-400">No locked years yet. Prior years lock after the January grace period.</p>
            ) : (
              <ul className="space-y-2">
                {lockedYears.map((y) => {
                  const badge = yearBadge(y);
                  return (
                    <li key={y.year}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedYear(y.year);
                          setSection('transactions');
                        }}
                        className="flex w-full items-center justify-between rounded-xl border border-slate-800 px-4 py-3 text-left hover:border-emerald-500/40"
                      >
                        <div>
                          <p className="text-sm font-semibold text-white">{y.year}</p>
                          <p className="text-xs text-slate-500">
                            {y.has_snapshot ? 'Snapshot on file' : 'No snapshot yet'}
                            {y.scheduled_deletion_at ? ` · deletes ${y.scheduled_deletion_at}` : ''}
                          </p>
                        </div>
                        <span className={`rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${badge.className}`}>
                          {badge.text}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <button
              type="button"
              onClick={() => openLegacy('/document-vault')}
              className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-200 hover:border-slate-500"
            >
              Open Document Vault →
            </button>
          </div>
        ) : null}

        {section === 'snapshots' && selectedYear ? (
          <div className="mt-5 space-y-4">
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 px-4 py-4">
              <p className="text-sm font-medium text-white">{selectedYear} snapshot</p>
              {detailLoading ? (
                <p className="mt-2 text-sm text-slate-400">Loading…</p>
              ) : snapshot ? (
                <div className="mt-3 space-y-2 text-sm text-slate-300">
                  <p>
                    Status:{' '}
                    <span className="text-white">
                      {snapshot.is_live ? 'Live (not closed)' : snapshot.is_locked ? 'Locked' : 'Snapshot saved'}
                    </span>
                  </p>
                  <p>Income: {money(snapSummary?.income)}</p>
                  <p>Expenses: {money(snapSummary?.expense)}</p>
                  <p>Net: {money(snapSummary?.net)}</p>
                  {typeof snapshot.transaction_count === 'number' ? (
                    <p>Transactions: {snapshot.transaction_count}</p>
                  ) : null}
                </div>
              ) : (
                <p className="mt-2 text-sm text-slate-400">No snapshot data for this year.</p>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy || Boolean(years.find((y) => y.year === selectedYear)?.is_locked)}
                onClick={() => selectedYear && void closeYear(selectedYear)}
                className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {years.find((y) => y.year === selectedYear)?.has_snapshot
                  ? 'Refresh snapshot'
                  : 'Create period-close snapshot'}
              </button>
              <button
                type="button"
                onClick={() => setSection('exports')}
                className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-200 hover:border-slate-500"
              >
                Export this year →
              </button>
            </div>
            {snapshotYears.length > 0 ? (
              <p className="text-xs text-slate-500">
                Snapshots on file: {snapshotYears.map((y) => y.year).join(', ')}
              </p>
            ) : null}
          </div>
        ) : null}

        {section === 'resources' ? (
          <div className="mt-5 grid gap-2 sm:grid-cols-1">
            {[
              {
                title: 'Document Vault',
                summary: 'Credit reports, benefits packages, receipts, and audit PDFs.',
                href: '/document-vault'
              },
              {
                title: 'Knowledge Vault',
                summary: 'Guides and playbooks stored for long-term reference.',
                href: '/knowledge-vault'
              },
              {
                title: 'Resource Center',
                summary: 'Legacy resource library for FACTS program materials.',
                href: '/resource-center'
              }
            ].map((item) => (
              <button
                key={item.href}
                type="button"
                onClick={() => openLegacy(item.href)}
                className="rounded-xl border border-slate-800 px-4 py-3 text-left transition hover:border-emerald-500/40"
              >
                <p className="text-sm font-medium text-white">{item.title}</p>
                <p className="mt-1 text-xs text-slate-400">{item.summary}</p>
              </button>
            ))}
          </div>
        ) : null}

        {section === 'exports' ? (
          <div className="mt-5 space-y-3">
            <p className="text-sm text-slate-400">
              Download a CSV audit packet for any archived year. Paid plans unlock export.
            </p>
            <ul className="space-y-2">
              {years.map((y) => {
                const badge = yearBadge(y);
                return (
                  <li
                    key={y.year}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 px-4 py-3"
                  >
                    <div>
                      <p className="text-sm font-semibold text-white">{y.year}</p>
                      <span className={`mt-1 inline-block rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${badge.className}`}>
                        {badge.text}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void exportYear(y.year)}
                      className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                    >
                      Export CSV
                    </button>
                  </li>
                );
              })}
            </ul>
            {years.length === 0 ? <p className="text-sm text-slate-500">No years available to export yet.</p> : null}
          </div>
        ) : null}

        {section === 'search' && selectedYear ? (
          <div className="mt-5 space-y-4">
            <div className="flex flex-wrap gap-2">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search description, category, account…"
                className="min-w-[220px] flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder:text-slate-600"
              />
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as 'all' | 'income' | 'expense')}
                className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              >
                <option value="all">All types</option>
                <option value="income">Income</option>
                <option value="expense">Expense</option>
              </select>
            </div>
            {detailLoading ? <p className="text-sm text-slate-400">Loading ledger…</p> : null}
            <p className="text-xs text-slate-500">
              Showing {filteredTxns.length} of {txns.length} loaded rows for {selectedYear}
            </p>
            <ul className="divide-y divide-slate-800 rounded-xl border border-slate-800">
              {filteredTxns.slice(0, 40).map((t) => (
                <li key={String(t.id)} className="px-4 py-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="font-medium text-white">{t.description || t.category_name || 'Transaction'}</p>
                      <p className="text-xs text-slate-500">
                        {t.transaction_date ? String(t.transaction_date).slice(0, 10) : '—'} · {t.type || '—'} ·{' '}
                        {t.category_name || 'Uncategorized'}
                      </p>
                    </div>
                    <span className={t.type === 'income' ? 'text-emerald-300' : 'text-rose-300'}>
                      {money(t.amount)}
                    </span>
                  </div>
                </li>
              ))}
              {!detailLoading && filteredTxns.length === 0 ? (
                <li className="px-4 py-6 text-sm text-slate-500">No matching ledger rows.</li>
              ) : null}
            </ul>
            <Link href="/history" className="inline-block text-sm text-emerald-400 hover:text-emerald-300">
              Continue in History log →
            </Link>
          </div>
        ) : null}
      </div>
    </div>
  );
}
