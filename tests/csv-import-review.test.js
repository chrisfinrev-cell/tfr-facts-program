'use strict';

const { parseCsvContent, detectCSVFormat } = require('../lib/csvImport');
const { buildCommitTransactions, defaultReviewEdit } = require('../lib/importReview');

const NAVY_FEDERAL_CSV = [
  'Posting Date,Transaction Date,Amount,Credit Debit Indicator,type,Type Group,Description',
  '11/13/2026,11/13/2026,500.00,Credit,ACH Credit,ACH,PAYROLL DEPOSIT',
  '11/13/2026,11/13/2026,32.00,Debit,ACH Debit,ACH,GROCERY STORE',
  '11/13/2026,11/13/2026,150.71,Debit,Transfer,Transfer,TRANSFER TO SAVINGS',
  '11/13/2026,11/13/2026,0.16,Credit,Credit,Credit,DIVIDEND',
  '11/13/2026,11/13/2026,0.05,Debit,ACH Debit,ACH,FEE'
].join('\n');

describe('Navy Federal unsigned CSV amounts', () => {
  it('detects Navy Federal from the Credit Debit Indicator column', () => {
    const headers = [
      'Posting Date',
      'Transaction Date',
      'Amount',
      'Credit Debit Indicator',
      'type',
      'Type Group',
      'Description'
    ];
    expect(detectCSVFormat(headers)).toEqual({
      format: 'navy_federal',
      description: 'Navy Federal'
    });
  });

  it('uses Debit as expense and Credit as income for unsigned whole-number amounts', () => {
    const parsed = parseCsvContent(NAVY_FEDERAL_CSV);
    expect(parsed.format).toBe('navy_federal');
    expect(parsed.transactions).toHaveLength(5);

    const payroll = parsed.transactions[0];
    expect(payroll.amount).toBe(500);
    expect(payroll.type).toBe('income');
    expect(payroll.needs_direction).toBe(false);

    const grocery = parsed.transactions[1];
    expect(grocery.amount).toBe(32);
    expect(grocery.type).toBe('expense');
    expect(grocery.description).toBe('GROCERY STORE');
  });

  it('starts Transfer rows from the Credit or Debit column', () => {
    const parsed = parseCsvContent(NAVY_FEDERAL_CSV);
    const transfer = parsed.transactions[2];
    expect(transfer.amount).toBe(150.71);
    expect(transfer.type).toBe('expense');
    expect(transfer.description).toBe('TRANSFER TO SAVINGS');
  });

  it('uses ACH Debit and ACH Credit from the type column when needed', () => {
    const csv = [
      'Date,Description,Amount,type',
      '11/13/2026,ACH OUT,32.00,ACH Debit',
      '11/13/2026,ACH IN,500.00,ACH Credit'
    ].join('\n');
    const parsed = parseCsvContent(csv);
    expect(parsed.transactions[0].type).toBe('expense');
    expect(parsed.transactions[0].amount).toBe(32);
    expect(parsed.transactions[1].type).toBe('income');
    expect(parsed.transactions[1].amount).toBe(500);
  });

  it('does not guess a sign when the amount is unsigned and Credit/Debit is missing', () => {
    const csv = ['Date,Description,Amount', '11/13/2026,UNKNOWN CHARGE,32.00'].join('\n');
    const parsed = parseCsvContent(csv);
    expect(parsed.transactions).toHaveLength(1);
    expect(parsed.transactions[0].amount).toBe(32);
    expect(parsed.transactions[0].type).toBeNull();
    expect(parsed.transactions[0].needs_direction).toBe(true);
  });
});

describe('editable import review rows', () => {
  const previewRows = [
    {
      date: '2026-11-13',
      description: 'GROCERY STORE',
      amount: 32,
      type: 'expense',
      suggested_category_id: 1,
      is_duplicate: false
    },
    {
      date: '2026-11-13',
      description: 'GROCERY STORE',
      amount: 32,
      type: 'expense',
      suggested_category_id: 1,
      is_duplicate: true,
      duplicate_reason: 'duplicate_in_csv'
    },
    {
      date: '2026-11-13',
      description: 'UNKNOWN CHARGE',
      amount: 32,
      type: null,
      needs_direction: true,
      is_duplicate: false
    }
  ];

  it('commits the edited date, description, type, bucket, and amount', () => {
    const edits = {
      0: {
        date: '2026-11-14',
        description: 'CORRECTED GROCERY',
        type: 'income',
        category_id: 5,
        amount: '45.50'
      }
    };
    const built = buildCommitTransactions(previewRows.slice(0, 1), {
      edits,
      includeDuplicates: {}
    });
    expect(built.canCommit).toBe(true);
    expect(built.transactions).toEqual([
      {
        date: '2026-11-14',
        description: 'CORRECTED GROCERY',
        amount: 45.5,
        type: 'income',
        category_id: 5,
        subcategory: null,
        import_anyway: false
      }
    ]);
  });

  it('lets the user mark an unsigned Navy Federal amount as expense or income before commit', () => {
    const unsigned = [
      {
        date: '2026-11-13',
        description: 'NAVY FEDERAL ROW',
        amount: 32,
        type: null,
        needs_direction: true,
        is_duplicate: false
      }
    ];

    const blocked = buildCommitTransactions(unsigned, { edits: {}, includeDuplicates: {} });
    expect(blocked.canCommit).toBe(false);
    expect(blocked.missingDirection).toEqual([0]);
    expect(blocked.transactions).toEqual([]);

    const asExpense = buildCommitTransactions(unsigned, {
      edits: { 0: { ...defaultReviewEdit(unsigned[0]), type: 'expense', category_id: 1 } },
      includeDuplicates: {}
    });
    expect(asExpense.canCommit).toBe(true);
    expect(asExpense.transactions[0]).toMatchObject({
      amount: 32,
      type: 'expense',
      category_id: 1
    });

    const asIncome = buildCommitTransactions(unsigned, {
      edits: { 0: { ...defaultReviewEdit(unsigned[0]), type: 'income' } },
      includeDuplicates: {}
    });
    expect(asIncome.canCommit).toBe(true);
    expect(asIncome.transactions[0]).toMatchObject({
      amount: 32,
      type: 'income'
    });
  });

  it('keeps duplicate rows skipped unless Import anyway is checked', () => {
    const skipped = buildCommitTransactions(previewRows.slice(0, 2), {
      edits: {},
      includeDuplicates: {}
    });
    expect(skipped.transactions).toHaveLength(1);

    const included = buildCommitTransactions(previewRows.slice(0, 2), {
      edits: {
        1: {
          date: '2026-11-13',
          description: 'GROCERY STORE DUP EDIT',
          type: 'expense',
          category_id: 3,
          amount: '32.00'
        }
      },
      includeDuplicates: { 1: true }
    });
    expect(included.transactions).toHaveLength(2);
    expect(included.transactions[1].description).toBe('GROCERY STORE DUP EDIT');
    expect(included.transactions[1].category_id).toBe(3);
  });
});

describe('signed and split-column CSV files still parse', () => {
  it('uses an explicit minus sign as expense', () => {
    const csv = ['Date,Description,Amount', '11/13/2026,COFFEE,-4.85'].join('\n');
    const parsed = parseCsvContent(csv);
    expect(parsed.transactions[0].type).toBe('expense');
    expect(parsed.transactions[0].amount).toBe(4.85);
  });

  it('keeps Capital One debit and credit amount columns', () => {
    const csv = [
      'Transaction Date,Description,Debit,Credit',
      '11/13/2026,STORE,32.00,',
      '11/13/2026,PAYROLL,,500.00'
    ].join('\n');
    const parsed = parseCsvContent(csv);
    expect(parsed.format).toBe('debit_credit');
    expect(parsed.transactions[0].type).toBe('expense');
    expect(parsed.transactions[1].type).toBe('income');
  });
});
