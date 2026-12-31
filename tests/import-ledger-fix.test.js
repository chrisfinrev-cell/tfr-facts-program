'use strict';

const {
  parseCsvContent,
  parseAmountCell,
  importDuplicateKey,
  detectCsvColumns
} = require('../lib/csvImport');
const { ensureImportSchema } = require('../lib/import-schema');
const {
  loadImportCategories,
  resolveImportCategory,
  findCategory
} = require('../lib/importCategories');
const {
  flagCsvDuplicates,
  saveImportedTransactions,
  undoImportedBatch
} = require('../lib/importLedger');
const {
  clearTransactionColumnsCache
} = require('../lib/transaction-columns');

const LIVE_CATEGORIES = [
  { id: 11, slug: 'necessities', name: 'Necessities' },
  { id: 12, slug: 'reserve', name: 'Reserve' },
  { id: 13, slug: 'velocity', name: 'Velocity' },
  { id: 14, slug: 'growth', name: 'Growth' },
  { id: 15, slug: 'lifestyle', name: 'Lifestyle' },
  { id: 16, slug: 'legacy', name: 'Legacy' }
];

function sqlOf(call) {
  return String(call[0] || '');
}

function createMockDb(handler) {
  const calls = [];
  const db = {
    calls,
    query: jest.fn(async (sql, params) => {
      calls.push([sql, params]);
      const result = await handler(String(sql), params, calls);
      return result || { rows: [], rowCount: 0 };
    })
  };
  return db;
}

function schemaAwareHandler(extra) {
  return async (sql, params, calls) => {
    if (extra) {
      const handled = await extra(sql, params, calls);
      if (handled) return handled;
    }
    if (/FROM information_schema\.columns/i.test(sql) && /transaction_allocations/i.test(sql)) {
      return {
        rows: [
          { column_name: 'id' },
          { column_name: 'transaction_id' },
          { column_name: 'category_id' },
          { column_name: 'percentage' },
          { column_name: 'amount_cents' },
          { column_name: 'amount' },
          { column_name: 'bucket_slug' }
        ]
      };
    }
    if (/FROM information_schema\.columns/i.test(sql) && /transactions/i.test(sql)) {
      return {
        rows: [
          { column_name: 'id' },
          { column_name: 'user_id' },
          { column_name: 'category_id' },
          { column_name: 'transaction_date' },
          { column_name: 'amount' },
          { column_name: 'amount_cents' },
          { column_name: 'description' },
          { column_name: 'occurred_at' }
        ]
      };
    }
    if (/FROM information_schema\.tables/i.test(sql)) {
      return { rows: [{ '?column?': 1 }] };
    }
    if (/FROM categories/i.test(sql) && /SELECT id, slug, name/i.test(sql)) {
      return { rows: LIVE_CATEGORIES };
    }
    if (/SELECT c\.id as category_id/i.test(sql) || /SELECT c\.id AS category_id/i.test(sql)) {
      return {
        rows: LIVE_CATEGORIES.map((c) => ({
          category_id: c.id,
          bucket_slug: c.slug,
          percentage: c.slug === 'necessities' ? 50 : 10
        }))
      };
    }
    return { rows: [], rowCount: 0 };
  };
}

beforeEach(() => {
  clearTransactionColumnsCache();
});

describe('CSV sign normalization', () => {
  it('treats parentheses as expense before preview', () => {
    const parsedAmount = parseAmountCell('(125.00)');
    expect(parsedAmount.amount).toBe(125);
    expect(parsedAmount.signed).toBe(true);
    expect(parsedAmount.typeFromSign).toBe('expense');

    const parsed = parseCsvContent(
      ['Date,Description,Amount', '11/13/2026,CHECK,(125.00)'].join('\n')
    );
    expect(parsed.transactions[0].amount).toBe(125);
    expect(parsed.transactions[0].type).toBe('expense');
    expect(parsed.needs_direction_confirm).toBe(false);
  });

  it('uses Withdrawal and Deposit columns as expense and income', () => {
    const csv = [
      'Date,Description,Withdrawal,Deposit',
      '11/13/2026,ATM,40.00,',
      '11/13/2026,PAYROLL,,500.00'
    ].join('\n');
    const parsed = parseCsvContent(csv);
    expect(parsed.transactions[0].type).toBe('expense');
    expect(parsed.transactions[0].amount).toBe(40);
    expect(parsed.transactions[1].type).toBe('income');
    expect(parsed.transactions[1].amount).toBe(500);
    expect(parsed.needs_direction_confirm).toBe(false);
  });

  it('uses a DR/CR indicator column for unsigned amounts', () => {
    const csv = [
      'Date,Description,Amount,DR/CR',
      '11/13/2026,COFFEE,4.85,DR',
      '11/13/2026,REFUND,4.85,CR'
    ].join('\n');
    const parsed = parseCsvContent(csv);
    expect(parsed.columns.indicatorCol).toBe('DR/CR');
    expect(parsed.transactions[0].type).toBe('expense');
    expect(parsed.transactions[1].type).toBe('income');
    expect(parsed.needs_direction_confirm).toBe(false);
  });
});

describe('unsigned CSV direction warning', () => {
  it('warns when a file has no signs, parentheses, or type columns', () => {
    const parsed = parseCsvContent(
      ['Date,Description,Amount', '11/13/2026,UNKNOWN,125.00'].join('\n')
    );
    expect(parsed.transactions[0].type).toBeNull();
    expect(parsed.transactions[0].needs_direction).toBe(true);
    expect(parsed.needs_direction_confirm).toBe(true);
  });

  it('does not guess unsigned Navy Federal rows that lack Credit/Debit', () => {
    const parsed = parseCsvContent(
      ['Date,Description,Amount', '11/13/2026,NAVY ROW,32.00'].join('\n')
    );
    expect(parsed.transactions[0].type).toBeNull();
    expect(parsed.needs_direction_confirm).toBe(true);
  });
});

describe('absolute-amount duplicate matching', () => {
  it('treats 125.00 and -125.00 as the same duplicate key', () => {
    expect(importDuplicateKey('2026-11-13', 125, 'Coffee')).toBe(
      importDuplicateKey('2026-11-13', -125, ' coffee ')
    );
  });

  it('flags a ledger row stored with the opposite sign as a duplicate', () => {
    const rows = [
      {
        date: '2026-11-13',
        description: 'Coffee',
        amount: 125,
        is_duplicate: false
      }
    ];
    const existing = new Set([importDuplicateKey('2026-11-13', -125, 'coffee')]);
    flagCsvDuplicates(rows, existing);
    expect(rows[0].is_duplicate).toBe(true);
    expect(rows[0].duplicate_reason).toBe('exists_in_account');
  });
});

describe('column mapping', () => {
  it('does not silently keep positional fallback when the user maps headers', () => {
    const csv = [
      'Ref,When,Payee,Value',
      '9,11/13/2026,COFFEE,-4.85'
    ].join('\n');
    const unmapped = parseCsvContent(csv);
    expect(unmapped.columns.usedPositionalFallback).toBe(true);
    expect(unmapped.transactions).toHaveLength(0);

    const mapped = parseCsvContent(csv, {
      columnMap: {
        date: 'When',
        description: 'Payee',
        amount: 'Value'
      }
    });
    expect(mapped.columns.dateCol).toBe('When');
    expect(mapped.columns.descCol).toBe('Payee');
    expect(mapped.columns.amountCol).toBe('Value');
    expect(mapped.columns.usedPositionalFallback).toBe(false);
    expect(mapped.transactions).toHaveLength(1);
    expect(mapped.transactions[0].description).toBe('COFFEE');
    expect(mapped.transactions[0].type).toBe('expense');
  });

  it('reports detected headers for remapping', () => {
    const columns = detectCsvColumns(['Date', 'Description', 'Amount']);
    expect(columns.dateCol).toBe('Date');
    expect(columns.usedPositionalFallback).toBe(false);
  });
});

describe('lean ledger column self-heal', () => {
  it('adds category_id, transaction_date, and amount during import schema ensure', async () => {
    const db = createMockDb(schemaAwareHandler());
    await ensureImportSchema(db);
    const sql = db.calls.map(sqlOf).join('\n');
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS category_id/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS transaction_date/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS amount NUMERIC/i);
  });
});

describe('category resolution', () => {
  it('resolves live category ids from slug even when they are not 1-6', async () => {
    const db = createMockDb(schemaAwareHandler());
    const categories = await loadImportCategories(db);
    expect(findCategory(categories, 'velocity').id).toBe(13);
    expect(await resolveImportCategory(db, 'lifestyle', categories)).toBe(15);
    expect(await resolveImportCategory(db, 14, categories)).toBe(14);
    expect(await resolveImportCategory(db, 1, categories)).toBeNull();
  });
});

describe('import save path', () => {
  it('imports a ledger duplicate when Import anyway is set', async () => {
    let inserted = 0;
    const db = createMockDb(
      schemaAwareHandler(async (sql) => {
        if (/SELECT 1 FROM transactions/i.test(sql)) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (/INSERT INTO transactions/i.test(sql)) {
          inserted += 1;
          return { rows: [{ id: 900 + inserted }] };
        }
        return null;
      })
    );

    const skipped = await saveImportedTransactions(db, 7, {
      transactions: [
        {
          date: '2026-11-13',
          description: 'Coffee',
          amount: 4.85,
          type: 'expense',
          category_id: 11
        }
      ],
      validatedBankAccountId: 3,
      importBatchId: 44
    });
    expect(skipped.savedTransactions).toHaveLength(0);
    expect(skipped.duplicatesSkipped).toBe(1);

    const imported = await saveImportedTransactions(db, 7, {
      transactions: [
        {
          date: '2026-11-13',
          description: 'Coffee',
          amount: 4.85,
          type: 'expense',
          category_id: 11,
          import_anyway: true
        }
      ],
      validatedBankAccountId: 3,
      importBatchId: 45
    });
    expect(imported.savedTransactions).toHaveLength(1);
    expect(imported.duplicatesSkipped).toBe(0);
  });

  it('writes transaction_allocations for imported income', async () => {
    const db = createMockDb(
      schemaAwareHandler(async (sql) => {
        if (/SELECT 1 FROM transactions/i.test(sql)) {
          return { rows: [] };
        }
        if (/INSERT INTO transactions/i.test(sql)) {
          return { rows: [{ id: 501 }] };
        }
        return null;
      })
    );

    const saved = await saveImportedTransactions(db, 7, {
      transactions: [
        {
          date: '2026-11-13',
          description: 'PAYROLL',
          amount: 500,
          type: 'income'
        }
      ],
      validatedBankAccountId: 3,
      importBatchId: 46
    });

    expect(saved.savedTransactions).toHaveLength(1);
    const allocationInserts = db.calls.filter((call) =>
      /INSERT INTO transaction_allocations/i.test(sqlOf(call))
    );
    expect(allocationInserts.length).toBe(6);
    expect(allocationInserts[0][1]).toEqual(expect.arrayContaining([501]));
  });

  it('resolves an expense bucket slug to the live category id on save', async () => {
    let insertedCategory = null;
    const db = createMockDb(
      schemaAwareHandler(async (sql, params) => {
        if (/SELECT 1 FROM transactions/i.test(sql)) {
          return { rows: [] };
        }
        if (/INSERT INTO transactions/i.test(sql)) {
          insertedCategory = params[5];
          return { rows: [{ id: 77 }] };
        }
        return null;
      })
    );

    const saved = await saveImportedTransactions(db, 7, {
      transactions: [
        {
          date: '2026-11-13',
          description: 'NETFLIX',
          amount: 15,
          type: 'expense',
          category_id: 'lifestyle'
        }
      ],
      validatedBankAccountId: 3,
      importBatchId: 47
    });
    expect(saved.savedTransactions).toHaveLength(1);
    expect(insertedCategory).toBe(15);
  });
});

describe('undo import batch balance', () => {
  it('reverses the bank account balance change made by the batch', async () => {
    const balanceUpdates = [];
    const db = createMockDb(
      schemaAwareHandler(async (sql, params) => {
        if (/FROM import_batches/i.test(sql)) {
          return { rows: [{ id: 46, record_count: 2, file_name: 'bank.csv', metadata: {} }] };
        }
        if (/FROM transactions/i.test(sql) && /import_batch_id/i.test(sql) && /SELECT type/i.test(sql)) {
          return {
            rows: [
              { type: 'income', amount: 500, bank_account_id: 3, brokerage_account_id: null },
              { type: 'expense', amount: 40, bank_account_id: 3, brokerage_account_id: null }
            ]
          };
        }
        if (/UPDATE bank_accounts/i.test(sql)) {
          balanceUpdates.push(params);
          return { rows: [], rowCount: 1 };
        }
        if (/DELETE FROM transactions/i.test(sql)) {
          return { rows: [], rowCount: 2 };
        }
        return null;
      })
    );

    const undone = await undoImportedBatch(db, 7, 46);
    expect(undone.deleted_transactions).toBe(2);
    expect(balanceUpdates).toEqual([[460, 3, 7]]);
  });
});
