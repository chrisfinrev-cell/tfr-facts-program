'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import { api, apiRoutes } from '@/lib/api';

type ImportPanel =
  | 'csv'
  | 'receipt'
  | 'rules'
  | 'history'
  | 'duplicates'
  | 'review';

type PreviewTxn = {
  date?: string;
  description?: string;
  amount?: number;
  type?: string | null;
  needs_direction?: boolean;
  is_duplicate?: boolean;
  duplicate_reason?: string | null;
  duplicate_match_date?: string | null;
  suggested_category_id?: number | null;
  suggested_category_name?: string | null;
  category_id?: number | null;
  merchant_key?: string | null;
};

type DetectedColumns = {
  date?: string | null;
  description?: string | null;
  amount?: string | null;
  debit?: string | null;
  credit?: string | null;
  credit_debit_indicator?: string | null;
  type?: string | null;
  category?: string | null;
  format?: string;
  used_positional_fallback?: boolean;
  mapping_applied?: boolean;
};

type BucketOption = {
  id: number;
  name: string;
  slug?: string;
};

type ColumnMap = {
  date: string;
  description: string;
  amount: string;
  debit: string;
  credit: string;
  indicator: string;
  type: string;
};

type ReviewEdit = {
  date: string;
  description: string;
  type: '' | 'income' | 'expense';
  category_id: number;
  amount: string;
};

function normalizeReviewType(value?: string | null): '' | 'income' | 'expense' {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'income' || v === 'addition' || v === 'credit') return 'income';
  if (v === 'expense' || v === 'subtraction' || v === 'debit') return 'expense';
  return '';
}

function parseReviewAmount(value: string | number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.abs(value);
  const raw = String(value ?? '').trim();
  if (!raw) return NaN;
  const cleaned = raw.replace(/[$,\s]/g, '').replace(/[()]/g, '').replace(/^[+-]/, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? Math.abs(n) : NaN;
}

function defaultReviewEdit(tx: PreviewTxn, fallbackCategoryId = 0): ReviewEdit {
  const type = normalizeReviewType(tx.type);
  return {
    date: tx.date || '',
    description: tx.description || '',
    type,
    category_id: Number(tx.category_id || tx.suggested_category_id || fallbackCategoryId) || fallbackCategoryId,
    amount: tx.amount != null && Number.isFinite(Number(tx.amount)) ? Number(tx.amount).toFixed(2) : ''
  };
}

function emptyColumnMap(): ColumnMap {
  return {
    date: '',
    description: '',
    amount: '',
    debit: '',
    credit: '',
    indicator: '',
    type: ''
  };
}

function columnMapFromDetected(detected?: DetectedColumns | null): ColumnMap {
  return {
    date: detected?.date || '',
    description: detected?.description || '',
    amount: detected?.amount || '',
    debit: detected?.debit || '',
    credit: detected?.credit || '',
    indicator: detected?.credit_debit_indicator || '',
    type: detected?.type || ''
  };
}

function duplicateReasonLabel(reason?: string | null): string {
  if (reason === 'duplicate_in_csv') {
    return 'Same date + amount + description appears earlier in this file';
  }
  if (reason === 'exists_in_account') {
    return 'Already in your ledger on this same date';
  }
  return reason || 'duplicate';
}

type PreviewResponse = {
  success?: boolean;
  format_description?: string;
  file_type?: string;
  parsed?: number;
  duplicate_count?: number;
  transactions?: PreviewTxn[];
  headers?: string[];
  detected_columns?: DetectedColumns;
  categories?: BucketOption[];
  needs_direction_confirm?: boolean;
  direction_warning?: string;
  mapping_required?: boolean;
  error?: string;
};

const PANELS: { id: ImportPanel; label: string; blurb: string }[] = [
  {
    id: 'csv',
    label: '📁 CSV transaction import',
    blurb: 'Upload bank CSV / OFX / QFX and preview mapped rows.'
  },
  {
    id: 'receipt',
    label: '📄 Receipt / document intake',
    blurb: 'Scan a receipt image into FACTS with OCR assist.'
  },
  {
    id: 'rules',
    label: '🧠 Merchant → bucket learning rules',
    blurb: 'Saved merchant mappings that auto-bucket future imports.'
  },
  {
    id: 'history',
    label: '🕘 Import batch history',
    blurb: 'Past import batches with undo support.'
  },
  {
    id: 'duplicates',
    label: '⚠️ Duplicate detection',
    blurb: 'Rows that already exist in your ledger.'
  },
  {
    id: 'review',
    label: '✅ Review & commit to ledger',
    blurb: 'Confirm categories and write the batch.'
  }
];

export default function ImportLedger() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const receiptInputRef = useRef<HTMLInputElement>(null);

  const [panel, setPanel] = useState<ImportPanel>('csv');
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [includeDuplicates, setIncludeDuplicates] = useState<Record<number, boolean>>({});
  const [rowEdits, setRowEdits] = useState<Record<number, ReviewEdit>>({});
  const [newRuleMerchant, setNewRuleMerchant] = useState('');
  const [newRuleCategory, setNewRuleCategory] = useState(0);
  const [receiptResult, setReceiptResult] = useState<string | null>(null);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [columnMap, setColumnMap] = useState<ColumnMap>(emptyColumnMap());
  const [mappingConfirmed, setMappingConfirmed] = useState(false);

  const historyQuery = useQuery({
    queryKey: ['import', 'history'],
    enabled: panel === 'history',
    queryFn: async () => {
      const { data } = await api.get<{ batches?: unknown[] }>(apiRoutes.importHistory);
      return Array.isArray(data?.batches) ? data.batches : [];
    }
  });

  const rulesQuery = useQuery({
    queryKey: ['import', 'merchant-rules'],
    enabled: panel === 'rules',
    queryFn: async () => {
      const { data } = await api.get<{ rules?: unknown[] }>(apiRoutes.importMerchantRules);
      return Array.isArray(data?.rules) ? data.rules : [];
    }
  });

  const accountsQuery = useQuery({
    queryKey: ['bank-accounts'],
    queryFn: async () => {
      try {
        const { data } = await api.get<{ bank_accounts?: { id: number; name: string }[] }>(
          apiRoutes.bankAccounts
        );
        return Array.isArray(data?.bank_accounts) ? data.bank_accounts : [];
      } catch {
        return [];
      }
    }
  });

  const [selectedAccountId, setSelectedAccountId] = useState<number | ''>('');

  const categoriesQuery = useQuery({
    queryKey: ['categories'],
    queryFn: async () => {
      const { data } = await api.get<{ categories?: BucketOption[] } | BucketOption[]>(
        apiRoutes.categories
      );
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.categories)
          ? data.categories
          : [];
      return list
        .map((row) => ({
          id: Number(row.id),
          name: String(row.name || row.slug || 'Bucket'),
          slug: row.slug
        }))
        .filter((row) => Number.isFinite(row.id) && row.id > 0);
    }
  });

  const buckets: BucketOption[] = useMemo(() => {
    if (preview?.categories && preview.categories.length > 0) {
      return preview.categories
        .map((row) => ({
          id: Number(row.id),
          name: String(row.name || row.slug || 'Bucket'),
          slug: row.slug
        }))
        .filter((row) => Number.isFinite(row.id) && row.id > 0);
    }
    return categoriesQuery.data || [];
  }, [preview, categoriesQuery.data]);

  const necessitiesId = useMemo(() => {
    const match = buckets.find(
      (b) => String(b.slug || '').toLowerCase() === 'necessities' || b.name === 'Necessities'
    );
    return match?.id || buckets[0]?.id || 0;
  }, [buckets]);

  const rows = preview?.transactions || [];
  const duplicateRows = useMemo(
    () => rows.map((tx, idx) => ({ tx, idx })).filter(({ tx }) => Boolean(tx.is_duplicate)),
    [rows]
  );

  function editFor(idx: number, tx: PreviewTxn): ReviewEdit {
    return rowEdits[idx] || defaultReviewEdit(tx, necessitiesId);
  }

  function patchRow(idx: number, tx: PreviewTxn, patch: Partial<ReviewEdit>) {
    setRowEdits((prev) => ({
      ...prev,
      [idx]: { ...(prev[idx] || defaultReviewEdit(tx, necessitiesId)), ...patch }
    }));
  }

  const includedRows = useMemo(() => {
    return rows
      .map((tx, idx) => ({ tx, idx, edit: rowEdits[idx] || defaultReviewEdit(tx, necessitiesId) }))
      .filter(({ tx, idx }) => !tx.is_duplicate || includeDuplicates[idx]);
  }, [rows, includeDuplicates, rowEdits, necessitiesId]);

  const missingDirectionCount = includedRows.filter(({ edit }) => !edit.type).length;

  const commitRows = useMemo(() => {
    return includedRows
      .filter(({ edit }) => edit.type === 'income' || edit.type === 'expense')
      .map(({ tx, edit }) => {
        const amount = parseReviewAmount(edit.amount);
        return {
          date: edit.date,
          description: edit.description || 'Imported transaction',
          amount,
          type: edit.type,
          category_id:
            edit.type === 'expense'
              ? edit.category_id || necessitiesId || null
              : edit.category_id || null,
          subcategory: null,
          import_anyway: Boolean(tx.is_duplicate)
        };
      })
      .filter((row) => row.date && Number.isFinite(row.amount) && row.amount > 0);
  }, [includedRows, necessitiesId]);

  const mappingNeedsConfirm = Boolean(
    preview?.file_type === 'csv' &&
      (preview.mapping_required || preview.detected_columns?.used_positional_fallback) &&
      !mappingConfirmed
  );

  useEffect(() => {
    if (!newRuleCategory && necessitiesId) setNewRuleCategory(necessitiesId);
  }, [necessitiesId, newRuleCategory]);

  async function processFile(file: File, nextMap?: ColumnMap) {
    setError(null);
    setStatus(null);
    setBusy(true);
    setFileName(file.name);
    setPendingFile(file);
    setIncludeDuplicates({});
    setRowEdits({});
    try {
      const form = new FormData();
      form.append('file', file);
      if (nextMap) form.append('column_map', JSON.stringify(nextMap));
      const { data } = await api.post<PreviewResponse>(apiRoutes.importCsv, form, {
        timeout: 60000
      });
      if (!data?.success && data?.error) throw new Error(data.error);
      setPreview(data);
      setColumnMap(nextMap || columnMapFromDetected(data.detected_columns));
      setMappingConfirmed(!data.mapping_required);
      const fallbackId =
        (data.categories || []).find(
          (row) =>
            String(row.slug || '').toLowerCase() === 'necessities' || row.name === 'Necessities'
        )?.id || necessitiesId;
      const nextEdits: Record<number, ReviewEdit> = {};
      (data.transactions || []).forEach((tx, idx) => {
        nextEdits[idx] = defaultReviewEdit(tx, fallbackId);
      });
      setRowEdits(nextEdits);
      setPanel('review');
      setStatus(
        `Parsed ${data.parsed ?? data.transactions?.length ?? 0} rows` +
          (data.duplicate_count ? ` · ${data.duplicate_count} possible duplicates` : '')
      );
    } catch (err) {
      const message =
        (err as { response?: { data?: { error?: string } }; message?: string })?.response?.data
          ?.error ||
        (err as { message?: string })?.message ||
        'Upload failed';
      setError(message);
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  async function applyColumnMapping() {
    if (!pendingFile) {
      setError('Upload a CSV first so columns can be remapped.');
      return;
    }
    await processFile(pendingFile, columnMap);
    setMappingConfirmed(true);
  }

  async function commitImport() {
    if (!preview || includedRows.length === 0) {
      setError('Nothing to commit. Upload a file first.');
      setPanel('csv');
      return;
    }
    if (mappingNeedsConfirm) {
      setError('Confirm the detected column mapping before commit.');
      return;
    }
    if (missingDirectionCount > 0) {
      setError(
        `${missingDirectionCount} row${missingDirectionCount === 1 ? '' : 's'} still ${
          missingDirectionCount === 1 ? 'needs' : 'need'
        } addition or subtraction (income or expense) before commit.`
      );
      return;
    }
    if (commitRows.length !== includedRows.length) {
      setError('Each committed row needs a date and an amount greater than zero.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        transactions: commitRows,
        file_name: fileName || 'upload.csv',
        file_type: preview.file_type || 'csv'
      };
      if (selectedAccountId) body.bank_account_id = selectedAccountId;

      const { data } = await api.post<{
        success?: boolean;
        imported?: number;
        duplicates_skipped?: number;
        error?: string;
      }>(apiRoutes.importCsvSave, body);

      if (data?.success === false) throw new Error(data.error || 'Save failed');

      setStatus(
        `Committed ${data?.imported ?? commitRows.length} transactions` +
          (data?.duplicates_skipped ? ` · skipped ${data.duplicates_skipped} duplicates` : '')
      );
      setPreview(null);
      setFileName('');
      setPendingFile(null);
      setMappingConfirmed(false);
      await queryClient.invalidateQueries({ queryKey: ['import', 'history'] });
      await queryClient.invalidateQueries({ queryKey: ['buckets', 'dashboard'] });
      await queryClient.invalidateQueries({ queryKey: ['transactions', 'history'] });
      setPanel('history');
    } catch (err) {
      const message =
        (err as { response?: { data?: { error?: string } }; message?: string })?.response?.data
          ?.error ||
        (err as { message?: string })?.message ||
        'Commit failed';
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  async function undoBatch(id: number) {
    setBusy(true);
    setError(null);
    try {
      await api.delete(`${apiRoutes.importBatch}/${id}`);
      setStatus(`Undid import batch #${id}`);
      await queryClient.invalidateQueries({ queryKey: ['import', 'history'] });
      await queryClient.invalidateQueries({ queryKey: ['buckets', 'dashboard'] });
    } catch (err) {
      setError(
        (err as { response?: { data?: { error?: string } }; message?: string })?.response?.data
          ?.error ||
          (err as { message?: string })?.message ||
          'Undo failed'
      );
    } finally {
      setBusy(false);
    }
  }

  async function saveRule() {
    const merchant = newRuleMerchant.trim();
    if (!merchant) {
      setError('Enter a merchant key (e.g. uber, whole foods).');
      return;
    }
    if (!newRuleCategory) {
      setError('Choose a bucket for this merchant rule.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.post(apiRoutes.importMerchantRules, {
        merchant_key: merchant,
        category_id: newRuleCategory
      });
      setNewRuleMerchant('');
      setStatus(`Saved rule for “${merchant}”`);
      await queryClient.invalidateQueries({ queryKey: ['import', 'merchant-rules'] });
    } catch (err) {
      setError(
        (err as { response?: { data?: { error?: string } }; message?: string })?.response?.data
          ?.error ||
          (err as { message?: string })?.message ||
          'Could not save rule'
      );
    } finally {
      setBusy(false);
    }
  }

  async function deleteRule(id: number) {
    setBusy(true);
    try {
      await api.delete(`${apiRoutes.importMerchantRules}/${id}`);
      await queryClient.invalidateQueries({ queryKey: ['import', 'merchant-rules'] });
    } catch (err) {
      setError(
        (err as { response?: { data?: { error?: string } }; message?: string })?.response?.data
          ?.error || 'Delete failed'
      );
    } finally {
      setBusy(false);
    }
  }

  function receiptUploadError(err: unknown): string {
    const axiosErr = err as {
      response?: { data?: { error?: string; message?: string }; status?: number };
      message?: string;
    };
    const data = axiosErr.response?.data;
    if (data?.error && data.error !== 'Server error') return data.error;
    if (data?.message) return data.message;
    if (data?.error) return data.error;
    return axiosErr.message || 'Receipt scan failed';
  }

  async function scanReceipt(file: File) {
    const mime = (file.type || '').toLowerCase();
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
    if (mime && !allowed.includes(mime)) {
      setError(
        'Only JPG, PNG, WEBP, or HEIC images are supported for receipt scanning (PDF is not supported here).'
      );
      return;
    }

    setBusy(true);
    setError(null);
    setReceiptResult(null);
    try {
      const form = new FormData();
      form.append('file', file);
      // Let the browser set multipart boundaries — do not force Content-Type manually.
      const { data } = await api.post(apiRoutes.receiptsScan, form);
      setReceiptResult(JSON.stringify(data, null, 2));
      setStatus('Receipt scanned — review extracted fields below.');
    } catch (err) {
      setError(receiptUploadError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 font-sans text-slate-100">
      <Navbar />

      <main className="mx-auto w-full max-w-5xl flex-1 space-y-6 px-6 py-8">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
            Ledger intake
          </p>
          <h1 className="mt-1 text-3xl font-bold tracking-tight text-white">Import Ledger</h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">
            Upload CSV and document imports into your FACTS transaction history with merchant
            learning rules.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          {PANELS.map((item) => {
            const active = panel === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setPanel(item.id);
                  setError(null);
                }}
                className={`rounded-xl border px-4 py-3 text-left transition ${
                  active
                    ? 'border-emerald-500/50 bg-emerald-500/10 text-white'
                    : 'border-slate-800 bg-slate-900/70 text-slate-300 hover:border-slate-600'
                }`}
              >
                <div className="text-sm font-semibold">{item.label}</div>
                <div className="mt-1 text-xs text-slate-400">{item.blurb}</div>
              </button>
            );
          })}
        </div>

        {status ? (
          <p className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
            {status}
          </p>
        ) : null}
        {error ? (
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
            {error}
          </p>
        ) : null}

        <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6">
          {panel === 'csv' ? (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-white">CSV / OFX / QFX upload</h2>
              <p className="text-sm text-slate-400">
                Drop a bank export. We’ll detect columns, flag duplicates, and suggest FACTS
                buckets.
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.ofx,.qfx,text/csv"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void processFile(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
                className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? 'Processing…' : 'Choose file to import'}
              </button>
              {fileName ? (
                <p className="text-xs text-slate-500">Last file: {fileName}</p>
              ) : null}
            </div>
          ) : null}

          {panel === 'receipt' ? (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-white">Receipt / document intake</h2>
              <p className="text-sm text-slate-400">
                Upload a receipt photo (JPG, PNG, WEBP, or HEIC) for OCR extraction. PDF is not
                supported on this path — use CSV import for statement files.
              </p>
              <input
                ref={receiptInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.heic,.heif"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void scanReceipt(file);
                  e.target.value = '';
                }}
              />
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => receiptInputRef.current?.click()}
                  className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  {busy ? 'Scanning…' : 'Upload receipt'}
                </button>
                <a
                  href="/receipt-scanner"
                  className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm text-slate-200 hover:border-slate-500"
                >
                  Open receipt scanner
                </a>
              </div>
              {receiptResult ? (
                <pre className="max-h-72 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-300">
                  {receiptResult}
                </pre>
              ) : null}
            </div>
          ) : null}

          {panel === 'rules' ? (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-white">Merchant → bucket rules</h2>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  value={newRuleMerchant}
                  onChange={(e) => setNewRuleMerchant(e.target.value)}
                  placeholder="Merchant key (e.g. shell, netflix)"
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                />
                <select
                  value={newRuleCategory}
                  onChange={(e) => setNewRuleCategory(Number(e.target.value))}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                >
                  {buckets.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveRule()}
                  className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
                >
                  Save rule
                </button>
              </div>
              {rulesQuery.isLoading ? (
                <p className="text-sm text-slate-500">Loading rules…</p>
              ) : (rulesQuery.data || []).length === 0 ? (
                <p className="text-sm text-slate-500">No merchant rules yet.</p>
              ) : (
                <ul className="divide-y divide-slate-800 rounded-xl border border-slate-800">
                  {(rulesQuery.data || []).map((rule) => {
                    const r = rule as {
                      id: number;
                      merchant_key: string;
                      category_name?: string;
                      use_count?: number;
                    };
                    return (
                      <li
                        key={r.id}
                        className="flex items-center justify-between gap-3 px-4 py-3 text-sm"
                      >
                        <div>
                          <div className="font-medium text-white">{r.merchant_key}</div>
                          <div className="text-xs text-slate-400">
                            {r.category_name || 'Bucket'} · used {r.use_count ?? 0}×
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void deleteRule(r.id)}
                          className="text-xs text-rose-300 hover:underline"
                        >
                          Delete
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          {panel === 'history' ? (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-white">Import batch history</h2>
              {historyQuery.isLoading ? (
                <p className="text-sm text-slate-500">Loading history…</p>
              ) : (historyQuery.data || []).length === 0 ? (
                <p className="text-sm text-slate-500">No import batches yet.</p>
              ) : (
                <ul className="divide-y divide-slate-800 rounded-xl border border-slate-800">
                  {(historyQuery.data || []).map((batch) => {
                    const b = batch as {
                      id: number;
                      file_name?: string;
                      record_count?: number;
                      imported_at?: string;
                      file_type?: string;
                    };
                    return (
                      <li
                        key={b.id}
                        className="flex items-center justify-between gap-3 px-4 py-3 text-sm"
                      >
                        <div>
                          <div className="font-medium text-white">
                            {b.file_name || `Batch #${b.id}`}
                          </div>
                          <div className="text-xs text-slate-400">
                            {b.record_count ?? 0} rows · {b.file_type || 'csv'} ·{' '}
                            {b.imported_at
                              ? String(b.imported_at).slice(0, 19).replace('T', ' ')
                              : '—'}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void undoBatch(b.id)}
                          className="text-xs text-amber-300 hover:underline"
                        >
                          Undo
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          {panel === 'duplicates' ? (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-white">Duplicate detection</h2>
              {!preview ? (
                <p className="text-sm text-slate-400">
                  Upload a CSV first — duplicates are detected against your existing ledger.
                </p>
              ) : duplicateRows.length === 0 ? (
                <p className="text-sm text-emerald-300">No duplicates found in this preview.</p>
              ) : (
                <>
                  <p className="text-xs text-slate-500">
                    Duplicates require the same calendar date. Different dates are never treated as
                    duplicates.
                  </p>
                  <ul className="space-y-2">
                    {duplicateRows.map(({ tx, idx }) => (
                      <li
                        key={idx}
                        className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-sm"
                      >
                        <div className="min-w-0">
                          <div className="text-white">
                            <span className="font-mono text-xs text-emerald-300">
                              {tx.duplicate_match_date || tx.date || '—'}
                            </span>
                            <span className="mx-2 text-slate-600">·</span>
                            <span className="text-slate-200">{tx.description || '—'}</span>
                          </div>
                          <div className="text-xs text-slate-400">
                            ${Number(editFor(idx, tx).amount || tx.amount || 0).toFixed(2)} ·{' '}
                            {duplicateReasonLabel(tx.duplicate_reason)}
                          </div>
                        </div>
                        <label className="flex shrink-0 items-center gap-2 text-xs text-slate-300">
                          <input
                            type="checkbox"
                            checked={Boolean(includeDuplicates[idx])}
                            onChange={(e) =>
                              setIncludeDuplicates((prev) => ({
                                ...prev,
                                [idx]: e.target.checked
                              }))
                            }
                          />
                          Import anyway
                        </label>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {preview ? (
                <button
                  type="button"
                  onClick={() => setPanel('review')}
                  className="text-sm text-emerald-400 hover:underline"
                >
                  Continue to review →
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setPanel('csv')}
                  className="text-sm text-emerald-400 hover:underline"
                >
                  ← Go to CSV upload
                </button>
              )}
            </div>
          ) : null}

          {panel === 'review' ? (
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-white">Review &amp; commit</h2>
              {!preview ? (
                <p className="text-sm text-slate-400">
                  No preview loaded.{' '}
                  <button
                    type="button"
                    className="text-emerald-400 hover:underline"
                    onClick={() => setPanel('csv')}
                  >
                    Upload a file
                  </button>
                </p>
              ) : (
                <>
                  <p className="text-sm text-slate-400">
                    {preview.format_description || 'Import preview'} · {rows.length} rows · committing{' '}
                    {commitRows.length}
                  </p>
                  <p className="text-xs text-slate-500">
                    Edit date, description, type, bucket, and amount before commit. Type is the plus
                    or minus: Income is an addition, Expense is a subtraction. Unsigned bank amounts
                    stay unsigned until you confirm the type.
                  </p>
                  {preview.needs_direction_confirm ? (
                    <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                      {preview.direction_warning ||
                        'This file has no negative signs, parentheses, or debit/credit/type columns. Confirm whether each row is a deposit (income) or an expense before commit.'}
                    </p>
                  ) : null}
                  {missingDirectionCount > 0 ? (
                    <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                      {missingDirectionCount} included row
                      {missingDirectionCount === 1 ? '' : 's'} still{' '}
                      {missingDirectionCount === 1 ? 'needs' : 'need'} Income or Expense. Unsigned
                      amounts are not guessed.
                    </p>
                  ) : null}

                  {preview.file_type === 'csv' ? (
                    <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4">
                      <div>
                        <h3 className="text-sm font-semibold text-white">Detected columns</h3>
                        <p className="mt-1 text-xs text-slate-400">
                          Confirm or remap date, description, amount, and debit/credit/type columns
                          before commit. Unusual headers are not committed from a silent positional
                          guess.
                        </p>
                      </div>
                      {preview.detected_columns?.used_positional_fallback ? (
                        <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                          Some columns were guessed by position. Map them to the correct headers,
                          then apply the mapping.
                        </p>
                      ) : null}
                      <div className="grid gap-2 sm:grid-cols-2">
                        {(
                          [
                            ['date', 'Date'],
                            ['description', 'Description'],
                            ['amount', 'Amount'],
                            ['debit', 'Debit / withdrawal'],
                            ['credit', 'Credit / deposit'],
                            ['indicator', 'DR/CR indicator'],
                            ['type', 'Type']
                          ] as const
                        ).map(([key, label]) => (
                          <label key={key} className="text-xs text-slate-400">
                            {label}
                            <select
                              value={columnMap[key]}
                              onChange={(e) =>
                                setColumnMap((prev) => ({ ...prev, [key]: e.target.value }))
                              }
                              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                            >
                              <option value="">Not used</option>
                              {(preview.headers || []).map((header) => (
                                <option key={header} value={header}>
                                  {header}
                                </option>
                              ))}
                            </select>
                          </label>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          disabled={busy || !pendingFile}
                          onClick={() => void applyColumnMapping()}
                          className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-200 hover:border-slate-500"
                        >
                          Apply mapping
                        </button>
                        {preview.detected_columns?.used_positional_fallback ? (
                          <label className="flex items-center gap-2 text-xs text-slate-300">
                            <input
                              type="checkbox"
                              checked={mappingConfirmed}
                              onChange={(e) => setMappingConfirmed(e.target.checked)}
                            />
                            These columns are correct
                          </label>
                        ) : (
                          <span className="text-xs text-emerald-300">Header names matched.</span>
                        )}
                      </div>
                    </div>
                  ) : null}

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <label className="text-xs text-slate-400">Destination account</label>
                    <select
                      value={selectedAccountId}
                      onChange={(e) =>
                        setSelectedAccountId(
                          e.target.value ? Number(e.target.value) : ''
                        )
                      }
                      className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                    >
                      <option value="">Auto — Manual Ledger</option>
                      {(accountsQuery.data || []).map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="max-h-80 overflow-auto rounded-xl border border-slate-800">
                    <table className="w-full text-left text-sm">
                      <thead className="sticky top-0 bg-slate-950 text-xs uppercase text-slate-500">
                        <tr>
                          <th className="px-3 py-2">Date</th>
                          <th className="px-3 py-2">Description</th>
                          <th className="px-3 py-2">Type</th>
                          <th className="px-3 py-2">Bucket</th>
                          <th className="px-3 py-2 text-right">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800">
                        {rows.map((tx, idx) => {
                          const skipped = Boolean(tx.is_duplicate) && !includeDuplicates[idx];
                          const edit = editFor(idx, tx);
                          return (
                            <tr
                              key={idx}
                              className={skipped ? 'opacity-40' : undefined}
                            >
                              <td className="px-3 py-2">
                                <input
                                  type="date"
                                  value={edit.date}
                                  aria-label={`Date for row ${idx + 1}`}
                                  onChange={(e) => patchRow(idx, tx, { date: e.target.value })}
                                  className="w-[9.5rem] rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-200"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <div className="flex items-center gap-2">
                                  <input
                                    type="text"
                                    value={edit.description}
                                    aria-label={`Description for row ${idx + 1}`}
                                    onChange={(e) =>
                                      patchRow(idx, tx, { description: e.target.value })
                                    }
                                    className="min-w-[10rem] flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-200"
                                  />
                                  {tx.is_duplicate ? (
                                    <span className="text-[10px] uppercase text-amber-400">dup</span>
                                  ) : null}
                                </div>
                              </td>
                              <td className="px-3 py-2">
                                <select
                                  value={edit.type}
                                  aria-label={`Type for row ${idx + 1}`}
                                  onChange={(e) =>
                                    patchRow(idx, tx, {
                                      type: e.target.value as ReviewEdit['type']
                                    })
                                  }
                                  className={`rounded border px-2 py-1 text-xs ${
                                    edit.type
                                      ? 'border-slate-700 bg-slate-950 text-slate-200'
                                      : 'border-amber-500/60 bg-slate-950 text-amber-200'
                                  }`}
                                >
                                  <option value="">Set + or −</option>
                                  <option value="income">Income (+)</option>
                                  <option value="expense">Expense (−)</option>
                                </select>
                              </td>
                              <td className="px-3 py-2">
                                <select
                                  value={edit.category_id}
                                  aria-label={`Bucket for row ${idx + 1}`}
                                  onChange={(e) =>
                                    patchRow(idx, tx, { category_id: Number(e.target.value) })
                                  }
                                  className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-xs"
                                >
                                  {buckets.map((b) => (
                                    <option key={b.id} value={b.id}>
                                      {b.name}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="px-3 py-2 text-right">
                                <input
                                  type="text"
                                  inputMode="decimal"
                                  value={edit.amount}
                                  aria-label={`Amount for row ${idx + 1}`}
                                  onChange={(e) => patchRow(idx, tx, { amount: e.target.value })}
                                  className="w-24 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-right font-mono text-xs text-slate-200"
                                />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className="flex flex-wrap gap-3">
                    <button
                      type="button"
                      disabled={
                        busy ||
                        includedRows.length === 0 ||
                        missingDirectionCount > 0 ||
                        mappingNeedsConfirm
                      }
                      onClick={() => void commitImport()}
                      className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      {busy ? 'Committing…' : `Commit ${commitRows.length} transactions`}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPanel('duplicates')}
                      className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm text-slate-200"
                    >
                      Review duplicates
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : null}
        </section>

        <Link href="/dashboard" className="inline-block text-sm text-slate-400 hover:text-white">
          ← Back to Dashboard
        </Link>
      </main>
    </div>
  );
}
