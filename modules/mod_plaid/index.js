'use strict';

/**
 * mod_plaid — Plaid Foundation (Option A) — READ-ONLY / NON-CUSTODIAL
 *
 * Link Token → Public Token Exchange → transactionsSync → core ledger (display only).
 *
 * REGULATORY POSTURE:
 *   - Read-only scopes only (transactions; balances if supported).
 *   - NEVER requests auth (routing/account numbers), transfer, payment_initiation,
 *     or investments products — FACTS does not initiate ACH, wires, or trades.
 *   - No intermediate holding / escrow of user funds.
 *
 * Routes (mounted at /api/mod_plaid and aliased at /api/plaid):
 *   GET  /health
 *   POST /create-link-token | /create_link_token
 *   POST /exchange-token    | /exchange_public_token
 *   POST /sync-transactions
 *   POST /disconnect
 *   GET  /balances
 *   GET  /connections
 *   GET  /accounts
 *   GET  /transactions
 *   GET  /status
 *
 * Schema: mod_plaid.user_items, account_balances, synced_transactions
 *
 * © T-Dagsis LLC. All rights reserved.
 */

const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');
const { asyncRoute } = require('../../module-error-boundary');
const { resolvePlaidEntitlement } = require('./entitlements');
const { loadTransactionColumns } = require('../../lib/transaction-columns');

// Read-only educational bank data only.
// Do NOT request auth (routing/account numbers), transfer, payment_initiation,
// or investments products — FACTS never initiates ACH or trades.
// Account balances are read via accountsGet after link (no separate product needed).
// Intentionally transactions-only. Do NOT add 'auth' — that exposes routing/account
// numbers and violates FACTS non-custodial / educational bank-link posture.
const PLAID_PRODUCTS = ['transactions'];
const SYNC_ACCOUNT_TYPES = new Set(['depository', 'credit']);
const SYNC_ACCOUNT_SUBTYPES = new Set(['checking', 'savings', 'credit card', 'paypal']);

// ─── Plaid SDK init ───────────────────────────────────────────────────────────
let plaidClient = null;

function getPlaidClient() {
  if (plaidClient) return plaidClient;

  const clientId = process.env.PLAID_CLIENT_ID;
  const secret = process.env.PLAID_SECRET;
  const env = process.env.PLAID_ENV || 'sandbox';

  if (!clientId || !secret) return null;

  const { Configuration, PlaidApi, PlaidEnvironments } = require('plaid');
  const config = new Configuration({
    basePath: PlaidEnvironments[env] || PlaidEnvironments.sandbox,
    baseOptions: {
      headers: {
        'PLAID-CLIENT-ID': clientId,
        'PLAID-SECRET': secret,
      },
    },
  });
  plaidClient = new PlaidApi(config);
  return plaidClient;
}

function setPlaidClientForTests(client) {
  plaidClient = client || null;
}

// ─── DB Pool ──────────────────────────────────────────────────────────────────
let _pool = null;
function getPool() {
  if (!_pool) _pool = new Pool({ connectionString: process.env.DATABASE_URL });
  return _pool;
}

// ─── Encryption (AES-256-GCM) ─────────────────────────────────────────────────
function getEncryptionKey() {
  const raw =
    process.env.VAULT_ENCRYPTION_KEY ||
    process.env.SESSION_SECRET ||
    process.env.PLAID_SECRET ||
    'fallback-key-change-me';
  // Accept 64-char hex as raw 32-byte AES key; otherwise SHA-256 derive
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  return crypto.createHash('sha256').update(raw).digest();
}

function encrypt(text) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv.toString('hex'), encrypted.toString('hex'), authTag.toString('hex')].join(':');
}

function decrypt(payload) {
  const [ivHex, encHex, tagHex] = payload.split(':');
  const key = getEncryptionKey();
  const iv = Buffer.from(ivHex, 'hex');
  const enc = Buffer.from(encHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// ─── Tier helpers ─────────────────────────────────────────────────────────────
// Plaid entitlements (resolved by ./entitlements.js — trial, promo, family, paid_until aware):
//   free                         → none (no bank link)
//   individual / family          → manual (link + Sync Now; NO auto-dump into ledger)
//   elite / business / sovereign → auto (link + webhook sync + dump into FACTS ledger)
// userTier() below only maps users.pricing_tier ids to local tier names for the adapter.
const PLAID_MANUAL_TIERS = ['individual', 'family', 'pro'];
const PLAID_AUTO_TIERS = ['elite', 'business', 'sovereignty', 'sovereign'];
const PLAID_ALLOWED_TIERS = [...PLAID_MANUAL_TIERS, ...PLAID_AUTO_TIERS];
const SOVEREIGNTY_TIER = 'sovereignty';
const OWNER_EMAILS = (process.env.OWNER_EMAILS || process.env.FUTURE_GEN_EMAILS || 'ecci2760@gmail.com,ecci2760f@gmail.com,dianes3cps@gmail.com')
  .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);

function userTier(user) {
  if (!user) return 'free';
  if (user.is_creator) return SOVEREIGNTY_TIER;
  const email = String(user.email || '').toLowerCase();
  if (email && OWNER_EMAILS.includes(email)) return SOVEREIGNTY_TIER;

  const pricing = String(user.pricing_tier || '').toLowerCase();
  if (pricing === 'sovereign_executive' || pricing === 'sovereign') return SOVEREIGNTY_TIER;
  if (pricing === 'tfr_elite' || pricing === 'elite') return 'elite';
  if (pricing === 'business_core' || pricing === 'business_bundle' || pricing === 'business') return 'business';
  // tfr_pro is the Family plan per mod_subscription TIER_HIERARCHY / TIER_DISPLAY_NAMES.
  if (
    pricing === 'tfr_pro' ||
    pricing === 'family' ||
    pricing === 'family_pro' ||
    pricing === 'tfr_family'
  ) {
    return 'family';
  }
  if (pricing === 'individual_pro' || pricing === 'individual' || pricing === 'pro') {
    return 'individual';
  }

  const tier = String(user.subscription_tier || user.plan || '').toLowerCase();
  if (tier === 'sovereignty' || tier === 'sovereign') return SOVEREIGNTY_TIER;
  if (tier === 'business') return 'business';
  if (tier === 'elite') return 'elite';
  if (tier === 'family') return 'family';
  if (tier === 'individual' || tier === 'pro' || tier === 'paid') return 'individual';
  return 'free';
}

// ─── Entitlement adapter (./entitlements.js is the source of truth) ───────────
// users.pricing_tier holds Stripe-style ids (individual_pro, tfr_pro, tfr_elite, …) and
// promo/trial state lives in promo_code_used / promo_grace_expired / trial_*; the resolver
// expects its own field names, so build its input row from the real user row here.
// No DB columns are invented — fields the resolver reads that this schema lacks stay undefined.
const RESOLVER_TIER_BY_LOCAL = {
  free: 'FREE',
  individual: 'INDIVIDUAL',
  family: 'FAMILY',
  elite: 'ELITE',
  business: 'BUSINESS',
  [SOVEREIGNTY_TIER]: 'SOVEREIGN',
};

function isOwnerAccount(user) {
  if (!user) return false;
  if (user.is_creator) return true;
  const email = String(user.email || '').toLowerCase();
  return Boolean(email && OWNER_EMAILS.includes(email));
}

function entitlementRowFromUser(user) {
  if (!user) return {};
  const row = {
    ...user,
    subscription_tier: RESOLVER_TIER_BY_LOCAL[userTier(user)] || 'FREE',
    promo_code_active: Boolean(user.promo_code_used) && !user.promo_grace_expired,
    trial_ends_at: user.trial_expires_at || null,
    trial_tier: user.trial_plan_type || null,
  };
  // Creator / owner accounts have permanent access in this codebase (see hasProAccess in server.js).
  if (isOwnerAccount(user)) row.subscription_waived = true;
  return row;
}

// Same household lookup hasProAccess() uses, minus the owner.plan/paid_until filter —
// the resolver decides whether the family owner's subscription is active.
async function loadFamilySourceRow(pool, userId) {
  if (!userId) return null;
  try {
    const r = await pool.query(
      `SELECT owner.*
       FROM household_members hm
       JOIN households h ON h.id = hm.household_id
       JOIN users owner ON owner.id = h.owner_id
       WHERE hm.user_id = $1
         AND hm.status = 'active'
         AND hm.broke_away_at IS NULL
         AND h.is_incubator = false
         AND owner.id != $1
       LIMIT 1`,
      [userId]
    );
    return r.rows[0] || null;
  } catch (_) {
    return null;
  }
}

// Resolver sync modes → this module's modes. ON_OPEN and CUSTOM both mean the
// module may pull + dump into the FACTS ledger without a manual Sync Now.
const SYNC_MODE_TO_PLAID_MODE = { NONE: 'none', MANUAL: 'manual', ON_OPEN: 'auto', CUSTOM: 'auto' };

/** @returns {'none'|'manual'|'auto'} */
function plaidModeFromEntitlement(entitlement) {
  if (!entitlement || !entitlement.canConnectPlaid) return 'none';
  const key = String(entitlement.plaidSyncMode || '').toUpperCase();
  return SYNC_MODE_TO_PLAID_MODE[key] || 'manual';
}

async function resolveUserPlaid(pool, user) {
  const familySource = await loadFamilySourceRow(pool, user?.id);
  const entitlement = resolvePlaidEntitlement(
    entitlementRowFromUser(user),
    familySource ? entitlementRowFromUser(familySource) : null
  );
  return {
    entitlement,
    mode: plaidModeFromEntitlement(entitlement),
    tier: String(entitlement.subscriptionTier || 'FREE').toLowerCase(),
  };
}

function requireAuth(req, res, next) {
  if (!req.session?.userId) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  next();
}

async function loadUser(pool, userId) {
  const result = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
  return result.rows[0] || null;
}

async function isPlaidEnabled(pool) {
  const result = await pool.query(
    `SELECT status FROM core.module_flags WHERE module_id = 'mod_plaid' AND user_id IS NULL`
  );
  return result.rows[0]?.status === 'enabled';
}

function plaidRequired(req, res, next) {
  const client = getPlaidClient();
  if (!client) {
    return res.status(503).json({
      error: 'Plaid not configured',
      message: 'Bank connectivity is being set up. Check back shortly.',
      configured: false,
    });
  }
  req.plaidClient = client;
  next();
}

function requirePlaidTier(req, res, next) {
  const entitlement = req.plaidEntitlement;
  if (!entitlement || !entitlement.canConnectPlaid) {
    return res.status(403).json({
      error: 'Tier required',
      message:
        'Plaid bank link is not included on Free. Upgrade to Individual/Family (manual sync) or Elite/Business/Sovereign (auto sync).',
      tier: req.plaidTier || 'free',
      subscriptionTier: entitlement?.subscriptionTier || 'FREE',
      plaid_mode: 'none',
      required_tiers: PLAID_ALLOWED_TIERS,
      upgradeUrl: entitlement?.upgradeUrl || null,
    });
  }
  next();
}

async function loadUserMiddleware(req, res, next) {
  const pool = getPool();
  const user = await loadUser(pool, req.session.userId);
  if (!user) return res.status(401).json({ error: 'User not found' });
  req.plaidUser = user;
  const resolved = await resolveUserPlaid(pool, user);
  req.plaidEntitlement = resolved.entitlement;
  req.plaidMode = resolved.mode;
  req.plaidTier = resolved.tier;
  next();
}

const plaidGuard = [
  requireAuth,
  asyncRoute(loadUserMiddleware),
  plaidRequired,
  requirePlaidTier,
];

// ─── user_items helpers ───────────────────────────────────────────────────────
async function getActiveUserItems(pool, userId) {
  const result = await pool.query(
    `SELECT * FROM mod_plaid.user_items
     WHERE user_id = $1 AND status = 'active'
     ORDER BY created_at DESC`,
    [userId]
  );
  return result.rows;
}

async function upsertUserItem(pool, {
  userId,
  sessionId,
  itemId,
  accessTokenEncrypted,
  institutionId,
  institutionName,
}) {
  const result = await pool.query(
    `INSERT INTO mod_plaid.user_items
       (user_id, session_id, item_id, access_token_encrypted,
        institution_id, institution_name, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW(), NOW())
     ON CONFLICT (item_id) DO UPDATE SET
       user_id                = EXCLUDED.user_id,
       session_id             = EXCLUDED.session_id,
       access_token_encrypted = EXCLUDED.access_token_encrypted,
       institution_id         = COALESCE(EXCLUDED.institution_id, mod_plaid.user_items.institution_id),
       institution_name       = COALESCE(EXCLUDED.institution_name, mod_plaid.user_items.institution_name),
       status                 = 'active',
       updated_at             = NOW()
     RETURNING *`,
    [userId, sessionId || null, itemId, accessTokenEncrypted, institutionId || null, institutionName || null]
  );
  return result.rows[0];
}

function shouldSyncAccount(acct) {
  if (!SYNC_ACCOUNT_TYPES.has(acct.type)) return false;
  const subtype = (acct.subtype || '').toLowerCase();
  return !subtype || SYNC_ACCOUNT_SUBTYPES.has(subtype) || subtype.includes('checking') || subtype.includes('savings') || subtype.includes('credit');
}

async function upsertAccountBalance(pool, userId, userItemId, acct) {
  if (!shouldSyncAccount(acct)) return false;

  await pool.query(
    `INSERT INTO mod_plaid.account_balances
       (user_id, user_item_id, account_id, account_name, official_name,
        account_type, account_subtype, current_balance, available_balance,
        currency_code, last_synced_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW(),NOW())
     ON CONFLICT (user_id, account_id) DO UPDATE SET
       user_item_id      = EXCLUDED.user_item_id,
       account_name      = EXCLUDED.account_name,
       official_name     = EXCLUDED.official_name,
       account_type      = EXCLUDED.account_type,
       account_subtype   = EXCLUDED.account_subtype,
       current_balance   = EXCLUDED.current_balance,
       available_balance = EXCLUDED.available_balance,
       currency_code     = EXCLUDED.currency_code,
       last_synced_at    = NOW(),
       updated_at        = NOW()`,
    [
      userId,
      userItemId,
      acct.account_id,
      acct.name || null,
      acct.official_name || null,
      acct.type || null,
      acct.subtype || null,
      acct.balances?.current ?? null,
      acct.balances?.available ?? null,
      acct.balances?.iso_currency_code || 'USD',
    ]
  );
  return true;
}

async function syncBalancesForItem(client, pool, userItem, accessToken) {
  const balanceResp = await client.accountsBalanceGet({ access_token: accessToken });
  let synced = 0;
  for (const acct of balanceResp.data.accounts || []) {
    if (await upsertAccountBalance(pool, userItem.user_id, userItem.id, acct)) synced++;
  }
  return synced;
}

function defaultBucketForAccount(accountMeta) {
  const subtype = (accountMeta?.account_subtype || '').toLowerCase();
  if (subtype.includes('credit')) return 'velocity';
  return 'necessities';
}

async function importTxnToCoreLedger(pool, userId, txn, accountMeta) {
  if (txn.pending) return { ledger_entry_id: null, core_transaction_id: null };

  const amountCents = Math.round(Math.abs(parseFloat(txn.amount) || 0) * 100);
  if (amountCents <= 0) return { ledger_entry_id: null, core_transaction_id: null };

  const merchant = txn.merchant_name || txn.name || 'Plaid Transaction';
  const description = txn.name || merchant;
  const txnDate = txn.date || new Date().toISOString().split('T')[0];
  const bucket = defaultBucketForAccount(accountMeta);
  let ledgerEntryId = null;
  let coreTransactionId = null;

  try {
    const ledgerResult = await pool.query(
      `INSERT INTO mod_ssc.t_dagsis_ledger
         (user_id, merchant, description, transaction_date,
          subtotal_cents, tax_cents, tip_cents, total_cents,
          bucket, allocation_pct)
       SELECT $1, $2, $3, $4, $5, 0, 0, $5, $6, 100
       WHERE NOT EXISTS (
         SELECT 1 FROM mod_plaid.synced_transactions st
         WHERE st.plaid_transaction_id = $7 AND st.ledger_entry_id IS NOT NULL
       )
       RETURNING id`,
      [userId, merchant, description, txnDate, amountCents, bucket, txn.transaction_id]
    );
    ledgerEntryId = ledgerResult.rows[0]?.id || null;
  } catch (err) {
    if (!/does not exist|relation.*t_dagsis_ledger/i.test(err.message)) {
      console.warn('[mod_plaid] SSC ledger import skipped:', err.message);
    }
  }

  try {
    const isExpense = parseFloat(txn.amount) > 0;
    const cols = await loadTransactionColumns(pool);
    if (!cols.amount_cents && !cols.amount) {
      throw new Error('transactions is missing amount columns');
    }

    const fields = ['user_id'];
    const values = [userId];
    const add = (column, value) => {
      if (!cols[column]) return;
      fields.push(column);
      values.push(value);
    };

    // Live ledger requires amount_cents. Write dollars only when that column exists.
    add('amount_cents', amountCents);
    add('amount', (amountCents / 100).toFixed(2));
    add('type', isExpense ? 'expense' : 'income');
    add('description', description);
    add('transaction_date', txnDate);
    add('occurred_at', txnDate);
    add('created_at', new Date());
    // payment_method and updated_at are written only when the connected schema has them.
    add('payment_method', 'Plaid Sync');
    add('updated_at', new Date());

    const placeholders = values.map((_, index) => '$' + (index + 1)).join(', ');
    const txnIdParam = '$' + (values.length + 1);
    const coreResult = await pool.query(
      `INSERT INTO transactions (${fields.join(', ')})
       SELECT ${placeholders}
       WHERE NOT EXISTS (
         SELECT 1 FROM mod_plaid.synced_transactions st
         WHERE st.plaid_transaction_id = ${txnIdParam} AND st.core_transaction_id IS NOT NULL
       )
       RETURNING id`,
      [...values, txn.transaction_id]
    );
    coreTransactionId = coreResult.rows[0]?.id || null;
  } catch (err) {
    if (!/does not exist|relation.*transactions/i.test(err.message)) {
      console.warn('[mod_plaid] Core transactions import skipped:', err.message);
    }
  }

  return { ledger_entry_id: ledgerEntryId, core_transaction_id: coreTransactionId };
}

async function upsertSyncedTransaction(pool, userId, userItemId, txn, accountMeta, dumpToLedger) {
  const category = txn.personal_finance_category || txn.category || null;
  const importResult = dumpToLedger
    ? await importTxnToCoreLedger(pool, userId, txn, accountMeta)
    : { ledger_entry_id: null, core_transaction_id: null };

  const result = await pool.query(
    `INSERT INTO mod_plaid.synced_transactions
       (user_id, user_item_id, plaid_transaction_id, account_id, amount,
        transaction_date, name, merchant_name, category, pending,
        ledger_entry_id, core_transaction_id, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
     ON CONFLICT (plaid_transaction_id) DO UPDATE SET
       amount               = EXCLUDED.amount,
       transaction_date     = EXCLUDED.transaction_date,
       name                 = EXCLUDED.name,
       merchant_name        = EXCLUDED.merchant_name,
       category             = EXCLUDED.category,
       pending              = EXCLUDED.pending,
       ledger_entry_id      = COALESCE(mod_plaid.synced_transactions.ledger_entry_id, EXCLUDED.ledger_entry_id),
       core_transaction_id  = COALESCE(mod_plaid.synced_transactions.core_transaction_id, EXCLUDED.core_transaction_id),
       updated_at           = NOW()
     RETURNING id, ledger_entry_id, core_transaction_id`,
    [
      userId,
      userItemId,
      txn.transaction_id,
      txn.account_id,
      txn.amount,
      txn.date,
      txn.name || null,
      txn.merchant_name || null,
      category ? JSON.stringify(category) : null,
      txn.pending || false,
      importResult.ledger_entry_id,
      importResult.core_transaction_id,
    ]
  );
  return result.rows[0];
}

async function syncTransactionsForItem(client, pool, userItem, accessToken, dumpToLedger) {
  let cursor = userItem.transactions_sync_cursor || null;
  let hasMore = true;
  let batchSynced = 0;
  let pages = 0;

  const accountMetaById = {};
  const acctRows = await pool.query(
    `SELECT account_id, account_type, account_subtype
     FROM mod_plaid.account_balances
     WHERE user_item_id = $1`,
    [userItem.id]
  );
  for (const row of acctRows.rows) {
    accountMetaById[row.account_id] = row;
  }

  while (hasMore && pages < 20) {
    const syncParams = { access_token: accessToken };
    if (cursor) syncParams.cursor = cursor;

    const syncResp = await client.transactionsSync(syncParams);
    const data = syncResp.data;

    for (const txn of data.added || []) {
      await upsertSyncedTransaction(
        pool,
        userItem.user_id,
        userItem.id,
        txn,
        accountMetaById[txn.account_id],
        dumpToLedger
      );
      batchSynced++;
    }

    for (const txn of data.modified || []) {
      await upsertSyncedTransaction(
        pool,
        userItem.user_id,
        userItem.id,
        txn,
        accountMetaById[txn.account_id],
        dumpToLedger
      );
    }

    for (const removedTxn of data.removed || []) {
      await pool.query(
        `DELETE FROM mod_plaid.synced_transactions
         WHERE plaid_transaction_id = $1 AND user_id = $2`,
        [removedTxn.transaction_id, userItem.user_id]
      );
    }

    cursor = data.next_cursor;
    hasMore = data.has_more;
    pages++;
    if (batchSynced > 2000) break;
  }

  if (cursor) {
    await pool.query(
      `UPDATE mod_plaid.user_items
       SET transactions_sync_cursor = $2, updated_at = NOW()
       WHERE id = $1`,
      [userItem.id, cursor]
    );
  }

  return batchSynced;
}

async function mirrorLegacyConnection(pool, user, itemId, encryptedToken, institutionId, institutionName) {
  try {
    await pool.query(
      `INSERT INTO plaid_connections
         (user_id, institution_id, institution_name, access_token, item_id, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW())
       ON CONFLICT (item_id) DO UPDATE SET
         access_token     = EXCLUDED.access_token,
         institution_id   = COALESCE(EXCLUDED.institution_id, plaid_connections.institution_id),
         institution_name = COALESCE(EXCLUDED.institution_name, plaid_connections.institution_name),
         status           = 'active',
         updated_at       = NOW()`,
      [user.id, institutionId || null, institutionName || null, encryptedToken, itemId]
    );
  } catch (_) {
    // Legacy table optional
  }
}

// ─── Route handlers ───────────────────────────────────────────────────────────
function buildLinkTokenRequest(userId) {
  const linkRequest = {
    user: { client_user_id: String(userId) },
    client_name: 'Financial Revolution',
    products: PLAID_PRODUCTS,
    country_codes: ['US'],
    language: 'en',
  };
  if (process.env.PLAID_WEBHOOK_URL) {
    linkRequest.webhook = process.env.PLAID_WEBHOOK_URL;
  }
  if (process.env.PLAID_REDIRECT_URI) {
    linkRequest.redirect_uri = process.env.PLAID_REDIRECT_URI;
  }
  return linkRequest;
}

async function handleCreateLinkToken(req, res) {
  const user = req.plaidUser;
  const client = req.plaidClient;

  const response = await client.linkTokenCreate(buildLinkTokenRequest(user.id));

  res.json({
    link_token: response.data.link_token,
    expiration: response.data.expiration,
    read_only: true,
    products: PLAID_PRODUCTS,
  });
}

async function handleExchangePublicToken(req, res) {
  const publicToken = req.body.public_token || req.body.publicToken;
  const { institution_id, institution_name } = req.body;
  if (!publicToken) return res.status(400).json({ error: 'public_token required' });

  const user = req.plaidUser;
  const client = req.plaidClient;
  const pool = getPool();

  const exchangeResponse = await client.itemPublicTokenExchange({ public_token: publicToken });
  const accessToken = exchangeResponse.data.access_token;
  const itemId = exchangeResponse.data.item_id;
  const encryptedToken = encrypt(accessToken);

  const userItem = await upsertUserItem(pool, {
    userId: user.id,
    sessionId: req.sessionID || null,
    itemId,
    accessTokenEncrypted: encryptedToken,
    institutionId: institution_id,
    institutionName: institution_name,
  });

  await mirrorLegacyConnection(pool, user, itemId, encryptedToken, institution_id, institution_name);

  let accountsSynced = 0;
  let transactionsSynced = 0;
  const mode = req.plaidMode;
  try {
    accountsSynced = await syncBalancesForItem(client, pool, userItem, accessToken);
    await pool.query(`UPDATE users SET bank_linked = true WHERE id = $1`, [user.id]).catch(() => {});
  } catch (err) {
    console.error('[mod_plaid] Balance pull after exchange failed:', err.message);
  }

  // Auto tiers: pull + dump into FACTS ledger. Manual tiers: wait for Sync Now (no auto-dump).
  if (mode === 'auto') {
    try {
      transactionsSynced = await syncTransactionsForItem(client, pool, userItem, accessToken, true);
    } catch (err) {
      console.error('[mod_plaid] Auto transaction sync after exchange failed:', err.message);
    }
  }

  // Never return access_token to the client — only encrypted copy stays in DB
  res.json({
    success: true,
    user_item_id: userItem.id,
    item_id: itemId,
    institution_name: userItem.institution_name || institution_name,
    accounts_synced: accountsSynced,
    transactions_synced: transactionsSynced,
    plaid_mode: mode,
  });
}

async function handlePlaidWebhook(req, res) {
  // Acknowledge immediately; process sync asynchronously when possible
  const body = req.body || {};
  const webhookType = body.webhook_type || body.webhookType;
  const webhookCode = body.webhook_code || body.webhookCode;
  const itemId = body.item_id || body.itemId;

  console.log('[mod_plaid] webhook', { webhookType, webhookCode, itemId });

  // Always 200 so Plaid does not retry aggressively on our processing errors
  res.status(200).json({ received: true });

  if (!itemId) return;

  const isTxnSync =
    String(webhookType || '').toUpperCase() === 'TRANSACTIONS' &&
    ['SYNC_UPDATES_AVAILABLE', 'DEFAULT_UPDATE', 'INITIAL_UPDATE', 'HISTORICAL_UPDATE']
      .includes(String(webhookCode || '').toUpperCase());

  if (!isTxnSync) return;

  setImmediate(async () => {
    try {
      const client = getPlaidClient();
      const pool = getPool();
      if (!client || !pool) return;

      const itemRes = await pool.query(
        `SELECT * FROM mod_plaid.user_items WHERE item_id = $1 AND status = 'active' LIMIT 1`,
        [itemId]
      );
      const userItem = itemRes.rows[0];
      if (!userItem) {
        console.warn('[mod_plaid] webhook item not found:', itemId);
        return;
      }

      const owner = await loadUser(pool, userItem.user_id);
      // Individual/Family: no webhook auto-dump. Elite/Business/Sovereign only.
      const ownerPlaid = await resolveUserPlaid(pool, owner);
      if (ownerPlaid.mode !== 'auto') {
        console.log('[mod_plaid] webhook skipped (manual-mode tier)', {
          itemId,
          userId: userItem.user_id,
          mode: ownerPlaid.mode,
        });
        return;
      }

      let accessToken;
      try {
        accessToken = decrypt(userItem.access_token_encrypted);
      } catch (err) {
        console.error('[mod_plaid] webhook decrypt failed:', err.message);
        return;
      }

      const bal = await syncBalancesForItem(client, pool, userItem, accessToken);
      const synced = await syncTransactionsForItem(client, pool, userItem, accessToken, true);
      console.log('[mod_plaid] webhook sync complete', { itemId, bal, synced });
    } catch (err) {
      console.error('[mod_plaid] webhook sync error:', err.message);
    }
  });
}

async function handleSyncTransactions(req, res) {
  const user = req.plaidUser;
  const client = req.plaidClient;
  const pool = getPool();

  const filterItemId = req.body?.item_id || req.body?.itemId || null;
  let items = await getActiveUserItems(pool, user.id);
  if (filterItemId) {
    items = items.filter((it) => String(it.item_id) === String(filterItemId));
  }
  if (items.length === 0) {
    return res.json({
      success: true,
      synced: 0,
      balances_updated: 0,
      message: filterItemId
        ? `No active Plaid item matching item_id=${filterItemId}`
        : 'No active Plaid items'
    });
  }

  let totalSynced = 0;
  let totalBalances = 0;
  const mode = req.plaidMode;
  // Manual Sync Now: pull into Plaid tables only (no ledger dump).
  // Auto tiers: dump into FACTS ledger.
  const dumpToLedger = mode === 'auto';

  for (const userItem of items) {
    let accessToken;
    try {
      accessToken = decrypt(userItem.access_token_encrypted);
    } catch (err) {
      console.error('[mod_plaid] Decrypt failed for user_item', userItem.id, err.message);
      continue;
    }

    try {
      totalBalances += await syncBalancesForItem(client, pool, userItem, accessToken);
    } catch (err) {
      console.error('[mod_plaid] Balance sync failed:', err.message);
    }

    try {
      totalSynced += await syncTransactionsForItem(
        client,
        pool,
        userItem,
        accessToken,
        dumpToLedger
      );
    } catch (err) {
      console.error('[mod_plaid] Transaction sync failed:', err.message);
    }
  }

  await pool.query(
    `UPDATE bank_accounts SET last_sync_at = NOW(), is_verified = true, updated_at = NOW()
     WHERE user_id = $1 AND is_archived = false`,
    [user.id]
  ).catch(() => {});

  res.json({
    success: true,
    synced: totalSynced,
    balances_updated: totalBalances,
    items: items.length,
    plaid_mode: mode,
    dumped_to_ledger: dumpToLedger,
    message:
      mode === 'manual'
        ? 'Manual sync complete — transactions were not auto-dumped into your FACTS ledger.'
        : undefined,
  });
}

// ─── Routers ──────────────────────────────────────────────────────────────────
const router = express.Router();
const aliasRouter = express.Router();

function registerPlaidRoutes(target) {
  target.post('/create-link-token', ...plaidGuard, asyncRoute(handleCreateLinkToken));
  target.post('/create_link_token', ...plaidGuard, asyncRoute(handleCreateLinkToken));
  target.post('/exchange-token', ...plaidGuard, asyncRoute(handleExchangePublicToken));
  target.post('/exchange_public_token', ...plaidGuard, asyncRoute(handleExchangePublicToken));
  target.post('/sync-transactions', ...plaidGuard, asyncRoute(handleSyncTransactions));
  // Webhook — no session auth (gated in module-loader requireAuthFinancial)
  target.post('/webhook', asyncRoute(handlePlaidWebhook));
  target.post('/webhooks', asyncRoute(handlePlaidWebhook));
}

registerPlaidRoutes(router);
registerPlaidRoutes(aliasRouter);

// ─── GET /health ──────────────────────────────────────────────────────────────
router.get('/health', asyncRoute(async (req, res) => {
  const pool = getPool();
  const enabled = await isPlaidEnabled(pool).catch(() => false);
  const configured = !!getPlaidClient();

  let connectionCount = 0;
  let lastSyncAt = null;

  if (req.session?.userId) {
    try {
      const connResult = await pool.query(
        `SELECT COUNT(*) AS cnt FROM mod_plaid.user_items
         WHERE user_id = $1 AND status = 'active'`,
        [req.session.userId]
      );
      connectionCount = parseInt(connResult.rows[0]?.cnt || 0, 10);

      const syncResult = await pool.query(
        `SELECT MAX(last_synced_at) AS last_sync
         FROM mod_plaid.account_balances WHERE user_id = $1`,
        [req.session.userId]
      );
      lastSyncAt = syncResult.rows[0]?.last_sync || null;
    } catch (_) {
      // Schema may not be migrated yet
    }
  }

  res.json({
    status: enabled && configured ? 'operational' : enabled ? 'not_configured' : 'disabled',
    module: 'mod_plaid',
    version: '1.1.0',
    enabled,
    configured,
    plaid_env: process.env.PLAID_ENV || 'sandbox',
    products: PLAID_PRODUCTS,
    active_connections: connectionCount,
    last_sync_at: lastSyncAt,
  });
}));

// ─── POST /disconnect ─────────────────────────────────────────────────────────
router.post('/disconnect', ...plaidGuard, asyncRoute(async (req, res) => {
  const { connection_id, user_item_id, item_id } = req.body;
  const user = req.plaidUser;
  const client = req.plaidClient;
  const pool = getPool();

  let userItem;
  if (user_item_id) {
    const r = await pool.query(
      `SELECT * FROM mod_plaid.user_items WHERE id = $1 AND user_id = $2`,
      [user_item_id, user.id]
    );
    userItem = r.rows[0];
  } else if (item_id) {
    const r = await pool.query(
      `SELECT * FROM mod_plaid.user_items WHERE item_id = $1 AND user_id = $2`,
      [item_id, user.id]
    );
    userItem = r.rows[0];
  } else if (connection_id) {
    const r = await pool.query(
      `SELECT * FROM mod_plaid.user_items WHERE id = $1 AND user_id = $2`,
      [connection_id, user.id]
    );
    userItem = r.rows[0];
  }

  if (!userItem) return res.status(404).json({ error: 'Plaid item not found' });

  try {
    const accessToken = decrypt(userItem.access_token_encrypted);
    await client.itemRemove({ access_token: accessToken });
  } catch (err) {
    console.error('[mod_plaid] itemRemove failed (continuing):', err.message);
  }

  await pool.query(
    `UPDATE mod_plaid.user_items SET status = 'revoked', updated_at = NOW() WHERE id = $1`,
    [userItem.id]
  );

  await pool.query(
    `UPDATE plaid_connections SET status = 'revoked', updated_at = NOW()
     WHERE item_id = $1 AND user_id = $2`,
    [userItem.item_id, user.id]
  ).catch(() => {});

  await pool.query(
    `UPDATE bank_accounts SET is_verified = false WHERE user_id = $1`,
    [user.id]
  ).catch(() => {});

  res.json({ success: true, user_item_id: userItem.id, item_id: userItem.item_id });
}));

const PLAID_REMOVE_FAILED_MESSAGE =
  'This account could not be deleted because a linked bank connection could not be removed. Nothing was deleted. Please try again or contact support.';

class PlaidItemRemoveError extends Error {
  constructor(message = PLAID_REMOVE_FAILED_MESSAGE) {
    super(message);
    this.name = 'PlaidItemRemoveError';
    this.code = 'PLAID_ITEM_REMOVE_FAILED';
    this.status = 502;
  }
}

function plaidErrorCode(err) {
  return err?.response?.data?.error_code || err?.error_code || null;
}

function plaidErrorMessage(err) {
  return err?.response?.data?.error_message || err?.message || 'Plaid item remove failed';
}

function itemAlreadyRemoved(err) {
  return plaidErrorCode(err) === 'ITEM_NOT_FOUND';
}

async function recordPlaidRemoveFailure(pool, userId, itemId, err) {
  const code = plaidErrorCode(err) || err?.code || 'PLAID_ITEM_REMOVE_FAILED';
  const message = plaidErrorMessage(err);
  console.error('[mod_plaid] itemRemove failed during account deletion', {
    userId,
    itemId: itemId || null,
    code,
    message,
  });
  try {
    await pool.query(
      `INSERT INTO user_events (user_id, event_type, metadata, created_at)
       VALUES ($1, 'plaid_item_remove_failed', $2::jsonb, NOW())`,
      [userId, JSON.stringify({ item_id: itemId || null, error_code: code, error_message: message })]
    );
  } catch (recordErr) {
    console.error('[mod_plaid] could not record itemRemove failure:', recordErr.message);
  }
}

/**
 * Removes every stored Plaid Item for a user before the local token is deleted.
 * A failed remove is recorded and thrown so account deletion cannot pretend the
 * Item was removed. Missing Plaid tables are a no-op.
 */
async function removePlaidItemsForAccountDeletion(pool, userId) {
  const present = await pool.query(`SELECT to_regclass('mod_plaid.user_items') AS reg`);
  if (!present.rows[0] || !present.rows[0].reg) return { removed: 0 };

  const items = await pool.query(
    `SELECT id, item_id, access_token_encrypted
       FROM mod_plaid.user_items
      WHERE user_id = $1
        AND access_token_encrypted IS NOT NULL
        AND access_token_encrypted <> ''
      ORDER BY id`,
    [userId]
  );
  if (!items.rows.length) return { removed: 0 };

  const client = getPlaidClient();
  if (!client) {
    const err = new Error('Plaid is not configured');
    err.code = 'PLAID_NOT_CONFIGURED';
    await recordPlaidRemoveFailure(pool, userId, items.rows[0].item_id, err);
    throw new PlaidItemRemoveError();
  }

  let removed = 0;
  for (const userItem of items.rows) {
    let accessToken;
    try {
      accessToken = decrypt(userItem.access_token_encrypted);
    } catch (err) {
      err.code = err.code || 'PLAID_TOKEN_DECRYPT_FAILED';
      await recordPlaidRemoveFailure(pool, userId, userItem.item_id, err);
      throw new PlaidItemRemoveError();
    }

    try {
      await client.itemRemove({ access_token: accessToken });
    } catch (err) {
      if (!itemAlreadyRemoved(err)) {
        await recordPlaidRemoveFailure(pool, userId, userItem.item_id, err);
        throw new PlaidItemRemoveError();
      }
    }

    try {
      await pool.query(
        `UPDATE mod_plaid.user_items SET status = 'revoked', updated_at = NOW() WHERE id = $1`,
        [userItem.id]
      );
    } catch (err) {
      // The Plaid Item is already removed. A lean local schema may lack status.
      console.error('[mod_plaid] could not mark removed item revoked:', err.message);
    }
    removed += 1;
  }

  return { removed };
}

// ─── GET /balances ────────────────────────────────────────────────────────────
router.get('/balances', ...plaidGuard, asyncRoute(async (req, res) => {
  const user = req.plaidUser;
  const client = req.plaidClient;
  const pool = getPool();

  const items = await getActiveUserItems(pool, user.id);
  if (items.length === 0) {
    return res.json({ accounts: [], connections: 0, stale: false });
  }

  const allAccounts = [];
  for (const userItem of items) {
    let accessToken;
    try {
      accessToken = decrypt(userItem.access_token_encrypted);
    } catch (err) {
      console.error('[mod_plaid] Decrypt failed for user_item', userItem.id);
      continue;
    }

    await syncBalancesForItem(client, pool, userItem, accessToken);

    const snapshot = await pool.query(
      `SELECT account_id, account_name, official_name, account_type, account_subtype,
              current_balance, available_balance, currency_code, last_synced_at
       FROM mod_plaid.account_balances
       WHERE user_item_id = $1
       ORDER BY account_name`,
      [userItem.id]
    );

    for (const acct of snapshot.rows) {
      allAccounts.push({
        account_id: acct.account_id,
        name: acct.account_name,
        official_name: acct.official_name,
        type: acct.account_type,
        subtype: acct.account_subtype,
        current_balance: acct.current_balance,
        available_balance: acct.available_balance,
        currency_code: acct.currency_code,
        institution_name: userItem.institution_name,
        user_item_id: userItem.id,
        verified: true,
        last_sync_at: acct.last_synced_at,
      });
    }
  }

  res.json({
    accounts: allAccounts,
    connections: items.length,
    stale: false,
  });
}));
// Alias mount so /api/plaid/balances works too
aliasRouter.get('/balances', ...plaidGuard, asyncRoute(async (req, res) => {
  // Delegate by re-running the same path logic through a shared call is heavy;
  // mirror the primary balances response shape with a fresh pull.
  const user = req.plaidUser;
  const client = req.plaidClient;
  const pool = getPool();
  const items = await getActiveUserItems(pool, user.id);
  if (items.length === 0) return res.json({ accounts: [], connections: 0, stale: false });
  const allAccounts = [];
  for (const userItem of items) {
    let accessToken;
    try {
      accessToken = decrypt(userItem.access_token_encrypted);
    } catch (_) {
      continue;
    }
    await syncBalancesForItem(client, pool, userItem, accessToken);
    const snapshot = await pool.query(
      `SELECT account_id, account_name, official_name, account_type, account_subtype,
              current_balance, available_balance, currency_code, last_synced_at
       FROM mod_plaid.account_balances WHERE user_item_id = $1 ORDER BY account_name`,
      [userItem.id]
    );
    for (const acct of snapshot.rows) {
      allAccounts.push({
        account_id: acct.account_id,
        name: acct.account_name,
        official_name: acct.official_name,
        type: acct.account_type,
        subtype: acct.account_subtype,
        current_balance: acct.current_balance,
        available_balance: acct.available_balance,
        currency_code: acct.currency_code,
        institution_name: userItem.institution_name,
        user_item_id: userItem.id,
        verified: true,
        last_sync_at: acct.last_synced_at,
      });
    }
  }
  res.json({ accounts: allAccounts, connections: items.length, stale: false });
}));

async function handleListConnections(req, res) {
  const pool = getPool();
  const result = await pool.query(
    `SELECT id, institution_id, institution_name, item_id, status, session_id,
            transactions_sync_cursor, created_at, updated_at
     FROM mod_plaid.user_items
     WHERE user_id = $1
     ORDER BY created_at DESC`,
    [req.session.userId]
  );

  const connections = await Promise.all(result.rows.map(async (conn) => {
    const syncResult = await pool.query(
      `SELECT MAX(last_synced_at) AS last_sync
       FROM mod_plaid.account_balances WHERE user_item_id = $1`,
      [conn.id]
    );
    return {
      ...conn,
      id: conn.id,
      connection_id: conn.id,
      last_sync_at: syncResult.rows[0]?.last_sync || null,
    };
  }));

  res.json({ connections });
}

async function handleListAccounts(req, res) {
  const pool = getPool();
  const result = await pool.query(
    `SELECT ab.id, ui.institution_id, ui.institution_name, ui.item_id,
            ab.account_id, ab.account_name, ab.account_type, ab.account_subtype,
            ab.available_balance, ab.current_balance, ab.currency_code, ab.last_synced_at
     FROM mod_plaid.account_balances ab
     JOIN mod_plaid.user_items ui ON ui.id = ab.user_item_id
     WHERE ab.user_id = $1
     ORDER BY ui.institution_name, ab.account_name`,
    [req.session.userId]
  );
  res.json({ accounts: result.rows });
}

async function handleListTransactions(req, res) {
  const pool = getPool();
  const result = await pool.query(
    `SELECT st.id, st.plaid_transaction_id, st.account_id, st.amount, st.transaction_date AS date,
            st.name, st.merchant_name, st.category, st.pending,
            st.ledger_entry_id, st.core_transaction_id, st.created_at,
            ab.account_name, ab.account_type, ui.institution_name
     FROM mod_plaid.synced_transactions st
     LEFT JOIN mod_plaid.account_balances ab
       ON ab.account_id = st.account_id AND ab.user_id = st.user_id
     LEFT JOIN mod_plaid.user_items ui ON ui.id = st.user_item_id
     WHERE st.user_id = $1 AND st.pending = false
       AND st.ledger_entry_id IS NULL AND st.core_transaction_id IS NULL
     ORDER BY st.transaction_date DESC, st.id DESC
     LIMIT 100`,
    [req.session.userId]
  );

  const transactions = result.rows.map((row) => ({
    ...row,
    imported_to_facts: !!(row.ledger_entry_id || row.core_transaction_id),
  }));

  res.json({ transactions });
}

async function handlePlaidStatus(req, res) {
  const pool = getPool();
  const user = await loadUser(pool, req.session.userId);
  if (!user) return res.status(401).json({ error: 'User not found' });

  const { entitlement, mode, tier } = await resolveUserPlaid(pool, user);
  const canAccess = mode !== 'none';
  const configured = !!getPlaidClient();

  let activeConnections = 0;
  let lastSyncAt = null;
  let isStale = false;
  let integrityMultiplier = 0.70;

  if (canAccess) {
    try {
      const connResult = await pool.query(
        `SELECT COUNT(*) AS cnt FROM mod_plaid.user_items WHERE user_id = $1 AND status = 'active'`,
        [user.id]
      );
      activeConnections = parseInt(connResult.rows[0]?.cnt || 0, 10);

      if (activeConnections > 0) {
        const syncResult = await pool.query(
          `SELECT MAX(last_synced_at) AS ls FROM mod_plaid.account_balances WHERE user_id = $1`,
          [user.id]
        );
        lastSyncAt = syncResult.rows[0]?.ls || null;
        isStale = lastSyncAt
          ? (Date.now() - new Date(lastSyncAt).getTime()) > 7 * 24 * 60 * 60 * 1000
          : true;
        integrityMultiplier = isStale ? 0.85 : 1.0;
      }
    } catch (_) {}
  }

  res.json({
    tier,
    plaid_mode: mode,
    can_access_plaid: canAccess,
    can_auto_dump: mode === 'auto',
    plaid_configured: configured,
    active_connections: activeConnections,
    last_sync_at: lastSyncAt,
    is_stale: isStale,
    integrity_multiplier: integrityMultiplier,
    is_sovereignty: entitlement.subscriptionTier === 'SOVEREIGN',
    is_elite_or_above: mode === 'auto',
    // Entitlement fields for the Connect Bank buttons (see ./entitlements.js)
    subscriptionTier: entitlement.subscriptionTier,
    canConnectPlaid: entitlement.canConnectPlaid,
    plaidSyncMode: entitlement.plaidSyncMode,
    plaidAccessLevel: entitlement.plaidAccessLevel,
    plaidMaxItems: entitlement.plaidMaxItems,
    plaidDailySyncLimit: entitlement.plaidDailySyncLimit,
    plaidAddonActive: entitlement.plaidAddonActive,
    accessSource: entitlement.accessSource,
    upgradeUrl: entitlement.upgradeUrl,
  });
}

// Mount read routes on both /api/mod_plaid and /api/plaid (alias was missing these).
function registerPlaidReadRoutes(target) {
  target.get('/connections', requireAuth, asyncRoute(handleListConnections));
  target.get('/accounts', requireAuth, asyncRoute(handleListAccounts));
  target.get('/transactions', requireAuth, asyncRoute(handleListTransactions));
  target.get('/status', requireAuth, asyncRoute(handlePlaidStatus));
}

registerPlaidReadRoutes(router);
registerPlaidReadRoutes(aliasRouter);

// ─── Health check export ──────────────────────────────────────────────────────
async function healthCheck(pool) {
  const enabled = await isPlaidEnabled(pool).catch(() => false);
  const configured = !!getPlaidClient();

  let activeConnections = 0;
  try {
    const connResult = await pool.query(
      `SELECT COUNT(*) AS cnt FROM mod_plaid.user_items WHERE status = 'active'`
    );
    activeConnections = parseInt(connResult.rows[0]?.cnt || 0, 10);
  } catch (_) {}

  return {
    status: enabled && configured ? 'operational' : enabled ? 'not_configured' : 'disabled',
    version: '1.1.0',
    last_migration: 'mod_plaid_option_a',
    enabled,
    configured,
    plaid_env: process.env.PLAID_ENV || 'unset',
    products: PLAID_PRODUCTS,
    active_connections: activeConnections,
  };
}

module.exports = {
  routes: router,
  aliasRouter,
  healthCheck,
  // Exposed for tests / other modules that need the same Plaid entitlement answer.
  entitlementRowFromUser,
  plaidModeFromEntitlement,
  resolveUserPlaid,
  importTxnToCoreLedger,
  buildLinkTokenRequest,
  removePlaidItemsForAccountDeletion,
  setPlaidClientForTests,
  encryptAccessToken: encrypt,
  PlaidItemRemoveError,
  PLAID_REMOVE_FAILED_MESSAGE,
  metadata: {
    name: 'Plaid Foundation',
    version: '1.1.0',
    description: 'Plaid Option A — Link token, item exchange, balance + transaction sync to core ledger',
    defaultEnabled: true,
    requiredCoreVersion: '1.0.0',
    type: 'infrastructure',
  },
};
