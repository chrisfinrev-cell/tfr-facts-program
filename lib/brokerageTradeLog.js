'use strict';

/**
 * Trade and cash activity for Accounts Manager brokerage, IRA, and Roth IRA.
 * Trades stay inside the account. Only a withdrawal creates FACTS income
 * that can enter the normal allocation buckets.
 */

const TRADE_TYPES = new Set(['buy', 'sell', 'option_open', 'option_close']);
const CASH_TYPES = new Set(['deposit', 'withdrawal']);
const INVESTMENT_ACCOUNT_TYPES = new Set(['brokerage', 'ira', 'roth_ira']);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Number(n.toFixed(2));
}

function qty(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return NaN;
  return Number(n.toFixed(8));
}

function defaultCashEffect(activityType, quantity, price, provided) {
  if (provided !== undefined && provided !== null && String(provided).trim() !== '') {
    const effect = money(provided);
    if (!Number.isFinite(effect) || effect === 0) {
      throw httpError(400, 'Cash effect must be a non-zero dollar amount');
    }
    return effect;
  }
  const notional = money(quantity * price);
  if (!(notional > 0)) {
    throw httpError(400, 'Quantity and price must produce a cash effect');
  }
  if (activityType === 'buy' || activityType === 'option_open') return -notional;
  return notional;
}

function parseTradeInput(body) {
  const activityType = String(body.activity_type || body.type || '').trim().toLowerCase();
  if (!TRADE_TYPES.has(activityType)) {
    throw httpError(400, 'Trade type must be buy, sell, option_open, or option_close');
  }
  const symbol = String(body.symbol || '').trim().toUpperCase();
  if (!symbol) throw httpError(400, 'Symbol is required');
  if (symbol.length > 64) throw httpError(400, 'Symbol is too long');
  const quantity = qty(body.quantity);
  const price = Number(body.price);
  if (!(quantity > 0)) throw httpError(400, 'Quantity must be greater than zero');
  if (!(price >= 0) || !Number.isFinite(price)) throw httpError(400, 'Price must be zero or greater');
  const cashEffect = defaultCashEffect(activityType, quantity, price, body.cash_effect);
  if ((activityType === 'buy' || activityType === 'sell') && cashEffect === 0) {
    throw httpError(400, 'Cash effect must be a non-zero dollar amount');
  }
  if (activityType === 'buy' && cashEffect > 0) {
    throw httpError(400, 'A buy must reduce account cash');
  }
  if (activityType === 'sell' && cashEffect < 0) {
    throw httpError(400, 'A sell must increase account cash');
  }
  return {
    activityType,
    symbol,
    quantity,
    price: Number(price.toFixed(8)),
    cashEffect,
    notes: body.notes ? String(body.notes).slice(0, 500) : null
  };
}

function parseCashMoveInput(body, forcedType) {
  const activityType = String(forcedType || body.activity_type || body.type || '').trim().toLowerCase();
  if (!CASH_TYPES.has(activityType)) {
    throw httpError(400, 'Cash move must be deposit or withdrawal');
  }
  const amount = money(body.amount != null ? body.amount : Math.abs(Number(body.cash_effect)));
  if (!(amount > 0)) throw httpError(400, 'Amount must be greater than zero');
  return {
    activityType,
    amount,
    cashEffect: activityType === 'deposit' ? amount : -amount,
    notes: body.notes ? String(body.notes).slice(0, 500) : null
  };
}

function investmentTypeFor(activityType) {
  return activityType === 'option_open' || activityType === 'option_close' ? 'Options' : 'Stocks';
}

function signedQuantityDelta(activityType, quantity, cashEffect) {
  if (activityType === 'buy') return quantity;
  if (activityType === 'sell') return -quantity;
  if (activityType === 'option_open') return cashEffect < 0 ? quantity : -quantity;
  if (activityType === 'option_close') return cashEffect > 0 ? -quantity : quantity;
  return 0;
}

function contractMultiplier(trade) {
  const notional = Number(trade.quantity) * Number(trade.price);
  if (!(notional > 0)) return 1;
  const multiplier = Math.abs(Number(trade.cashEffect)) / notional;
  return Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
}

function markedValue(quantity, price, multiplier) {
  return money(Number(quantity) * Number(price) * Number(multiplier || 1));
}

async function refreshAccountTotals(client, accountId) {
  const acct = await client.query(
    'SELECT id, cash_balance, current_balance FROM brokerage_accounts WHERE id = $1 FOR UPDATE',
    [accountId]
  );
  if (!acct.rows.length) throw httpError(404, 'Account not found');
  let cash = acct.rows[0].cash_balance;
  if (cash == null) cash = acct.rows[0].current_balance;
  cash = money(cash || 0);
  const holdings = await client.query(
    'SELECT COALESCE(SUM(current_value), 0) AS total FROM brokerage_holdings WHERE brokerage_account_id = $1',
    [accountId]
  );
  const holdingsValue = money(holdings.rows[0].total || 0);
  const current = money(cash + holdingsValue);
  const updated = await client.query(
    `UPDATE brokerage_accounts
        SET cash_balance = $1, current_balance = $2, updated_at = NOW()
      WHERE id = $3
      RETURNING *`,
    [cash, current, accountId]
  );
  return updated.rows[0];
}

async function loadOwnedAccount(client, userId, accountId) {
  const result = await client.query(
    `SELECT * FROM brokerage_accounts WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [accountId, userId]
  );
  if (!result.rows.length) throw httpError(404, 'Account not found');
  const account = result.rows[0];
  const accountType = String(account.account_type || 'brokerage').toLowerCase();
  if (!INVESTMENT_ACCOUNT_TYPES.has(accountType)) {
    throw httpError(400, 'Trades can be logged on Brokerage, IRA, and Roth IRA accounts');
  }
  if (account.cash_balance == null) {
    await client.query(
      'UPDATE brokerage_accounts SET cash_balance = current_balance WHERE id = $1',
      [accountId]
    );
    account.cash_balance = account.current_balance;
  }
  return account;
}

async function applyHoldingChange(client, userId, accountId, trade) {
  const existing = await client.query(
    `SELECT * FROM brokerage_holdings
      WHERE brokerage_account_id = $1 AND user_id = $2 AND UPPER(COALESCE(symbol, '')) = $3
      ORDER BY id ASC
      LIMIT 1
      FOR UPDATE`,
    [accountId, userId, trade.symbol]
  );
  const deltaQty = signedQuantityDelta(trade.activityType, trade.quantity, trade.cashEffect);
  const multiplier = contractMultiplier(trade);

  if (!existing.rows.length) {
    if (deltaQty < 0 && (trade.activityType === 'sell' || trade.activityType === 'option_close')) {
      throw httpError(400, 'No open position for that symbol');
    }
    const currentValue = markedValue(deltaQty, trade.price, multiplier);
    const costBasis = money(Math.abs(trade.cashEffect));
    await client.query(
      `INSERT INTO brokerage_holdings
         (user_id, brokerage_account_id, symbol, name, investment_type, quantity, cost_basis, current_value)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        userId,
        accountId,
        trade.symbol,
        trade.symbol,
        investmentTypeFor(trade.activityType),
        deltaQty,
        costBasis,
        currentValue
      ]
    );
    return;
  }

  const holding = existing.rows[0];
  const nextQty = qty(Number(holding.quantity) + deltaQty);
  if (trade.activityType === 'sell' && nextQty < -0.00000001) {
    throw httpError(400, 'Sell quantity exceeds the open position');
  }
  if (trade.activityType === 'option_close') {
    const openQty = Number(holding.quantity);
    if (Math.abs(openQty) + 0.00000001 < trade.quantity) {
      throw httpError(400, 'Close quantity exceeds the open option position');
    }
    if (openQty > 0 && deltaQty > 0) {
      throw httpError(400, 'Close cash effect does not match the open option position');
    }
    if (openQty < 0 && deltaQty < 0) {
      throw httpError(400, 'Close cash effect does not match the open option position');
    }
  }

  if (Math.abs(nextQty) < 0.00000001) {
    await client.query('DELETE FROM brokerage_holdings WHERE id = $1', [holding.id]);
    return;
  }

  const nextValue = markedValue(nextQty, trade.price, multiplier);
  let nextCost = money(holding.cost_basis);
  if (deltaQty > 0 && Number(holding.quantity) >= 0) {
    nextCost = money(Number(holding.cost_basis) + Math.abs(trade.cashEffect));
  } else if (deltaQty < 0 && Number(holding.quantity) > 0) {
    const remainingRatio = nextQty / Number(holding.quantity);
    nextCost = money(Number(holding.cost_basis) * remainingRatio);
  } else if (deltaQty < 0 && Number(holding.quantity) <= 0) {
    nextCost = money(Number(holding.cost_basis) + Math.abs(trade.cashEffect));
  } else if (deltaQty > 0 && Number(holding.quantity) < 0) {
    const remainingRatio = Math.abs(nextQty) / Math.abs(Number(holding.quantity));
    nextCost = money(Number(holding.cost_basis) * remainingRatio);
  }

  await client.query(
    `UPDATE brokerage_holdings
        SET quantity = $1, cost_basis = $2, current_value = $3, investment_type = $4, updated_at = NOW()
      WHERE id = $5`,
    [nextQty, nextCost, nextValue, investmentTypeFor(trade.activityType), holding.id]
  );
}

async function insertActivity(client, userId, accountId, row) {
  const result = await client.query(
    `INSERT INTO brokerage_account_trades
       (user_id, brokerage_account_id, activity_type, symbol, quantity, price, cash_effect, notes, ledger_transaction_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      userId,
      accountId,
      row.activityType,
      row.symbol || null,
      row.quantity == null ? null : row.quantity,
      row.price == null ? null : row.price,
      row.cashEffect,
      row.notes || null,
      row.ledgerTransactionId || null
    ]
  );
  return result.rows[0];
}

async function recordWithdrawalIncome(client, userId, amount, account) {
  const {
    sanitizeNumber,
    loadTransactionColumns,
    ensureTransactionLedgerSchema,
    ensureAllocationConfig,
    insertTransactionAllocation
  } = require('./transaction-columns');

  await ensureTransactionLedgerSchema(client);
  await ensureAllocationConfig(client);

  const txnCols = await loadTransactionColumns(client);
  const when = new Date().toISOString().split('T')[0];
  const description = `Withdrawal from ${account.name || 'investment account'}`;
  const fields = ['user_id', 'type'];
  const values = [userId, 'income'];
  function add(column, value) {
    if (!txnCols[column]) return;
    fields.push(column);
    values.push(value);
  }
  add('amount', amount);
  add('amount_cents', Math.round(amount * 100));
  add('description', description);
  add('transaction_date', when);
  if (!txnCols.transaction_date) add('occurred_at', when);
  else add('occurred_at', when);
  add('brokerage_account_id', account.id);
  add('is_split', false);

  const placeholders = values.map((_, index) => '$' + (index + 1)).join(', ');
  const inserted = await client.query(
    `INSERT INTO transactions (${fields.join(', ')}) VALUES (${placeholders}) RETURNING *`,
    values
  );
  const transaction = inserted.rows[0];

  const allocations = await client.query(
    `SELECT c.id as category_id,
            c.slug as bucket_slug,
            COALESCE(
              ua.percentage,
              pa.percentage,
              ac.percentage,
              CASE LOWER(c.slug)
                WHEN 'necessities' THEN 50
                WHEN 'reserve' THEN 10
                WHEN 'velocity' THEN 10
                WHEN 'lifestyle' THEN 10
                WHEN 'growth' THEN 10
                WHEN 'legacy' THEN 10
                ELSE 0
              END
            ) as percentage
       FROM categories c
       LEFT JOIN allocation_config ac ON ac.category_id = c.id
       LEFT JOIN permanent_allocations pa ON pa.category_id = c.id AND pa.user_id = $1
       LEFT JOIN user_allocations ua ON ua.category_id = c.id AND ua.user_id = $1 AND ua.is_temporary = TRUE
      WHERE LOWER(c.slug) IN ('necessities','reserve','velocity','lifestyle','growth','legacy')
      ORDER BY COALESCE(c.sort_order, c.id)`,
    [userId]
  );

  for (const alloc of allocations.rows) {
    const pct = sanitizeNumber(alloc.percentage);
    if (!(pct > 0)) continue;
    const dollars = Number(((amount * pct) / 100).toFixed(2));
    await insertTransactionAllocation(client, {
      transactionId: transaction.id,
      categoryId: alloc.category_id,
      percentage: pct,
      amountDollars: dollars,
      bucketSlug: alloc.bucket_slug || undefined
    });
  }

  await client.query(
    `DELETE FROM user_allocations WHERE user_id = $1 AND is_temporary = TRUE`,
    [userId]
  ).catch(function () { /* lean schemas may lack is_temporary */ });

  return transaction;
}

async function recordTrade(pool, userId, accountId, body) {
  const trade = parseTradeInput(body || {});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = await loadOwnedAccount(client, userId, accountId);
    const cash = money(account.cash_balance || 0);
    const nextCash = money(cash + trade.cashEffect);
    if (nextCash < -0.001) {
      throw httpError(400, 'Not enough cash in this account for that trade');
    }
    await applyHoldingChange(client, userId, accountId, trade);
    await client.query(
      'UPDATE brokerage_accounts SET cash_balance = $1, updated_at = NOW() WHERE id = $2',
      [nextCash, accountId]
    );
    const activity = await insertActivity(client, userId, accountId, trade);
    const updated = await refreshAccountTotals(client, accountId);
    await client.query('COMMIT');
    return { trade: activity, brokerage_account: updated, ledger_income: null };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already closed */ }
    throw err;
  } finally {
    client.release();
  }
}

async function recordCashMove(pool, userId, accountId, body, forcedType) {
  const move = parseCashMoveInput(body || {}, forcedType);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = await loadOwnedAccount(client, userId, accountId);
    const cash = money(account.cash_balance || 0);
    const nextCash = money(cash + move.cashEffect);
    if (nextCash < -0.001) {
      throw httpError(400, 'Not enough cash in this account for that withdrawal');
    }
    await client.query(
      'UPDATE brokerage_accounts SET cash_balance = $1, updated_at = NOW() WHERE id = $2',
      [nextCash, accountId]
    );

    let ledgerIncome = null;
    if (move.activityType === 'withdrawal') {
      ledgerIncome = await recordWithdrawalIncome(client, userId, move.amount, account);
    }

    const activity = await insertActivity(client, userId, accountId, {
      activityType: move.activityType,
      symbol: null,
      quantity: null,
      price: null,
      cashEffect: move.cashEffect,
      notes: move.notes,
      ledgerTransactionId: ledgerIncome ? ledgerIncome.id : null
    });
    const updated = await refreshAccountTotals(client, accountId);
    await client.query('COMMIT');
    return { activity, brokerage_account: updated, ledger_income: ledgerIncome };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already closed */ }
    throw err;
  } finally {
    client.release();
  }
}

async function listAccountActivity(pool, userId, accountId) {
  const acct = await pool.query(
    'SELECT * FROM brokerage_accounts WHERE id = $1 AND user_id = $2',
    [accountId, userId]
  );
  if (!acct.rows.length) throw httpError(404, 'Account not found');
  const [holdings, trades] = await Promise.all([
    pool.query(
      `SELECT * FROM brokerage_holdings
        WHERE brokerage_account_id = $1 AND user_id = $2
        ORDER BY symbol ASC, id ASC`,
      [accountId, userId]
    ),
    pool.query(
      `SELECT * FROM brokerage_account_trades
        WHERE brokerage_account_id = $1 AND user_id = $2
        ORDER BY created_at DESC, id DESC
        LIMIT 100`,
      [accountId, userId]
    )
  ]);
  const account = acct.rows[0];
  if (account.cash_balance == null) account.cash_balance = account.current_balance;
  return {
    brokerage_account: account,
    holdings: holdings.rows,
    trades: trades.rows
  };
}

module.exports = {
  TRADE_TYPES,
  CASH_TYPES,
  parseTradeInput,
  parseCashMoveInput,
  defaultCashEffect,
  signedQuantityDelta,
  refreshAccountTotals,
  recordTrade,
  recordCashMove,
  listAccountActivity
};
