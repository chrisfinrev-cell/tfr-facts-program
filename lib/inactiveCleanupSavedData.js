'use strict';

// Default-deny check: only basic profile data and known automatic records may
// be removed with an inactive account. Every other related record retains it.

const quote = (name) => '"' + String(name).replace(/"/g, '""') + '"';
const words = (text) => new Set(text.trim().split(/\s+/).filter(Boolean));

const DEFAULTS = {
  necessities: 50, nec: 50,
  reserve: 10, save: 10,
  velocity: 10,
  growth: 10, ff: 10, 'financial-freedom': 10,
  lifestyle: 10,
  legacy: 10
};

function empty(value) {
  if (value == null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}
const zero = (value) => value == null || Number(value) === 0;
const off = (value) => value == null || value === false || value === 0 || value === 'false';
const same = (a, b) => a != null && b != null && String(a) === String(b);

function cutoffFor(now) {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 6);
  return cutoff;
}

function old(value, ctx) {
  if (value == null) return false;
  let text = String(value);
  // PostgreSQL timestamps without a time zone are stored by this application in UTC.
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(text) && !/(Z|[+-]\d{2}(:?\d{2})?)$/i.test(text)) {
    text = text.replace(' ', 'T') + 'Z';
  }
  const date = new Date(text);
  return !Number.isNaN(date.getTime()) && date < ctx.cutoff;
}

async function defaultAllocation(row, ctx) {
  if (!same(row.user_id, ctx.user.id) || !off(row.is_temporary)) return false;
  const categories = ctx.catalog.byName.get('public.categories');
  if (!categories || row.category_id == null || !categories.columns.has('id')) return false;
  if (!ctx.categories) {
    const result = await ctx.db.query(
      `/* saved-data-cleanup */ SELECT id::text AS id, to_jsonb(c) AS data FROM ${categories.sql} c`
    );
    ctx.categories = new Map(result.rows.map((r) => [r.id, r.data]));
  }
  const category = ctx.categories.get(String(row.category_id));
  if (!category) return false;
  const slug = String(category.slug || category.name || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(DEFAULTS, slug)
    && row.percentage != null && Number(row.percentage) === DEFAULTS[slug];
}

const own = (row, ctx, column = 'user_id') => same(row[column], ctx.user.id);

// Rows in these tables may be deleted with the account when the predicate holds.
const DELETABLE = {
  'public.users': null,
  'public.user_profiles': {
    columns: words('user_id display_name timezone household_role phone avatar_url day_zero_snapshot preferences created_at updated_at'),
    async check(r, ctx) {
      if (!own(r, ctx) || !empty(r.day_zero_snapshot) || !empty(r.household_role)) return false;
      if (empty(r.preferences)) return true;
      return typeof r.preferences === 'object' && !Array.isArray(r.preferences)
        && Object.keys(r.preferences).every((key) => ['invite', 'affiliate_tier'].includes(key));
    }
  },
  'public.nda_acceptances': {
    columns: words('id user_id nda_version accepted_at ip_address'),
    check: (r, ctx) => own(r, ctx)
  },
  'public.disclaimer_acceptances': {
    columns: words('id user_id acceptance_type page ip_address user_agent accepted_at created_at'),
    check: (r, ctx) => own(r, ctx) && r.acceptance_type === 'signup'
  },
  'public.affiliate_houses': {
    columns: words('id user_id house_number status positions_filled is_completed opened_at completed_at created_at updated_at'),
    check: (r, ctx) => own(r, ctx) && [1, 2].includes(Number(r.house_number))
      && (r.status == null || r.status === 'active')
      && zero(r.positions_filled) && off(r.is_completed) && empty(r.completed_at)
  },
  'public.workspaces': {
    columns: words('id owner_user_id name kind sponsored_by_workspace_id tier_code stripe_subscription_id auto_mode_unlocked plaid_unlocked elite_unlocked status created_at updated_at industry_preset_code preset_config holding_tier holding_status parent_workspace_id max_child_workspaces is_subsidiary'),
    check: (r, ctx) => own(r, ctx, 'owner_user_id')
      && r.name === 'Personal Household' && r.kind === 'PERSONAL' && r.tier_code === 'FREE'
      && r.status === 'ACTIVE' && empty(r.sponsored_by_workspace_id)
      && empty(r.stripe_subscription_id) && off(r.auto_mode_unlocked)
      && off(r.plaid_unlocked) && off(r.elite_unlocked)
      && (r.industry_preset_code == null || r.industry_preset_code === 'standard_business')
      && empty(r.preset_config)
      && empty(r.holding_tier) && empty(r.holding_status)
      && empty(r.parent_workspace_id) && r.max_child_workspaces == null
      && off(r.is_subsidiary)
  },
  'public.workspace_bucket_configs': {
    columns: words('workspace_id nec_pct vel_pct res_pct gro_pct lif_pct leg_pct'),
    check: (r, ctx) => ctx.workspaces.has(String(r.workspace_id))
      && Number(r.nec_pct) === 50
      && ['vel_pct', 'res_pct', 'gro_pct', 'lif_pct', 'leg_pct'].every((key) => Number(r[key]) === 10)
  },
  'public.user_allocations': {
    columns: words('id user_id category_id percentage is_temporary created_at updated_at'),
    check: defaultAllocation
  },
  'public.permanent_allocations': {
    columns: words('id user_id category_id percentage created_at updated_at'),
    check: defaultAllocation
  },
  'public.user_bucket_state': {
    columns: words('user_id bucket_slug target_pct deposited_cents spent_cents remaining_cents created_at updated_at'),
    check(r, ctx) {
      const slug = String(r.bucket_slug || '').toLowerCase();
      return own(r, ctx) && Object.prototype.hasOwnProperty.call(DEFAULTS, slug)
        && (r.target_pct == null || Number(r.target_pct) === DEFAULTS[slug])
        && zero(r.deposited_cents) && zero(r.spent_cents) && zero(r.remaining_cents);
    }
  },
  'public.orphan_pool': {
    columns: words('id user_id status upgraded_at placement_affiliate_id placement_slot placed_at created_at updated_at'),
    check: (r, ctx) => own(r, ctx)
      && ['corp_placed', 'waiting_upgrade'].includes(r.status)
      && empty(r.upgraded_at)
  },
  'public.orphan_assignment_events': {
    columns: words('id affiliate_id new_user_id assigned_to_id tier_level destination split_label next_index created_at'),
    check: (r, ctx) => own(r, ctx, 'new_user_id') && ['company', 'orphan_pool'].includes(r.destination)
  },
  'public.user_events': {
    columns: words('id user_id event_type metadata created_at session_id page path ip_address user_agent'),
    activity: true,
    check: (r, ctx) => own(r, ctx) && old(r.created_at, ctx)
  },
  'public.user_activity_events': {
    columns: words('id user_id event_type event_date metadata created_at'),
    activity: true,
    check: (r, ctx) => own(r, ctx) && old(r.created_at, ctx)
      && (r.event_date == null || old(r.event_date, ctx))
  },
  'public.password_reset_tokens': {
    columns: words('id user_id token token_hash expires_at used created_at'),
    check: (r, ctx) => own(r, ctx) && old(r.created_at, ctx) && old(r.expires_at, ctx)
  }
};

// These records survive deletion. Only the listed relationships are permitted.
const PRESERVED = {
  'public.affiliates': {
    columns: words('user_id email'),
    check(r, ctx) {
      return own(r, ctx) && off(r.is_master_node)
        && off(r.is_facts_certified) && off(r.is_minor)
        && ['orphan_split', 'orphan'].includes(r.placement_method)
        && (r.status == null || r.status === 'active')
        && zero(r.orphans_assigned_count) && zero(r.pending_balance_cents)
        && zero(r.approved_balance_cents) && zero(r.personal_recruit_count)
        && empty(r.first_release_sent_at) && zero(r.first_release_amount_cents)
        && off(r.commissions_on_compliance_hold) && off(r.is_ghost_slot)
        && empty(r.ghost_upgraded_at)
        && (r.audit_cadence == null || r.audit_cadence === 'INITIAL')
        && (r.last_audit_status == null || r.last_audit_status === 'PENDING')
        && (r.current_phase == null || Number(r.current_phase) === 1);
    },
    known: words('id user_id is_master_node orphans_assigned_count created_at status good_standing_started_at good_standing_achieved_at pending_balance_cents approved_balance_cents first_release_sent_at first_release_amount_cents commissions_on_compliance_hold updated_at email referral_code parent_affiliate_id affiliate_level placement_method is_ghost_slot ghost_upgraded_at leg_position current_phase personal_recruit_count beta_invites_remaining name account_created_at audit_cadence last_audit_status is_facts_certified is_minor'),
    traverse: true
  },
  'public.beta_invites': { columns: words('claimed_by_user_id sent_to_email') },
  'public.invite_codes': { columns: words('used_by assigned_email') },
  'public.cohort_invites': { columns: words('invited_email') }
};

const USER_REFERENCE = new Set([
  'user_id', 'userid', 'uid', 'user_ids', 'owner_id', 'owner', 'owner_ids',
  'member_id', 'member_ids', 'account_id', 'customer_id',
  'created_by', 'updated_by', 'deleted_by', 'invited_by', 'claimed_by', 'used_by',
  'approved_by', 'assigned_by', 'assigned_to', 'uploaded_by', 'removed_by',
  'author_id', 'actor_id', 'creator_id', 'referrer_id', 'referred_by',
  'sponsor_id', 'sender_id', 'recipient_id', 'inviter_id', 'invitee_id',
  'admin_id', 'reviewer_id', 'initiator_id', 'payer_id', 'recipient',
  'target_user', 'shared_with', 'grantee_id', 'granter_id'
]);

function isUserReference(column) {
  return USER_REFERENCE.has(column)
    || /_user_ids?$/.test(column)
    || /^(user|owner|member|referrer|sponsor)_/.test(column) && /_(id|ids|uid)$/.test(column)
    || /_(owner|referrer|sponsor|member|sender|recipient)_id$/.test(column);
}

function isEmail(column) {
  return column === 'email' || column.endsWith('_email') || column === 'email_address';
}

function singular(name) {
  if (name.endsWith('ies')) return name.slice(0, -3) + 'y';
  if (name.endsWith('s')) return name.slice(0, -1);
  return name;
}

async function loadSavedDataCatalog(db) {
  const tableResult = await db.query(`
    /* saved-data-cleanup-catalog */
    SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name, c.relkind,
           c.oid = to_regclass('users') AS is_users,
           row_security_active(c.oid) AS rls,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
               'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
               'category', ty.typcategory
             ) ORDER BY a.attnum)
             FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
           ), '[]'::jsonb) AS columns,
           EXISTS (
             SELECT 1 FROM pg_trigger tg
              WHERE tg.tgrelid = c.oid AND NOT tg.tgisinternal AND tg.tgenabled <> 'D'
                AND (tg.tgtype::int & (8 | 16)) <> 0
           ) OR EXISTS (
             SELECT 1 FROM pg_rewrite rw WHERE rw.ev_class = c.oid AND rw.rulename <> '_RETURN'
           ) AS side_effects
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'f')
       AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND n.nspname NOT LIKE 'pg_%'
  `);
  const tables = new Map();
  const byName = new Map();
  let users = null;
  for (const row of tableResult.rows) {
    const table = {
      oid: row.oid,
      key: row.is_users ? 'public.users' : `${row.schema}.${row.name}`,
      name: row.name,
      sql: `${quote(row.schema)}.${quote(row.name)}`,
      kind: row.relkind,
      rls: row.rls,
      sideEffects: row.side_effects,
      columns: new Map(row.columns.map((column) => [column.name, column]))
    };
    tables.set(table.oid, table);
    byName.set(table.key, table);
    if (row.is_users) users = table;
  }
  if (!users) {
    const err = new Error('cleanup_protection_schema_missing');
    err.code = 'cleanup_protection_schema_missing';
    err.missing = ['users.id'];
    throw err;
  }

  const fkResult = await db.query(`
    /* saved-data-cleanup-catalog */
    SELECT con.conrelid::text AS child, con.confrelid::text AS parent,
           con.confdeltype AS action,
           ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(num, ord)
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num
                 ORDER BY k.ord) AS child_columns,
           ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(num, ord)
                 JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.num
                 ORDER BY k.ord) AS parent_columns
      FROM pg_constraint con
     WHERE con.contype = 'f'
  `);

  const edges = new Map();
  const seen = new Set();
  function add(parent, child, parentColumns, childColumns, action, mode = 'exact') {
    if (!parent || !child) return;
    const id = JSON.stringify([parent.oid, child.oid, parentColumns, childColumns, action, mode]);
    if (seen.has(id)) return;
    seen.add(id);
    if (!edges.has(parent.oid)) edges.set(parent.oid, []);
    edges.get(parent.oid).push({ parent, child, parentColumns, childColumns, action, mode });
  }

  const constrained = new Map();
  for (const fk of fkResult.rows) {
    const parent = tables.get(fk.parent);
    const child = tables.get(fk.child);
    if (!parent || !child) continue;
    add(parent, child, fk.parent_columns, fk.child_columns, fk.action);
    for (const column of fk.child_columns) {
      const key = `${child.oid}:${column}`;
      if (!constrained.has(key)) constrained.set(key, new Set());
      constrained.get(key).add(parent.oid);
    }
  }

  function implicit(parent, child, parentColumn, childColumn, mode = 'exact') {
    if (!parent || !parent.columns.has(parentColumn)) return;
    const info = child.columns.get(childColumn);
    if (!info) return;
    if (constrained.has(`${child.oid}:${childColumn}`)) return;
    let actualMode = mode;
    if (info.category === 'A') actualMode = 'array';
    else if (['json', 'jsonb'].includes(info.type)) actualMode = 'json';
    add(parent, child, [parentColumn], [childColumn], 'implicit', actualMode);
  }

  for (const child of tables.values()) {
    for (const column of child.columns.keys()) {
      if (child === users) {
        // The account's own identity fields do not refer to another account.
        if (['id', 'user_id', 'email', 'referral_code', 'affiliate_code'].includes(column)) continue;
        if (isUserReference(column)) implicit(users, child, 'id', column);
      } else {
        // account_id is ambiguous outside tables whose name identifies user accounts.
        if (column === 'account_id') {
          if (/user/.test(child.name)) implicit(users, child, 'id', column);
        } else if (isUserReference(column)) {
          implicit(users, child, 'id', column);
        }
        if (isEmail(column) || ['used_by', 'created_by', 'invited_by'].includes(column)) {
          implicit(users, child, 'email', column, 'lower');
        }
      }

      if (['referred_by_code', 'referrer_code', 'referral_code_used', 'sponsor_code'].includes(column)) {
        implicit(users, child, 'referral_code', column, 'lower');
        implicit(users, child, 'affiliate_code', column, 'lower');
      }

      for (const parent of tables.values()) {
        if (parent === users) continue;
        const traversable = Object.prototype.hasOwnProperty.call(DELETABLE, parent.key)
          || parent.key === 'public.affiliates';
        if (!traversable) continue;

        if (parent.key === 'public.workspaces') {
          if (column === 'workspace_id' || /_workspace_id$/.test(column)) {
            implicit(parent, child, 'id', column);
          }
          continue;
        }
        if (parent.key === 'public.affiliates') {
          if (column === 'affiliate_id' || /_affiliate_id$/.test(column)) {
            implicit(parent, child, 'id', column);
          }
          if (child !== users && ['referred_by_code', 'referrer_code', 'referral_code_used'].includes(column)) {
            implicit(parent, child, 'referral_code', column, 'lower');
          }
          if (child === users && ['referred_by_code', 'referrer_code'].includes(column)) {
            implicit(parent, child, 'referral_code', column, 'lower');
          }
          continue;
        }
        const reference = `${singular(parent.name)}_id`;
        if (column === reference || column.endsWith(`_${reference}`)) {
          implicit(parent, child, 'id', column);
        }
      }
    }
  }

  // Orphan placement stores affiliate identifiers under legacy column names.
  const affiliates = byName.get('public.affiliates');
  const events = byName.get('public.orphan_assignment_events');
  if (affiliates && events) implicit(affiliates, events, 'id', 'assigned_to_id');

  return { tables, byName, users, edges };
}

function reachableTables(catalog) {
  const result = new Map();
  const queue = [catalog.users];
  while (queue.length) {
    const table = queue.shift();
    if (result.has(table.oid)) continue;
    result.set(table.oid, table);
    const traverse = table === catalog.users
      || Object.prototype.hasOwnProperty.call(DELETABLE, table.key)
      || (PRESERVED[table.key] && PRESERVED[table.key].traverse);
    if (!traverse) continue;
    for (const edge of catalog.edges.get(table.oid) || []) {
      if (!result.has(edge.child.oid)) queue.push(edge.child);
    }
  }
  return result;
}

async function lockSavedDataTables(db) {
  const catalog = await loadSavedDataCatalog(db);
  const reachable = [...reachableTables(catalog).values()];
  const names = reachable.filter((table) => table.kind !== 'f').map((table) => table.sql);
  const categories = catalog.byName.get('public.categories');
  if (categories && categories.kind !== 'f') names.push(categories.sql);
  const unique = [...new Set(names)].sort();
  if (unique.length) {
    await db.query(`LOCK TABLE ${unique.join(', ')} IN SHARE MODE NOWAIT`);
  }
  const after = await loadSavedDataCatalog(db);
  for (const table of reachableTables(after).values()) {
    if (table.kind !== 'f' && !unique.includes(table.sql)) {
      const err = new Error('cleanup_protection_schema_missing');
      err.code = 'cleanup_protection_schema_missing';
      err.missing = [table.key];
      throw err;
    }
  }
}

function keyExpression(catalog, table) {
  const keys = new Set(['id']);
  for (const edge of catalog.edges.get(table.oid) || []) {
    for (const column of edge.parentColumns) keys.add(column);
  }
  const pairs = [];
  for (const key of keys) {
    if (table.columns.has(key)) {
      pairs.push(`'${key.replace(/'/g, "''")}', r.${quote(key)}::text`);
    }
  }
  // jsonb_build_object accepts at most 100 arguments.
  const chunks = [];
  for (let i = 0; i < pairs.length; i += 80) {
    chunks.push(`jsonb_build_object(${pairs.slice(i, i + 80).join(', ')})`);
  }
  return chunks.length ? `(${chunks.join(' || ')})` : `'{}'::jsonb`;
}

function condition(edge) {
  return edge.childColumns.map((childColumn, index) => {
    const child = `r.${quote(childColumn)}`;
    const parentColumn = edge.parentColumns[index].replace(/'/g, "''");
    const parent = `($1::jsonb ->> '${parentColumn}')`;
    if (edge.mode === 'lower') {
      return `(${parent} IS NOT NULL AND BTRIM(${parent}) <> '' AND LOWER(BTRIM(${child}::text)) = LOWER(BTRIM(${parent})))`;
    }
    if (edge.mode === 'array') {
      return `EXISTS (SELECT 1 FROM unnest(${child}) AS item WHERE item::text = ${parent})`;
    }
    if (edge.mode === 'json') {
      return `(${child}::jsonb = to_jsonb(${parent}) OR ${child}::jsonb @> jsonb_build_array(${parent}))`;
    }
    return `${child}::text = ${parent}`;
  }).join(' AND ');
}

function unknownColumns(row, known) {
  return Object.keys(row).some((column) => !known.has(column) && !empty(row[column]));
}

function userHasSavedData(user) {
  const saved = [
    'ai_setup_answers', 'survival_burn_cents', 'business_path_type',
    'phase_zero_completed_at', 'audit_start_date', 'audit_last_activity_date',
    'audit_completed_at', 'auto_mode_statement_id', 'auto_mode_payment_choice',
    'stripe_subscription_id'
  ];
  if (saved.some((column) => !empty(user[column]))) return true;
  for (const column of ['bucket_cert_completed', 'is_facts_certified', 'auto_mode_enabled', 'auto_mode_active', 'credit_report_uploaded']) {
    if (!off(user[column])) return true;
  }
  for (const column of [
    'sovereign_oath_signed_at', 'sovereign_oath_legal_name', 'sovereign_oath_version',
    'retail_choice_logged_at', 'graduation_modal_shown_at', 'certification_date',
    'flagged_institutions', 'date_of_birth', 'affiliate_unlock_notified_at'
  ]) {
    if (!empty(user[column])) return true;
  }
  for (const column of [
    'sovereign_oath_signed', 'retail_choice_logged', 'graduation_modal_shown',
    'discovery_scan_completed', 'bank_linked', 'affiliate_curriculum_completed',
    'affiliate_usage_milestones_completed'
  ]) {
    if (!off(user[column])) return true;
  }
  if (!empty(user.certification_status) && user.certification_status !== 'incomplete') return true;
  for (const column of ['audit_day_count', 'audit_attempts', 'ledger_strikes']) {
    if (!zero(user[column])) return true;
  }
  for (const slug of ['necessities', 'reserve', 'velocity', 'lifestyle', 'growth', 'legacy']) {
    const value = user[`alloc_${slug}`];
    if (value != null && Number(value) !== DEFAULTS[slug]) return true;
  }
  return false;
}

async function savedDataRetention(db, user, now = new Date()) {
  const catalog = await loadSavedDataCatalog(db);
  const root = catalog.users;
  const initial = await db.query(
    `/* saved-data-cleanup */ SELECT to_jsonb(r) AS data, ${keyExpression(catalog, root)} AS keys
       FROM ${root.sql} r WHERE r.id::text = $1`,
    [String(user.id)]
  );
  if (!initial.rows.length) return 'public.users';
  const account = initial.rows[0].data;
  if (userHasSavedData(account)) return 'public.users';

  const ctx = {
    db, catalog, user: account, cutoff: cutoffFor(now),
    workspaces: new Set(), categories: null
  };
  const queue = [{ table: root, data: account, keys: initial.rows[0].keys, deleted: true }];
  const visited = new Set([`${root.oid}:${JSON.stringify(account)}:true`]);
  let processed = 0;

  while (queue.length) {
    const current = queue.shift();
    if (++processed > 2000) return current.table.key;
    if (current.table.rls || current.table.kind === 'f') return current.table.key;
    if (current.deleted && current.table.sideEffects) return current.table.key;
    if (current.table.key === 'public.workspaces') ctx.workspaces.add(String(current.keys.id));

    const edges = catalog.edges.get(current.table.oid) || [];
    const active = edges.filter((edge) => edge.parentColumns.every((column) => current.keys[column] != null));
    if (!active.length) continue;

    const selects = active.map((edge, index) => {
      const child = edge.child;
      const allowed = Object.prototype.hasOwnProperty.call(DELETABLE, child.key)
        || Object.prototype.hasOwnProperty.call(PRESERVED, child.key);
      let where = `(${condition(edge)})`;
      if (child === root) where += ` AND r.id::text <> ($2::text)`;

      // Old activity logs may be numerous. Return only logs that retain the account
      // when nothing else refers to those logs.
      const rule = DELETABLE[child.key];
      if (rule && rule.activity && !(catalog.edges.get(child.oid) || []).length
          && child.columns.has('created_at') && child.columns.has('user_id')) {
        const unknown = [...child.columns.keys()].filter((column) => !rule.columns.has(column));
        const bad = [
          `r.created_at IS NULL`,
          `r.created_at >= $3::timestamptz`,
          `r.user_id::text IS DISTINCT FROM $2::text`,
          ...unknown.map((column) => `(r.${quote(column)} IS NOT NULL AND to_jsonb(r.${quote(column)}) NOT IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb))`)
        ];
        if (child.columns.has('event_date')) {
          bad.push(`r.event_date::timestamp >= ($3::timestamptz AT TIME ZONE 'UTC')`);
        }
        where += ` AND (${bad.join(' OR ')})`;
        return `(SELECT ${index}::int AS edge, to_jsonb(r) AS data, '{}'::jsonb AS keys, TRUE AS blocked
                   FROM ${child.sql} r WHERE ${where} LIMIT 1)`;
      }
      const limit = allowed ? 2001 : 1;
      return `(SELECT ${index}::int AS edge, to_jsonb(r) AS data,
                      ${allowed ? keyExpression(catalog, child) : `'{}'::jsonb`} AS keys,
                      FALSE AS blocked
                 FROM ${child.sql} r WHERE ${where} LIMIT ${limit})`;
    });

    const result = await db.query(
      `/* saved-data-cleanup */
       SELECT * FROM (${selects.join('\nUNION ALL\n')}) related
        WHERE $2::text IS NOT NULL AND $3::timestamptz IS NOT NULL`,
      [JSON.stringify(current.keys), String(account.id), ctx.cutoff.toISOString()]
    );

    for (const found of result.rows) {
      const edge = active[found.edge];
      const child = edge.child;
      const row = found.data;
      if (found.blocked) return child.key;
      if (child === root) return child.key;
      if (child.rls || child.kind === 'f') return child.key;

      let deleted = false;
      let traverse = false;
      if (Object.prototype.hasOwnProperty.call(DELETABLE, child.key) && DELETABLE[child.key]) {
        const rule = DELETABLE[child.key];
        if (unknownColumns(row, rule.columns) || !(await rule.check(row, ctx))) return child.key;
        deleted = edge.action === 'c' && current.deleted;
        if (child.key === 'public.orphan_pool' && current.table === root) deleted = true;
        // Inspect descendants even when this record itself remains, because they
        // may contain saved data belonging to the account.
        traverse = true;
      } else if (Object.prototype.hasOwnProperty.call(PRESERVED, child.key)) {
        const rule = PRESERVED[child.key];
        if (edge.action === 'c' || !edge.childColumns.every((column) => rule.columns.has(column))) {
          return child.key;
        }
        if (rule.known && unknownColumns(row, rule.known)) return child.key;
        if (rule.check && !(await rule.check(row, ctx))) return child.key;
        if (['n', 'd'].includes(edge.action) && child.sideEffects) return child.key;
        traverse = Boolean(rule.traverse);
      } else {
        return child.key;
      }

      if (deleted && child.sideEffects) return child.key;
      if (traverse) {
        const id = `${child.oid}:${JSON.stringify(row)}:${deleted}`;
        if (!visited.has(id)) {
          visited.add(id);
          queue.push({ table: child, data: row, keys: found.keys, deleted });
        }
      }
    }
  }
  return null;
}

module.exports = {
  savedDataRetention,
  lockSavedDataTables,
  loadSavedDataCatalog,
  DELETABLE_TABLES: Object.keys(DELETABLE)
};
