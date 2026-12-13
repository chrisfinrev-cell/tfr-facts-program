'use strict';

/**
 * Linked Business + sponsored Personal workspaces.
 *
 * Adapts the product draft (migrations/012_…sql) to FACTS Neon types:
 *   - users.id is INTEGER (serial), not UUID
 *   - ledger is public.ledger_transactions (not ledger_entries)
 * Finishes the truncated index on workspace-scoped ledger rows.
 */

async function ensureEnum(client, typeName, valuesSql) {
  await client.query(`
    DO $$ BEGIN
      CREATE TYPE ${typeName} AS ENUM (${valuesSql});
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
}

module.exports = {
  name: 'linked_business_personal_workspaces',
  up: async (client) => {
    await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    await ensureEnum(client, 'workspace_kind', `'PERSONAL', 'BUSINESS'`);
    await ensureEnum(client, 'workspace_status', `'ACTIVE', 'GRACE_PERIOD', 'DOWNGRADED_FREE'`);
    await ensureEnum(client, 'subscription_tier', `'FREE', 'INDIVIDUAL', 'ELITE', 'BUSINESS'`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        kind workspace_kind NOT NULL,
        sponsored_by_workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
        tier_code subscription_tier NOT NULL DEFAULT 'FREE',
        stripe_subscription_id VARCHAR(128),
        auto_mode_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
        plaid_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
        elite_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
        status workspace_status NOT NULL DEFAULT 'ACTIVE',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_workspaces_owner
        ON workspaces (owner_user_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_workspaces_sponsor
        ON workspaces (sponsored_by_workspace_id)
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_owner_kind_unique
        ON workspaces (owner_user_id, kind)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS workspace_bucket_configs (
        workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        nec_pct NUMERIC(5,2) NOT NULL DEFAULT 50.00,
        vel_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
        res_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
        gro_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
        lif_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
        leg_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00,
        CONSTRAINT workspace_bucket_configs_valid_sum CHECK (
          (nec_pct + vel_pct + res_pct + gro_pct + lif_pct + leg_pct) = 100.00
        )
      )
    `);

    // Ensure ledger sketch tables exist before ALTER (idempotent).
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_accounts (
        account_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_name VARCHAR(100) NOT NULL,
        account_type VARCHAR(50) NOT NULL,
        bucket_category VARCHAR(10)
          CHECK (bucket_category IN ('NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG', 'HUB')),
        current_balance NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ledger_transactions (
        transaction_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        source_account_id UUID REFERENCES user_accounts(account_id),
        destination_account_id UUID REFERENCES user_accounts(account_id),
        amount NUMERIC(12, 2) NOT NULL,
        allocation_bucket VARCHAR(10)
          CHECK (allocation_bucket IN ('NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG')),
        transaction_type VARCHAR(50) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'COMPLETED',
        metadata JSONB DEFAULT '{}'::jsonb,
        transaction_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      ALTER TABLE ledger_transactions
        ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE
    `);
    await client.query(`
      ALTER TABLE user_accounts
        ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE
    `);

    // Finished truncated draft index (ledger_entries → ledger_transactions).
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_ledger_transactions_workspace
        ON ledger_transactions (workspace_id, transaction_timestamp DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_user_accounts_workspace
        ON user_accounts (workspace_id)
      WHERE workspace_id IS NOT NULL
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS owner_draw_transfers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        initiator_user_id INTEGER NOT NULL REFERENCES users(id),
        business_workspace_id UUID NOT NULL REFERENCES workspaces(id),
        personal_workspace_id UUID NOT NULL REFERENCES workspaces(id),
        amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
        source_business_bucket VARCHAR(10) NOT NULL,
        business_ledger_entry_id UUID,
        personal_ledger_entry_id UUID,
        memo TEXT,
        executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_owner_draw_business
        ON owner_draw_transfers (business_workspace_id, executed_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_owner_draw_personal
        ON owner_draw_transfers (personal_workspace_id, executed_at DESC)
    `);
  }
};
