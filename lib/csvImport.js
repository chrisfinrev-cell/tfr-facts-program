'use strict';

/**
 * CSV import parsing for bank exports.
 * Unsigned amounts (Navy Federal and similar) never imply income or expense
 * on their own. Direction comes from a Credit/Debit indicator, a type column,
 * separate debit/credit amount columns, or an explicit sign on the amount.
 */

function normalizeHeader(header) {
  return String(header || '').trim().toLowerCase();
}

function isCreditDebitIndicatorHeader(header) {
  const h = normalizeHeader(header);
  if (!h) return false;
  if (/credit\s*debit\s*indicator|debit\s*credit\s*indicator/.test(h)) return true;
  if (/^(credit\s*[\/\-]\s*debit|debit\s*[\/\-]\s*credit)$/.test(h)) return true;
  if (/^(dr\s*[\/\-]\s*cr|cr\s*[\/\-]\s*dr|d\s*[\/\-]\s*c|c\s*[\/\-]\s*d)$/.test(h)) return true;
  if (/^(dr|cr)$/.test(h)) return true;
  return /\bcredit\b/.test(h) && /\bdebit\b/.test(h);
}

function detectCSVFormat(headers) {
  const list = Array.isArray(headers) ? headers : [];
  const hs = list.map((h) => normalizeHeader(h));
  const has = (...tokens) => tokens.every((t) => hs.some((h) => h.includes(t)));

  if (has('run date') || (has('action') && has('symbol') && has('quantity'))) {
    return { format: 'fidelity_brokerage', description: 'Fidelity Brokerage' };
  }
  if (has('transaction') && !has('symbol') && has('balance')) {
    return { format: 'fidelity_bank', description: 'Fidelity Cash Management' };
  }
  if (has('withdrawal') && has('deposit') && has('balance')) {
    return { format: 'schwab', description: 'Charles Schwab' };
  }
  if (has('action') && has('symbol') && !has('run date') && has('qty')) {
    return { format: 'schwab_brokerage', description: 'Schwab Brokerage' };
  }
  if (has('transaction date') && has('post date') && has('type') && has('memo')) {
    return { format: 'chase', description: 'Chase Bank' };
  }
  if (has('posting date') && has('details') && has('balance')) {
    return { format: 'chase_alt', description: 'Chase Bank (alt)' };
  }

  const hasIndicator = list.some(isCreditDebitIndicatorHeader);
  const hasAmount = hs.some((h) => /\bamount\b/.test(h));
  if (hasIndicator && hasAmount) {
    return { format: 'navy_federal', description: 'Navy Federal' };
  }

  const debitAmt = list.find(
    (h) => !isCreditDebitIndicatorHeader(h) && (/\bdebit\b/i.test(h) || /\bwithdrawal\b/i.test(h))
  );
  const creditAmt = list.find(
    (h) => !isCreditDebitIndicatorHeader(h) && (/\bcredit\b/i.test(h) || /\bdeposit\b/i.test(h))
  );
  if (debitAmt && creditAmt && debitAmt !== creditAmt && !has('withdrawal')) {
    return { format: 'debit_credit', description: 'Capital One / Discover' };
  }

  return { format: 'generic', description: 'Generic CSV' };
}

function parseImportCalendarDate(dateStr) {
  const s = String(dateStr || '').trim();
  if (!s) return null;

  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  m = /^(\d{4})\/(\d{2})\/(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) {
    return `${m[3]}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }

  m = /^(\d{1,2})-(\d{1,2})-(\d{4})/.exec(s);
  if (m) {
    return `${m[3]}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }

  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  const parsed = new Date(s);
  if (isNaN(parsed.getTime())) return null;
  const y = parsed.getFullYear();
  const mo = String(parsed.getMonth() + 1).padStart(2, '0');
  const d = String(parsed.getDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function parseAmountCell(raw) {
  const original = String(raw == null ? '' : raw).trim();
  if (!original) {
    return { amount: NaN, signed: false, typeFromSign: null, raw: original };
  }

  const compact = original.replace(/[$\s,]/g, '');
  const parenNegative = /^\(.*\)$/.test(compact);
  const leadingMinus = /^-/.test(compact) || compact.endsWith('-');
  const leadingPlus = /^\+/.test(compact);
  const signed = parenNegative || leadingMinus || leadingPlus;

  const cleaned = compact.replace(/[()]/g, '').replace(/^[+-]/, '').replace(/-$/, '');
  const parsed = parseFloat(cleaned);
  const amount = Number.isFinite(parsed) ? Math.abs(parsed) : NaN;

  let typeFromSign = null;
  if (signed && Number.isFinite(amount) && amount !== 0) {
    typeFromSign = parenNegative || leadingMinus ? 'expense' : 'income';
  }

  return { amount, signed, typeFromSign, raw: original };
}

function typeFromCreditDebitValue(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  if (/^(debit|dr|d)$/i.test(v)) return 'expense';
  if (/^(credit|cr|c)$/i.test(v)) return 'income';
  const hasDebit = /\bdebit\b/i.test(v);
  const hasCredit = /\bcredit\b/i.test(v);
  if (hasDebit && !hasCredit) return 'expense';
  if (hasCredit && !hasDebit) return 'income';
  return null;
}

function typeFromTransactionType(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  if (/^transfer$/i.test(v)) return null;
  if (/\bach\s*debit\b/i.test(v) || /\bdebit\b/i.test(v) || /\b(withdrawal|withdraw|purchase)\b/i.test(v)) {
    return 'expense';
  }
  if (/\bach\s*credit\b/i.test(v) || /\bcredit\b/i.test(v) || /\b(deposit|refund)\b/i.test(v)) {
    return 'income';
  }
  return null;
}

function resolveImportType({
  indicatorValue,
  txTypeValue,
  amountTypeFromSign,
  separateColumnType
} = {}) {
  if (separateColumnType === 'income' || separateColumnType === 'expense') {
    return separateColumnType;
  }
  const fromIndicator = typeFromCreditDebitValue(indicatorValue);
  if (fromIndicator) return fromIndicator;
  const fromType = typeFromTransactionType(txTypeValue);
  if (fromType) return fromType;
  if (amountTypeFromSign === 'income' || amountTypeFromSign === 'expense') {
    return amountTypeFromSign;
  }
  return null;
}

function headerInList(headers, name) {
  if (name == null || name === '') return null;
  const want = String(name);
  return headers.find((h) => String(h) === want) || null;
}

function pickMappedHeader(headers, columnMap, keys) {
  if (!columnMap || typeof columnMap !== 'object') return null;
  for (const key of keys) {
    const mapped = headerInList(headers, columnMap[key]);
    if (mapped) return mapped;
  }
  return null;
}

function detectCsvColumns(headers, columnMap) {
  const list = Array.isArray(headers) ? headers : [];
  const dateCol =
    list.find((h) => /transaction\s*date/i.test(String(h).trim())) ||
    list.find((h) => /run\s*date|posting\s*date|^date$/i.test(String(h).trim())) ||
    list.find((h) => /date|posted/i.test(String(h)));
  const descCol =
    list.find((h) => /^description$/i.test(String(h).trim())) ||
    list.find((h) => /description|name|merchant|memo|details|action/i.test(String(h)));
  const amountCol =
    list.find((h) => /\bamount\b(?!\s*\(|\s*\$)/i.test(String(h).trim())) ||
    list.find((h) => /\bamount\b/i.test(String(h)));
  const indicatorCol = list.find(isCreditDebitIndicatorHeader) || null;
  const debitCol =
    list.find(
      (h) =>
        !isCreditDebitIndicatorHeader(h) &&
        (/\bdebit\b/i.test(String(h)) || /\bwithdrawal\b/i.test(String(h)))
    ) || null;
  const creditCol =
    list.find(
      (h) =>
        !isCreditDebitIndicatorHeader(h) &&
        (/\bcredit\b/i.test(String(h)) || /\bdeposit\b/i.test(String(h)))
    ) || null;
  const categoryCol = list.find((h) => /\bcategory\b/i.test(String(h))) || null;
  const txTypeCol =
    list.find((h) => /^(transaction\s*)?type$/i.test(String(h).trim())) || null;

  const mappedDate = pickMappedHeader(list, columnMap, ['date', 'dateCol']);
  const mappedDesc = pickMappedHeader(list, columnMap, ['description', 'descCol', 'desc']);
  const mappedAmount = pickMappedHeader(list, columnMap, ['amount', 'amountCol']);
  const mappedDebit = pickMappedHeader(list, columnMap, ['debit', 'debitCol', 'withdrawal']);
  const mappedCredit = pickMappedHeader(list, columnMap, ['credit', 'creditCol', 'deposit']);
  const mappedIndicator = pickMappedHeader(list, columnMap, [
    'indicator',
    'indicatorCol',
    'credit_debit_indicator'
  ]);
  const mappedType = pickMappedHeader(list, columnMap, ['type', 'txTypeCol']);
  const mappedCategory = pickMappedHeader(list, columnMap, ['category', 'categoryCol']);
  const mappingApplied = Boolean(columnMap && typeof columnMap === 'object');

  const resolvedDebitCol = mappingApplied ? mappedDebit : debitCol;
  const resolvedCreditCol = mappingApplied ? mappedCredit : creditCol;
  const resolvedIndicatorCol = mappingApplied ? mappedIndicator : indicatorCol;
  const resolvedTypeCol = mappingApplied ? mappedType : txTypeCol;
  const resolvedCategoryCol = mappingApplied ? mappedCategory : categoryCol;
  const resolvedAmountFromDetect = mappingApplied ? mappedAmount : amountCol;

  const hasSeparateDebitCredit =
    !resolvedAmountFromDetect && Boolean(resolvedDebitCol || resolvedCreditCol);

  const positionalFallback = {
    date: false,
    description: false,
    amount: false
  };

  let resolvedDateCol = mappedDate || dateCol || null;
  let resolvedDescCol = mappedDesc || descCol || null;
  let resolvedAmountCol = resolvedAmountFromDetect || null;

  if (!resolvedDateCol) {
    resolvedDateCol = list[0] || null;
    positionalFallback.date = Boolean(resolvedDateCol);
  }
  if (!resolvedDescCol) {
    resolvedDescCol = list[1] || null;
    positionalFallback.description = Boolean(resolvedDescCol);
  }
  if (!resolvedAmountCol && !hasSeparateDebitCredit) {
    resolvedAmountCol = list[list.length > 2 ? 2 : 1] || null;
    positionalFallback.amount = Boolean(resolvedAmountCol);
  }
  if (!resolvedAmountCol && !hasSeparateDebitCredit) {
    resolvedAmountCol = list.find((h) => /amount/i.test(String(h))) || null;
  }

  const usedPositionalFallback =
    positionalFallback.date || positionalFallback.description || positionalFallback.amount;

  return {
    dateCol: resolvedDateCol,
    descCol: resolvedDescCol,
    amountCol: resolvedAmountCol || null,
    debitCol: resolvedDebitCol,
    creditCol: resolvedCreditCol,
    indicatorCol: resolvedIndicatorCol,
    categoryCol: resolvedCategoryCol,
    txTypeCol: resolvedTypeCol,
    hasSeparateDebitCredit,
    usedPositionalFallback,
    positionalFallback,
    mappingApplied,
    headers: list
  };
}

function parseSeparateDebitCredit(row, debitCol, creditCol) {
  const debitStr = debitCol ? String(row[debitCol] || '').trim() : '';
  const creditStr = creditCol ? String(row[creditCol] || '').trim() : '';
  const parseAmt = (s) => {
    if (!s) return 0;
    const parts = parseAmountCell(s);
    return Number.isFinite(parts.amount) ? parts.amount : 0;
  };
  const debitAmt = parseAmt(debitStr);
  const creditAmt = parseAmt(creditStr);
  if (creditAmt > 0) {
    return { amount: creditAmt, type: 'income', debitStr, creditStr };
  }
  if (debitAmt > 0) {
    return { amount: debitAmt, type: 'expense', debitStr, creditStr };
  }
  return { amount: NaN, type: null, debitStr, creditStr };
}

function normalizeImportDescription(description) {
  return String(description || '').toLowerCase().trim();
}

function importDuplicateKey(date, amount, description) {
  const day = String(date || '').trim();
  if (!day) return null;
  const absAmount = Math.abs(Number(amount));
  if (!Number.isFinite(absAmount)) return null;
  return `${day}|${absAmount.toFixed(2)}|${normalizeImportDescription(description)}`;
}

function csvHasDirectionSignal(records, columns) {
  const rows = Array.isArray(records) ? records : [];
  const cols = columns || {};
  if (cols.hasSeparateDebitCredit || cols.indicatorCol || cols.txTypeCol) return true;
  const amountCol = cols.amountCol;
  if (!amountCol) return false;
  for (const row of rows) {
    const parsed = parseAmountCell(row && row[amountCol]);
    if (parsed.signed) return true;
  }
  return false;
}

function csvNeedsDirectionWarning(parsed) {
  const transactions = (parsed && parsed.transactions) || [];
  if (!transactions.length) return false;
  if (csvHasDirectionSignal((parsed && parsed.records) || [], parsed && parsed.columns)) {
    return false;
  }
  return transactions.every((tx) => tx.type == null);
}

function parseCsvTransactions(records, { categorizeTx, parseDate, columnMap } = {}) {
  const rows = Array.isArray(records) ? records : [];
  const errors = [];
  const transactions = [];
  if (rows.length === 0) {
    return {
      transactions,
      errors,
      columns: detectCsvColumns([], columnMap),
      needs_direction_confirm: false,
      records: rows
    };
  }

  const headers = Object.keys(rows[0] || {});
  const columns = detectCsvColumns(headers, columnMap);
  const dateParser = typeof parseDate === 'function' ? parseDate : parseImportCalendarDate;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    const rowNum = i + 2;
    try {
      const dateStr = row[columns.dateCol];
      const description = String(row[columns.descCol] || 'Imported transaction');
      let amount;
      let separateColumnType = null;
      let amountTypeFromSign = null;

      if (columns.hasSeparateDebitCredit) {
        const split = parseSeparateDebitCredit(row, columns.debitCol, columns.creditCol);
        if (!Number.isFinite(split.amount) || split.amount === 0) {
          errors.push(
            `Row ${rowNum}: Could not determine amount (debit="${split.debitStr}", credit="${split.creditStr}")`
          );
          continue;
        }
        amount = split.amount;
        separateColumnType = split.type;
      } else {
        const parsedAmount = parseAmountCell(row[columns.amountCol]);
        if (!Number.isFinite(parsedAmount.amount) || parsedAmount.amount === 0) {
          errors.push(`Row ${rowNum}: Invalid amount "${parsedAmount.raw}"`);
          continue;
        }
        amount = parsedAmount.amount;
        amountTypeFromSign = parsedAmount.typeFromSign;
      }

      const type = resolveImportType({
        indicatorValue: columns.indicatorCol ? row[columns.indicatorCol] : '',
        txTypeValue: columns.txTypeCol ? row[columns.txTypeCol] : '',
        amountTypeFromSign,
        separateColumnType
      });

      const transactionDate = dateParser(dateStr);
      if (!transactionDate) {
        errors.push(`Row ${rowNum}: Invalid date "${dateStr}"`);
        continue;
      }

      let suggestedCategory = {
        category_id: null,
        category_name: null,
        is_default: false,
        applied_merchant_rule: false,
        merchant_key: null
      };
      if (typeof categorizeTx === 'function' && type !== 'income') {
        suggestedCategory = categorizeTx(description) || suggestedCategory;
      }

      transactions.push({
        date: transactionDate,
        description: description.substring(0, 500),
        amount,
        type,
        needs_direction: type == null,
        suggested_category_id: suggestedCategory.category_id,
        suggested_category_name: suggestedCategory.category_name,
        is_default: suggestedCategory.is_default,
        applied_merchant_rule: suggestedCategory.applied_merchant_rule,
        merchant_key: suggestedCategory.merchant_key,
        source_row: rowNum
      });
    } catch (err) {
      errors.push(`Row ${rowNum}: ${err.message}`);
    }
  }

  const parsed = {
    transactions,
    errors,
    columns,
    records: rows,
    needs_direction_confirm: false
  };
  parsed.needs_direction_confirm = csvNeedsDirectionWarning(parsed);
  return parsed;
}

function parseCsvContent(csvContent, options = {}) {
  const { parse } = require('csv-parse/sync');
  const text = String(csvContent || '').replace(/^\uFEFF/, '');
  const records = parse(text, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
    bom: true
  });
  const parsed = parseCsvTransactions(records, options);
  const headers = records[0] ? Object.keys(records[0]) : [];
  const format = detectCSVFormat(headers);
  return {
    ...parsed,
    records,
    headers,
    format: format.format,
    format_description: format.description
  };
}

module.exports = {
  csvHasDirectionSignal,
  csvNeedsDirectionWarning,
  detectCSVFormat,
  detectCsvColumns,
  importDuplicateKey,
  isCreditDebitIndicatorHeader,
  normalizeImportDescription,
  parseAmountCell,
  parseCsvContent,
  parseCsvTransactions,
  parseImportCalendarDate,
  resolveImportType,
  typeFromCreditDebitValue,
  typeFromTransactionType
};
