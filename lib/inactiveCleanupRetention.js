'use strict';

// Additional retention rules for inactivity cleanup. These checks only read data.
const { hasInvitedBetaMetadata } = require('./invitedBetaCleanupProtection');
const { savedDataRetention, lockSavedDataTables } = require('./inactiveCleanupSavedData');

const REQUIRED = {
  user_governance_profiles: ['user_id', 'cohort', 'has_subscription_waiver', 'strike_count'],
  user_strike_logs: ['user_id', 'collection_month'],
  cohort_agreements_signed: ['user_id', 'cohort_type'],
  transactions: ['id', 'user_id'],
  transaction_allocations: ['transaction_id'],
  bank_accounts: ['user_id'],
  'mod_plaid.user_items': ['user_id'],
  affiliates: ['id', 'user_id'],
  partners: ['id', 'user_id'],
  affiliate_referrals: ['partner_id', 'referred_user_id'],
  households: ['id'],
  household_members: ['household_id', 'user_id'],
  workspaces: ['id', 'owner_user_id']
};

// Direct user-owned financial records. Optional tables are checked when present.
const FINANCIAL = [
  'transactions', 'bank_accounts', 'mod_plaid.user_items', 'mod_plaid.account_balances',
  'mod_plaid.synced_transactions', 'plaid_accounts', 'plaid_connections', 'plaid_transactions',
  'plaid_sync_logs', 'ledgers', 'ledger_transactions', 'user_accounts',
  'brokerage_accounts', 'brokerage_holdings', 'brokerage_account_trades', 'mod_brokerage.assets',
  'debts', 'loans', 'credit_cards', 'crypto_wallet_connections', 'crypto_holdings',
  'gift_cards', 'forensic_statements', 'forensic_transactions', 'forensic_audit_reports',
  'mod_income.paycheck_entries', 'billing_statements', 'statement_commission_audits',
  'auto_mode_alt_payments', 'bucket_debt_obligations', 'year_end_snapshots',
  'rate_radar_bills', 'stripe_subscriptions'
];

const OTHER = [
  'users', 'user_events', 'cohort_invites', 'invite_codes', 'beta_invites',
  'cohort_benefit_signatures', 'affiliates', 'partners', 'affiliate_referrals',
  'affiliate_milestones', 'affiliate_commissions', 'affiliate_houses', 'commissions',
  'vesting_entries', 'commission_allocations', 'beta_referral_signups', 'referrals',
  'orphan_assignment_events', 'orphan_pool', 'households', 'household_members',
  'household_permissions', 'household_sharing_settings', 'household_links',
  'junior_profiles', 'workspaces', 'workspace_members', 'workspace_shares',
  'workspace_permissions', 'owner_draw_transfers', 'intercompany_transfers',
  'holding_sweep_rules', 'holding_sweep_runs', 'holding_sweep_items', 'gift_card_transactions',
  'user_governance_profiles', 'user_strike_logs', 'cohort_agreements_signed',
  'transaction_allocations', 'user_bucket_state'
];

function quote(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function schemaError(missing) {
  const err = new Error('cleanup_protection_schema_missing');
  err.code = 'cleanup_protection_schema_missing';
  err.status = 503;
  err.missing = missing;
  return err;
}

function truthy(value) {
  return value === true || value === 1 || value === '1'
    || String(value).toLowerCase() === 'true' || String(value).toLowerCase() === 't';
}

function beta(value) {
  return ['FOUNDER', 'FOUNDERS', 'FORGER', 'FORGERS', 'PRIME100', 'PRIME_100', 'PRIME 100']
    .includes(String(value == null ? '' : value).trim().toUpperCase());
}

async function loadCatalog(db) {
  const names = [...new Set([...Object.keys(REQUIRED), ...FINANCIAL, ...OTHER])];
  const result = await db.query(
    `/* retention-cleanup-catalog */
     WITH known AS (
       SELECT name, to_regclass(name) AS oid FROM unnest($1::text[]) AS name
     ), discovered AS (
       SELECT name, oid FROM known WHERE oid IS NOT NULL
       UNION
       SELECT CASE WHEN n.nspname = 'public' THEN c.relname::text
                   ELSE n.nspname::text || '.' || c.relname::text END, c.oid::regclass
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND n.nspname NOT LIKE 'pg_%'
          AND (
            n.nspname = 'mod_plaid'
            OR EXISTS (
              SELECT 1 FROM pg_attribute w
               WHERE w.attrelid = c.oid AND w.attname IN ('workspace_id', 'household_id')
                 AND w.attnum > 0 AND NOT w.attisdropped
            )
          )
     )
     SELECT d.name, d.oid::text AS oid,
            quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS sql_name,
            ARRAY(SELECT a.attname::text FROM pg_attribute a
                   WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                   ORDER BY a.attnum) AS columns
       FROM discovered d
       JOIN pg_class c ON c.oid = d.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace`,
    [names]
  );
  const tables = new Map();
  for (const row of result.rows) {
    tables.set(row.name, { name: row.sql_name, columns: new Set(row.columns) });
  }

  const missing = [];
  const has = (table, column) => tables.has(table) && tables.get(table).columns.has(column);
  const t = (table) => tables.get(table).name;
  const need = (table, columns) => {
    for (const column of columns) {
      if (!has(table, column)) missing.push(`${table}.${column}`);
    }
  };
  for (const [table, columns] of Object.entries(REQUIRED)) need(table, columns);
  if (tables.has('households') && !has('households', 'owner_id') && !has('households', 'owner_user_id')) {
    missing.push('households.owner_id');
  }
  if (missing.length) throw schemaError([...new Set(missing)]);
  return { tables, has, t, need, missing };
}

function present(expr) {
  return `(${expr} IS NOT NULL AND BTRIM((${expr})::text) <> '')`;
}

function buildChecks(catalog) {
  const { tables, has, t, need, missing } = catalog;
  const checks = [];
  const add = (condition) => checks.push(`(${condition})`);
  const exists = (sql) => add(`EXISTS (${sql})`);
  const c = (table, alias, column) => has(table, column) ? `${alias}.${quote(column)}` : 'NULL';
  const eq = (expr, value = '$1') => `(${expr})::text = (${value})::text`;
  const different = (expr, value = '$1') => `${present(expr)} AND (${expr})::text <> (${value})::text`;

  function optional(table, columns) {
    if (!tables.has(table)) return false;
    need(table, columns);
    return columns.every((column) => has(table, column));
  }

  // Financial records of any age retain the account.
  const financial = new Set(FINANCIAL);
  for (const [name, info] of tables) {
    if (name.startsWith('mod_plaid.') && info.columns.has('user_id')) financial.add(name);
  }
  for (const table of financial) {
    if (!tables.has(table)) continue;
    if (optional(table, ['user_id'])) {
      exists(`SELECT 1 FROM ${t(table)} f WHERE ${eq('f.user_id')}`);
    }
  }
  exists(`SELECT 1 FROM ${t('transaction_allocations')} al
            JOIN ${t('transactions')} tx ON tx.id = al.transaction_id
           WHERE ${eq('tx.user_id')}`);
  for (const column of ['user_id', 'owner_user_id']) {
    if (has('transaction_allocations', column)) {
      exists(`SELECT 1 FROM ${t('transaction_allocations')} al WHERE ${eq(`al.${quote(column)}`)}`);
    }
  }
  if (tables.has('gift_card_transactions') && tables.has('gift_cards')
      && has('gift_card_transactions', 'gift_card_id') && has('gift_cards', 'id')) {
    exists(`SELECT 1 FROM ${t('gift_card_transactions')} g
              JOIN ${t('gift_cards')} gc ON gc.id = g.gift_card_id
             WHERE ${eq('gc.user_id')}`);
  }
  if (optional('owner_draw_transfers', ['initiator_user_id'])) {
    exists(`SELECT 1 FROM ${t('owner_draw_transfers')} o WHERE ${eq('o.initiator_user_id')}`);
  }
  if (optional('intercompany_transfers', ['owner_user_id'])) {
    exists(`SELECT 1 FROM ${t('intercompany_transfers')} ic WHERE ${eq('ic.owner_user_id')}`);
  }
  for (const table of ['holding_sweep_rules', 'holding_sweep_runs', 'holding_sweep_items']) {
    if (optional(table, ['owner_user_id'])) {
      exists(`SELECT 1 FROM ${t(table)} hs WHERE ${eq('hs.owner_user_id')}`);
    }
  }
  for (const table of ['billing_statements', 'commission_allocations']) {
    if (!tables.has(table)) continue;
    for (const column of ['payer_user_id', 'recipient_user_id']) {
      if (has(table, column)) {
        exists(`SELECT 1 FROM ${t(table)} f WHERE ${eq(`f.${quote(column)}`)}`);
      }
    }
  }

  if (optional('user_bucket_state', ['user_id', 'deposited_cents', 'spent_cents', 'remaining_cents'])) {
    exists(`SELECT 1 FROM ${t('user_bucket_state')} b
             WHERE ${eq('b.user_id')}
               AND (COALESCE(b.deposited_cents, 0) <> 0
                 OR COALESCE(b.spent_cents, 0) <> 0
                 OR COALESCE(b.remaining_cents, 0) <> 0)`);
  }

  // Referral relationships in both directions.
  const users = t('users');
  for (const column of ['referred_by_user_id', 'referrer_id', 'sponsor_user_id', 'sponsor_id']) {
    if (!has('users', column)) continue;
    const col = quote(column);
    exists(`SELECT 1 FROM ${users} u WHERE ${eq('u.id')} AND ${present(`u.${col}`)}`);
    exists(`SELECT 1 FROM ${users} u WHERE ${different('u.id')} AND ${eq(`u.${col}`)}`);
  }

  const aff = t('affiliates');
  const company = (expr) => has('affiliates', 'is_master_node')
    ? `EXISTS (SELECT 1 FROM ${aff} company
                WHERE company.id::text = (${expr})::text
                  AND company.is_master_node = TRUE)`
    : 'FALSE';

  if (has('users', 'referred_by_affiliate_id')) {
    exists(`SELECT 1 FROM ${users} u
             WHERE ${eq('u.id')} AND ${present('u.referred_by_affiliate_id')}
               AND NOT ${company('u.referred_by_affiliate_id')}`);
    exists(`SELECT 1 FROM ${users} u JOIN ${aff} a
              ON a.id::text = u.referred_by_affiliate_id::text
             WHERE ${eq('a.user_id')} AND ${different('u.id')}`);
  }

  if (has('users', 'referred_by_code')) {
    const companyCode = has('affiliates', 'referral_code') && has('affiliates', 'is_master_node')
      ? `EXISTS (SELECT 1 FROM ${aff} company
                   WHERE company.is_master_node = TRUE
                     AND UPPER(BTRIM(company.referral_code::text)) = UPPER(BTRIM(u.referred_by_code::text)))`
      : 'FALSE';
    exists(`SELECT 1 FROM ${users} u
             WHERE ${eq('u.id')} AND ${present('u.referred_by_code')}
               AND UPPER(BTRIM(u.referred_by_code::text)) NOT LIKE 'FIN-REV-%'
               AND NOT ${companyCode}`);
    const ownedCodes = [];
    for (const column of ['referral_code', 'affiliate_code']) {
      if (has('users', column)) {
        ownedCodes.push(`SELECT UPPER(BTRIM(owner.${quote(column)}::text)) AS code
                           FROM ${users} owner WHERE ${eq('owner.id')}`);
      }
    }
    if (has('affiliates', 'referral_code')) {
      ownedCodes.push(`SELECT UPPER(BTRIM(a.referral_code::text)) FROM ${aff} a WHERE ${eq('a.user_id')}`);
    }
    if (has('partners', 'partner_code')) {
      ownedCodes.push(`SELECT UPPER(BTRIM(p.partner_code::text)) FROM ${t('partners')} p WHERE ${eq('p.user_id')}`);
    }
    if (ownedCodes.length) {
      exists(`SELECT 1 FROM ${users} u
               WHERE ${different('u.id')} AND ${present('u.referred_by_code')}
                 AND UPPER(BTRIM(u.referred_by_code::text)) IN (${ownedCodes.join(' UNION ')})`);
    }
  }

  // Registration automatically places organic users under the company.
  // Every other affiliate profile, and any affiliate with a downline, is retained.
  const parent = c('affiliates', 'a', 'parent_affiliate_id');
  const method = c('affiliates', 'a', 'placement_method');
  const automatic = `(
    COALESCE((${method})::text, '') IN ('orphan_split', 'orphan')
    AND (${parent} IS NULL OR ${company(parent)})
    AND COALESCE((${c('affiliates', 'a', 'is_ghost_slot')})::text, 'false') NOT IN ('true', 't', '1')
    AND COALESCE((${c('affiliates', 'a', 'personal_recruit_count')})::numeric, 0) = 0
    AND COALESCE((${c('affiliates', 'a', 'pending_balance_cents')})::numeric, 0) = 0
    AND COALESCE((${c('affiliates', 'a', 'approved_balance_cents')})::numeric, 0) = 0
    AND ${c('affiliates', 'a', 'ghost_upgraded_at')} IS NULL
  )`;
  exists(`SELECT 1 FROM ${aff} a WHERE ${eq('a.user_id')} AND NOT ${automatic}`);
  for (const column of ['parent_affiliate_id', 'enroller_id']) {
    if (!has('affiliates', column)) continue;
    exists(`SELECT 1 FROM ${aff} child JOIN ${aff} a
              ON a.id::text = child.${quote(column)}::text
             WHERE ${eq('a.user_id')} AND child.id <> a.id`);
    if (column === 'enroller_id') {
      exists(`SELECT 1 FROM ${aff} a WHERE ${eq('a.user_id')}
                AND ${present('a.enroller_id')} AND NOT ${company('a.enroller_id')}`);
    }
  }

  const partners = t('partners');
  exists(`SELECT 1 FROM ${partners} p WHERE ${eq('p.user_id')}`);
  exists(`SELECT 1 FROM ${t('affiliate_referrals')} r WHERE ${eq('r.referred_user_id')}`);
  exists(`SELECT 1 FROM ${t('affiliate_referrals')} r JOIN ${partners} p ON p.id = r.partner_id
           WHERE ${eq('p.user_id')}`);
  if (optional('affiliate_milestones', ['partner_id', 'referred_user_id'])) {
    exists(`SELECT 1 FROM ${t('affiliate_milestones')} m
             WHERE ${eq('m.referred_user_id')}
                OR m.partner_id IN (SELECT p.id FROM ${partners} p WHERE ${eq('p.user_id')})`);
  }
  if (optional('affiliate_houses', ['user_id'])) {
    const filled = [];
    if (has('affiliate_houses', 'positions_filled')) filled.push('COALESCE(h.positions_filled, 0) > 0');
    if (has('affiliate_houses', 'is_completed')) filled.push('COALESCE(h.is_completed, FALSE) = TRUE');
    // Empty houses are created automatically during registration.
    if (filled.length) {
      exists(`SELECT 1 FROM ${t('affiliate_houses')} h
               WHERE ${eq('h.user_id')} AND (${filled.join(' OR ')})`);
    } else {
      exists(`SELECT 1 FROM ${t('affiliate_houses')} h WHERE ${eq('h.user_id')}`);
    }
  }
  if (optional('beta_referral_signups', ['referrer_user_id', 'user_id'])) {
    exists(`SELECT 1 FROM ${t('beta_referral_signups')} b
             WHERE ${eq('b.referrer_user_id')} OR ${eq('b.user_id')}`);
  }

  for (const table of ['affiliate_commissions', 'commissions', 'vesting_entries', 'referrals']) {
    if (!tables.has(table)) continue;
    const conditions = [];
    for (const column of ['user_id', 'source_user_id', 'referred_user_id', 'referrer_user_id']) {
      if (has(table, column)) conditions.push(eq(`r.${quote(column)}`));
    }
    if (has(table, 'affiliate_id')) {
      conditions.push(`r.affiliate_id::text IN (SELECT a.id::text FROM ${aff} a WHERE ${eq('a.user_id')})`);
    }
    if (has(table, 'referred_email')) {
      conditions.push(`LOWER(BTRIM(r.referred_email::text)) IN
        (SELECT LOWER(BTRIM(u.email::text)) FROM ${users} u WHERE ${eq('u.id')})`);
    }
    if (!conditions.length) need(table, ['user_id']);
    else exists(`SELECT 1 FROM ${t(table)} r WHERE ${conditions.join(' OR ')}`);
  }

  if (optional('orphan_assignment_events', ['new_user_id', 'affiliate_id', 'assigned_to_id', 'destination'])) {
    const events = t('orphan_assignment_events');
    exists(`SELECT 1 FROM ${events} e
             WHERE ${eq('e.new_user_id')}
               AND (
                 COALESCE(e.destination, '') NOT IN ('company', 'orphan_pool')
                 OR (e.destination = 'company' AND NOT ${company('e.assigned_to_id')})
                 OR (e.destination = 'orphan_pool'
                     AND NOT ${company('e.assigned_to_id')}
                     AND e.assigned_to_id::text IS DISTINCT FROM e.affiliate_id::text)
               )`);
    exists(`SELECT 1 FROM ${events} e JOIN ${aff} a
              ON a.id::text IN (e.affiliate_id::text, e.assigned_to_id::text)
             WHERE ${eq('a.user_id')} AND ${different('e.new_user_id')}`);
  }
  if (tables.has('orphan_pool') && has('orphan_pool', 'placement_affiliate_id')
      && has('orphan_pool', 'user_id')) {
    const pool = t('orphan_pool');
    exists(`SELECT 1 FROM ${pool} o WHERE ${eq('o.user_id')}
              AND ${present('o.placement_affiliate_id')}
              AND NOT ${company('o.placement_affiliate_id')}`);
    exists(`SELECT 1 FROM ${pool} o JOIN ${aff} a
              ON a.id::text = o.placement_affiliate_id::text
             WHERE ${eq('a.user_id')} AND ${different('o.user_id')}`);
  }

  // Households used by other members.
  const households = t('households');
  const householdOwners = ['owner_id', 'owner_user_id'].filter((col) => has('households', col));
  const ownedHousehold = `(${householdOwners.map((col) => eq(`h.${quote(col)}`)).join(' OR ')})`;
  const sharedHousehold = [];
  if (has('households', 'co_admin_id')) sharedHousehold.push(`(${different('h.co_admin_id')})`);
  sharedHousehold.push(`EXISTS (SELECT 1 FROM ${t('household_members')} m
      WHERE m.household_id = h.id AND ${different('m.user_id')})`);

  if (optional('household_permissions', ['household_id', 'grantee_user_id'])) {
    sharedHousehold.push(`EXISTS (SELECT 1 FROM ${t('household_permissions')} p
      WHERE p.household_id = h.id AND ${different('p.grantee_user_id')})`);
  }
  if (optional('household_sharing_settings', ['household_id', 'user_id'])) {
    sharedHousehold.push(`EXISTS (SELECT 1 FROM ${t('household_sharing_settings')} s
      WHERE s.household_id = h.id AND ${different('s.user_id')})`);
  }
  if (tables.has('household_links')) {
    const pairs = [
      ['household_1_id', 'household_2_id'],
      ['household_id', 'linked_household_id']
    ];
    let recognized = false;
    for (const [left, right] of pairs) {
      if (!has('household_links', left) || !has('household_links', right)) continue;
      recognized = true;
      const otherOwners = householdOwners.map((col) => `(${different(`other.${quote(col)}`)})`).join(' OR ');
      sharedHousehold.push(`EXISTS (
        SELECT 1 FROM ${t('household_links')} l
        JOIN ${households} other ON other.id <> h.id
         AND (
           (l.${quote(left)} = h.id AND l.${quote(right)} = other.id)
           OR (l.${quote(right)} = h.id AND l.${quote(left)} = other.id)
         )
        WHERE ${otherOwners}
           OR EXISTS (SELECT 1 FROM ${t('household_members')} m
                       WHERE m.household_id = other.id AND ${different('m.user_id')})
      )`);
    }
    if (!recognized) need('household_links', ['household_1_id', 'household_2_id']);
  }

  // Include other records attached to an owned household or workspace by another user.
  const sharedWorkspace = [];
  const workspaces = t('workspaces');
  sharedWorkspace.push(`EXISTS (SELECT 1 FROM ${workspaces} child
      WHERE ${has('workspaces', 'sponsored_by_workspace_id')
        ? `child.sponsored_by_workspace_id = w.id AND ${different('child.owner_user_id')}`
        : 'FALSE'})`);

  const holdingColumns = [
    'holding_tier', 'holding_status', 'parent_workspace_id',
    'max_child_workspaces', 'is_subsidiary'
  ].filter((column) => has('workspaces', column));
  if (holdingColumns.length) {
    const conditions = holdingColumns.map((column) => column === 'is_subsidiary'
      ? 'hws.is_subsidiary IS TRUE'
      : `hws.${quote(column)} IS NOT NULL`);
    exists(`SELECT 1 FROM ${workspaces} hws
              WHERE ${eq('hws.owner_user_id')} AND (${conditions.join(' OR ')})`);
  }

  for (const [name, info] of tables) {
    const memberColumns = ['user_id', 'owner_user_id', 'member_user_id', 'shared_with_user_id', 'grantee_user_id']
      .filter((col) => info.columns.has(col));
    if (!memberColumns.length) continue;
    if (info.columns.has('workspace_id')) {
      for (const col of memberColumns) {
        sharedWorkspace.push(`EXISTS (SELECT 1 FROM ${info.name} x
          WHERE x.workspace_id::text = w.id::text AND ${different(`x.${quote(col)}`)})`);
      }
    }
    if (info.columns.has('household_id')
        && !['household_members', 'household_permissions', 'household_sharing_settings',
          'household_offboarding_records', 'household_notifications', 'household_owner_elections'].includes(name)) {
      for (const col of memberColumns) {
        sharedHousehold.push(`EXISTS (SELECT 1 FROM ${info.name} x
          WHERE x.household_id::text = h.id::text AND ${different(`x.${quote(col)}`)})`);
      }
    }
  }

  exists(`SELECT 1 FROM ${households} h WHERE ${ownedHousehold} AND (${sharedHousehold.join(' OR ')})`);
  exists(`SELECT 1 FROM ${workspaces} w WHERE ${eq('w.owner_user_id')} AND (${sharedWorkspace.join(' OR ')})`);
  if (optional('junior_profiles', ['parent_user_id'])) {
    exists(`SELECT 1 FROM ${t('junior_profiles')} j WHERE ${eq('j.parent_user_id')}`);
  }

  // Financial records attached to a workspace are removed if its owner is deleted.
  for (const table of financial) {
    if (tables.has(table) && has(table, 'workspace_id')) {
      exists(`SELECT 1 FROM ${t(table)} f JOIN ${workspaces} w
                ON f.workspace_id::text = w.id::text
               WHERE ${eq('w.owner_user_id')}`);
    }
  }

  if (missing.length) throw schemaError([...new Set(missing)]);
  return `/* retention-cleanup-records */ SELECT (${checks.join('\n OR ')}) AS retained`;
}

async function waivedBetaProtected(db, user, catalog) {
  const { t, tables, has } = catalog;
  const governance = (await db.query(
    `/* retention-cleanup-beta */ SELECT to_jsonb(g) AS data
       FROM ${t('user_governance_profiles')} g WHERE g.user_id::text = $1::text`,
    [user.id]
  )).rows.map((row) => row.data);

  const agreements = (await db.query(
    `/* retention-cleanup-beta */ SELECT cohort_type
       FROM ${t('cohort_agreements_signed')} WHERE user_id::text = $1::text`,
    [user.id]
  )).rows;

  let signedBeta = agreements.some((row) => beta(row.cohort_type));
  if (tables.has('cohort_benefit_signatures')) {
    if (!has('cohort_benefit_signatures', 'user_id') || !has('cohort_benefit_signatures', 'cohort')) {
      throw schemaError(['cohort_benefit_signatures.user_id', 'cohort_benefit_signatures.cohort']
        .filter((name) => !has('cohort_benefit_signatures', name.split('.')[1])));
    }
    const signatures = await db.query(
      `/* retention-cleanup-beta */ SELECT cohort FROM ${t('cohort_benefit_signatures')}
        WHERE user_id::text = $1::text`,
      [user.id]
    );
    signedBeta = signedBeta || signatures.rows.some((row) => beta(row.cohort));
  }

  const isBeta = beta(user.cohort) || signedBeta
    || governance.some((g) => beta(g.cohort) || beta(g.cohort_code))
    || hasInvitedBetaMetadata(user.invite_metadata);
  if (!isBeta) return false;

  const waived = truthy(user.subscription_waived)
    || governance.some((g) => truthy(g.has_subscription_waiver));
  const revoked = governance.some((g) => truthy(g.waiver_revoked_permanently));
  // Older signed members may have signed before the user and governance flags were synchronized.
  if (!waived && !(signedBeta && !revoked)) return false;

  const logs = await db.query(
    `/* retention-cleanup-beta */
     SELECT COUNT(DISTINCT collection_month)::int AS count,
            COUNT(*) FILTER (WHERE collection_month IS NULL)::int AS unknown
       FROM ${t('user_strike_logs')} WHERE user_id::text = $1::text`,
    [user.id]
  );
  let strikes = logs.rows[0].count;
  for (const g of governance) {
    const value = g.strike_count;
    if (value == null || !Number.isFinite(Number(value)) || Number(value) < 0) return true;
    strikes = Math.max(strikes, Number(value));
  }
  if (logs.rows[0].unknown > 0) return true;
  return strikes < 3;
}

async function lockRetentionTables(db) {
  const catalog = await loadCatalog(db);
  buildChecks(catalog);
  // Lock users as well so another account cannot add a referral to this one
  // between the final check and deletion.
  const names = [...new Set([...catalog.tables.values()].map((table) => table.name))].sort();
  await db.query(`LOCK TABLE ${names.join(', ')} IN SHARE MODE NOWAIT`);
  await lockSavedDataTables(db);
}

async function additionalRetention(db, user, now = new Date()) {
  const catalog = await loadCatalog(db);
  const sql = buildChecks(catalog);
  if (await waivedBetaProtected(db, user, catalog)) return 'waived_beta';
  const result = await db.query(sql, [String(user.id)]);
  if (result.rows[0].retained) return 'linked_records';
  return (await savedDataRetention(db, user, now)) ? 'saved_user_data' : null;
}

async function checkRetentionSchema(db) {
  const catalog = await loadCatalog(db);
  buildChecks(catalog);
}

module.exports = {
  additionalRetention,
  checkRetentionSchema,
  lockRetentionTables
};
