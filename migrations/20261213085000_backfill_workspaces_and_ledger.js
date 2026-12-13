'use strict';

/**
 * 014 — Backfill PERSONAL workspaces + bucket configs + ledger workspace_id.
 * Adapted from draft migrations/014_backfill_workspaces_and_ledger.sql
 *
 * Order: after workspaces schema (…80000 / "012"), before any NOT NULL
 * on ledger_transactions.workspace_id. Uses ledger_transactions (FACTS),
 * not ledger_entries.
 *
 * Replaces the earlier thin ledger-only backfill of the same timestamp.
 */

module.exports = {
  name: 'backfill_workspaces_and_ledger',
  up: async (client) => {
    const hasWs = await client.query(
      `SELECT to_regclass('public.workspaces') AS reg`
    );
    if (!hasWs.rows[0] || !hasWs.rows[0].reg) return;

    await client.query('BEGIN');
    try {
      // 1) Ensure every user has a PERSONAL workspace
      await client.query(`
        INSERT INTO workspaces (
          owner_user_id, name, kind, tier_code,
          auto_mode_unlocked, plaid_unlocked, elite_unlocked, status
        )
        SELECT
          u.id,
          'Personal Household',
          'PERSONAL'::workspace_kind,
          'FREE'::subscription_tier,
          FALSE,
          FALSE,
          FALSE,
          'ACTIVE'::workspace_status
        FROM users u
        WHERE NOT EXISTS (
          SELECT 1 FROM workspaces w
          WHERE w.owner_user_id = u.id AND w.kind = 'PERSONAL'::workspace_kind
        )
      `);

      // 2) Bucket configs for any workspace missing them
      await client.query(`
        INSERT INTO workspace_bucket_configs (
          workspace_id, nec_pct, vel_pct, res_pct, gro_pct, lif_pct, leg_pct
        )
        SELECT
          w.id,
          50.00,
          10.00,
          CASE WHEN w.kind = 'BUSINESS'::workspace_kind THEN 15.00 ELSE 10.00 END,
          CASE WHEN w.kind = 'BUSINESS'::workspace_kind THEN 15.00 ELSE 10.00 END,
          10.00,
          CASE WHEN w.kind = 'BUSINESS'::workspace_kind THEN 0.00 ELSE 10.00 END
        FROM workspaces w
        WHERE NOT EXISTS (
          SELECT 1 FROM workspace_bucket_configs c WHERE c.workspace_id = w.id
        )
      `);

      // 3) Ensure nullable workspace_id columns exist (FACTS ledger tables)
      await client.query(`
        ALTER TABLE ledger_transactions
          ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE
      `);
      await client.query(`
        ALTER TABLE user_accounts
          ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE
      `);

      // 4) Backfill ledger_transactions → primary workspace (BUSINESS preferred, else PERSONAL)
      await client.query(`
        WITH primary_user_workspace AS (
          SELECT DISTINCT ON (w.owner_user_id)
            w.owner_user_id,
            w.id AS workspace_id
          FROM workspaces w
          ORDER BY w.owner_user_id,
            CASE WHEN w.kind = 'BUSINESS'::workspace_kind THEN 0 ELSE 1 END,
            w.created_at ASC
        )
        UPDATE ledger_transactions lt
        SET workspace_id = puw.workspace_id
        FROM primary_user_workspace puw
        WHERE lt.user_id = puw.owner_user_id
          AND lt.workspace_id IS NULL
      `);

      await client.query(`
        WITH primary_user_workspace AS (
          SELECT DISTINCT ON (w.owner_user_id)
            w.owner_user_id,
            w.id AS workspace_id
          FROM workspaces w
          ORDER BY w.owner_user_id,
            CASE WHEN w.kind = 'BUSINESS'::workspace_kind THEN 0 ELSE 1 END,
            w.created_at ASC
        )
        UPDATE user_accounts ua
        SET workspace_id = puw.workspace_id
        FROM primary_user_workspace puw
        WHERE ua.user_id = puw.owner_user_id
          AND ua.workspace_id IS NULL
      `);

      // 5) Fail loudly if orphans remain (do not SET NOT NULL in this migration)
      const orphan = await client.query(`
        SELECT COUNT(*)::bigint AS orphan_count
        FROM ledger_transactions
        WHERE workspace_id IS NULL
      `);
      const orphanCount = Number(orphan.rows[0] && orphan.rows[0].orphan_count);
      // Only raise if there are ledger rows that still cannot be mapped (users without workspaces
      // should have been covered by step 1). Allow zero-row tables.
      if (orphanCount > 0) {
        // Rows whose user_id has no users/workspaces join — leave nullable; log warning.
        // Hard-fail only when every user has a workspace but orphans remain.
        const unmapped = await client.query(`
          SELECT COUNT(*)::bigint AS n
          FROM ledger_transactions lt
          WHERE lt.workspace_id IS NULL
            AND EXISTS (SELECT 1 FROM workspaces w WHERE w.owner_user_id = lt.user_id)
        `);
        const stillOrphan = Number(unmapped.rows[0] && unmapped.rows[0].n);
        if (stillOrphan > 0) {
          throw new Error(
            `Backfill incomplete: ${stillOrphan} ledger_transactions still have NULL workspace_id`
          );
        }
      }

      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    }
  }
};
