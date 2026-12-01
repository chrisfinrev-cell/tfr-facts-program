'use client';

import React, { useEffect, useMemo, useState } from 'react';

export type FactsBucketCode =
  | 'NECESSITIES'
  | 'VELOCITY'
  | 'RESERVES'
  | 'GROWTH'
  | 'LIFESTYLE'
  | 'LEGACY';

export interface UncategorizedExpenseItem {
  id: number;
  postedDate: string;
  merchant: string;
  description?: string;
  amountCents: number;
}

export interface BucketAlignmentRow {
  bucketCode: FactsBucketCode;
  targetPct: number;
  isCustomTarget: boolean;
  actualCents: number;
  actualPct: number;
  variancePct: number;
  bucketOutOfAlignment: boolean;
}

export interface BucketAllocationAlignmentData {
  collectionMonth: string;
  tolerancePct: number;
  totalExpenseCents: number;
  usesCustomTargets: boolean;
  completedConsistentMonths: number;
  daysConsistentOnTargets: number;
  has90DaysConsistentData: boolean;
  hasAllocationVariance: boolean;
  prompt90PointAdjustmentReview: boolean;
  outOfAlignmentBuckets: FactsBucketCode[];
  buckets: BucketAlignmentRow[];
}

export interface MonthlyAuditScreenProps {
  auditMonth: string;
  collectionMonth: string;
  totalIncomeCents: number;
  initialUncategorizedExpenses: UncategorizedExpenseItem[];
  alignmentData: BucketAllocationAlignmentData;
  onReloadAlignment?: () => Promise<void>;
  onAuditCompleted?: (result: unknown) => void;
}

const BUCKET_OPTIONS: Array<{
  code: FactsBucketCode;
  label: string;
  defaultHint: string;
}> = [
  { code: 'NECESSITIES', label: 'Necessities', defaultHint: '50% default' },
  { code: 'VELOCITY', label: 'Velocity', defaultHint: '10% default · redirected payments' },
  { code: 'RESERVES', label: 'Reserves', defaultHint: '10% default' },
  { code: 'GROWTH', label: 'Growth', defaultHint: '10% default' },
  { code: 'LIFESTYLE', label: 'Lifestyle', defaultHint: '10% default' },
  { code: 'LEGACY', label: 'Legacy', defaultHint: '10% default' }
];

function formatCurrency(cents: number): string {
  return (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2
  });
}

function formatBucketLabel(code: FactsBucketCode): string {
  return BUCKET_OPTIONS.find((item) => item.code === code)?.label ?? code;
}

export const MonthlyAuditScreen: React.FC<MonthlyAuditScreenProps> = ({
  auditMonth,
  collectionMonth,
  totalIncomeCents,
  initialUncategorizedExpenses,
  alignmentData,
  onReloadAlignment,
  onAuditCompleted
}) => {
  const [uncategorizedExpenses, setUncategorizedExpenses] = useState<UncategorizedExpenseItem[]>(
    initialUncategorizedExpenses
  );
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [selectedBucket, setSelectedBucket] = useState<FactsBucketCode>('NECESSITIES');
  const [isAssigningBucket, setIsAssigningBucket] = useState(false);
  const [incomeConfirmed, setIncomeConfirmed] = useState(false);
  const [allocationVarianceRecognized, setAllocationVarianceRecognized] = useState(false);
  const [showFullRules, setShowFullRules] = useState(false);
  const [manualShowAlignment, setManualShowAlignment] = useState(false);
  const [isSubmittingAudit, setIsSubmittingAudit] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setUncategorizedExpenses(initialUncategorizedExpenses);
    setSelectedIds([]);
  }, [initialUncategorizedExpenses]);

  const uncategorizedExpenseCount = uncategorizedExpenses.length;
  const requires90DayRecognition = alignmentData.prompt90PointAdjustmentReview;

  // Progressive reveal: open alignment automatically only after Steps 1 & 2 are done
  // AND the 90-day consistency adjustment review applies, or if user clicks to view.
  const showAlignmentSection =
    manualShowAlignment ||
    (uncategorizedExpenseCount === 0 && incomeConfirmed && requires90DayRecognition);

  const allSelected = useMemo(
    () =>
      uncategorizedExpenses.length > 0 &&
      uncategorizedExpenses.every((item) => selectedIds.includes(item.id)),
    [uncategorizedExpenses, selectedIds]
  );

  const canCompleteAudit =
    uncategorizedExpenseCount === 0 &&
    incomeConfirmed &&
    (!requires90DayRecognition || allocationVarianceRecognized) &&
    !isSubmittingAudit;

  function toggleSelectAll() {
    setSelectedIds(allSelected ? [] : uncategorizedExpenses.map((item) => item.id));
  }

  function toggleExpenseSelection(id: number) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((existing) => existing !== id) : [...prev, id]
    );
  }

  async function handleBatchAssignBucket() {
    if (selectedIds.length === 0 || isAssigningBucket) return;
    setIsAssigningBucket(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const response = await fetch('/api/audit/expenses/batch-bucket', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          collectionMonth,
          bucketCode: selectedBucket,
          transactionIds: selectedIds
        })
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || 'Could not update the selected expense items.');
      }
      const updatedIdSet = new Set<number>(
        Array.isArray(data.updatedTransactions)
          ? data.updatedTransactions.map((tx: { id: number }) => Number(tx.id))
          : selectedIds
      );
      setUncategorizedExpenses((prev) => prev.filter((item) => !updatedIdSet.has(item.id)));
      setSelectedIds([]);
      setStatusMessage(
        `Assigned ${updatedIdSet.size} expense ${
          updatedIdSet.size === 1 ? 'item' : 'items'
        } to ${formatBucketLabel(selectedBucket)}.`
      );
      if (onReloadAlignment) await onReloadAlignment();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Something went wrong while updating expenses.'
      );
    } finally {
      setIsAssigningBucket(false);
    }
  }

  async function handleCompleteMonthlyAudit() {
    if (!canCompleteAudit) return;
    setIsSubmittingAudit(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const response = await fetch('/api/audit/complete', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          auditMonth,
          collectionMonth,
          incomeConfirmed,
          allocationVarianceRecognized: requires90DayRecognition
            ? allocationVarianceRecognized
            : false
        })
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || 'Could not complete the monthly audit.');
      }
      setStatusMessage(`Audit for ${auditMonth} (${collectionMonth} activity) is complete.`);
      if (onAuditCompleted) onAuditCompleted(data);
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to submit monthly audit completion.'
      );
    } finally {
      setIsSubmittingAudit(false);
    }
  }

  return (
    <section
      aria-labelledby="monthly-audit-heading"
      className="mx-auto max-w-3xl space-y-5"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-emerald-400">
            1st–7th UTC Window · Reviewing {collectionMonth}
          </p>
          <h1 id="monthly-audit-heading" className="text-2xl font-bold text-white">
            {auditMonth} Monthly Audit
          </h1>
        </div>
        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold ${
            uncategorizedExpenseCount === 0
              ? 'bg-emerald-500/15 text-emerald-300'
              : 'bg-amber-500/15 text-amber-200'
          }`}
        >
          {uncategorizedExpenseCount === 0
            ? '0 Uncategorized'
            : `${uncategorizedExpenseCount} Need a Bucket`}
        </span>
      </header>

      <div
        role="alert"
        className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-100"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>
            <strong>Finish before the 7th at 23:59 UTC</strong> to protect CLEARING payouts and
            avoid a missed-audit strike.
          </p>
          <button
            type="button"
            onClick={() => setShowFullRules((prev) => !prev)}
            className="text-xs font-semibold text-amber-200 underline hover:text-amber-100"
          >
            {showFullRules ? 'Hide details' : 'Read full rules'}
          </button>
        </div>
        {showFullRules ? (
          <p className="mt-2 border-t border-amber-500/30 pt-2 text-xs leading-relaxed text-amber-200/90">
            Unless you are on an approved hiatus, incomplete audits forfeit CLEARING payouts for
            the cycle and add a strike (Strike 3 permanently revokes a subscription waiver). The
            $10/month Auto Mode utility fee is separate and non-refundable. Email and SMS notices
            are a courtesy only—not a company guarantee or obligation—and do not excuse missed
            deadlines.
          </p>
        ) : null}
      </div>

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          {errorMessage}
        </div>
      ) : null}
      {statusMessage ? (
        <div
          role="status"
          className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200"
        >
          {statusMessage}
        </div>
      ) : null}

      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-white">
            1. Confirm {collectionMonth} Income
          </h2>
          <span className="text-sm font-bold text-white">
            {formatCurrency(totalIncomeCents)}
          </span>
        </div>
        <label className="mt-3 flex cursor-pointer items-center gap-3 text-sm text-slate-200">
          <input
            type="checkbox"
            checked={incomeConfirmed}
            onChange={(e) => setIncomeConfirmed(e.target.checked)}
            className="h-5 w-5 rounded border-slate-600 bg-slate-900 text-emerald-500"
          />
          <span>My {collectionMonth} income records are accurate.</span>
        </label>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-white">
              2. Assign Every {collectionMonth} Expense
            </h2>
            <p className="text-xs text-slate-400">
              {uncategorizedExpenseCount > 0
                ? 'Select one or more items below and assign them to a bucket together.'
                : 'Every expense has a bucket assigned.'}
            </p>
          </div>
        </div>

        {uncategorizedExpenseCount > 0 ? (
          <>
            {selectedIds.length > 0 ? (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-600 bg-slate-950 px-3 py-2 text-white">
                <span className="text-xs font-semibold">
                  {selectedIds.length} item{selectedIds.length === 1 ? '' : 's'} selected
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Choose bucket for selected expenses"
                    value={selectedBucket}
                    onChange={(e) => setSelectedBucket(e.target.value as FactsBucketCode)}
                    className="rounded-md border border-slate-600 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white"
                  >
                    {BUCKET_OPTIONS.map((bucket) => (
                      <option key={bucket.code} value={bucket.code}>
                        {bucket.label} ({bucket.defaultHint})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleBatchAssignBucket}
                    disabled={isAssigningBucket}
                    className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
                  >
                    {isAssigningBucket ? 'Saving...' : 'Assign Bucket'}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="mt-3 overflow-x-auto rounded-lg border border-slate-700">
              <table className="min-w-full divide-y divide-slate-700 text-left text-sm">
                <thead className="bg-slate-950/80 text-xs font-semibold uppercase text-slate-400">
                  <tr>
                    <th scope="col" className="w-10 px-3 py-2.5">
                      <input
                        type="checkbox"
                        aria-label="Select all uncategorized expenses"
                        checked={allSelected}
                        onChange={toggleSelectAll}
                        className="h-4 w-4 rounded border-slate-600 bg-slate-900 text-emerald-500"
                      />
                    </th>
                    <th scope="col" className="px-3 py-2.5">
                      Date
                    </th>
                    <th scope="col" className="px-3 py-2.5">
                      Merchant
                    </th>
                    <th scope="col" className="px-3 py-2.5 text-right">
                      Amount
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 bg-slate-900/40">
                  {uncategorizedExpenses.map((item) => {
                    const isChecked = selectedIds.includes(item.id);
                    return (
                      <tr
                        key={item.id}
                        onClick={() => toggleExpenseSelection(item.id)}
                        className={`cursor-pointer ${
                          isChecked ? 'bg-emerald-500/10' : 'hover:bg-slate-800/60'
                        }`}
                      >
                        <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.merchant}`}
                            checked={isChecked}
                            onChange={() => toggleExpenseSelection(item.id)}
                            className="h-4 w-4 rounded border-slate-600 bg-slate-900 text-emerald-500"
                          />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-xs text-slate-500">
                          {item.postedDate}
                        </td>
                        <td className="px-3 py-2.5 font-medium text-white">
                          {item.merchant}
                          {item.description ? (
                            <span className="block text-xs font-normal text-slate-500">
                              {item.description}
                            </span>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right font-semibold text-white">
                          {formatCurrency(item.amountCents)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-white">
              3. Bucket Breakdown ({alignmentData.daysConsistentOnTargets} / 90 Days)
            </h2>
            <p className="text-xs text-slate-400">
              {requires90DayRecognition
                ? '90 days reached: review your bucket percentages below before completing.'
                : 'Bucket percentage adjustment suggestions wait until you have 90 days of consistent numbers.'}
            </p>
          </div>
          {!requires90DayRecognition ? (
            <button
              type="button"
              onClick={() => setManualShowAlignment((prev) => !prev)}
              className="text-xs font-semibold text-slate-300 underline hover:text-white"
            >
              {showAlignmentSection ? 'Hide breakdown' : 'View bucket breakdown'}
            </button>
          ) : null}
        </div>

        {showAlignmentSection ? (
          <div className="mt-3 space-y-3">
            <div className="overflow-x-auto rounded-lg border border-slate-700">
              <table className="min-w-full divide-y divide-slate-700 text-left text-sm">
                <thead className="bg-slate-950/80 text-xs font-semibold uppercase text-slate-400">
                  <tr>
                    <th scope="col" className="px-3 py-2">
                      Bucket
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Target
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Actual
                    </th>
                    <th scope="col" className="px-3 py-2 text-right">
                      Variance
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 bg-slate-900/40">
                  {alignmentData.buckets.map((row) => (
                    <tr key={row.bucketCode}>
                      <td className="px-3 py-2 font-medium text-white">
                        {formatBucketLabel(row.bucketCode)}
                      </td>
                      <td className="px-3 py-2 text-right text-slate-400">
                        {Number(row.targetPct).toFixed(1)}%
                      </td>
                      <td className="px-3 py-2 text-right font-medium text-white">
                        {Number(row.actualPct).toFixed(1)}%
                      </td>
                      <td
                        className={`px-3 py-2 text-right font-semibold ${
                          row.bucketOutOfAlignment ? 'text-amber-300' : 'text-emerald-300'
                        }`}
                      >
                        {row.variancePct > 0
                          ? `+${Number(row.variancePct).toFixed(1)}%`
                          : `${Number(row.variancePct).toFixed(1)}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {requires90DayRecognition ? (
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-100">
                <input
                  type="checkbox"
                  checked={allocationVarianceRecognized}
                  onChange={(e) => setAllocationVarianceRecognized(e.target.checked)}
                  className="mt-0.5 h-5 w-5 rounded border-amber-400 bg-slate-900 text-emerald-500"
                />
                <span>
                  I recognize that after 90 days of consistent numbers, my spending in{' '}
                  <strong>
                    {alignmentData.outOfAlignmentBuckets.map(formatBucketLabel).join(', ')}
                  </strong>{' '}
                  differs from my target split and may be adjusted at the 90-day mark.
                </span>
              </label>
            ) : null}
          </div>
        ) : null}
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <p className="text-xs font-medium text-slate-400">
          {uncategorizedExpenseCount > 0
            ? `Assign all ${uncategorizedExpenseCount} remaining item${
                uncategorizedExpenseCount === 1 ? '' : 's'
              } to unlock Completed.`
            : !incomeConfirmed
              ? 'Check the income confirmation box above to unlock Completed.'
              : requires90DayRecognition && !allocationVarianceRecognized
                ? 'Check the 90-day recognition box above to unlock Completed.'
                : 'Ready to submit your monthly audit.'}
        </p>
        <button
          type="button"
          onClick={handleCompleteMonthlyAudit}
          disabled={!canCompleteAudit}
          className="rounded-lg bg-emerald-600 px-6 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
        >
          {isSubmittingAudit ? 'Submitting...' : 'Completed'}
        </button>
      </footer>
    </section>
  );
};

export default MonthlyAuditScreen;
