'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import FeatureHub from '@/components/FeatureHub';
import MonthlyAuditScreen, {
  type BucketAllocationAlignmentData,
  type UncategorizedExpenseItem
} from '@/components/MonthlyAuditScreen';

type ReviewPayload = {
  collectionMonth?: string;
  incomeTotal?: number;
  uncategorizedExpenses?: Array<{
    id: number;
    date?: string;
    occurred_at_utc?: string;
    merchant_name?: string;
    description?: string;
    amount?: number;
    amount_cents?: number;
  }>;
};

const YEAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;

function currentAuditMonthUtc(date = new Date()): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function deriveCollectionMonthFromAuditMonth(auditMonth: string): string | null {
  const match = YEAR_MONTH_REGEX.exec(auditMonth.trim());
  if (!match) return null;
  let year = Number(match[1]);
  let month = Number(match[2]) - 1;
  if (month < 1) {
    month = 12;
    year -= 1;
  }
  return `${year}-${String(month).padStart(2, '0')}`;
}

function emptyAlignment(collectionMonth: string): BucketAllocationAlignmentData {
  return {
    collectionMonth,
    tolerancePct: 2,
    totalExpenseCents: 0,
    usesCustomTargets: false,
    completedConsistentMonths: 0,
    daysConsistentOnTargets: 0,
    has90DaysConsistentData: false,
    hasAllocationVariance: false,
    prompt90PointAdjustmentReview: false,
    outOfAlignmentBuckets: [],
    buckets: []
  };
}

function mapUncategorized(
  rows: ReviewPayload['uncategorizedExpenses']
): UncategorizedExpenseItem[] {
  return (rows || []).map((row) => {
    const postedDate = row.date
      ? String(row.date).split('T')[0]
      : row.occurred_at_utc
        ? String(row.occurred_at_utc).split('T')[0]
        : '—';
    const amountCents =
      row.amount_cents != null
        ? Number(row.amount_cents)
        : Math.round(Number(row.amount || 0) * 100);
    return {
      id: Number(row.id),
      postedDate,
      merchant: row.merchant_name || row.description || 'Expense',
      description: row.description || undefined,
      amountCents
    };
  });
}

export default function MonthlyAuditPage() {
  const auditMonth = useMemo(() => currentAuditMonthUtc(), []);
  const collectionMonth = useMemo(
    () => deriveCollectionMonthFromAuditMonth(auditMonth) || '',
    [auditMonth]
  );

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [incomeCents, setIncomeCents] = useState(0);
  const [expenses, setExpenses] = useState<UncategorizedExpenseItem[]>([]);
  const [alignment, setAlignment] = useState<BucketAllocationAlignmentData>(
    emptyAlignment(collectionMonth)
  );
  const [completed, setCompleted] = useState(false);

  const loadAlignment = useCallback(async () => {
    const res = await fetch(
      `/api/audit/allocation-alignment?auditMonth=${encodeURIComponent(auditMonth)}`,
      { credentials: 'include' }
    );
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || 'Could not load bucket alignment.');
    setAlignment({
      collectionMonth: data.collectionMonth || collectionMonth,
      tolerancePct: Number(data.tolerancePct ?? 2),
      totalExpenseCents: Number(data.totalExpenseCents || 0),
      usesCustomTargets: Boolean(data.usesCustomTargets),
      completedConsistentMonths: Number(data.completedConsistentMonths || 0),
      daysConsistentOnTargets: Number(data.daysConsistentOnTargets || 0),
      has90DaysConsistentData: Boolean(data.has90DaysConsistentData),
      hasAllocationVariance: Boolean(data.hasAllocationVariance),
      prompt90PointAdjustmentReview: Boolean(data.prompt90PointAdjustmentReview),
      outOfAlignmentBuckets: Array.isArray(data.outOfAlignmentBuckets)
        ? data.outOfAlignmentBuckets
        : [],
      buckets: Array.isArray(data.buckets) ? data.buckets : []
    });
  }, [auditMonth, collectionMonth]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const reviewRes = await fetch('/api/affiliate/heartbeat/previous-month-data', {
        credentials: 'include'
      });
      const review = (await reviewRes.json()) as ReviewPayload & { error?: string };
      if (!reviewRes.ok) {
        throw new Error(review.error || 'Could not load monthly audit data.');
      }
      setIncomeCents(Math.round(Number(review.incomeTotal || 0) * 100));
      setExpenses(mapUncategorized(review.uncategorizedExpenses));
      await loadAlignment();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load monthly audit.');
    } finally {
      setLoading(false);
    }
  }, [loadAlignment]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  return (
    <FeatureHub
      eyebrow="Freedom Engine · Compliance"
      title="Monthly Allocation Audit"
      description="Confirm last month’s income, bucket every expense, and review Your Real Rate of Pay against your six-bucket plan."
      legacyHref="/affiliate-heartbeat.html"
      legacyLabel="Open classic monthly audit"
      legacyNote="The classic Monthly Audit page remains available while this Next.js audit surface is the primary flow."
    >
      {loading ? (
        <p className="mt-8 text-sm text-slate-400">Loading your {collectionMonth} audit…</p>
      ) : error ? (
        <div className="mt-8 rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
          {error}
          <button
            type="button"
            onClick={() => void loadAll()}
            className="ml-3 font-semibold text-white underline"
          >
            Retry
          </button>
        </div>
      ) : completed ? (
        <div className="mt-8 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-6 text-center">
          <p className="text-lg font-semibold text-emerald-200">Monthly audit complete</p>
          <p className="mt-2 text-sm text-slate-400">
            Your {auditMonth} audit for collection month {collectionMonth} is on file.
          </p>
          <Link
            href="/freedom-engine"
            className="mt-4 inline-flex rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
          >
            Back to Freedom Engine
          </Link>
        </div>
      ) : (
        <div className="mt-8">
          <MonthlyAuditScreen
            auditMonth={auditMonth}
            collectionMonth={collectionMonth}
            totalIncomeCents={incomeCents}
            initialUncategorizedExpenses={expenses}
            alignmentData={alignment}
            onReloadAlignment={async () => {
              await loadAlignment();
              const reviewRes = await fetch('/api/affiliate/heartbeat/previous-month-data', {
                credentials: 'include'
              });
              if (reviewRes.ok) {
                const review = (await reviewRes.json()) as ReviewPayload;
                setExpenses(mapUncategorized(review.uncategorizedExpenses));
                setIncomeCents(Math.round(Number(review.incomeTotal || 0) * 100));
              }
            }}
            onAuditCompleted={() => setCompleted(true)}
          />
        </div>
      )}
    </FeatureHub>
  );
}
