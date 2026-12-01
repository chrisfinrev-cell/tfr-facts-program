'use client';

import { useMemo, useState } from 'react';

export type SplitBucket = {
  id: string;
  name: string;
};

export type SplitAmounts = Record<string, number | ''>;

type MultiBucketSplitProps = {
  buckets: SplitBucket[];
  totalReceiptAmount: number;
  /** Optional controlled values. When omitted, the component owns its own state. */
  value?: SplitAmounts;
  onChange?: (amounts: SplitAmounts, summary: { allocated: number; remaining: number; balanced: boolean }) => void;
};

function sumAmounts(amounts: SplitAmounts): number {
  return Object.values(amounts).reduce<number>((sum, val) => sum + (typeof val === 'number' ? val : 0), 0);
}

export default function MultiBucketSplit({
  buckets,
  totalReceiptAmount,
  value,
  onChange
}: MultiBucketSplitProps) {
  const [internalAmounts, setInternalAmounts] = useState<SplitAmounts>({});
  const splitAmounts = value ?? internalAmounts;

  const handleAmountChange = (bucketId: string, raw: string) => {
    const next: SplitAmounts = {
      ...splitAmounts,
      [bucketId]: raw === '' ? '' : parseFloat(raw) || 0
    };

    if (value === undefined) {
      setInternalAmounts(next);
    }

    const allocated = sumAmounts(next);
    const remaining = Number((totalReceiptAmount - allocated).toFixed(2));
    onChange?.(next, {
      allocated,
      remaining,
      balanced: Math.abs(remaining) < 0.005
    });
  };

  const currentTotal = useMemo(() => sumAmounts(splitAmounts), [splitAmounts]);
  const remaining = Number((totalReceiptAmount - currentTotal).toFixed(2));
  const balanced = Math.abs(remaining) < 0.005;
  const overAllocated = remaining < -0.005;

  return (
    <div className="space-y-4 rounded-xl border border-slate-800 bg-slate-900 p-6 text-white">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h3 className="text-lg font-semibold">Split Across Buckets</h3>
        <div className="text-sm text-slate-400">
          Receipt Total:{' '}
          <span className="font-mono text-emerald-400">${totalReceiptAmount.toFixed(2)}</span>
        </div>
      </div>

      <div className="max-h-64 space-y-3 overflow-y-auto pr-1">
        {buckets.map((bucket) => (
          <div
            key={bucket.id}
            className="flex items-center justify-between rounded-lg border border-slate-700/50 bg-slate-800/50 p-3"
          >
            <span className="text-sm font-medium text-slate-200">{bucket.name}</span>
            <div className="relative w-36">
              <span className="absolute left-3 top-2.5 text-sm text-slate-400">$</span>
              <input
                type="number"
                step="0.01"
                min="0"
                placeholder="0.00"
                value={splitAmounts[bucket.id] ?? ''}
                onChange={(e) => handleAmountChange(bucket.id, e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-slate-900 py-2 pl-7 pr-3 text-right font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between border-t border-slate-800 pt-4 text-sm">
        <div>
          <span className="text-slate-400">Allocated Total: </span>
          <span className="font-mono font-bold text-emerald-400">${currentTotal.toFixed(2)}</span>
        </div>
        <div>
          <span className="text-slate-400">{overAllocated ? 'Over by: ' : 'Remaining: '}</span>
          <span
            className={`font-mono font-bold ${
              balanced ? 'text-slate-200' : overAllocated ? 'text-rose-400' : 'text-amber-400'
            }`}
          >
            ${Math.abs(remaining).toFixed(2)}
          </span>
        </div>
      </div>
    </div>
  );
}
