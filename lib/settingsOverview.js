'use strict';

// Reads behind GET /api/settings/all. notification_prefs, subscription_plan_type
// and the legacy subscriptions table are absent from the production schema, so
// they are treated as optional and the route falls back to its defaults.

const USERS_SQL = `
  SELECT u.id, u.email, u.name, u.display_name, u.avatar_url, u.avatar_color,
         to_jsonb(u)->'notification_prefs' AS notification_prefs,
         u.plan, u.paid_until, u.is_creator, u.promo_code_used, u.promo_grace_expired,
         u.two_factor_enabled, u.referral_code, u.created_at,
         u.pricing_tier, u.subscription_tier,
         to_jsonb(u)->>'subscription_plan_type' AS subscription_plan_type
    FROM users u
   WHERE u.id = $1`;

// Explicit column list: never select access tokens or other link secrets.
const ACCOUNTS_SQL = `
  SELECT ab.id, ui.institution_name, ab.account_name, ab.account_type, ab.account_subtype,
         NULL::text AS account_mask, ab.available_balance, ab.current_balance,
         ab.currency_code, ab.last_synced_at
    FROM mod_plaid.account_balances ab
    JOIN mod_plaid.user_items ui ON ui.id = ab.user_item_id AND ui.user_id = ab.user_id
   WHERE ab.user_id = $1 AND ui.status = 'active'
   ORDER BY ab.created_at ASC, ab.id ASC`;

const SUBSCRIPTIONS_TABLE_SQL = `SELECT to_regclass('subscriptions') IS NOT NULL AS present`;

const SUBSCRIPTION_SQL = `
  SELECT plan, amount_cents, status, started_at, expires_at, stripe_payment_link
    FROM subscriptions WHERE user_id = $1 AND status IN ('completed', 'pending')
   ORDER BY created_at DESC LIMIT 1`;

async function loadSettingsUser(db, userId) {
  const { rows } = await db.query(USERS_SQL, [userId]);
  return rows[0] || null;
}

async function loadSettingsAccounts(db, userId) {
  const { rows } = await db.query(ACCOUNTS_SQL, [userId]);
  return rows;
}

async function loadSettingsSubscription(db, userId) {
  const table = await db.query(SUBSCRIPTIONS_TABLE_SQL);
  if (!table.rows[0] || !table.rows[0].present) return null;
  const { rows } = await db.query(SUBSCRIPTION_SQL, [userId]);
  return rows[0] || null;
}

module.exports = {
  loadSettingsUser,
  loadSettingsAccounts,
  loadSettingsSubscription
};
