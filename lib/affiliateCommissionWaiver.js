'use strict';

function truthy(value) {
  return value === true || value === 1 || value === '1'
    || String(value).toLowerCase() === 'true' || String(value).toLowerCase() === 't';
}

function betaCohort(value) {
  return ['FOUNDER', 'FOUNDERS', 'FORGER', 'FORGERS', 'PRIME100', 'PRIME_100']
    .includes(String(value == null ? '' : value).trim().toUpperCase());
}

// Waived Founders and Prime 100 members earn commissions without paying
// while they have fewer than three lifetime reconciliation strikes.
async function loadCommissionWaiver(db, user, lock = false) {
  if (!user || user.id == null) return { eligible: false, beta: false };
  const tables = (await db.query(`
    SELECT to_regclass('user_governance_profiles') IS NOT NULL AS governance,
           to_regclass('user_strike_logs') IS NOT NULL AS strikes,
           to_regclass('cohort_agreements_signed') IS NOT NULL AS agreements
  `)).rows[0];

  let governance = null;
  if (tables.governance) {
    const result = await db.query(
      `SELECT to_jsonb(g) AS data FROM user_governance_profiles g
        WHERE g.user_id = $1${lock ? ' FOR SHARE' : ''}`,
      [user.id]
    );
    governance = result.rows.length ? result.rows[0].data : null;
  }

  const waived = truthy(user.subscription_waived)
    || truthy(governance && governance.has_subscription_waiver);
  let beta = betaCohort(user.cohort) || betaCohort(governance && governance.cohort);

  if (!beta && waived && tables.agreements) {
    const columns = await db.query(`
      SELECT attname FROM pg_attribute
       WHERE attrelid = to_regclass('cohort_agreements_signed')
         AND attnum > 0 AND NOT attisdropped
    `);
    const names = new Set(columns.rows.map((row) => row.attname));
    if (names.has('user_id') && names.has('cohort_type')) {
      const agreements = await db.query(
        'SELECT cohort_type FROM cohort_agreements_signed WHERE user_id = $1',
        [user.id]
      );
      beta = agreements.rows.some((row) => betaCohort(row.cohort_type));
    }
  }

  if (!beta) return { eligible: false, beta: false };

  const revoked = truthy(governance && governance.waiver_revoked_permanently);
  if (!waived && !revoked && !(governance && Number(governance.strike_count) >= 3)) {
    return { eligible: false, beta: true };
  }

  if (!tables.governance || !tables.strikes) {
    const err = new Error('affiliate_commission_waiver_schema_missing');
    err.code = 'affiliate_commission_waiver_schema_missing';
    err.status = 503;
    throw err;
  }

  const logs = await db.query(
    `SELECT COUNT(DISTINCT collection_month)::int AS count
       FROM user_strike_logs WHERE user_id = $1`,
    [user.id]
  );
  const strikes = Math.max(Number(governance && governance.strike_count) || 0, logs.rows[0].count);
  return {
    beta: true,
    eligible: waived && !revoked && strikes < 3,
    revoked: revoked || strikes >= 3,
    strikes
  };
}

async function isWaivedUser(db, userId) {
  if (userId == null) return false;
  const result = await db.query('SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1', [userId]);
  if (!result.rows.length) return false;
  const user = result.rows[0].data;
  if (user.deleted_at || user.is_deleted === true) return false;
  return (await loadCommissionWaiver(db, user)).eligible === true;
}

// Commission generation: eligible waived members can earn even when their
// affiliate row was created as an unpaid referral slot or paused for nonpayment.
async function canWaivedAffiliateEarn(db, userId, affiliate) {
  if (userId == null || !affiliate) return false;
  if (affiliate.is_master_node) return false;
  if (!['active', 'at_risk', 'paused', 'on_hold'].includes(affiliate.status)) return false;
  const result = await db.query('SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1', [userId]);
  if (!result.rows.length) return false;
  const user = result.rows[0].data;
  if (user.deleted_at || user.is_deleted === true) return false;
  if (require('../config/adminIncomePolicy').isAdminIncomeBlockedUser(user)) return false;
  const minor = await db.query(
    `SELECT COALESCE((to_jsonb(a)->>'is_minor')::boolean, false) AS minor FROM affiliates a WHERE a.id = $1`,
    [affiliate.id]
  );
  if (minor.rows[0] && minor.rows[0].minor && (affiliate.status !== 'active' || affiliate.is_ghost_slot)) return false;
  return (await loadCommissionWaiver(db, user)).eligible === true;
}

module.exports = { loadCommissionWaiver, isWaivedUser, canWaivedAffiliateEarn };
