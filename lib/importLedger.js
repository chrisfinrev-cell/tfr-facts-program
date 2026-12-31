'use strict';

/**
 * Ledger import save / undo helpers.
 * Preview duplicate matching uses date + abs(amount) + normalized description.
 */

const {
  ensureAllocationConfig,
  insertTransactionAllocation,
  sanitizeNumber
} = require('./transaction-columns');
const { ensureImportSchema } = require('./import-schema');
const {
  importDuplicateKey,
  normalizeImportDescription,
  parseImportCalendarDate
} = require('./csvImport');
const {
  loadImportCategories,
  resolveImportCategory,
  categoryIdBySlug
} = require('./importCategories');

function calendarDay(value) {
  if (value == null) return '';
  const s = String(value).trim();
  if (!s) return '';
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  return parseImportCalendarDate(s) || '';
}

function absAmount(value) {
  const n = Math.abs(Number(value));
  return Number.isFinite(n) ? n : NaN;
}

function wantsImportAnyway(tx) {
  if (!tx || typeof tx !== 'object') return false;
  return Boolean(
    tx.import_anyway ||
      tx.include_duplicate ||
      tx.includeDuplicate ||
      tx.force_import
  );
}

async function ensureImportLedgerSchema(db) {
  await ensureImportSchema(db);
}

async function loadExistingDuplicateKeys(db, userId, dates) {
  const uniqueDates = [...new Set((dates || []).map(calendarDay).filter(Boolean))];
  const existingSet = new Set();
  if (!uniqueDates.length) return existingSet;
  const existingResult = await db.query(
    `SELECT to_char(transaction_date::date, 'YYYY-MM-DD') AS date,
            ROUND(ABS(COALESCE(amount, amount_cents / 100.0))::numeric, 2) AS amount,
            LOWER(TRIM(description)) AS desc_lower
       FROM transactions
      WHERE user_id = $1
        AND transaction_date::date = ANY($2::date[])`,
    [userId, uniqueDates]
  );
  for (const row of existingResult.rows || []) {
    const key = importDuplicateKey(calendarDay(row.date), row.amount, row.desc_lower);
    if (key) existingSet.add(key);
  }
  return existingSet;
}

function flagCsvDuplicates(transactions, existingSet) {
  const seenInCsv = new Map();
  for (const tx of transactions) {
    const day = calendarDay(tx.date);
    const key = importDuplicateKey(day, tx.amount, tx.description);
    if (!key) {
      tx.is_duplicate = false;
      tx.duplicate_reason = null;
      continue;
    }
    if (seenInCsv.has(key)) {
      tx.is_duplicate = true;
      tx.duplicate_reason = 'duplicate_in_csv';
      tx.duplicate_match_date = day;
    } else {
      seenInCsv.set(key, true);
      tx.is_duplicate = false;
      tx.duplicate_reason = null;
    }
  }
  for (const tx of transactions) {
    if (tx.is_duplicate) continue;
    const day = calendarDay(tx.date);
    const key = importDuplicateKey(day, tx.amount, tx.description);
    if (key && existingSet && existingSet.has(key)) {
      tx.is_duplicate = true;
      tx.duplicate_reason = 'exists_in_account';
      tx.duplicate_match_date = day;
    }
  }
  return transactions;
}

function flagLedgerDuplicates(transactions, existingSet) {
  for (const tx of transactions) {
    const day = calendarDay(tx.date);
    const key = importDuplicateKey(day, tx.amount, tx.description);
    tx.is_duplicate = Boolean(key && existingSet && existingSet.has(key));
    tx.duplicate_reason = tx.is_duplicate ? 'exists_in_account' : null;
    tx.duplicate_match_date = tx.is_duplicate ? day : null;
  }
  return transactions;
}

async function snapshotImportedIncomeAllocations(client, userId, transactionId, amount) {
  await ensureAllocationConfig(client);
  const allocations = await client.query(
    `
      SELECT c.id as category_id,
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
       ORDER BY COALESCE(c.sort_order, c.id)
    `,
    [userId]
  );

  for (const alloc of allocations.rows || []) {
    const pct = sanitizeNumber(alloc.percentage);
    if (!(pct > 0)) continue;
    const dollars = Number(((Number(amount) * pct) / 100).toFixed(2));
    await insertTransactionAllocation(client, {
      transactionId,
      categoryId: alloc.category_id,
      percentage: pct,
      amountDollars: dollars,
      bucketSlug: alloc.bucket_slug || undefined
    });
  }

  await client.query(
    `DELETE FROM user_allocations WHERE user_id = $1 AND is_temporary = TRUE`,
    [userId]
  ).catch(function () { /* table may lack is_temporary on lean schemas */ });
}

async function findLedgerDuplicate(client, userId, txDate, amount, description) {
  const dupCheck = await client.query(
    `SELECT 1 FROM transactions
      WHERE user_id = $1
        AND transaction_date::date = $2::date
        AND ROUND(ABS(COALESCE(amount, amount_cents / 100.0))::numeric, 2) = ROUND($3::numeric, 2)
        AND LOWER(TRIM(description)) = LOWER(TRIM($4))
      LIMIT 1`,
    [userId, txDate, absAmount(amount), description]
  );
  return dupCheck.rows.length > 0;
}

async function saveImportedTransactions(client, userId, payload) {
  await ensureImportLedgerSchema(client);
  const categories = await loadImportCategories(client);
  const transactions = Array.isArray(payload.transactions) ? payload.transactions : [];
  const savedTransactions = [];
  const errors = [];
  let duplicatesSkipped = 0;
  let balanceDelta = 0;
  const validatedBankAccountId = payload.validatedBankAccountId || null;
  const validatedBrokerageAccountId = payload.validatedBrokerageAccountId || null;
  const importBatchId = payload.importBatchId;
  const includeAllDuplicates = Boolean(payload.include_duplicates);

  for (let i = 0; i < transactions.length; i++) {
    const tx = { ...transactions[i] };
    const savepoint = `tx_row_${i}`;

    try {
      if (!tx.type || !['income', 'expense'].includes(tx.type)) {
        errors.push(`Transaction ${i + 1}: Set addition or subtraction (income or expense) before commit`);
        continue;
      }
      const editedAmount = absAmount(tx.amount);
      if (!Number.isFinite(editedAmount) || editedAmount <= 0) {
        errors.push(`Transaction ${i + 1}: Invalid amount`);
        continue;
      }
      tx.amount = editedAmount;
      if (!tx.date) {
        errors.push(`Transaction ${i + 1}: Date is required`);
        continue;
      }

      let categoryId = tx.category_id != null && tx.category_id !== '' ? tx.category_id : null;
      if (categoryId != null) {
        const resolved = await resolveImportCategory(client, categoryId, categories);
        if (!resolved) {
          errors.push(`Transaction ${i + 1}: Unknown bucket/category: ${categoryId}`);
          continue;
        }
        categoryId = resolved;
      }
      if (tx.type === 'expense' && !categoryId) {
        const necessitiesId = categoryIdBySlug(categories, 'necessities');
        if (!necessitiesId) {
          errors.push(`Transaction ${i + 1}: Category is required for expenses`);
          continue;
        }
        categoryId = necessitiesId;
      }

      const txDescription = tx.description || 'Imported from CSV';
      const txDate = calendarDay(tx.date) || tx.date;
      if (!txDate) {
        errors.push(`Transaction ${i + 1}: Date is required`);
        continue;
      }

      await client.query(`SAVEPOINT ${savepoint}`);

      const importAnyway = includeAllDuplicates || wantsImportAnyway(tx);
      if (!importAnyway) {
        const isDup = await findLedgerDuplicate(client, userId, txDate, tx.amount, txDescription);
        if (isDup) {
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          duplicatesSkipped++;
          continue;
        }
      }

      const amountNum = Number(tx.amount);
      const amountCents = Math.round(amountNum * 100);
      const result = await client.query(
        `INSERT INTO transactions (
          user_id, type, amount, amount_cents, description, category_id, subcategory,
          transaction_date, occurred_at, bank_account_id, brokerage_account_id, source, import_batch_id, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, ($8::date + TIME '12:00') AT TIME ZONE 'UTC', $9, $10, 'import', $11, NOW())
        RETURNING id`,
        [
          userId,
          tx.type,
          amountNum,
          amountCents,
          txDescription,
          categoryId || null,
          tx.subcategory || null,
          txDate,
          validatedBankAccountId,
          validatedBrokerageAccountId,
          importBatchId
        ]
      );

      const insertedId = result.rows[0].id;
      if (tx.type === 'income') {
        await snapshotImportedIncomeAllocations(client, userId, insertedId, amountNum);
      }

      await client.query(`RELEASE SAVEPOINT ${savepoint}`);

      if (validatedBankAccountId || validatedBrokerageAccountId) {
        balanceDelta += tx.type === 'income' ? amountNum : -amountNum;
      }

      savedTransactions.push({
        id: insertedId,
        ...tx,
        category_id: categoryId || null
      });
    } catch (err) {
      try { await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`); } catch (_spErr) { /* ignore */ }
      errors.push(`Transaction ${i + 1}: ${err.message}`);
    }
  }

  return {
    savedTransactions,
    errors,
    duplicatesSkipped,
    balanceDelta
  };
}

async function reverseImportBatchBalances(client, userId, batchId) {
  const txRes = await client.query(
    `SELECT type,
            COALESCE(amount, amount_cents / 100.0) AS amount,
            bank_account_id,
            brokerage_account_id
       FROM transactions
      WHERE import_batch_id = $1 AND user_id = $2`,
    [batchId, userId]
  );

  const bankDeltas = new Map();
  const brokerageDeltas = new Map();
  for (const row of txRes.rows || []) {
    const amountNum = absAmount(row.amount);
    if (!Number.isFinite(amountNum) || amountNum === 0) continue;
    const delta = row.type === 'income' ? amountNum : -amountNum;
    if (row.bank_account_id) {
      const id = Number(row.bank_account_id);
      bankDeltas.set(id, (bankDeltas.get(id) || 0) + delta);
    }
    if (row.brokerage_account_id) {
      const id = Number(row.brokerage_account_id);
      brokerageDeltas.set(id, (brokerageDeltas.get(id) || 0) + delta);
    }
  }

  for (const [accountId, delta] of bankDeltas.entries()) {
    if (!delta) continue;
    await client.query(
      `UPDATE bank_accounts
          SET current_balance = current_balance - $1, updated_at = NOW()
        WHERE id = $2 AND user_id = $3`,
      [delta, accountId, userId]
    );
  }

  for (const [accountId, delta] of brokerageDeltas.entries()) {
    if (!delta) continue;
    try {
      await client.query(
        `UPDATE brokerage_accounts
            SET current_balance = current_balance - $1
          WHERE id = $2 AND user_id = $3`,
        [delta, accountId, userId]
      );
    } catch (err) {
      if (!err || err.code !== '42P01') throw err;
    }
  }

  return { bankDeltas, brokerageDeltas };
}

async function undoImportedBatch(client, userId, batchId) {
  await ensureImportLedgerSchema(client);
  const batchCheck = await client.query(
    'SELECT id, record_count, file_name, metadata FROM import_batches WHERE id = $1 AND user_id = $2',
    [batchId, userId]
  );
  if (batchCheck.rows.length === 0) {
    const err = new Error('Import batch not found');
    err.status = 404;
    throw err;
  }
  const batch = batchCheck.rows[0];

  await reverseImportBatchBalances(client, userId, batchId);

  const delResult = await client.query(
    'DELETE FROM transactions WHERE import_batch_id = $1 AND user_id = $2',
    [batchId, userId]
  );

  await client.query('DELETE FROM import_batches WHERE id = $1 AND user_id = $2', [batchId, userId]);

  return {
    batch,
    deleted_transactions: delResult.rowCount
  };
}

module.exports = {
  absAmount,
  calendarDay,
  wantsImportAnyway,
  ensureImportLedgerSchema,
  loadExistingDuplicateKeys,
  flagCsvDuplicates,
  flagLedgerDuplicates,
  snapshotImportedIncomeAllocations,
  findLedgerDuplicate,
  saveImportedTransactions,
  reverseImportBatchBalances,
  undoImportedBatch,
  normalizeImportDescription
};
