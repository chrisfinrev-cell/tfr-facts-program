'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import TransactionForm, {
  type TransactionFormPayload
} from '@/components/TransactionForm';
import { api, apiRoutes } from '@/lib/api';
import { normalizeBuckets } from '@/lib/buckets';
import { resolveBucketNameFromQuery } from '@/lib/transactionsHub';
import type { BucketSlug } from '@/lib/types';

interface BucketInfo {
  name: string;
  slug: BucketSlug;
  icon: string;
  definition: string;
  available: number;
}

const BUCKET_DETAILS: Record<string, Omit<BucketInfo, 'available'>> = {
  Necessities: {
    name: 'Necessities',
    slug: 'necessities',
    icon: '🏠',
    definition:
      'Essential living expenses required to operate your life: housing, utilities, groceries, basic healthcare, and core transport.'
  },
  Velocity: {
    name: 'Velocity',
    slug: 'velocity',
    icon: '⚡',
    definition:
      'High-frequency operational cash flow and immediate business or cash-turnover capital.'
  },
  Reserve: {
    name: 'Reserve',
    slug: 'reserve',
    icon: '🛡️',
    definition:
      'Emergency liquidity, safety net capital, and liquid reserves built for unforeseen disruptions.'
  },
  Lifestyle: {
    name: 'Lifestyle',
    slug: 'lifestyle',
    icon: '🌿',
    definition:
      'Discretionary personal spending, dining out, entertainment, recreation, and personal comfort.'
  },
  Growth: {
    name: 'Growth',
    slug: 'growth',
    icon: '📈',
    definition:
      'Long-term investments, assets that build financial freedom, compound vehicles, and strategic expansion.'
  },
  Legacy: {
    name: 'Legacy',
    slug: 'legacy',
    icon: '👑',
    definition:
      'Generational capital, family trusts, charitable giving, estate building, and long-term impact.'
  }
};

function formatUsd(amount: number): string {
  return amount.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function TransactionsHubBody() {
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const queryBucket = searchParams.get('bucket');

  const [selectedBucketName, setSelectedBucketName] = useState('Necessities');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const bucketsQuery = useQuery({
    queryKey: ['buckets', 'dashboard'],
    queryFn: async () => {
      const { data } = await api.get(apiRoutes.buckets);
      return normalizeBuckets(data);
    }
  });

  useEffect(() => {
    setSelectedBucketName(resolveBucketNameFromQuery(queryBucket));
  }, [queryBucket]);

  const activeMeta = BUCKET_DETAILS[selectedBucketName] || BUCKET_DETAILS.Necessities;

  const available = useMemo(() => {
    const row = (bucketsQuery.data || []).find((b) => b.slug === activeMeta.slug);
    if (!row) return 0;
    return ((row.deposited_cents || 0) - (row.spent_cents || 0)) / 100;
  }, [bucketsQuery.data, activeMeta.slug]);

  const formBuckets = useMemo(() => {
    return Object.values(BUCKET_DETAILS).map((meta) => {
      const row = (bucketsQuery.data || []).find((b) => b.slug === meta.slug);
      const left = row
        ? ((row.deposited_cents || 0) - (row.spent_cents || 0)) / 100
        : 0;
      return {
        id: meta.slug,
        name: `${meta.icon} ${meta.name} (${formatUsd(left)} available)`
      };
    });
  }, [bucketsQuery.data]);

  const nameBySlug = useMemo(
    () => Object.fromEntries(Object.values(BUCKET_DETAILS).map((m) => [m.slug, m.name])),
    []
  );

  async function handleRecord(payload: TransactionFormPayload) {
    const body =
      payload.mode === 'split'
        ? {
            type: 'expense' as const,
            isSplitMode: true,
            totalAmount: payload.amount,
            amount: payload.amount,
            note: payload.note,
            splitAmounts: payload.splits
          }
        : payload.type === 'Income'
          ? {
              type: 'income' as const,
              isSplitMode: false,
              totalAmount: payload.amount,
              amount: payload.amount,
              note: payload.note,
              incomeSource: payload.incomeSource,
              payment_method: payload.incomeSource,
              description: payload.note
                ? `${payload.incomeSource} — ${payload.note}`
                : payload.incomeSource
            }
          : {
              type: 'expense' as const,
              isSplitMode: false,
              totalAmount: payload.amount,
              amount: payload.amount,
              singleBucket: payload.bucketId,
              singleAmount: payload.amount,
              note: payload.note,
              category_id: payload.bucketId,
              subcategory: payload.subcategory,
              line_items: payload.lineItems,
              description:
                payload.lineItems.length > 1
                  ? payload.note ||
                    payload.lineItems.map((item) => item.subcategory).join(' + ')
                  : payload.note
                    ? `${payload.subcategory} — ${payload.note}`
                    : payload.subcategory
            };

    try {
      const { data } = await api.post(apiRoutes.transactions, body);
      if (data?.success === false) {
        throw new Error(data.error || 'Failed to record transaction');
      }

      await queryClient.invalidateQueries({ queryKey: ['buckets', 'dashboard'] });
      await queryClient.invalidateQueries({ queryKey: ['transactions', 'history'] });

      if (payload.mode === 'split') {
        const parts = Object.entries(payload.splits).map(
          ([slug, amount]) => `${nameBySlug[slug] || slug} $${amount.toFixed(2)}`
        );
        setStatusMsg(
          `Recorded split expense $${payload.amount.toFixed(2)} → ${parts.join(' · ')}.`
        );
        return;
      }

      if (payload.type === 'Income') {
        setStatusMsg(
          `Recorded income $${payload.amount.toFixed(2)} from ${payload.incomeSource}.`
        );
        return;
      }

      const bucketName = nameBySlug[payload.bucketId] || payload.bucketId;
      setSelectedBucketName(bucketName);
      if (payload.lineItems.length > 1) {
        const parts = payload.lineItems.map(
          (item) => `${item.subcategory} $${item.amount.toFixed(2)}`
        );
        setStatusMsg(
          `Recorded expense $${payload.amount.toFixed(2)} → ${bucketName}: ${parts.join(' · ')}.`
        );
      } else {
        setStatusMsg(
          `Recorded expense $${payload.amount.toFixed(2)} → ${bucketName} / ${payload.subcategory}.`
        );
      }
    } catch (err) {
      const axiosErr = err as {
        response?: { data?: { error?: string } };
        message?: string;
      };
      const message =
        axiosErr.response?.data?.error || axiosErr.message || 'Failed to record transaction';
      throw new Error(message);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 font-sans text-slate-100">
      <Navbar />

      <main className="mx-auto w-full max-w-4xl flex-1 space-y-6 px-6 py-8">
        <div>
          <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
            Transactions hub
          </span>

          <div className="mt-1 flex flex-col gap-3 md:flex-row md:items-center">
            <h1 className="text-3xl font-bold tracking-tight text-white">
              Add transaction · {activeMeta.name}
            </h1>

            <span className="flex w-fit items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-1 text-sm font-bold text-emerald-400">
              <span>Available:</span>
              <span>{formatUsd(available)}</span>
            </span>
          </div>

          <p className="mt-1.5 text-sm leading-relaxed text-slate-400">
            {activeMeta.definition}
          </p>
        </div>

        <TransactionForm
          buckets={formBuckets}
          defaultBucketId={activeMeta.slug}
          onSubmit={handleRecord}
          footer={
            <div className="space-y-4">
              {statusMsg ? (
                <p className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
                  {statusMsg}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <Link
                  href={`/transactions?bucket=${encodeURIComponent(selectedBucketName)}`}
                  className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-slate-700"
                >
                  Open full workspace
                </Link>
                <Link
                  href="/allocations/customize"
                  className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg transition hover:bg-indigo-500"
                >
                  <span>⚙️ Adjust Allocation</span>
                </Link>
              </div>
            </div>
          }
        />

        <div className="flex items-center space-x-6 pt-2 text-xs text-slate-400">
          <Link href="/allocations" className="transition hover:text-white">
            Adjust Allocations
          </Link>
          <Link href="/history" className="transition hover:text-white">
            History Log
          </Link>
          <Link href="/dashboard" className="transition hover:text-white">
            ← Dashboard
          </Link>
        </div>
      </main>
    </div>
  );
}

export default function TransactionsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-slate-950 text-slate-400">
          Loading transactions…
        </div>
      }
    >
      <TransactionsHubBody />
    </Suspense>
  );
}
