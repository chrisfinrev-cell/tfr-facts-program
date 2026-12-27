'use strict';

/**
 * Lean-schema helpers for Freedom Engine affiliate dashboard.
 * Live Neon may lack affiliates.email / commissions / referrals / payouts —
 * email + referral codes live on users; affiliate_commissions / affiliate_referrals
 * are the current commission tables when present.
 */

const { tableExists } = require('./transaction-columns');

const columnCache = new Map();

async function getTableColumns(pool, tableName) {
  const key = String(tableName);
  if (columnCache.has(key)) return columnCache.get(key);
  const result = await pool.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [key]
  );
  const cols = new Set(result.rows.map((r) => r.column_name));
  columnCache.set(key, cols);
  return cols;
}

function clearAffiliateWorkspaceCache() {
  columnCache.clear();
}

async function resolveUserByEmail(pool, email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized.includes('@')) return null;
  const userCols = await getTableColumns(pool, 'users');
  const select = ['id', 'email']
    .concat(
      [
        'name',
        'display_name',
        'referral_code',
        'affiliate_code',
        'affiliate_tier',
        'is_affiliate_disabled',
        'referred_by_affiliate_id',
        'referrer_id'
      ].filter((c) => userCols.has(c))
    )
    .join(', ');
  const result = await pool.query(
    `SELECT ${select} FROM users WHERE LOWER(email) = $1 LIMIT 1`,
    [normalized]
  );
  return result.rows[0] || null;
}

function isAffiliateExcluded(user) {
  if (!user) return true;
  if (user.is_affiliate_disabled === true) return true;
  if (String(user.affiliate_tier || '').toUpperCase() === 'EXCLUDED') return true;
  return false;
}

/** Personal-testing / EXCLUDED accounts may still open workspace UI when they have a code. */
function canOpenAffiliateWorkspace(user) {
  if (!user || !user.id) return false;
  if (user.referral_code || user.affiliate_code) return true;
  return !isAffiliateExcluded(user);
}

async function findAffiliateByUserId(pool, userId) {
  const result = await pool.query(
    `SELECT * FROM affiliates WHERE user_id = $1 ORDER BY id ASC LIMIT 1`,
    [userId]
  );
  return result.rows[0] || null;
}

/**
 * Create a lean affiliates row when the user is eligible but has no row yet.
 * Only writes columns that exist on the live table.
 */
async function ensureLeanAffiliate(pool, user) {
  if (!user || !user.id) return null;
  if (!canOpenAffiliateWorkspace(user) && user._forceEnsure !== true) return null;

  const existing = await findAffiliateByUserId(pool, user.id);
  if (existing) return existing;

  // Load the saved account flags; callers may pass only a partial user object.
  const account = (await pool.query(
    'SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1',
    [user.id]
  )).rows[0];
  if (!account || require('../modules/mod_affiliate/legacy-placement').isExcludedAccount(account.data)) {
    return null;
  }

  // Only auto-link users who already have a referral/affiliate code (or explicit join).
  const code = user.referral_code || user.affiliate_code || null;
  if (!code && user._forceEnsure !== true) return null;

  const affCols = await getTableColumns(pool, 'affiliates');
  const fields = [];
  const values = [];
  const push = (col, val) => {
    if (!affCols.has(col)) return;
    fields.push(col);
    values.push(val);
  };

  push('user_id', user.id);
  push('name', user.display_name || user.name || user.email || 'Affiliate');
  push('status', 'active');
  push('orphan_placement_eligible', true);
  push('heartbeat_status', 'active');
  push('commissions_on_compliance_hold', false);
  push('consecutive_missed_heartbeats', 0);
  push('orphans_assigned_count', 0);
  push('is_master_node', false);
  push('audit_cadence', 'MONTHLY');
  push('last_audit_status', 'PENDING');
  if (affCols.has('email')) push('email', user.email);
  if (affCols.has('referral_code') && code) push('referral_code', code);

  if (!fields.includes('user_id')) return null;

  const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
  const inserted = await pool.query(
    `INSERT INTO affiliates (${fields.join(', ')})
     VALUES (${placeholders})
     RETURNING *`,
    values
  );
  return inserted.rows[0] || null;
}

async function ensureDashboardAffiliate(pool, user) {
  if (!user || !user.id) return null;
  const existing = await findAffiliateByUserId(pool, user.id);
  if (existing) return existing;
  if (!(user.referral_code || user.affiliate_code)) return null;

  const legacy = require('../modules/mod_affiliate/legacy-placement');
  const result = await legacy.place(pool, user.id);
  return result.skipped ? null : result.affiliate;
}

async function resolveAffiliateWorkspace(pool, email, { ensure = true } = {}) {
  const user = await resolveUserByEmail(pool, email);
  if (!user) return { ok: false, status: 404, error: 'User not found' };
  if (!canOpenAffiliateWorkspace(user)) {
    return { ok: false, status: 404, error: 'Not an affiliate' };
  }

  let affiliate = await findAffiliateByUserId(pool, user.id);
  if (!affiliate && ensure) {
    affiliate = await ensureDashboardAffiliate(pool, user);
  }
  if (!affiliate) {
    return { ok: false, status: 404, error: 'Not an affiliate', user };
  }

  const referralCode =
    (affiliate.referral_code && String(affiliate.referral_code)) ||
    user.referral_code ||
    user.affiliate_code ||
    null;

  return { ok: true, user, affiliate, referralCode };
}

function moneyToCents(amount) {
  if (amount == null) return 0;
  const n = Number(amount);
  if (!Number.isFinite(n)) return 0;
  // affiliate_commissions.amount is numeric dollars in lean schema
  return Math.round(n * 100);
}

async function safeCount(pool, sql, params) {
  try {
    const r = await pool.query(sql, params);
    return parseInt(r.rows[0]?.count || r.rows[0]?.cnt || 0, 10) || 0;
  } catch (_) {
    return 0;
  }
}

/**
 * Build the JSON shape expected by public/affiliate-dashboard.html.
 */
async function buildAffiliateDashboardPayload(pool, email, appUrl) {
  const resolved = await resolveAffiliateWorkspace(pool, email, { ensure: true });
  if (!resolved.ok) {
    return resolved;
  }

  const { user, affiliate, referralCode } = resolved;
  const baseUrl = (appUrl || process.env.APP_URL || 'https://app.factsmoney.com').replace(/\/$/, '');
  const referralLink = referralCode
    ? `${baseUrl}/pricing.html?ref=${encodeURIComponent(referralCode)}`
    : `${baseUrl}/pricing.html`;

  let totalReferrals = 0;
  let convertedReferrals = 0;
  let referrals = [];
  let pendingCommissions = [];
  let approvedCommissions = [];
  let payouts = [];
  let pendingBalanceCents = Number(affiliate.pending_balance_cents) || 0;
  let approvedBalanceCents = Number(affiliate.approved_balance_cents) || 0;
  let lifetimeEarningsCents = Number(affiliate.lifetime_earnings_cents) || 0;

  if (await tableExists(pool, 'affiliate_referrals')) {
    totalReferrals = await safeCount(
      pool,
      `SELECT COUNT(*)::int AS count FROM affiliate_referrals WHERE partner_id = $1`,
      [affiliate.id]
    );
    convertedReferrals = await safeCount(
      pool,
      `SELECT COUNT(*)::int AS count FROM affiliate_referrals
        WHERE partner_id = $1 AND LOWER(COALESCE(status, '')) IN ('converted', 'active', 'paid')`,
      [affiliate.id]
    );
    try {
      const refRows = await pool.query(
        `SELECT ar.id, ar.status, ar.conversion_date AS converted_at, ar.created_at,
                u.email AS referred_email
           FROM affiliate_referrals ar
           LEFT JOIN users u ON u.id = ar.referred_user_id
          WHERE ar.partner_id = $1
          ORDER BY ar.created_at DESC
          LIMIT 20`,
        [affiliate.id]
      );
      referrals = refRows.rows.map((r) => ({
        id: r.id,
        referred_email: r.referred_email || '—',
        converted_at: r.converted_at,
        status: r.status || 'pending',
        total_commission_cents: 0
      }));
    } catch (_) {
      /* keep empty */
    }
  } else if (await tableExists(pool, 'referrals')) {
    try {
      const stats = await pool.query(
        `SELECT COUNT(*)::int AS total_referrals,
                COUNT(*) FILTER (WHERE status = 'converted')::int AS converted_referrals
           FROM referrals WHERE affiliate_id = $1`,
        [affiliate.id]
      );
      totalReferrals = stats.rows[0]?.total_referrals || 0;
      convertedReferrals = stats.rows[0]?.converted_referrals || 0;
      const refRows = await pool.query(
        `SELECT r.id, r.referred_email, r.converted_at, r.status,
                COALESCE(SUM(c.amount_cents), 0) AS total_commission_cents
           FROM referrals r
           LEFT JOIN commissions c ON c.referral_id = r.id
          WHERE r.affiliate_id = $1
          GROUP BY r.id, r.referred_email, r.converted_at, r.status
          ORDER BY r.created_at DESC LIMIT 20`,
        [affiliate.id]
      );
      referrals = refRows.rows;
    } catch (_) {
      /* keep empty */
    }
  }

  if (await tableExists(pool, 'affiliate_commissions')) {
    try {
      const pending = await pool.query(
        `SELECT id, amount, payout_status, created_at
           FROM affiliate_commissions
          WHERE affiliate_id = $1
            AND LOWER(COALESCE(payout_status, 'pending')) IN ('pending', 'held', 'escrow')
          ORDER BY created_at DESC`,
        [affiliate.id]
      );
      pendingCommissions = pending.rows.map((c) => ({
        id: c.id,
        type: 'affiliate',
        amount_cents: moneyToCents(c.amount),
        earned_at: c.created_at,
        referred_email: null
      }));
      pendingBalanceCents = pendingCommissions.reduce((s, c) => s + c.amount_cents, 0);

      const approved = await pool.query(
        `SELECT id, amount, payout_status, created_at, updated_at
           FROM affiliate_commissions
          WHERE affiliate_id = $1
            AND LOWER(COALESCE(payout_status, '')) IN ('approved', 'payable', 'ready')
          ORDER BY updated_at DESC NULLS LAST`,
        [affiliate.id]
      );
      approvedCommissions = approved.rows.map((c) => ({
        id: c.id,
        type: 'affiliate',
        amount_cents: moneyToCents(c.amount),
        earned_at: c.created_at,
        approved_at: c.updated_at,
        referred_email: null
      }));
      approvedBalanceCents = approvedCommissions.reduce((s, c) => s + c.amount_cents, 0);

      const life = await pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
           FROM affiliate_commissions WHERE affiliate_id = $1`,
        [affiliate.id]
      );
      lifetimeEarningsCents = moneyToCents(life.rows[0]?.total);
    } catch (_) {
      /* keep zeros */
    }
  } else if (await tableExists(pool, 'commissions')) {
    try {
      const hasReferrals = await tableExists(pool, 'referrals');
      const emailExpression = hasReferrals ? 'COALESCE(r.referred_email, source_user.email)' : 'source_user.email';
      const joins = `${hasReferrals ? 'LEFT JOIN referrals r ON r.id = c.referral_id' : ''}
        LEFT JOIN users source_user ON source_user.id = c.source_user_id`;
      const pending = await pool.query(
        `SELECT c.id, c.type, c.amount_cents, c.earned_at, ${emailExpression} AS referred_email
           FROM commissions c
           ${joins}
          WHERE c.affiliate_id = $1 AND c.status = 'pending'
          ORDER BY c.earned_at DESC`,
        [affiliate.id]
      );
      pendingCommissions = pending.rows;
      const approved = await pool.query(
        `SELECT c.id, c.type, c.amount_cents, c.earned_at, c.approved_at, ${emailExpression} AS referred_email
           FROM commissions c
           ${joins}
          WHERE c.affiliate_id = $1 AND c.status = 'approved'
          ORDER BY c.approved_at DESC`,
        [affiliate.id]
      );
      approvedCommissions = approved.rows;
    } catch (_) {
      /* keep empty */
    }
  }

  if ((await tableExists(pool, 'affiliate_commissions')) && (await tableExists(pool, 'commissions'))) {
    try {
      const result = await pool.query(
        `SELECT c.id, c.type, c.amount_cents, c.earned_at, c.approved_at, c.status
           FROM commissions c
          WHERE c.affiliate_id = $1
          ORDER BY c.earned_at DESC, c.id DESC`,
        [affiliate.id]
      );
      for (const row of result.rows) {
        const amount = Number(row.amount_cents) || 0;
        lifetimeEarningsCents += amount;
        if (row.status === 'pending') {
          pendingCommissions.push({
            id: row.id, type: row.type, amount_cents: amount,
            earned_at: row.earned_at, referred_email: null
          });
          pendingBalanceCents += amount;
        } else if (row.status === 'approved') {
          approvedCommissions.push({
            id: row.id, type: row.type, amount_cents: amount,
            earned_at: row.earned_at, approved_at: row.approved_at, referred_email: null
          });
          approvedBalanceCents += amount;
        }
      }
    } catch (_) {
      /* keep existing dashboard data */
    }
  }

  if (await tableExists(pool, 'payouts')) {
    try {
      const pay = await pool.query(
        `SELECT id, amount_cents, status, processed_at, created_at
           FROM payouts WHERE affiliate_id = $1
           ORDER BY created_at DESC LIMIT 10`,
        [affiliate.id]
      );
      payouts = pay.rows;
    } catch (_) {
      /* keep empty */
    }
  }

  let tankCount = 0;
  let ghostCount = 0;
  if (await tableExists(pool, 'orphan_pool')) {
    tankCount = await safeCount(
      pool,
      `SELECT COUNT(*)::int AS count FROM orphan_pool WHERE status = 'waiting_upgrade'`
    );
  }
  const affCols = await getTableColumns(pool, 'affiliates');
  if (affCols.has('parent_affiliate_id') && affCols.has('is_ghost_slot')) {
    ghostCount = await safeCount(
      pool,
      `SELECT COUNT(*)::int AS count FROM affiliates
        WHERE parent_affiliate_id = $1 AND is_ghost_slot = true`,
      [affiliate.id]
    );
  }

  let heartbeatsCompleted = 0;
  if (await tableExists(pool, 'affiliate_heartbeats') && user.id) {
    const now = new Date();
    const last3Months = [1, 2, 3].map((i) => {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    });
    heartbeatsCompleted = await safeCount(
      pool,
      `SELECT COUNT(DISTINCT month_year)::int AS count
         FROM affiliate_heartbeats
        WHERE user_id = $1
          AND month_year = ANY($2)
          AND (signature_confirmed = true OR completed_at IS NOT NULL)`,
      [user.id, last3Months]
    );
  }

  const payoutMinimumCents = 5000;
  const vestingNow = new Date();
  const nextPayoutDate = new Date(
    Date.UTC(vestingNow.getUTCFullYear(), vestingNow.getUTCMonth() + 1, 1)
  );
  nextPayoutDate.setUTCDate(nextPayoutDate.getUTCDate() + 30);

  return {
    ok: true,
    payload: {
      affiliate: {
        id: affiliate.id,
        email: user.email,
        referral_code: referralCode,
        referral_link: referralLink,
        status: affiliate.status || 'active',
        pending_balance_cents: pendingBalanceCents,
        approved_balance_cents: approvedBalanceCents,
        lifetime_earnings_cents: lifetimeEarningsCents,
        grace_period_ends_at: affiliate.grace_period_ends_at || null,
        stripe_connect_onboarding_completed:
          affiliate.stripe_connect_onboarding_completed === true,
        affiliate_level: affiliate.affiliate_level || 1,
        placement_method: affiliate.placement_method || 'seed',
        current_phase: affiliate.current_phase || 1,
        personal_recruit_count: affiliate.personal_recruit_count || convertedReferrals || 0,
        orphan_placement_eligible: affiliate.orphan_placement_eligible !== false,
        orphan_waiting_since: affiliate.orphan_waiting_since || null,
        orphans_received: affiliate.orphans_received || affiliate.orphans_assigned_count || 0,
        next_orphan_slot: affiliate.next_orphan_slot || null,
        ghost_slots_count: ghostCount
      },
      stats: {
        total_referrals: totalReferrals,
        converted_referrals: convertedReferrals
      },
      referrals,
      pending_commissions: pendingCommissions,
      approved_commissions: approvedCommissions,
      payouts,
      payout_info: {
        can_request_payout: approvedBalanceCents >= payoutMinimumCents,
        minimum_cents: payoutMinimumCents,
        minimum_display: '$50.00'
      },
      vesting: {
        oldest_pending_earned_at: null,
        days_elapsed: 0,
        days_until_release: 30,
        vesting_progress_pct: 0,
        next_payout_date: nextPayoutDate.toISOString().split('T')[0],
        heartbeats_completed_count: heartbeatsCompleted,
        show_day91_celebration: false,
        first_release_amount_cents: affiliate.first_release_amount_cents || 0
      },
      holding_tank: {
        waiting_count: tankCount,
        label: `${tankCount} Free Users in the Waiting Tank`
      }
    }
  };
}

module.exports = {
  getTableColumns,
  clearAffiliateWorkspaceCache,
  resolveUserByEmail,
  isAffiliateExcluded,
  canOpenAffiliateWorkspace,
  findAffiliateByUserId,
  ensureLeanAffiliate,
  ensureDashboardAffiliate,
  resolveAffiliateWorkspace,
  buildAffiliateDashboardPayload
};
