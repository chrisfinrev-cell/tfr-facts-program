'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';

type TradeRow = {
  id: number;
  activity_type: string;
  symbol?: string | null;
  quantity?: number | string | null;
  price?: number | string | null;
  cash_effect?: number | string | null;
  created_at?: string | null;
};

type HoldingRow = {
  id: number;
  symbol?: string | null;
  quantity?: number | string | null;
  current_value?: number | string | null;
  investment_type?: string | null;
};

type ActivityPayload = {
  brokerage_account?: { cash_balance?: number | string | null; current_balance?: number | string | null };
  holdings?: HoldingRow[];
  trades?: TradeRow[];
};

function money(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '$0.00';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function fieldClass() {
  return 'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500';
}

function errorText(err: unknown, fallback: string) {
  const data = (err as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
  return data?.message || data?.error || fallback;
}

function labelFor(type: string) {
  if (type === 'option_open') return 'Option open';
  if (type === 'option_close') return 'Option close';
  if (type === 'deposit') return 'Deposit';
  if (type === 'withdrawal') return 'Withdrawal';
  return type.charAt(0).toUpperCase() + type.slice(1);
}

export default function BrokerageTradePanel({
  accountId,
  busy,
  onBusy,
  onChanged,
  onError,
  onNotice
}: {
  accountId: number;
  busy: boolean;
  onBusy: (next: boolean) => void;
  onChanged: () => Promise<void>;
  onError: (message: string | null) => void;
  onNotice: (message: string | null) => void;
}) {
  const [activity, setActivity] = useState<ActivityPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [tradeType, setTradeType] = useState('buy');
  const [symbol, setSymbol] = useState('');
  const [quantity, setQuantity] = useState('');
  const [price, setPrice] = useState('');
  const [cashEffect, setCashEffect] = useState('');
  const [cashMove, setCashMove] = useState<'deposit' | 'withdrawal'>('deposit');
  const [cashAmount, setCashAmount] = useState('');

  const suggestedCash = useMemo(() => {
    const qty = Number(quantity);
    const px = Number(price);
    if (!(qty > 0) || !(px >= 0) || !Number.isFinite(px)) return '';
    const notional = Number((qty * px).toFixed(2));
    if (tradeType === 'buy' || tradeType === 'option_open') return String(-notional);
    return String(notional);
  }, [quantity, price, tradeType]);

  async function loadActivity() {
    setLoading(true);
    try {
      const { data } = await api.get<ActivityPayload>(`/api/brokerage-accounts/${accountId}/activity`);
      setActivity(data);
    } catch (err) {
      onError(errorText(err, 'Could not load trades for this account.'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadActivity();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  async function submitTrade(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onBusy(true);
    onError(null);
    onNotice(null);
    try {
      await api.post(`/api/brokerage-accounts/${accountId}/trades`, {
        activity_type: tradeType,
        symbol,
        quantity: Number(quantity),
        price: Number(price),
        cash_effect: cashEffect === '' ? Number(suggestedCash) : Number(cashEffect)
      });
      setSymbol('');
      setQuantity('');
      setPrice('');
      setCashEffect('');
      onNotice('Trade stayed inside this account. Allocation buckets were not changed.');
      await loadActivity();
      await onChanged();
    } catch (err) {
      onError(errorText(err, 'Could not log that trade.'));
    } finally {
      onBusy(false);
    }
  }

  async function submitCash(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onBusy(true);
    onError(null);
    onNotice(null);
    try {
      const path = cashMove === 'deposit' ? 'deposits' : 'withdrawals';
      await api.post(`/api/brokerage-accounts/${accountId}/${path}`, {
        amount: Number(cashAmount)
      });
      setCashAmount('');
      onNotice(
        cashMove === 'deposit'
          ? 'Deposit moved cash into this account. It was not logged as a trade.'
          : 'Withdrawal left this account and entered normal income allocation.'
      );
      await loadActivity();
      await onChanged();
    } catch (err) {
      onError(errorText(err, 'Could not record that cash move.'));
    } finally {
      onBusy(false);
    }
  }

  const cash = activity?.brokerage_account?.cash_balance;
  const holdings = activity?.holdings || [];
  const trades = activity?.trades || [];

  return (
    <div className="mt-3 space-y-3 border-t border-slate-800 pt-3">
      <p className="text-xs text-slate-400">
        Cash {money(cash)} · holdings stay in this account. Trades do not split across FACTS buckets.
        A withdrawal is the only move that can enter income allocation.
      </p>
      {loading ? <p className="text-xs text-slate-500">Loading trades…</p> : null}

      {holdings.length > 0 ? (
        <ul className="space-y-1">
          {holdings.map((holding) => (
            <li key={holding.id} className="text-xs text-slate-300">
              {holding.symbol || 'Holding'} · {holding.quantity} · {money(holding.current_value)}
              {holding.investment_type ? ` · ${holding.investment_type}` : ''}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-slate-500">No open holdings in this account yet.</p>
      )}

      <form onSubmit={submitTrade} className="grid gap-2 sm:grid-cols-2">
        <p className="sm:col-span-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Log trade</p>
        <label className="text-xs text-slate-400">
          Action
          <select value={tradeType} onChange={(e) => setTradeType(e.target.value)} className={fieldClass()}>
            <option value="buy">Buy</option>
            <option value="sell">Sell</option>
            <option value="option_open">Option open</option>
            <option value="option_close">Option close</option>
          </select>
        </label>
        <label className="text-xs text-slate-400">
          Symbol
          <input value={symbol} onChange={(e) => setSymbol(e.target.value)} required className={fieldClass()} />
        </label>
        <label className="text-xs text-slate-400">
          Quantity
          <input
            type="number"
            min="0"
            step="any"
            required
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            className={fieldClass()}
          />
        </label>
        <label className="text-xs text-slate-400">
          Price
          <input
            type="number"
            min="0"
            step="any"
            required
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            className={fieldClass()}
          />
        </label>
        <label className="text-xs text-slate-400 sm:col-span-2">
          Cash effect
          <input
            type="number"
            step="0.01"
            required
            value={cashEffect === '' ? suggestedCash : cashEffect}
            onChange={(e) => setCashEffect(e.target.value)}
            className={fieldClass()}
          />
          <span className="mt-1 block text-[11px] text-slate-500">
            Negative cash leaves the account cash balance. Positive cash returns to it.
          </span>
        </label>
        <div className="sm:col-span-2">
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            Save trade
          </button>
        </div>
      </form>

      <form onSubmit={submitCash} className="grid gap-2 sm:grid-cols-2">
        <p className="sm:col-span-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
          Deposit or withdrawal
        </p>
        <label className="text-xs text-slate-400">
          Move
          <select
            value={cashMove}
            onChange={(e) => setCashMove(e.target.value as 'deposit' | 'withdrawal')}
            className={fieldClass()}
          >
            <option value="deposit">Deposit into account</option>
            <option value="withdrawal">Withdraw from account</option>
          </select>
        </label>
        <label className="text-xs text-slate-400">
          Amount
          <input
            type="number"
            min="0.01"
            step="0.01"
            required
            value={cashAmount}
            onChange={(e) => setCashAmount(e.target.value)}
            className={fieldClass()}
          />
        </label>
        <div className="sm:col-span-2">
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg border border-slate-600 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            Save cash move
          </button>
        </div>
      </form>

      {trades.length > 0 ? (
        <ul className="space-y-1">
          {trades.map((trade) => (
            <li key={trade.id} className="text-xs text-slate-400">
              {labelFor(trade.activity_type)}
              {trade.symbol ? ` ${trade.symbol}` : ''}
              {trade.quantity != null ? ` · ${trade.quantity}` : ''}
              {trade.price != null ? ` @ ${trade.price}` : ''}
              {` · cash ${money(trade.cash_effect)}`}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-slate-500">No trades logged on this account yet.</p>
      )}
    </div>
  );
}
