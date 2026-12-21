'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import PlaidLinkButton from '@/components/PlaidLinkButton';
import BrokerageTradePanel from '@/components/BrokerageTradePanel';
import { api, apiRoutes } from '@/lib/api';

type SectionId = 'banks' | 'cards' | 'loans' | 'brokerage' | 'crypto' | 'gifts';
type Side = 'asset' | 'liability';
type Source = 'plaid' | 'manual';

type LedgerRow = {
  id: string;
  source: Source;
  title: string;
  detail: string;
  amount: number;
  secondary?: string;
  removable?: boolean;
};

type SectionMeta = {
  id: SectionId;
  label: string;
  short: string;
  hint: string;
  side: Side;
  acceptsPlaid: boolean;
};

type PocketSummary = {
  count: number;
  total: number;
  linked: number;
};

type PlaidAccount = {
  id?: number | string;
  account_id?: string;
  institution_name?: string | null;
  account_name?: string | null;
  name?: string | null;
  account_type?: string | null;
  type?: string | null;
  account_subtype?: string | null;
  subtype?: string | null;
  available_balance?: number | string | null;
  current_balance?: number | string | null;
  last_synced_at?: string | null;
  last_sync_at?: string | null;
};

const SECTIONS: SectionMeta[] = [
  {
    id: 'banks',
    label: '🏦 Connected banks & cash accounts',
    short: 'Cash',
    hint: 'Plaid-linked checking/savings plus any cash accounts you track by hand.',
    side: 'asset',
    acceptsPlaid: true
  },
  {
    id: 'cards',
    label: '💳 Credit cards & revolving balances',
    short: 'Cards',
    hint: 'Plaid-linked credit accounts plus revolving balances you track by hand.',
    side: 'liability',
    acceptsPlaid: true
  },
  {
    id: 'loans',
    label: '🏠 Loans & liability ledgers',
    short: 'Loans',
    hint: 'Plaid-linked loans plus mortgage/auto/student balances you track by hand.',
    side: 'liability',
    acceptsPlaid: true
  },
  {
    id: 'brokerage',
    label: '📈 Brokerage & investment holdings',
    short: 'Investments',
    hint: 'Brokerage, IRA, and Roth IRA balances. Log trades inside each account. Only a withdrawal can enter allocation buckets.',
    side: 'asset',
    acceptsPlaid: true
  },
  {
    id: 'crypto',
    label: '₿ Crypto wallets',
    short: 'Crypto',
    hint: 'Manual holdings and linked EVM wallets. Plaid does not populate this pocket.',
    side: 'asset',
    acceptsPlaid: false
  },
  {
    id: 'gifts',
    label: '🎁 Gift card inventory',
    short: 'Gift cards',
    hint: 'Store balances so spending a card is not a second expense. Manual only.',
    side: 'asset',
    acceptsPlaid: false
  }
];

const EMPTY_POCKETS: Record<SectionId, PocketSummary> = {
  banks: { count: 0, total: 0, linked: 0 },
  cards: { count: 0, total: 0, linked: 0 },
  loans: { count: 0, total: 0, linked: 0 },
  brokerage: { count: 0, total: 0, linked: 0 },
  crypto: { count: 0, total: 0, linked: 0 },
  gifts: { count: 0, total: 0, linked: 0 }
};

function money(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '$0.00';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function num(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function errorText(err: unknown, fallback: string) {
  const data = (err as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
  return data?.message || data?.error || fallback;
}

function fieldClass() {
  return 'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500';
}

function titleCase(value?: string | null) {
  if (!value) return '';
  return value.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatWhen(iso?: string | null) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString();
}

function plaidPocket(account: PlaidAccount): SectionId | null {
  const type = String(account.account_type || account.type || '').toLowerCase();
  const subtype = String(account.account_subtype || account.subtype || '').toLowerCase();

  if (type === 'credit' || subtype.includes('credit')) return 'cards';
  if (type === 'loan' || subtype.includes('loan') || subtype.includes('mortgage')) return 'loans';
  if (type === 'investment' || type === 'brokerage' || subtype.includes('brokerage') || subtype.includes('401') || subtype.includes('ira')) {
    return 'brokerage';
  }
  if (type === 'depository' || subtype.includes('checking') || subtype.includes('savings') || subtype.includes('cash')) {
    return 'banks';
  }
  if (type === 'other') return 'banks';
  return null;
}

function plaidBalance(account: PlaidAccount) {
  return num(account.current_balance ?? account.available_balance);
}

function plaidRowsFor(section: SectionId, accounts: PlaidAccount[]): LedgerRow[] {
  return accounts
    .filter((account) => plaidPocket(account) === section)
    .map((account) => {
      const when = formatWhen(account.last_synced_at || account.last_sync_at);
      const subtype = titleCase(account.account_subtype || account.subtype || account.account_type || account.type);
      return {
        id: `plaid-${account.account_id || account.id}`,
        source: 'plaid' as const,
        title: String(account.account_name || account.name || 'Linked account'),
        detail: [account.institution_name || 'Linked institution', subtype].filter(Boolean).join(' · '),
        amount: plaidBalance(account),
        secondary: when ? `Last sync ${when}` : 'Linked via Plaid',
        removable: false
      };
    });
}

function sumRows(rows: Array<{ current_balance?: unknown; current_value_usd?: unknown }>, key: 'current_balance' | 'current_value_usd' = 'current_balance') {
  return rows.reduce((sum, row) => sum + num(row[key]), 0);
}

async function fetchPlaidAccounts(): Promise<PlaidAccount[]> {
  try {
    const { data } = await api.get<{ accounts?: PlaidAccount[] }>(apiRoutes.plaidAccounts);
    return data.accounts || [];
  } catch (err) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 404 || status === 403) return [];
    throw err;
  }
}

export default function AccountsManager() {
  const requestId = useRef(0);
  const [section, setSection] = useState<SectionId>('banks');
  const [rows, setRows] = useState<LedgerRow[]>([]);
  const [wallets, setWallets] = useState<Array<{ id: number; label: string; address: string }>>([]);
  const [pockets, setPockets] = useState(EMPTY_POCKETS);
  const [plaidAccounts, setPlaidAccounts] = useState<PlaidAccount[]>([]);
  const [connectionCount, setConnectionCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [overviewLoading, setOverviewLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [spendId, setSpendId] = useState<string | null>(null);
  const [spendAmount, setSpendAmount] = useState('');
  const [tradeAccountId, setTradeAccountId] = useState<string | null>(null);

  const refreshOverview = useCallback(async () => {
    setOverviewLoading(true);
    const next = {
      banks: { count: 0, total: 0, linked: 0 },
      cards: { count: 0, total: 0, linked: 0 },
      loans: { count: 0, total: 0, linked: 0 },
      brokerage: { count: 0, total: 0, linked: 0 },
      crypto: { count: 0, total: 0, linked: 0 },
      gifts: { count: 0, total: 0, linked: 0 }
    };

    let linkedAccounts: PlaidAccount[] = [];
    try {
      linkedAccounts = await fetchPlaidAccounts();
      setPlaidAccounts(linkedAccounts);
      for (const account of linkedAccounts) {
        const pocket = plaidPocket(account);
        if (!pocket) continue;
        next[pocket].count += 1;
        next[pocket].linked += 1;
        next[pocket].total += plaidBalance(account);
      }
    } catch {
      setPlaidAccounts([]);
    }

    try {
      const { data } = await api.get<{ active_connections?: number }>(apiRoutes.plaidStatus);
      setConnectionCount(Number(data.active_connections || 0));
    } catch {
      setConnectionCount(linkedAccounts.length ? 1 : 0);
    }

    const jobs: Array<Promise<void>> = [
      api
        .get<{ bank_accounts?: Array<Record<string, unknown>> }>('/api/bank-accounts')
        .then(({ data }) => {
          const list = data.bank_accounts || [];
          next.banks.count += list.length;
          next.banks.total += sumRows(list);
        })
        .catch(() => undefined),
      api
        .get<{ credit_cards?: Array<Record<string, unknown>> }>('/api/credit-cards')
        .then(({ data }) => {
          const list = data.credit_cards || [];
          next.cards.count += list.length;
          next.cards.total += sumRows(list);
        })
        .catch(() => undefined),
      api
        .get<{ loans?: Array<Record<string, unknown>> }>('/api/loans')
        .then(({ data }) => {
          const list = data.loans || [];
          next.loans.count += list.length;
          next.loans.total += sumRows(list);
        })
        .catch(() => undefined),
      api
        .get<{ brokerage_accounts?: Array<Record<string, unknown>> }>('/api/brokerage-accounts')
        .then(({ data }) => {
          const list = data.brokerage_accounts || [];
          next.brokerage.count += list.length;
          next.brokerage.total += sumRows(list);
        })
        .catch(() => undefined),
      api
        .get<{ holdings?: Array<Record<string, unknown>>; summary?: { totalValue?: number } }>('/api/crypto/holdings')
        .then(({ data }) => {
          const list = data.holdings || [];
          next.crypto.count += list.length;
          next.crypto.total += num(data.summary?.totalValue) || sumRows(list, 'current_value_usd');
        })
        .catch(() => undefined),
      api
        .get<{ gift_cards?: Array<Record<string, unknown>> }>('/api/gift-cards')
        .then(({ data }) => {
          const list = data.gift_cards || [];
          next.gifts.count += list.length;
          next.gifts.total += sumRows(list);
        })
        .catch(() => undefined)
    ];
    await Promise.all(jobs);
    setPockets(next);
    setOverviewLoading(false);
  }, []);

  const load = useCallback(
    async (id: SectionId, linked: PlaidAccount[] = plaidAccounts) => {
      const token = ++requestId.current;
      setLoading(true);
      setError(null);
      setWallets([]);
      setSpendId(null);
      setSpendAmount('');
      try {
        let manual: LedgerRow[] = [];
        if (id === 'banks') {
          const { data } = await api.get<{ bank_accounts?: Array<Record<string, unknown>> }>('/api/bank-accounts');
          if (token !== requestId.current) return;
          manual = (data.bank_accounts || []).map((row) => ({
            id: `manual-${row.id}`,
            source: 'manual' as const,
            title: String(row.name || 'Bank account'),
            detail: [row.institution_name, row.account_type].filter(Boolean).join(' · ') || 'Cash account',
            amount: num(row.current_balance),
            removable: true
          }));
        } else if (id === 'cards') {
          const { data } = await api.get<{ credit_cards?: Array<Record<string, unknown>> }>('/api/credit-cards');
          if (token !== requestId.current) return;
          manual = (data.credit_cards || []).map((row) => ({
            id: `manual-${row.id}`,
            source: 'manual' as const,
            title: String(row.name || 'Credit card'),
            detail: [row.institution, row.apr != null ? `${row.apr}% APR` : ''].filter(Boolean).join(' · ') || 'Revolving balance',
            amount: num(row.current_balance),
            secondary: row.credit_limit != null ? `Limit ${money(row.credit_limit)}` : undefined,
            removable: true
          }));
        } else if (id === 'loans') {
          const { data } = await api.get<{ loans?: Array<Record<string, unknown>> }>('/api/loans');
          if (token !== requestId.current) return;
          manual = (data.loans || []).map((row) => ({
            id: `manual-${row.id}`,
            source: 'manual' as const,
            title: String(row.name || 'Loan'),
            detail: [row.loan_type, row.institution].filter(Boolean).join(' · '),
            amount: num(row.current_balance),
            secondary: row.monthly_payment != null ? `${money(row.monthly_payment)}/mo` : undefined,
            removable: true
          }));
        } else if (id === 'brokerage') {
          const { data } = await api.get<{ brokerage_accounts?: Array<Record<string, unknown>> }>('/api/brokerage-accounts');
          if (token !== requestId.current) return;
          manual = (data.brokerage_accounts || []).map((row) => ({
            id: `manual-${row.id}`,
            source: 'manual' as const,
            title: String(row.name || 'Brokerage'),
            detail: [row.institution, row.account_type].filter(Boolean).join(' · ') || 'Investment account',
            amount: num(row.current_balance),
            secondary: row.cash_balance != null ? `Cash ${money(row.cash_balance)}` : undefined,
            removable: true
          }));
        } else if (id === 'crypto') {
          const { data } = await api.get<{
            holdings?: Array<Record<string, unknown>>;
            wallets?: Array<Record<string, unknown>>;
          }>('/api/crypto/holdings');
          if (token !== requestId.current) return;
          manual = (data.holdings || []).map((row) => ({
            id: `manual-${row.id}`,
            source: 'manual' as const,
            title: String(row.coin_symbol || row.coin_name || 'Holding'),
            detail: [row.coin_name, row.quantity != null ? `${row.quantity} units` : ''].filter(Boolean).join(' · '),
            amount: num(row.current_value_usd),
            removable: true
          }));
          setWallets(
            (data.wallets || []).map((row) => ({
              id: Number(row.id),
              label: String(row.label || 'Wallet'),
              address: String(row.address || '')
            }))
          );
        } else {
          const { data } = await api.get<{ gift_cards?: Array<Record<string, unknown>> }>('/api/gift-cards');
          if (token !== requestId.current) return;
          manual = (data.gift_cards || []).map((row) => ({
            id: `manual-${row.id}`,
            source: 'manual' as const,
            title: String(row.name || 'Gift card'),
            detail: `Started at ${money(row.initial_balance)}`,
            amount: num(row.current_balance),
            secondary:
              num(row.initial_balance) > 0
                ? `${Math.round((num(row.current_balance) / num(row.initial_balance)) * 100)}% left`
                : undefined,
            removable: true
          }));
        }

        if (token !== requestId.current) return;
        setRows([...plaidRowsFor(id, linked), ...manual]);
      } catch (err) {
        if (token !== requestId.current) return;
        setRows([]);
        setError(errorText(err, 'Could not load this pocket.'));
      } finally {
        if (token === requestId.current) setLoading(false);
      }
    },
    [plaidAccounts]
  );

  useEffect(() => {
    void refreshOverview();
  }, [refreshOverview]);

  useEffect(() => {
    void load(section, plaidAccounts);
  }, [load, section, plaidAccounts]);

  async function afterChange() {
    await refreshOverview();
    await load(section, plaidAccounts);
  }

  async function handleSyncNow() {
    setSyncBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { data } = await api.post<{
        success?: boolean;
        synced?: number;
        balances_updated?: number;
        message?: string;
      }>(apiRoutes.plaidSyncTransactions, {});
      setNotice(
        data.message ||
          `Plaid sync complete. ${data.balances_updated ?? 0} balances updated` +
            (data.synced != null ? `, ${data.synced} transactions processed.` : '.')
      );
      await afterChange();
    } catch (err) {
      setError(errorText(err, 'Could not sync Plaid accounts.'));
    } finally {
      setSyncBusy(false);
    }
  }

  async function remove(row: LedgerRow) {
    if (row.source !== 'manual') return;
    const manualId = Number(String(row.id).replace('manual-', ''));
    const path =
      section === 'banks'
        ? `/api/bank-accounts/${manualId}`
        : section === 'cards'
          ? `/api/credit-cards/${manualId}`
          : section === 'loans'
            ? `/api/loans/${manualId}`
            : section === 'brokerage'
              ? `/api/brokerage-accounts/${manualId}`
              : section === 'crypto'
                ? `/api/crypto/holdings/${manualId}`
                : `/api/gift-cards/${manualId}`;
    setBusy(true);
    setError(null);
    try {
      await api.delete(path);
      setNotice('Removed from your tracking wallet.');
      await afterChange();
    } catch (err) {
      setError(errorText(err, 'Could not remove that record.'));
    } finally {
      setBusy(false);
    }
  }

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (section === 'banks') {
        await api.post('/api/bank-accounts', {
          name: body.name,
          institution_name: body.institution,
          account_type: body.account_type,
          starting_balance: Number(body.balance || 0)
        });
      } else if (section === 'cards') {
        await api.post('/api/credit-cards', {
          name: body.name,
          institution: body.institution,
          credit_limit: Number(body.limit || 0),
          current_balance: Number(body.balance || 0),
          apr: Number(body.apr || 0)
        });
      } else if (section === 'loans') {
        await api.post('/api/loans', {
          name: body.name,
          institution: body.institution,
          loan_type: body.loan_type,
          current_balance: Number(body.balance || 0),
          interest_rate: Number(body.rate || 0),
          monthly_payment: Number(body.payment || 0)
        });
      } else if (section === 'brokerage') {
        await api.post('/api/brokerage-accounts', {
          name: body.name,
          institution: body.institution,
          account_type: body.account_type,
          current_balance: Number(body.balance || 0)
        });
      } else if (section === 'crypto') {
        const symbol = String(body.symbol || '').trim();
        await api.post('/api/crypto/holdings', {
          coin_id: symbol.toLowerCase(),
          coin_symbol: symbol.toUpperCase(),
          coin_name: String(body.coin_name || symbol).trim(),
          quantity: Number(body.quantity),
          purchase_price_usd: body.price ? Number(body.price) : null
        });
      } else {
        await api.post('/api/gift-cards', {
          name: body.name,
          initial_balance: Number(body.balance),
          notes: body.notes || null
        });
      }
      form.reset();
      setNotice('Saved to your tracking wallet.');
      await afterChange();
    } catch (err) {
      setError(errorText(err, 'Could not save that record.'));
    } finally {
      setBusy(false);
    }
  }

  async function addWallet(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post('/api/crypto/wallet', { address: body.address, label: body.label }, { timeout: 45000 });
      form.reset();
      setNotice('Wallet linked for tracking only.');
      await afterChange();
    } catch (err) {
      setError(errorText(err, 'Could not link that wallet.'));
    } finally {
      setBusy(false);
    }
  }

  async function spendGift(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!spendId) return;
    const amount = Number(spendAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      setError('Enter a spend amount greater than zero.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const manualId = Number(String(spendId).replace('manual-', ''));
      await api.post(`/api/gift-cards/${manualId}/spend`, {
        amount,
        description: 'Gift card spend (tracked balance only)'
      });
      setSpendId(null);
      setSpendAmount('');
      setNotice('Gift-card balance reduced. No second expense was created.');
      await afterChange();
    } catch (err) {
      setError(errorText(err, 'Could not update that gift-card balance.'));
    } finally {
      setBusy(false);
    }
  }

  const active = SECTIONS.find((item) => item.id === section)!;
  const assets =
    pockets.banks.total + pockets.brokerage.total + pockets.crypto.total + pockets.gifts.total;
  const liabilities = pockets.cards.total + pockets.loans.total;
  const net = assets - liabilities;
  const activeTotal = pockets[section].total;
  const linkedInView = rows.filter((row) => row.source === 'plaid').length;

  return (
    <div className="mt-6 space-y-4">
      <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">Plaid status</p>
            <p className="mt-2 text-sm text-slate-300">
              {connectionCount > 0
                ? `${connectionCount} Plaid connection${connectionCount === 1 ? '' : 's'} active`
                : 'No Plaid banks linked yet'}
              {plaidAccounts.length > 0 ? ` · ${plaidAccounts.length} linked accounts` : ''}
            </p>
            <p className="mt-1 max-w-2xl text-xs text-slate-500">
              Linked balances fill the pockets below. Manual rows stay editable beside them.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={syncBusy || connectionCount === 0}
              onClick={() => void handleSyncNow()}
              className="rounded-xl border border-slate-600 px-4 py-2.5 text-sm font-semibold text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {syncBusy ? 'Syncing…' : 'Sync Plaid'}
            </button>
            <PlaidLinkButton
              onAccountLinked={() => void afterChange()}
              className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <Link
              href="/accounts"
              className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-300 hover:bg-slate-800 hover:text-white"
            >
              Manage connections
            </Link>
          </div>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3">
            <p className="text-xs uppercase tracking-wide text-slate-400">Tracked assets</p>
            <p className="mt-1 text-2xl font-bold text-emerald-300">
              {overviewLoading ? '—' : money(assets)}
            </p>
          </div>
          <div className="rounded-xl border border-rose-500/20 bg-rose-500/5 px-4 py-3">
            <p className="text-xs uppercase tracking-wide text-slate-400">Tracked liabilities</p>
            <p className="mt-1 text-2xl font-bold text-rose-300">
              {overviewLoading ? '—' : money(liabilities)}
            </p>
          </div>
          <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-4 py-3">
            <p className="text-xs uppercase tracking-wide text-slate-400">Tracked net</p>
            <p className={`mt-1 text-2xl font-bold ${net >= 0 ? 'text-amber-200' : 'text-rose-300'}`}>
              {overviewLoading ? '—' : money(net)}
            </p>
          </div>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2" role="tablist" aria-label="Plaid account pockets">
        {SECTIONS.map((item) => {
          const selected = item.id === section;
          const pocket = pockets[item.id];
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setSection(item.id)}
              className={
                selected
                  ? 'rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-left transition'
                  : 'rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3 text-left transition hover:border-slate-700'
              }
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className={`text-sm font-medium ${selected ? 'text-white' : 'text-slate-300'}`}>
                    {item.label}
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    {overviewLoading
                      ? '…'
                      : `${pocket.count} account${pocket.count === 1 ? '' : 's'}${
                          pocket.linked ? ` · ${pocket.linked} linked` : ''
                        }`}
                  </p>
                </div>
                <p
                  className={`text-sm font-semibold ${
                    item.side === 'liability' ? 'text-rose-300' : 'text-emerald-300'
                  }`}
                >
                  {overviewLoading ? '—' : money(pocket.total)}
                </p>
              </div>
            </button>
          );
        })}
      </div>

      <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5" aria-label={active.label}>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-white">{active.label}</h2>
            <p className="mt-1 text-sm text-slate-400">{active.hint}</p>
            {active.acceptsPlaid ? (
              <p className="mt-1 text-xs text-slate-500">
                {linkedInView > 0
                  ? `${linkedInView} Plaid-linked in this pocket`
                  : 'No Plaid accounts in this pocket yet'}
              </p>
            ) : (
              <p className="mt-1 text-xs text-slate-500">Manual tracking only — not filled by Plaid.</p>
            )}
          </div>
          <div className="text-right">
            <p className="text-xs uppercase tracking-wide text-slate-500">{active.short} pocket</p>
            <p
              className={`text-xl font-bold ${
                active.side === 'liability' ? 'text-rose-300' : 'text-emerald-300'
              }`}
            >
              {loading ? '—' : money(activeTotal)}
            </p>
          </div>
        </div>

        {error ? (
          <p className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
            {notice}
          </p>
        ) : null}

        <div className="mt-4 space-y-3">
          {loading ? (
            <p className="rounded-xl border border-slate-800 px-4 py-6 text-sm text-slate-400">Loading pocket…</p>
          ) : rows.length === 0 ? (
            <div className="rounded-xl border border-slate-800 px-4 py-6 text-sm text-slate-400">
              <p>Nothing in this pocket yet.</p>
              {active.acceptsPlaid ? (
                <p className="mt-1 text-xs text-slate-500">
                  Connect a bank with Plaid above, or add a manual account below.
                </p>
              ) : (
                <p className="mt-1 text-xs text-slate-500">Add an account below to track it here.</p>
              )}
            </div>
          ) : (
            rows.map((row) => (
              <article
                key={row.id}
                className="rounded-xl border border-slate-800 bg-slate-950/60 px-4 py-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-white">{row.title}</h3>
                      <span
                        className={
                          row.source === 'plaid'
                            ? 'rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-sky-300'
                            : 'rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400'
                        }
                      >
                        {row.source === 'plaid' ? 'Linked' : 'Manual'}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">{row.detail}</p>
                    {row.secondary ? <p className="mt-1 text-xs text-slate-500">{row.secondary}</p> : null}
                  </div>
                  <p
                    className={`text-lg font-bold ${
                      active.side === 'liability' ? 'text-rose-300' : 'text-emerald-300'
                    }`}
                  >
                    {money(row.amount)}
                  </p>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {section === 'brokerage' && row.source === 'manual' ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setTradeAccountId(tradeAccountId === row.id ? null : row.id)}
                      className="rounded-lg border border-emerald-500/40 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50"
                    >
                      {tradeAccountId === row.id ? 'Hide trades' : 'Log trades'}
                    </button>
                  ) : null}
                  {section === 'gifts' && row.source === 'manual' && row.amount > 0 ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setSpendId(row.id);
                        setSpendAmount('');
                      }}
                      className="rounded-lg border border-emerald-500/40 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50"
                    >
                      Record spend
                    </button>
                  ) : null}
                  {row.source === 'plaid' ? (
                    <Link
                      href="/accounts"
                      className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-400 hover:text-white"
                    >
                      Manage link
                    </Link>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void remove(row)}
                      className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-400 hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
                    >
                      Remove
                    </button>
                  )}
                </div>
                {section === 'brokerage' && tradeAccountId === row.id && row.source === 'manual' ? (
                  <BrokerageTradePanel
                    accountId={Number(String(row.id).replace('manual-', ''))}
                    busy={busy}
                    onBusy={setBusy}
                    onChanged={afterChange}
                    onError={setError}
                    onNotice={setNotice}
                  />
                ) : null}
                {section === 'gifts' && spendId === row.id ? (
                  <form onSubmit={spendGift} className="mt-3 flex flex-wrap items-end gap-2 border-t border-slate-800 pt-3">
                    <label className="text-xs text-slate-400">
                      Amount spent
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        required
                        value={spendAmount}
                        onChange={(e) => setSpendAmount(e.target.value)}
                        className={fieldClass()}
                      />
                    </label>
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Update balance
                    </button>
                    <button
                      type="button"
                      onClick={() => setSpendId(null)}
                      className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-400"
                    >
                      Cancel
                    </button>
                  </form>
                ) : null}
              </article>
            ))
          )}
        </div>

        {section === 'crypto' && wallets.length > 0 ? (
          <ul className="mt-3 space-y-2">
            {wallets.map((wallet) => (
              <li key={wallet.id} className="rounded-xl border border-slate-800 px-4 py-3 text-sm text-slate-300">
                <span className="font-medium text-white">{wallet.label}</span>
                <span className="mt-1 block break-all text-xs text-slate-500">{wallet.address}</span>
              </li>
            ))}
          </ul>
        ) : null}

        <form onSubmit={onCreate} className="mt-5 grid gap-3 border-t border-slate-800 pt-5 sm:grid-cols-2">
          <p className="sm:col-span-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
            Add manual account
          </p>
          {section === 'banks' ? (
            <>
              <label className="text-xs text-slate-400">Account name<input name="name" required className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Institution<input name="institution" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">
                Type
                <select name="account_type" defaultValue="checking" className={fieldClass()}>
                  <option value="checking">Checking</option>
                  <option value="savings">Savings</option>
                  <option value="cash">Cash</option>
                </select>
              </label>
              <label className="text-xs text-slate-400">Starting balance<input name="balance" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
            </>
          ) : null}
          {section === 'cards' ? (
            <>
              <label className="text-xs text-slate-400">Card name<input name="name" required className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Institution<input name="institution" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Credit limit<input name="limit" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Current balance<input name="balance" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">APR %<input name="apr" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
            </>
          ) : null}
          {section === 'loans' ? (
            <>
              <label className="text-xs text-slate-400">Loan name<input name="name" required className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Institution<input name="institution" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">
                Type
                <select name="loan_type" defaultValue="personal" className={fieldClass()}>
                  <option value="mortgage">Mortgage</option>
                  <option value="auto">Auto</option>
                  <option value="student">Student</option>
                  <option value="personal">Personal</option>
                </select>
              </label>
              <label className="text-xs text-slate-400">Current balance<input name="balance" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Interest rate %<input name="rate" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Monthly payment<input name="payment" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
            </>
          ) : null}
          {section === 'brokerage' ? (
            <>
              <label className="text-xs text-slate-400">Account name<input name="name" required className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Institution<input name="institution" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">
                Type
                <select name="account_type" defaultValue="brokerage" className={fieldClass()}>
                  <option value="brokerage">Brokerage</option>
                  <option value="ira">IRA</option>
                  <option value="roth_ira">Roth IRA</option>
                </select>
              </label>
              <label className="text-xs text-slate-400">Current balance<input name="balance" type="number" min="0" step="0.01" defaultValue="0" className={fieldClass()} /></label>
            </>
          ) : null}
          {section === 'crypto' ? (
            <>
              <label className="text-xs text-slate-400">Symbol<input name="symbol" required placeholder="BTC" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Coin name<input name="coin_name" placeholder="Bitcoin" className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Quantity<input name="quantity" type="number" min="0" step="any" required className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Purchase price<input name="price" type="number" min="0" step="0.01" className={fieldClass()} /></label>
            </>
          ) : null}
          {section === 'gifts' ? (
            <>
              <label className="text-xs text-slate-400">Card name<input name="name" required className={fieldClass()} /></label>
              <label className="text-xs text-slate-400">Initial balance<input name="balance" type="number" min="0.01" step="0.01" required className={fieldClass()} /></label>
              <label className="text-xs text-slate-400 sm:col-span-2">Notes<input name="notes" className={fieldClass()} /></label>
            </>
          ) : null}
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={busy}
              className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {section === 'crypto' ? 'Add holding' : 'Add manual account'}
            </button>
          </div>
        </form>

        {section === 'crypto' ? (
          <form onSubmit={addWallet} className="mt-4 grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-2">
            <label className="text-xs text-slate-400 sm:col-span-2">
              Link an EVM wallet for tracking
              <input name="address" required placeholder="0x…" className={fieldClass()} />
            </label>
            <label className="text-xs text-slate-400">Label<input name="label" placeholder="Main wallet" className={fieldClass()} /></label>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={busy}
                className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
              >
                Link wallet
              </button>
            </div>
          </form>
        ) : null}
      </section>
    </div>
  );
}
