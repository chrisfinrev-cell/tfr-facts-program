'use strict';

/**
 * 015 — Enforce ledger_transactions.workspace_id NOT NULL after 014 backfill.
 * Adapted from draft migrations/015_enforce_workspace_id_not_null.sql
 * (FACTS table: ledger_transactions, not ledger_entries).
 *
 * Order: after …85000 backfill, alongside/after …90000 idempotency.
 */

module.exports = {
  name: 'enforce_workspace_id_not_null',
  up: async (client) => {
    const hasCol = await client.query(`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'ledger_transactions'
        AND column_name = 'workspace_id'
      LIMIT 1
    `);
    if (!hasCol.rows[0]) return;

    // Drop rows that still cannot be mapped (orphaned user_ids with no workspace).
    await client.query(`
      DELETE FROM ledger_transactions lt
      WHERE lt.workspace_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM workspaces w WHERE w.owner_user_id = lt.user_id
        )
    `);

    const orphan = await client.query(`
      SELECT COUNT(*)::bigint AS n
      FROM ledger_transactions
      WHERE workspace_id IS NULL
    `);
    const n = Number(orphan.rows[0] && orphan.rows[0].n);
    if (n > 0) {
      throw new Error(
        `Cannot SET NOT NULL: ${n} ledger_transactions still have NULL workspace_id (run 014 backfill first)`
      );
    }

    await client.query(`
      ALTER TABLE ledger_transactions
        ALTER COLUMN workspace_id SET NOT NULL
    `);

    // Draft name idx_ledger_entries_workspace_date → FACTS ledger_transactions
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ledger_transactions_workspace_date
        ON ledger_transactions (workspace_id, transaction_timestamp DESC)
    `);
  }
};
