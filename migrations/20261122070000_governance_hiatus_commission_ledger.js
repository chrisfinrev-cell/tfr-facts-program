/**
 * Governance, hiatus, Auto Mode schedules, billing statements, and 31% commission ledger.
 *
 * Adapted for FACTS: user_id is INTEGER → users(id) (not UUID).
 * Auto Mode $10 utility remains isolated from the commissionable pool.
 */
module.exports = {
  name: 'governance_hiatus_commission_ledger',
  up: async (client) => {
    await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    // ── 1. ENUMS (idempotent) ───────────────────────────────────────────────
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cohort_tier') THEN
          CREATE TYPE cohort_tier AS ENUM ('forger', 'prime_100', 'family_waived', 'standard');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'auto_mode_billing_method') THEN
          CREATE TYPE auto_mode_billing_method AS ENUM ('system_auto', 'alternative_payment');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payout_frequency') THEN
          CREATE TYPE payout_frequency AS ENUM ('weekly', 'bi_weekly', 'semi_monthly', 'monthly');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'statement_item_kind') THEN
          CREATE TYPE statement_item_kind AS ENUM ('core_subscription', 'auto_mode_utility', 'other');
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'commission_ledger_status') THEN
          CREATE TYPE commission_ledger_status AS ENUM (
            'CLEARING',
            'PENDING_HIATUS_RECONCILIATION',
            'APPROVED_FOR_PAYOUT',
            'PAID',
            'FORFEITED'
          );
        END IF;
      END $$;
    `);

    // ── 2. USER GOVERNANCE ──────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_governance_profiles (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        is_company_root BOOLEAN NOT NULL DEFAULT FALSE,
        cohort cohort_tier NOT NULL DEFAULT 'standard',
        has_subscription_waiver BOOLEAN NOT NULL DEFAULT FALSE,
        waiver_revoked_permanently BOOLEAN NOT NULL DEFAULT FALSE,
        waiver_revoked_at_utc TIMESTAMPTZ,
        strike_count INTEGER NOT NULL DEFAULT 0 CHECK (strike_count >= 0),
        subscription_active BOOLEAN NOT NULL DEFAULT FALSE,
        cancel_at_month_end BOOLEAN NOT NULL DEFAULT FALSE,
        access_expires_at_utc TIMESTAMPTZ,
        terms_accepted_version TEXT,
        terms_accepted_at_utc TIMESTAMPTZ,
        auto_mode_billing_method auto_mode_billing_method NOT NULL DEFAULT 'system_auto',
        auto_mode_active_cycle_month CHAR(7),
        created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT chk_waiver_permanent_revocation CHECK (
          NOT (waiver_revoked_permanently = TRUE AND has_subscription_waiver = TRUE)
        )
      )
    `);

    // Runtime-created governance tables may predate these columns.
    await client.query(`
      ALTER TABLE user_governance_profiles
        ADD COLUMN IF NOT EXISTS auto_mode_billing_method auto_mode_billing_method NOT NULL DEFAULT 'system_auto',
        ADD COLUMN IF NOT EXISTS auto_mode_active_cycle_month CHAR(7)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_user_gov_cohort
        ON user_governance_profiles (cohort)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_user_gov_auto_cycle
        ON user_governance_profiles (auto_mode_active_cycle_month)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS user_strike_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES user_governance_profiles (user_id) ON DELETE CASCADE,
        collection_month CHAR(7) NOT NULL,
        strike_number INTEGER NOT NULL CHECK (strike_number >= 1),
        reason TEXT NOT NULL,
        revoked_waiver_permanently BOOLEAN NOT NULL DEFAULT FALSE,
        created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, collection_month)
      )
    `);

    // ── 3. HIATUS ───────────────────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_hiatus_periods (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES user_governance_profiles (user_id) ON DELETE CASCADE,
        target_audit_month CHAR(7) NOT NULL,
        audit_notice_sent_at_utc TIMESTAMPTZ NOT NULL,
        requested_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        hiatus_start_utc TIMESTAMPTZ NOT NULL,
        hiatus_end_utc TIMESTAMPTZ NOT NULL,
        reconciliation_deadline_utc TIMESTAMPTZ NOT NULL,
        backlog_reconciled_at_utc TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (
          status IN ('ACTIVE', 'RECONCILED_ON_TIME', 'DEFAULTED')
        ),
        created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT chk_hiatus_24h_grace_window CHECK (
          requested_at_utc <= audit_notice_sent_at_utc + INTERVAL '24 hours'
        ),
        CONSTRAINT chk_hiatus_max_30_days CHECK (
          hiatus_end_utc <= hiatus_start_utc + INTERVAL '30 days'
        ),
        UNIQUE (user_id, target_audit_month)
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_hiatus_deadline_status
        ON user_hiatus_periods (status, reconciliation_deadline_utc)
    `);

    // ── 4. AUTO MODE SCHEDULES ──────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS auto_mode_schedules (
        user_id INTEGER PRIMARY KEY REFERENCES user_governance_profiles (user_id) ON DELETE CASCADE,
        frequency payout_frequency NOT NULL DEFAULT 'monthly',
        day_of_week SMALLINT CHECK (day_of_week BETWEEN 0 AND 6),
        primary_day_of_month SMALLINT DEFAULT 1 CHECK (primary_day_of_month BETWEEN 1 AND 31),
        secondary_day_of_month SMALLINT DEFAULT 15 CHECK (secondary_day_of_month BETWEEN 1 AND 31),
        last_executed_date_utc DATE,
        updated_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // ── 5. BILLING STATEMENTS ───────────────────────────────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS billing_statements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id INTEGER NOT NULL REFERENCES user_governance_profiles (user_id) ON DELETE RESTRICT,
        external_statement_id TEXT UNIQUE NOT NULL,
        billing_cycle_month CHAR(7) NOT NULL,
        payment_choice auto_mode_billing_method NOT NULL DEFAULT 'system_auto',
        captured_at_utc TIMESTAMPTZ NOT NULL,
        created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS billing_statement_line_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        statement_id UUID NOT NULL REFERENCES billing_statements (id) ON DELETE CASCADE,
        external_line_item_id TEXT NOT NULL,
        kind statement_item_kind NOT NULL,
        amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
        captured_on_statement BOOLEAN NOT NULL DEFAULT FALSE,
        created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (statement_id, external_line_item_id)
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_statement_items_kind_captured
        ON billing_statement_line_items (statement_id, kind, captured_on_statement)
    `);

    // ── 6. COMMISSION ALLOCATIONS (31% waterfall ledger) ────────────────────
    await client.query(`
      CREATE TABLE IF NOT EXISTS commission_allocations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        source_statement_id UUID NOT NULL REFERENCES billing_statements (id) ON DELETE RESTRICT,
        payer_user_id INTEGER NOT NULL REFERENCES user_governance_profiles (user_id) ON DELETE RESTRICT,
        recipient_user_id INTEGER NOT NULL REFERENCES user_governance_profiles (user_id) ON DELETE RESTRICT,
        is_company_recipient BOOLEAN NOT NULL DEFAULT FALSE,
        tier_index SMALLINT CHECK (tier_index BETWEEN 1 AND 5),
        rate NUMERIC(5, 4) NOT NULL CHECK (rate > 0 AND rate <= 0.3100),
        amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
        collection_month CHAR(7) NOT NULL,
        audit_window_start_utc TIMESTAMPTZ NOT NULL,
        audit_window_end_utc TIMESTAMPTZ NOT NULL,
        payout_delivery_utc TIMESTAMPTZ NOT NULL,
        hiatus_reconciliation_deadline_utc TIMESTAMPTZ,
        status commission_ledger_status NOT NULL DEFAULT 'CLEARING',
        paid_at_utc TIMESTAMPTZ,
        forfeited_at_utc TIMESTAMPTZ,
        created_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT chk_user_max_16_percent_cap CHECK (
          is_company_recipient = TRUE OR rate <= 0.1600
        )
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_commissions_collection_status
        ON commission_allocations (collection_month, status)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_commissions_payout_delivery
        ON commission_allocations (status, payout_delivery_utc)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_commissions_recipient
        ON commission_allocations (recipient_user_id, collection_month)
    `);
  }
};
