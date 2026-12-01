'use client';

import {
  FormEvent,
  type ChangeEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useState
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SplitAmounts } from '@/components/MultiBucketSplit';
import { api, apiRoutes } from '@/lib/api';
import { mergeSubcategoryNames } from '@/lib/subcategories';

export const DEFAULT_INCOME_CATEGORIES = [
  'Primary Salary',
  'Consulting & Coaching',
  'Trading & Dividends',
  'Freedom Engine / Affiliate',
  'Other Inflow'
] as const;

/** @deprecated Prefer DEFAULT_INCOME_CATEGORIES */
export const INCOME_SOURCES = DEFAULT_INCOME_CATEGORIES;

export type IncomeSource = (typeof DEFAULT_INCOME_CATEGORIES)[number] | string;

export type TransactionFormBucket = {
  id: string;
  name: string;
};

export type ExpenseLineItem = {
  subcategory: string;
  amount: number;
};

export type TransactionFormPayload =
  | {
      mode: 'single';
      type: 'Expense';
      bucketId: string;
      /** @deprecated Prefer lineItems[0].subcategory — kept for callers that read a single value */
      subcategory: string;
      lineItems: ExpenseLineItem[];
      amount: number;
      note: string;
    }
  | {
      mode: 'single';
      type: 'Income';
      incomeSource: string;
      amount: number;
      note: string;
    }
  | {
      mode: 'split';
      type: 'Expense';
      amount: number;
      note: string;
      splits: Record<string, number>;
    };

type SubcategoryLineDraft = {
  key: string;
  subcategory: string;
  amount: string;
};

let lineKeySeq = 0;
function nextLineKey() {
  lineKeySeq += 1;
  return `line-${lineKeySeq}`;
}

function emptyLine(amount = ''): SubcategoryLineDraft {
  return { key: nextLineKey(), subcategory: '', amount };
}

type TransactionFormProps = {
  buckets?: TransactionFormBucket[];
  defaultBucketId?: string;
  /** Seed list for income categories; users can append custom ones in-session. */
  incomeSources?: readonly string[];
  onSubmit?: (payload: TransactionFormPayload) => void | Promise<void>;
  footer?: ReactNode;
  submitting?: boolean;
};

function sumSplits(amounts: SplitAmounts): number {
  return Object.values(amounts).reduce<number>((sum, val) => sum + (typeof val === 'number' ? val : 0), 0);
}

export default function TransactionForm({
  buckets = [],
  defaultBucketId = '',
  incomeSources = DEFAULT_INCOME_CATEGORIES,
  onSubmit,
  footer,
  submitting = false
}: TransactionFormProps) {
  const queryClient = useQueryClient();
  // Type + income source are tracked separately from expenditure buckets
  const [type, setType] = useState<'Expense' | 'Income'>('Expense');
  const [incomeSource, setIncomeSource] = useState('');
  const [totalAmount, setTotalAmount] = useState('');
  const [note, setNote] = useState('');
  const [customCategory, setCustomCategory] = useState('');
  const [isCreatingCustom, setIsCreatingCustom] = useState(false);
  const [categories, setCategories] = useState<string[]>(() => [...incomeSources]);

  const [isSplitMode, setIsSplitMode] = useState(false);
  const [singleBucket, setSingleBucket] = useState(defaultBucketId);
  const [lines, setLines] = useState<SubcategoryLineDraft[]>(() => [emptyLine()]);
  const [customSubcategory, setCustomSubcategory] = useState('');
  const [creatingLineKey, setCreatingLineKey] = useState<string | null>(null);
  const [localSubcategories, setLocalSubcategories] = useState<string[]>([]);
  const [splitAmounts, setSplitAmounts] = useState<SplitAmounts>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (defaultBucketId) setSingleBucket(defaultBucketId);
  }, [defaultBucketId]);

  useEffect(() => {
    setCategories((prev) => {
      const merged = [...incomeSources];
      for (const cat of prev) {
        if (!merged.includes(cat)) merged.push(cat);
      }
      return merged;
    });
  }, [incomeSources]);

  useEffect(() => {
    setLines([emptyLine()]);
    setCreatingLineKey(null);
    setCustomSubcategory('');
    setLocalSubcategories([]);
  }, [singleBucket]);

  // Keep a single line's amount in sync with the receipt total when there is only one line
  useEffect(() => {
    if (lines.length !== 1) return;
    setLines((prev) => {
      if (prev.length !== 1) return prev;
      const nextAmount = totalAmount;
      if (prev[0].amount === nextAmount) return prev;
      return [{ ...prev[0], amount: nextAmount }];
    });
    // Intentionally omit `lines` — only react to totalAmount / length gate above
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [totalAmount]);

  const subcategoriesQuery = useQuery({
    queryKey: ['subcategories', singleBucket],
    enabled: type === 'Expense' && !isSplitMode && Boolean(singleBucket),
    queryFn: async () => {
      const { data } = await api.get<{ name?: string }[]>(apiRoutes.subcategories, {
        params: { bucket: singleBucket }
      });
      const rows = Array.isArray(data) ? data : [];
      return rows
        .map((row) => String(row.name || '').trim())
        .filter(Boolean);
    },
    staleTime: 30_000
  });

  const subcategoryOptions = useMemo(
    () =>
      mergeSubcategoryNames(
        singleBucket,
        subcategoriesQuery.data || [],
        localSubcategories
      ),
    [singleBucket, subcategoriesQuery.data, localSubcategories]
  );

  const isGrowthBucket = String(singleBucket || '').toLowerCase() === 'growth';
  const subcategoryLabel = isGrowthBucket
    ? 'Long-term investment vehicles'
    : 'Subcategories';
  const subcategoryPlaceholder = isGrowthBucket
    ? 'Select investment vehicle...'
    : 'Select subcategory...';
  const subcategoryHint = isGrowthBucket
    ? 'Add one or more vehicles in this purchase (401(k), IRA, brokerage, 529, etc.). Line amounts must equal the total.'
    : 'Add one or more spending lines in this receipt (Rent, Car, Electric, Water, …). Line amounts must equal the total.';
  const addLineLabel = isGrowthBucket
    ? '+ Add another investment'
    : '+ Add another subcategory';
  const addSubcategoryLabel = isGrowthBucket
    ? '+ New investment vehicle'
    : '+ New subcategory';
  const customSubcategoryPlaceholder = isGrowthBucket
    ? 'e.g. Roth IRA, Taxable brokerage, 529...'
    : 'e.g. Rent, Electric, Water...';

  const handleSplitChange = (bucketId: string, value: string) => {
    setSplitAmounts((prev) => ({
      ...prev,
      [bucketId]: value === '' ? '' : parseFloat(value) || 0
    }));
  };

  function handleCategoryChange(e: ChangeEvent<HTMLSelectElement>) {
    const val = e.target.value;
    if (val === 'ADD_NEW') {
      setIsCreatingCustom(true);
      setIncomeSource('');
      return;
    }
    setIsCreatingCustom(false);
    setIncomeSource(val);
  }

  function handleSaveCustomCategory() {
    const trimmed = customCategory.trim();
    if (!trimmed) {
      setError('Enter a custom income category name.');
      return;
    }
    if (!categories.includes(trimmed)) {
      setCategories((prev) => [...prev, trimmed]);
    }
    setIncomeSource(trimmed);
    setCustomCategory('');
    setIsCreatingCustom(false);
    setError(null);
  }

  function handleLineSubcategoryChange(lineKey: string, value: string) {
    if (value === 'ADD_NEW') {
      setCreatingLineKey(lineKey);
      setCustomSubcategory('');
      setLines((prev) =>
        prev.map((line) =>
          line.key === lineKey ? { ...line, subcategory: '' } : line
        )
      );
      return;
    }
    setCreatingLineKey((prev) => (prev === lineKey ? null : prev));
    setLines((prev) =>
      prev.map((line) =>
        line.key === lineKey ? { ...line, subcategory: value } : line
      )
    );
  }

  function handleLineAmountChange(lineKey: string, value: string) {
    setLines((prev) =>
      prev.map((line) => (line.key === lineKey ? { ...line, amount: value } : line))
    );
  }

  function addExpenseLine() {
    setLines((prev) => {
      const next = [...prev];
      if (next.length === 1 && totalAmount) {
        // Surface the receipt total on line 1 so the user can split it across lines
        next[0] = { ...next[0], amount: next[0].amount || totalAmount };
      }
      return [...next, emptyLine()];
    });
    setError(null);
  }

  function removeExpenseLine(lineKey: string) {
    setLines((prev) => {
      if (prev.length <= 1) return prev;
      const next = prev.filter((line) => line.key !== lineKey);
      if (next.length === 1 && totalAmount) {
        return [{ ...next[0], amount: totalAmount }];
      }
      return next;
    });
    setCreatingLineKey((prev) => (prev === lineKey ? null : prev));
    setError(null);
  }

  async function handleSaveCustomSubcategory(lineKey: string) {
    const trimmed = customSubcategory.trim();
    if (!trimmed) {
      setError(
        isGrowthBucket
          ? 'Enter an investment vehicle name.'
          : 'Enter a subcategory name.'
      );
      return;
    }
    if (!singleBucket) {
      setError('Select a bucket before adding a subcategory.');
      return;
    }

    try {
      await api.post(apiRoutes.subcategories, {
        bucket: singleBucket,
        name: trimmed
      });
      await queryClient.invalidateQueries({ queryKey: ['subcategories', singleBucket] });
    } catch {
      // Still allow local use if API is unavailable
      setLocalSubcategories((prev) =>
        prev.some((n) => n.toLowerCase() === trimmed.toLowerCase())
          ? prev
          : [...prev, trimmed]
      );
    }

    setLines((prev) =>
      prev.map((line) =>
        line.key === lineKey ? { ...line, subcategory: trimmed } : line
      )
    );
    setCustomSubcategory('');
    setCreatingLineKey(null);
    setError(null);
  }

  const currentSplitTotal = useMemo(() => sumSplits(splitAmounts), [splitAmounts]);
  const receiptTotal = parseFloat(totalAmount) || 0;
  const lineItemsTotal = useMemo(
    () =>
      lines.reduce((sum, line) => {
        const n = parseFloat(line.amount);
        return sum + (Number.isFinite(n) && n > 0 ? n : 0);
      }, 0),
    [lines]
  );
  const lineRemaining = Number((receiptTotal - lineItemsTotal).toFixed(2));
  const linesBlocked =
    type === 'Expense' &&
    !isSplitMode &&
    lines.length > 1 &&
    Math.abs(lineRemaining) >= 0.005;
  const remaining = Number((receiptTotal - currentSplitTotal).toFixed(2));
  const splitBlocked = type === 'Expense' && isSplitMode && Math.abs(remaining) >= 0.005;
  const overAllocated = remaining < -0.005;
  const linesOverAllocated = lineRemaining < -0.005;

  function toggleSplitMode() {
    setIsSplitMode((prev) => !prev);
    setSplitAmounts({});
    setError(null);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (receiptTotal <= 0) {
      setError('Enter a total amount greater than zero.');
      return;
    }

    let payload: TransactionFormPayload | null = null;

    if (type === 'Income') {
      if (isCreatingCustom) {
        setError('Save or cancel the custom income category before recording.');
        return;
      }
      if (!incomeSource) {
        setError('Select an income source.');
        return;
      }
      payload = {
        mode: 'single',
        type: 'Income',
        incomeSource,
        amount: receiptTotal,
        note: note.trim()
      };
    } else if (isSplitMode) {
      if (splitBlocked) {
        setError('Resolve the remaining balance before recording.');
        return;
      }

      const splits: Record<string, number> = {};
      for (const [id, val] of Object.entries(splitAmounts)) {
        if (typeof val === 'number' && val > 0) splits[id] = val;
      }
      if (Object.keys(splits).length === 0) {
        setError('Allocate the receipt across at least one bucket.');
        return;
      }

      payload = {
        mode: 'split',
        type: 'Expense',
        amount: receiptTotal,
        note: note.trim(),
        splits
      };
    } else {
      if (!singleBucket) {
        setError('Select a bucket.');
        return;
      }
      if (creatingLineKey) {
        setError(
          isGrowthBucket
            ? 'Save or cancel the custom investment vehicle before recording.'
            : 'Save or cancel the custom subcategory before recording.'
        );
        return;
      }

      const lineItems: ExpenseLineItem[] = [];
      for (const line of lines) {
        if (!line.subcategory.trim()) {
          setError(
            isGrowthBucket
              ? 'Select an investment vehicle for every line.'
              : 'Select a subcategory for every line.'
          );
          return;
        }
        const lineAmount =
          lines.length === 1 ? receiptTotal : parseFloat(line.amount);
        if (!(lineAmount > 0)) {
          setError('Enter an amount greater than zero for every line.');
          return;
        }
        lineItems.push({
          subcategory: line.subcategory.trim(),
          amount: Number(lineAmount.toFixed(2))
        });
      }

      if (lineItems.length === 0) {
        setError(
          isGrowthBucket
            ? 'Add at least one investment vehicle.'
            : 'Add at least one subcategory.'
        );
        return;
      }

      const linesSum = lineItems.reduce((sum, item) => sum + item.amount, 0);
      if (Math.abs(linesSum - receiptTotal) >= 0.005) {
        setError(
          `Line amounts ($${linesSum.toFixed(2)}) must equal the total ($${receiptTotal.toFixed(2)}).`
        );
        return;
      }

      payload = {
        mode: 'single',
        type: 'Expense',
        bucketId: singleBucket,
        subcategory: lineItems[0].subcategory,
        lineItems,
        amount: receiptTotal,
        note: note.trim()
      };
    }

    if (!onSubmit || !payload) return;

    try {
      setBusy(true);
      await onSubmit(payload);
    } catch (err) {
      const message =
        err && typeof err === 'object' && 'message' in err
          ? String((err as { message: unknown }).message)
          : 'Failed to record transaction.';
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  const isBusy = busy || submitting;

  return (
    <form
      onSubmit={handleSubmit}
      className="mx-auto max-w-2xl space-y-6 rounded-xl border border-slate-800 bg-slate-900 p-6 text-white"
    >
      <div className="flex items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div>
          <h2 className="text-xl font-bold">Add New Transaction</h2>
          <p className="text-sm text-slate-400">
            Record income by source, or split an expense across FACTS buckets.
          </p>
        </div>
        {type === 'Expense' ? (
          <button
            type="button"
            onClick={toggleSplitMode}
            className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-emerald-400 transition hover:bg-slate-700"
          >
            {isSplitMode ? 'Switch to Single Bucket' : '✨ Split Across Buckets'}
          </button>
        ) : null}
      </div>

      <div className="space-y-2">
        <label className="block text-sm font-medium text-slate-200">Type</label>
        <select
          value={type}
          onChange={(e) => {
            const next = e.target.value as 'Expense' | 'Income';
            setType(next);
            if (next === 'Income') {
              setIsSplitMode(false);
              setSplitAmounts({});
              setSingleBucket('');
            } else {
              setIncomeSource('');
              setIsCreatingCustom(false);
              setCustomCategory('');
              if (defaultBucketId) setSingleBucket(defaultBucketId);
            }
            setError(null);
          }}
          className="w-full rounded-lg border border-slate-700 bg-slate-900 p-3 text-slate-100 focus:border-emerald-500 focus:outline-none"
        >
          <option value="Expense">Expense</option>
          <option value="Income">Income</option>
        </select>
      </div>

      <div className="space-y-2">
        <label className="block text-sm font-medium text-slate-200">Total Amount ($)</label>
        <input
          type="number"
          step="0.01"
          min="0"
          placeholder="0.00"
          value={totalAmount}
          onChange={(e) => setTotalAmount(e.target.value)}
          className="w-full rounded-lg border border-slate-700 bg-slate-900 p-3 font-mono text-slate-100 focus:border-emerald-500 focus:outline-none"
        />
      </div>

      {/* Conditional UI: Income Source (with custom add) vs Expense Bucket / split */}
      {type === 'Income' ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label className="block text-sm font-medium text-slate-200">
              Income Category / Source
            </label>
            {!isCreatingCustom ? (
              <button
                type="button"
                onClick={() => {
                  setIsCreatingCustom(true);
                  setIncomeSource('');
                }}
                className="text-xs text-emerald-400 hover:underline"
              >
                + Add Custom Category
              </button>
            ) : null}
          </div>

          {isCreatingCustom ? (
            <div className="flex gap-2">
              <input
                type="text"
                value={customCategory}
                onChange={(e) => setCustomCategory(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleSaveCustomCategory();
                  }
                }}
                placeholder="Enter custom income source..."
                className="flex-1 rounded-lg border border-slate-700 bg-slate-900 p-3 text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={handleSaveCustomCategory}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsCreatingCustom(false);
                  setCustomCategory('');
                }}
                className="rounded-lg bg-slate-800 px-3 py-2 text-sm text-slate-300 hover:bg-slate-700"
              >
                Cancel
              </button>
            </div>
          ) : (
            <select
              value={incomeSource}
              onChange={handleCategoryChange}
              className="w-full rounded-lg border border-slate-700 bg-slate-900 p-3 text-slate-100 focus:border-emerald-500 focus:outline-none"
            >
              <option value="">Select income source...</option>
              {categories.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
              <option value="ADD_NEW">+ Add Custom Category...</option>
            </select>
          )}
          <p className="text-xs text-slate-500">
            Income is allocated across your permanent FACTS buckets automatically.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {!isSplitMode ? (
            <>
              <label className="block text-sm font-medium text-slate-200">Bucket</label>
              <select
                value={singleBucket}
                onChange={(e) => setSingleBucket(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 p-3 text-slate-100 focus:border-emerald-500 focus:outline-none"
              >
                <option value="">Select bucket...</option>
                {buckets.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>

              {singleBucket ? (
                <div className="space-y-3 pt-2">
                  <div className="flex items-center justify-between gap-3">
                    <label className="block text-sm font-medium text-slate-200">
                      {subcategoryLabel}
                    </label>
                    <button
                      type="button"
                      onClick={addExpenseLine}
                      className="text-xs text-emerald-400 hover:underline"
                    >
                      {addLineLabel}
                    </button>
                  </div>

                  <div className="space-y-3">
                    {lines.map((line, index) => {
                      const isCreating = creatingLineKey === line.key;
                      return (
                        <div
                          key={line.key}
                          className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/50 p-3"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                              {isGrowthBucket ? `Investment ${index + 1}` : `Line ${index + 1}`}
                            </span>
                            {lines.length > 1 ? (
                              <button
                                type="button"
                                onClick={() => removeExpenseLine(line.key)}
                                className="text-xs text-rose-400 hover:underline"
                              >
                                Remove
                              </button>
                            ) : null}
                          </div>

                          {isCreating ? (
                            <div className="flex flex-col gap-2 sm:flex-row">
                              <input
                                type="text"
                                value={customSubcategory}
                                onChange={(e) => setCustomSubcategory(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleSaveCustomSubcategory(line.key);
                                  }
                                }}
                                placeholder={customSubcategoryPlaceholder}
                                className="flex-1 rounded-lg border border-slate-700 bg-slate-900 p-3 text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
                              />
                              <div className="flex gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleSaveCustomSubcategory(line.key)}
                                  className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500"
                                >
                                  Save
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCreatingLineKey(null);
                                    setCustomSubcategory('');
                                  }}
                                  className="rounded-lg bg-slate-800 px-3 py-2 text-sm text-slate-300 hover:bg-slate-700"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <select
                              value={line.subcategory}
                              onChange={(e) =>
                                handleLineSubcategoryChange(line.key, e.target.value)
                              }
                              className="w-full rounded-lg border border-slate-700 bg-slate-900 p-3 text-slate-100 focus:border-emerald-500 focus:outline-none"
                            >
                              <option value="">{subcategoryPlaceholder}</option>
                              {subcategoryOptions.map((name) => (
                                <option key={name} value={name}>
                                  {name}
                                </option>
                              ))}
                              <option value="ADD_NEW">{addSubcategoryLabel}...</option>
                            </select>
                          )}

                          {lines.length > 1 || isCreating ? (
                            <div className="relative">
                              <span className="absolute left-3 top-2.5 text-sm text-slate-400">
                                $
                              </span>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                placeholder="0.00"
                                value={line.amount}
                                onChange={(e) =>
                                  handleLineAmountChange(line.key, e.target.value)
                                }
                                className="w-full rounded-lg border border-slate-700 bg-slate-900 py-2.5 pl-7 pr-3 font-mono text-sm text-slate-100 focus:border-emerald-500 focus:outline-none"
                              />
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>

                  {lines.length > 1 ? (
                    <div className="flex items-center justify-between text-sm">
                      <div>
                        <span className="text-slate-400">Lines total: </span>
                        <span className="font-mono font-bold text-emerald-400">
                          ${lineItemsTotal.toFixed(2)}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-400">
                          {linesOverAllocated ? 'Over by: ' : 'Remaining: '}
                        </span>
                        <span
                          className={`font-mono font-bold ${
                            Math.abs(lineRemaining) < 0.005
                              ? 'text-slate-400'
                              : linesOverAllocated
                                ? 'text-rose-400'
                                : 'text-amber-400'
                          }`}
                        >
                          ${Math.abs(lineRemaining).toFixed(2)}
                        </span>
                      </div>
                    </div>
                  ) : null}

                  <p className="text-xs text-slate-500">{subcategoryHint}</p>
                </div>
              ) : null}
            </>
          ) : (
            <div className="space-y-4 rounded-xl border border-slate-800/80 bg-slate-950/60 p-4">
              <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400">
                <span>Bucket Name</span>
                <span>Allocation Amount</span>
              </div>

              <div className="max-h-60 space-y-2.5 overflow-y-auto pr-1">
                {buckets.map((bucket) => (
                  <div
                    key={bucket.id}
                    className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/80 p-2.5"
                  >
                    <span className="text-sm font-medium text-slate-200">{bucket.name}</span>
                    <div className="relative w-36">
                      <span className="absolute left-3 top-2 text-sm text-slate-400">$</span>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder="0.00"
                        value={splitAmounts[bucket.id] ?? ''}
                        onChange={(e) => handleSplitChange(bucket.id, e.target.value)}
                        className="w-full rounded-md border border-slate-700 bg-slate-950 py-1.5 pl-7 pr-3 text-right font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between border-t border-slate-800 pt-3 text-sm">
                <div>
                  <span className="text-slate-400">Allocated: </span>
                  <span className="font-mono font-bold text-emerald-400">
                    ${currentSplitTotal.toFixed(2)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400">
                    {overAllocated ? 'Over by: ' : 'Remaining to Allocate: '}
                  </span>
                  <span
                    className={`font-mono font-bold ${
                      Math.abs(remaining) < 0.005
                        ? 'text-slate-400'
                        : overAllocated
                          ? 'text-rose-400'
                          : 'text-amber-400'
                    }`}
                  >
                    ${Math.abs(remaining).toFixed(2)}
                  </span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="space-y-2">
        <label className="block text-sm font-medium text-slate-200">Note</label>
        <input
          type="text"
          placeholder="Describe the transaction..."
          value={note}
          onChange={(e) => setNote(e.target.value)}
          className="w-full rounded-lg border border-slate-700 bg-slate-900 p-3 text-slate-100 placeholder-slate-600 focus:border-emerald-500 focus:outline-none"
        />
      </div>

      {error ? (
        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={splitBlocked || linesBlocked || isBusy}
        className={`w-full rounded-lg py-3 font-semibold transition ${
          splitBlocked || linesBlocked || isBusy
            ? 'cursor-not-allowed bg-slate-800 text-slate-500'
            : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
        }`}
      >
        {splitBlocked || linesBlocked
          ? 'Resolve Remaining Balance to Submit'
          : isBusy
            ? 'Recording…'
            : 'Record Transaction'}
      </button>

      {footer ? <div className="border-t border-slate-800 pt-4">{footer}</div> : null}
    </form>
  );
}
