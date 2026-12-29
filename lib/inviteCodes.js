'use strict';

const crypto = require('crypto');
const { ensureClaimedCohortStatus, normalizeCohortMetadata } = require('./cohortNormalization');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomSegment(length = 4) {
  let out = '';
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

/** Standard clean invite code: FACTS-7K9P-2M4X */
function generateInviteCode(prefix = 'FACTS') {
  return `${String(prefix || 'FACTS').toUpperCase()}-${randomSegment(4)}-${randomSegment(4)}`;
}

/**
 * Normalizes metadata input, handling flat objects, stringified JSON,
 * or nested string representations (e.g. CLI `--meta="{tier:VIP,campaign:cohort_1}"`).
 */
function parseRecipientMetadata(rawMetadata) {
  if (rawMetadata == null || rawMetadata === '') {
    return { tier: null, normalized: {} };
  }

  let parsed = rawMetadata;

  // Handle double-stringified JSON or CLI string inputs
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      // Non-JSON CLI shorthand: "{tier:VIP,campaign:cohort_1}" or bare notes
      const trimmed = String(rawMetadata).trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        parsed = { notes: trimmed };
      } else {
        return { tier: null, normalized: { notes: String(rawMetadata) } };
      }
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { tier: null, normalized: { value: parsed } };
  }

  // Unwrap CLI flags stored inside a "notes" string
  if (parsed.notes && typeof parsed.notes === 'string') {
    try {
      const jsonLike = parsed.notes
        .replace(/([{,])\s*([a-zA-Z0-9_]+)\s*:/g, '$1"$2":') // Quote keys
        .replace(/:\s*([a-zA-Z0-9_.-]+)\s*([,}])/g, ':"$1"$2'); // Quote bare values
      const inner = JSON.parse(jsonLike);
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        parsed = { ...parsed, ...inner };
      }
    } catch {
      // Leave notes as plain text
    }
  }

  const tier = parsed.tier || parsed.affiliate_tier || parsed.cohort || null;
  if (tier && !parsed.tier) parsed.tier = tier;
  if (tier && !parsed.affiliate_tier) parsed.affiliate_tier = tier;

  return {
    tier,
    normalized: parsed
  };
}

/** Normalize CLI/admin meta into a plain object for JSONB storage. */
function parseMeta(raw) {
  return parseRecipientMetadata(raw).normalized;
}

function csvEscape(value) {
  const s = value == null ? '' : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function invitesToCsv(rows) {
  const header = ['Code', 'SentToName', 'SentToEmail', 'Metadata', 'CreatedDate'];
  const lines = [header.join(',')];
  for (const row of rows) {
    const meta =
      typeof row.recipient_metadata === 'string'
        ? row.recipient_metadata
        : JSON.stringify(row.recipient_metadata || {});
    lines.push(
      [
        csvEscape(row.code),
        csvEscape(row.sent_to_name || ''),
        csvEscape(row.sent_to_email || ''),
        csvEscape(meta),
        csvEscape(row.created_at ? new Date(row.created_at).toISOString() : '')
      ].join(',')
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * Insert unique beta_invites rows. Retries on unique conflicts.
 */
async function createTargetedInvites(db, options = {}) {
  if (isLaunchInviteCode(`${options.prefix || 'FACTS'}-X`)) {
    const err = new Error(LAUNCH_INVITE_ERROR);
    err.status = 400;
    throw err;
  }
  const count = Math.max(1, Math.min(parseInt(options.count, 10) || 1, 500));
  const sentToName = options.name ? String(options.name).trim() : null;
  const sentToEmail = options.email ? String(options.email).trim().toLowerCase() : null;
  const metadata = normalizeCohortMetadata(parseMeta(options.meta));
  const parentCode = options.parentCode ? String(options.parentCode).trim().toUpperCase() : null;
  const maxUses = Math.max(1, parseInt(options.maxUses, 10) || 1);
  const createdByUserId = options.createdByUserId || null;
  const createdBy = options.createdBy ? String(options.createdBy) : null;

  const created = [];
  for (let i = 0; i < count; i++) {
    let inserted = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      const code = generateInviteCode(options.prefix || 'FACTS');
      try {
        let result;
        try {
          result = await db.query(
            `INSERT INTO beta_invites (
                code, parent_code, sent_to_name, sent_to_email, recipient_metadata,
                max_uses, created_by_user_id, created_by
              )
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
             RETURNING id, code, parent_code, sent_to_name, sent_to_email,
                       recipient_metadata, max_uses, uses_count, created_at,
                       claimed_by_user_id, claimed_at, created_by_user_id, created_by`,
            [
              code,
              parentCode,
              sentToName,
              sentToEmail,
              JSON.stringify(metadata || {}),
              maxUses,
              createdByUserId,
              createdBy
            ]
          );
        } catch (columnErr) {
          if (!columnErr || columnErr.code !== '42703') throw columnErr;
          result = await db.query(
            `INSERT INTO beta_invites (
                code, parent_code, sent_to_name, sent_to_email, recipient_metadata,
                max_uses, created_by_user_id
              )
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
             RETURNING id, code, parent_code, sent_to_name, sent_to_email,
                       recipient_metadata, max_uses, uses_count, created_at,
                       claimed_by_user_id, claimed_at`,
            [
              code,
              parentCode,
              sentToName,
              sentToEmail,
              JSON.stringify(metadata || {}),
              maxUses,
              createdByUserId
            ]
          );
        }
        inserted = result.rows[0];
        break;
      } catch (err) {
        if (err && err.code === '23505') continue;
        throw err;
      }
    }
    if (!inserted) {
      throw new Error('Failed to generate a unique invite code after multiple attempts.');
    }
    created.push(inserted);
  }
  return created;
}

/**
 * Create or extend a multi-use master beta_codes row.
 * Avoids ON CONFLICT so a missing unique constraint cannot abort the insert.
 */
async function createMasterAdminCode(db, options = {}) {
  await ensureBetaInviteTables(db);
  const rawName = options.code || options.codeName || options.name;
  const formattedCode = String(rawName || '').trim().toUpperCase();
  if (isLaunchInviteCode(formattedCode)) {
    const err = new Error(LAUNCH_INVITE_ERROR);
    err.status = 400;
    throw err;
  }
  if (!formattedCode) {
    const err = new Error('Enter a code name (e.g. VIP-FOUNDER-2026).');
    err.status = 400;
    throw err;
  }
  if (formattedCode.length > 64) {
    const err = new Error('Code name must be 64 characters or fewer.');
    err.status = 400;
    throw err;
  }
  const maxUses = Math.max(1, parseInt(options.maxUses, 10) || 5);
  const createdByUserId = options.createdByUserId || null;
  const createdBy = options.createdBy ? String(options.createdBy) : null;

  const existing = await db.query(
    `SELECT id, code, max_uses, uses_count, created_at, created_by
     FROM beta_codes
     WHERE UPPER(code) = $1
     LIMIT 1`,
    [formattedCode]
  );
  if (existing.rows[0]) {
    const updated = await db.query(
      `UPDATE beta_codes
       SET max_uses = beta_codes.max_uses + $2,
           created_by = COALESCE(beta_codes.created_by, $3),
           created_by_user_id = COALESCE(beta_codes.created_by_user_id, $4)
       WHERE id = $1
       RETURNING id, code, max_uses, uses_count, created_at, created_by, created_by_user_id, name`,
      [existing.rows[0].id, maxUses, createdBy, createdByUserId]
    );
    return { ...updated.rows[0], addedUses: maxUses, created: false };
  }

  try {
    const inserted = await db.query(
      `INSERT INTO beta_codes (code, max_uses, uses_count, created_by, created_by_user_id, name)
       VALUES ($1, $2, 0, $3, $4, $5)
       RETURNING id, code, max_uses, uses_count, created_at, created_by, created_by_user_id, name`,
      [formattedCode, maxUses, createdBy, createdByUserId, formattedCode]
    );
    return { ...inserted.rows[0], addedUses: maxUses, created: true };
  } catch (err) {
    if (err && err.code === '42703') {
      const inserted = await db.query(
        `INSERT INTO beta_codes (code, max_uses, uses_count)
         VALUES ($1, $2, 0)
         RETURNING id, code, max_uses, uses_count, created_at`,
        [formattedCode, maxUses]
      );
      return { ...inserted.rows[0], addedUses: maxUses, created: true };
    }
    throw err;
  }
}

/**
 * Active admin beta code: a targeted beta_invites row, or a master beta_codes row.
 * Returns null when the code is missing, exhausted, or the tables are not migrated.
 */
async function findActiveBetaInvite(db, rawCode) {
  const code = normalizeInviteCodeInput(rawCode);
  if (!code || !db || isLaunchInviteCode(code)) return null;

  try {
    const inviteRes = await db.query(
      `SELECT *
       FROM beta_invites
       WHERE UPPER(code) = $1
         AND uses_count < max_uses
         AND (claimed_by_user_id IS NULL OR max_uses > 1)
       LIMIT 1`,
      [code]
    );
    if (inviteRes.rows[0]) return { kind: 'invite', row: inviteRes.rows[0] };
  } catch (err) {
    if (!err || err.code !== '42P01') throw err;
  }

  try {
    const masterRes = await db.query(
      `SELECT *
       FROM beta_codes
       WHERE UPPER(code) = $1
         AND uses_count < max_uses
       LIMIT 1`,
      [code]
    );
    if (masterRes.rows[0]) return { kind: 'master', row: masterRes.rows[0] };
  } catch (err) {
    if (!err || err.code !== '42P01') throw err;
  }

  return null;
}

/**
 * Pending Founder / Prime 100 cohort packet code (FND-* / P100-*).
 * These live in cohort_invites and must be usable at signup, then signed later.
 */
async function findActiveCohortInvite(db, rawCode) {
  const code = normalizeInviteCodeInput(rawCode);
  if (!code || !db || isLaunchInviteCode(code)) return null;
  try {
    const found = await db.query(
      `SELECT id, code, cohort_type, invited_name, invited_email, status, expires_at
       FROM cohort_invites
       WHERE UPPER(code) = $1
         AND status = 'PENDING'
         AND (expires_at IS NULL OR expires_at > NOW())
       LIMIT 1`,
      [code]
    );
    if (!found.rows[0]) return null;
    return { kind: 'cohort', row: found.rows[0] };
  } catch (err) {
    if (!err || err.code !== '42P01') throw err;
    return null;
  }
}

async function bindCohortInviteToUser(db, inviteId, userId, email, options = {}) {
  if (!options.schemaReady) await ensureClaimedCohortStatus(db);
  // cohort_invites has no metadata column; record the claim on the user in the same statement.
  const result = await db.query(
    `WITH claimed AS (
       UPDATE cohort_invites
       SET status = 'CLAIMED',
           invited_by_user_id = COALESCE(invited_by_user_id, $2),
           invited_email = COALESCE(NULLIF(invited_email, ''), $3)
       WHERE id = $1
         AND status = 'PENDING'
       RETURNING id, code, cohort_type, invited_email, status
     ), recorded AS (
       UPDATE users u
       SET invite_metadata = COALESCE(u.invite_metadata, '{}'::jsonb) || jsonb_build_object(
         'cohortInviteId', claimed.id,
         'cohortInviteCode', claimed.code,
         'cohortInviteClaimedAt', NOW()
       )
       FROM claimed
       WHERE u.id = $2
       RETURNING u.id
     )
     SELECT id, code, cohort_type, invited_email, status FROM claimed`,
    [inviteId, userId, email ? String(email).toLowerCase() : null]
  );
  return result.rows[0] || null;
}

async function ensureBetaInviteTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS beta_codes (
      id SERIAL PRIMARY KEY,
      code VARCHAR(50) UNIQUE NOT NULL,
      max_uses INT DEFAULT 5,
      uses_count INT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS beta_invites (
      id SERIAL PRIMARY KEY,
      code VARCHAR(50) UNIQUE NOT NULL,
      max_uses INT NOT NULL DEFAULT 1,
      uses_count INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  const columns = [
    'parent_code VARCHAR(50)',
    'sent_to_name VARCHAR(255)',
    'sent_to_email VARCHAR(255)',
    "recipient_metadata JSONB NOT NULL DEFAULT '{}'::jsonb",
    'claimed_by_user_id INTEGER',
    'claimed_at TIMESTAMPTZ',
    'created_by_user_id INTEGER',
    'created_by VARCHAR(255)',
    'max_uses INT NOT NULL DEFAULT 1',
    'uses_count INT NOT NULL DEFAULT 0',
    'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
    'last_emailed_at TIMESTAMPTZ',
    'last_email_error TEXT'
  ];
  for (const column of columns) {
    await db.query(`ALTER TABLE beta_invites ADD COLUMN IF NOT EXISTS ${column}`);
  }
  const masterColumns = [
    'max_uses INT DEFAULT 5',
    'uses_count INT DEFAULT 0',
    'created_at TIMESTAMPTZ DEFAULT NOW()',
    'created_by VARCHAR(255)',
    'created_by_user_id INTEGER',
    'name VARCHAR(255)'
  ];
  for (const column of masterColumns) {
    await db.query(`ALTER TABLE beta_codes ADD COLUMN IF NOT EXISTS ${column}`);
  }
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS beta_codes_code_key ON beta_codes (code)`);
  try {
    await db.query(`ALTER TABLE beta_codes ALTER COLUMN code TYPE VARCHAR(64)`);
  } catch (err) {
    console.warn('Could not widen beta_codes.code:', err.message);
  }
  await db.query(`
    CREATE TABLE IF NOT EXISTS beta_referral_signups (
      id SERIAL PRIMARY KEY,
      referrer_user_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await ensureInviteCodeTable(db);
  await ensureUsersInviteMetadata(db);
}

async function ensureUsersInviteMetadata(db) {
  if (!db) return;
  try {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_metadata JSONB NOT NULL DEFAULT '{}'::jsonb`);
  } catch (err) {
    console.warn('[inviteCodes] invite_metadata ensure skipped:', err && err.message);
  }
}

const ADMIN_POOL_SIZE = 100;
const MEMBER_MONTHLY_REFERRALS = 5;
const INVITE_CODE_PREFIX = 'P100';
// FIN-REV-* codes are reserved for the official launch and are excluded from beta flows.
const LAUNCH_INVITE_CODE_PREFIX = 'FIN-REV';
const LAUNCH_INVITE_ERROR = 'This invite code is reserved for the official launch and cannot be used during beta.';

function isLaunchInviteCode(rawCode) {
  return normalizeInviteCodeInput(rawCode).startsWith(`${LAUNCH_INVITE_CODE_PREFIX}-`);
}
const INVITE_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  USED: 'USED',
  REVOKED: 'REVOKED'
});
const INVALID_INVITE_ERROR = 'Invalid or already used invite code.';

function betaInviteOnly() {
  return String(process.env.BETA_INVITE_ONLY || 'true').toLowerCase() !== 'false';
}

function currentInviteMonth(now = new Date()) {
  return now.toISOString().slice(0, 7);
}

function inviteIsClaimed(row) {
  if (!row) return false;
  return Boolean(row.claimed_by_user_id || Number(row.uses_count) >= Number(row.max_uses));
}

function inviteStatus(row) {
  if (inviteIsClaimed(row)) return 'signed_up';
  if (row.sent_to_email) return 'assigned';
  return 'available';
}

// Matches the Founder display badge: only Available and Assigned codes may be emailed.
const FOUNDER_ACTIONABLE_SQL = `claimed_by_user_id IS NULL
  AND claimed_at IS NULL
  AND COALESCE(uses_count, 0) <= 0
  AND uses_count < max_uses
  AND UPPER(COALESCE(recipient_metadata->>'status', '')) IN ('', 'ACTIVE', 'AVAILABLE', 'ASSIGNED', 'INVITED_UNCLAIMED', 'VERIFIED_UNCLAIMED')`;

function founderInviteStatus(row) {
  const present = (value) => value != null && String(value).trim() !== '';
  let metadata = row.recipient_metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch (_) { metadata = null; }
  }
  const status = metadata && typeof metadata === 'object' && metadata.status
    ? String(metadata.status).toUpperCase() : '';
  if (status === 'REVOKED') return 'revoked';
  const exhausted = row.max_uses != null && row.uses_count != null
    && Number(row.uses_count) >= Number(row.max_uses);
  if (['USED', 'SIGNED_UP'].includes(status) || exhausted) return 'signed_up';
  if (Number(row.uses_count) > 0 && (row.max_uses == null || Number(row.max_uses) > 1)) {
    return status === 'EXPIRED' ? 'expired' : 'partially_used';
  }
  if (status === 'CLAIMED' || present(row.claimed_by_user_id) || present(row.claimed_at)) return 'signed_up';
  if (status === 'EXPIRED') return 'expired';
  if (status && !['ACTIVE', 'AVAILABLE', 'ASSIGNED', 'INVITED_UNCLAIMED', 'VERIFIED_UNCLAIMED'].includes(status)) return 'unknown';
  if (present(row.sent_to_email) || present(row.sent_to_name) || status === 'ASSIGNED') return 'assigned';
  return 'available';
}

const POOL_COLUMNS = `bi.id, bi.code, bi.sent_to_name, bi.sent_to_email, bi.recipient_metadata,
  bi.claimed_by_user_id, bi.claimed_at, bi.max_uses, bi.uses_count, bi.created_at,
  bi.last_emailed_at, bi.last_email_error, claimer.email AS claimed_by_email`;

const FOUNDER_BETA_COUNT = 10;

/** Keeps exactly 10 Founder beta codes in beta_invites. Returns the full set. */
async function ensureFounderBetaCodes(db, createdBy, { readOnly = false } = {}) {
  if (!readOnly) {
    await ensureBetaInviteTables(db);
    const existing = await db.query(
      `SELECT COUNT(*)::int AS n FROM beta_invites WHERE recipient_metadata->>'pool' = 'founder'`
    );
    const missing = FOUNDER_BETA_COUNT - existing.rows[0].n;
    if (missing > 0) {
      await createTargetedInvites(db, {
        count: missing,
        prefix: 'FOUNDER',
        meta: { pool: 'founder', letter: 'founder', cohort: 'founder' },
        maxUses: 1,
        createdBy: createdBy || 'founder'
      });
    }
  }
  const { accountTypeFromResolvedUsers } = require('./accountType');
  const mapFounderRows = (resultRows) => resultRows.map((row) => {
    const claimedUser = row.claimed_by_user_id != null
      ? {
        id: row.claimed_by_user_id,
        email: row.claimed_by_email,
        is_beta_tester: row.claimed_is_beta_tester,
        pricing_tier: row.claimed_pricing_tier,
        cohort_authorized_tier: row.claimed_cohort_authorized_tier
      }
      : null;
    const assignedUser = row.assigned_user_id != null
      ? {
        id: row.assigned_user_id,
        email: row.assigned_user_email,
        is_beta_tester: row.assigned_is_beta_tester,
        pricing_tier: row.assigned_pricing_tier,
        cohort_authorized_tier: row.assigned_cohort_authorized_tier
      }
      : null;
    const resolved = claimedUser || assignedUser;
    return {
      ...row,
      status: founderInviteStatus(row),
      account_type: accountTypeFromResolvedUsers(claimedUser, assignedUser),
      resolved_user_id: resolved ? resolved.id : null,
      is_beta_tester: resolved ? !!resolved.is_beta_tester : null,
      pricing_tier: resolved ? (resolved.pricing_tier || null) : null,
      cohort_authorized_tier: resolved ? (resolved.cohort_authorized_tier || null) : null
    };
  });

  const fullSql =
    `SELECT bi.id, bi.code, bi.sent_to_name, bi.sent_to_email, bi.recipient_metadata,
            bi.claimed_by_user_id, bi.claimed_at, bi.max_uses, bi.uses_count, bi.created_at,
            claimer.email AS claimed_by_email,
            claimer.is_beta_tester AS claimed_is_beta_tester,
            claimer.pricing_tier AS claimed_pricing_tier,
            COALESCE(claimer.cohort_authorized_tier, 'NONE') AS claimed_cohort_authorized_tier,
            assignee.id AS assigned_user_id,
            assignee.email AS assigned_user_email,
            assignee.is_beta_tester AS assigned_is_beta_tester,
            assignee.pricing_tier AS assigned_pricing_tier,
            COALESCE(assignee.cohort_authorized_tier, 'NONE') AS assigned_cohort_authorized_tier
     FROM beta_invites bi
     LEFT JOIN users claimer ON claimer.id = bi.claimed_by_user_id
     LEFT JOIN users assignee
       ON bi.claimed_by_user_id IS NULL
      AND bi.sent_to_email IS NOT NULL
      AND LOWER(assignee.email) = LOWER(bi.sent_to_email)
     WHERE bi.recipient_metadata->>'pool' = 'founder'
     ORDER BY bi.id ASC
     LIMIT ${FOUNDER_BETA_COUNT}`;
  try {
    const rows = await db.query(fullSql);
    return mapFounderRows(rows.rows);
  } catch (err) {
    if (!/cohort|pricing_tier|is_beta/i.test(err.message || '')) throw err;
    const rows = await db.query(
      `SELECT bi.id, bi.code, bi.sent_to_name, bi.sent_to_email, bi.recipient_metadata,
              bi.claimed_by_user_id, bi.claimed_at, bi.max_uses, bi.uses_count, bi.created_at,
              claimer.email AS claimed_by_email,
              claimer.is_beta_tester AS claimed_is_beta_tester,
              assignee.id AS assigned_user_id,
              assignee.email AS assigned_user_email,
              assignee.is_beta_tester AS assigned_is_beta_tester
       FROM beta_invites bi
       LEFT JOIN users claimer ON claimer.id = bi.claimed_by_user_id
       LEFT JOIN users assignee
         ON bi.claimed_by_user_id IS NULL
        AND bi.sent_to_email IS NOT NULL
        AND LOWER(assignee.email) = LOWER(bi.sent_to_email)
       WHERE bi.recipient_metadata->>'pool' = 'founder'
       ORDER BY bi.id ASC
       LIMIT ${FOUNDER_BETA_COUNT}`
    );
    return mapFounderRows(rows.rows);
  }
}

/** Tops the shared admin pool up to ADMIN_POOL_SIZE codes. Returns how many were added. */
async function ensureAdminPool(db, adminUserId) {
  await ensureBetaInviteTables(db);
  const existing = await db.query(
    `SELECT COUNT(*)::int AS n FROM beta_invites WHERE recipient_metadata->>'pool' = 'admin'`
  );
  const missing = ADMIN_POOL_SIZE - existing.rows[0].n;
  if (missing <= 0) return 0;
  const created = await createTargetedInvites(db, {
    count: missing,
    meta: { pool: 'admin' },
    maxUses: 1,
    createdByUserId: adminUserId || null
  });
  return created.length;
}

async function listAdminPool(db) {
  const result = await db.query(
    `SELECT ${POOL_COLUMNS}
     FROM beta_invites bi
     LEFT JOIN users claimer ON claimer.id = bi.claimed_by_user_id
     WHERE bi.recipient_metadata->>'pool' = 'admin'
     ORDER BY bi.id ASC`
  );
  return result.rows.map((row) => ({ ...row, status: inviteStatus(row) }));
}

/**
 * How many people a member's own referral code has brought in this calendar month,
 * and how many it can still bring in. Admin accounts have no monthly limit.
 */
async function memberReferralUsage(db, user) {
  await ensureBetaInviteTables(db);
  const { userIsAdminAccount } = require('../config/adminAccess');
  const used = await db.query(
    `SELECT COUNT(*)::int AS n FROM beta_referral_signups
     WHERE referrer_user_id = $1 AND created_at >= date_trunc('month', NOW())`,
    [user.id]
  );
  const unlimited = userIsAdminAccount(user);
  const usedThisMonth = used.rows[0].n;
  return {
    limit: unlimited ? null : MEMBER_MONTHLY_REFERRALS,
    usedThisMonth,
    remaining: unlimited ? Infinity : Math.max(0, MEMBER_MONTHLY_REFERRALS - usedThisMonth)
  };
}

/** Matches a code against members' own referral codes. Returns null when no member has it. */
async function findMemberReferralInvite(db, rawCode) {
  const code = normalizeInviteCodeInput(rawCode);
  if (!code || !db) return null;
  const found = await db.query(
    `SELECT id, email, is_admin, referral_code FROM users WHERE UPPER(referral_code) = $1 LIMIT 1`,
    [code]
  );
  if (!found.rows[0]) return null;
  const usage = await memberReferralUsage(db, found.rows[0]);
  return { user: found.rows[0], ...usage };
}

/**
 * Puts a name and email on an unused code from the given pool.
 * Picks the next available code when inviteId is not given.
 */
async function assignPoolInvite(db, { pool, ownerUserId, inviteId, name, email }) {
  const params = [pool];
  let where = `recipient_metadata->>'pool' = $1 AND claimed_by_user_id IS NULL AND uses_count < max_uses`;
  if (ownerUserId) {
    params.push(ownerUserId);
    where += ` AND created_by_user_id = $${params.length}`;
  }
  if (inviteId) {
    params.push(inviteId);
    where += ` AND id = $${params.length}`;
  } else {
    where += ' AND sent_to_email IS NULL';
  }
  params.push(name ? String(name).trim() : null, String(email).trim().toLowerCase());
  const nameParam = `$${params.length - 1}`;
  const emailParam = `$${params.length}`;
  const updated = await db.query(
    `UPDATE beta_invites
     SET sent_to_name = ${nameParam}, sent_to_email = ${emailParam}
     WHERE id = (
       SELECT id FROM beta_invites WHERE ${where}
       ORDER BY id ASC LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, code, sent_to_name, sent_to_email`,
    params
  );
  return updated.rows[0] || null;
}

function mapInviteCode(row) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    status: row.status,
    createdBy: row.created_by,
    usedBy: row.used_by,
    createdAt: row.created_at,
    usedAt: row.used_at,
    assignedName: row.assigned_name || null,
    assignedEmail: row.assigned_email || null,
    assignedAt: row.assigned_at || null
  };
}

async function ensureInviteCodeTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS invite_codes (
      id SERIAL PRIMARY KEY,
      code VARCHAR(64) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
      created_by VARCHAR(255) NOT NULL,
      used_by VARCHAR(255),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      used_at TIMESTAMPTZ,
      CONSTRAINT invite_codes_status_chk CHECK (status IN ('ACTIVE', 'USED', 'REVOKED'))
    )
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS invite_codes_code_uidx
      ON invite_codes (UPPER(code))
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS invite_codes_status_idx
      ON invite_codes (status)
  `);
  // Assignment fields so Prime 100 codes can be reserved like Founder codes.
  await db.query(`ALTER TABLE invite_codes ADD COLUMN IF NOT EXISTS assigned_name VARCHAR(255)`);
  await db.query(`ALTER TABLE invite_codes ADD COLUMN IF NOT EXISTS assigned_email VARCHAR(255)`);
  await db.query(`ALTER TABLE invite_codes ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ`);
}

async function assignInviteCodeRecipient(db, rawCode, { name, email, onlyUnassigned = false } = {}) {
  const code = normalizeInviteCodeInput(rawCode);
  if (isLaunchInviteCode(code)) {
    return { ok: false, error: LAUNCH_INVITE_ERROR };
  }
  await ensureInviteCodeTable(db);
  const emailValue = email ? String(email).trim().toLowerCase() : null;
  if (!code || !emailValue || !emailValue.includes('@')) {
    return { ok: false, error: 'Enter a valid email for that code.' };
  }
  const existing = await findInviteCode(db, code);
  if (!existing) {
    return { ok: false, error: 'Invite code not found.' };
  }
  if (existing.status !== INVITE_STATUS.ACTIVE) {
    return {
      ok: false,
      error: existing.status === INVITE_STATUS.USED
        ? `Code ${existing.code} was already used and cannot be reassigned.`
        : `Code ${existing.code} is ${String(existing.status || '').toLowerCase()} and cannot be assigned.`
    };
  }
  if (existing.assignedEmail && existing.assignedEmail !== emailValue) {
    return {
      ok: false,
      error: `Code ${existing.code} is already assigned to ${existing.assignedEmail}. Pick another code.`
    };
  }
  const nameValue = name ? String(name).trim() : (existing.assignedName || null);
  const result = await db.query(
    `UPDATE invite_codes
     SET assigned_name = COALESCE($2, assigned_name),
         assigned_email = $3,
         assigned_at = COALESCE(assigned_at, NOW())
     WHERE UPPER(code) = $1
       AND UPPER(code) LIKE 'P100-%'
       AND status = 'ACTIVE'
       AND (assigned_email IS NULL OR LOWER(assigned_email) = $3)
       AND ($4::boolean = FALSE OR (
         assigned_email IS NULL
         AND (assigned_name IS NULL OR assigned_name !~ '[^[:space:]]')
       ))
     RETURNING id, code, status, created_by, used_by, created_at, used_at,
               assigned_name, assigned_email, assigned_at`,
    [code, nameValue, emailValue, Boolean(onlyUnassigned)]
  );
  if (!result.rows[0]) {
    return { ok: false, error: `Code ${code} could not be assigned. It may already be reserved.` };
  }
  return { ok: true, invite: mapInviteCode(result.rows[0]) };
}

/**
 * Take an unused Prime 100 code back from the person it was assigned to.
 * Clears assignment so the same ACTIVE code can be emailed again.
 * Used codes are left alone. The redeemer's account is not changed.
 */
async function recallAssignedInviteCode(db, rawCode) {
  const code = normalizeInviteCodeInput(rawCode);
  if (isLaunchInviteCode(code)) {
    return { ok: false, status: 409, error: LAUNCH_INVITE_ERROR };
  }
  await ensureInviteCodeTable(db);
  if (!code) {
    return { ok: false, status: 400, error: 'Code is required.' };
  }
  const existing = await findInviteCode(db, code);
  if (!existing) {
    return { ok: false, status: 404, error: 'Invite code not found.' };
  }
  if (existing.status === INVITE_STATUS.USED) {
    return {
      ok: false,
      status: 409,
      used: true,
      error: `Code ${existing.code} is already used. Recall does not change that person's account, and a used code cannot be recalled.`
    };
  }
  if (existing.status !== INVITE_STATUS.ACTIVE) {
    return {
      ok: false,
      status: 409,
      error: `Code ${existing.code} is ${String(existing.status || '').toLowerCase()} and cannot be recalled.`
    };
  }
  const previousEmail = existing.assignedEmail || null;
  const previousName = existing.assignedName || null;
  if (!previousEmail && !previousName) {
    return {
      ok: true,
      alreadyAvailable: true,
      code: existing.code,
      previousEmail: null,
      previousName: null,
      invite: existing
    };
  }
  const result = await db.query(
    `UPDATE invite_codes
     SET assigned_name = NULL,
         assigned_email = NULL,
         assigned_at = NULL
     WHERE UPPER(code) = $1
       AND UPPER(code) LIKE 'P100-%'
       AND status = 'ACTIVE'
     RETURNING id, code, status, created_by, used_by, created_at, used_at,
               assigned_name, assigned_email, assigned_at`,
    [code]
  );
  if (!result.rows[0]) {
    return { ok: false, status: 409, error: `Code ${code} could not be recalled.` };
  }
  return {
    ok: true,
    alreadyAvailable: false,
    code: existing.code,
    previousEmail,
    previousName,
    invite: mapInviteCode(result.rows[0])
  };
}

/**
 * Take an unused Founder code back from the person it was sent to.
 * Clears sent_to_* so the same unclaimed code can be emailed again.
 * signed_up codes are left alone. The claimer's account is not changed.
 */
async function recallAssignedFounderCode(db, rawCode) {
  await ensureBetaInviteTables(db);
  const code = normalizeInviteCodeInput(rawCode);
  if (!code) {
    return { ok: false, status: 400, error: 'Code is required.' };
  }
  const found = await db.query(
    `SELECT id, code, sent_to_name, sent_to_email, claimed_by_user_id, claimed_at,
            uses_count, max_uses, recipient_metadata
     FROM beta_invites
     WHERE UPPER(code) = $1
     LIMIT 1`,
    [code]
  );
  const row = found.rows[0];
  if (!row) {
    return { ok: false, status: 404, error: 'Founder code not found.' };
  }
  const meta = parseMeta(row.recipient_metadata);
  const founderPool = meta && (meta.pool === 'founder' || meta.letter === 'founder' || meta.cohort === 'founder');
  if (!founderPool && !/^FOUNDER/i.test(row.code)) {
    return { ok: false, status: 404, error: 'That code is not a Founder Beta code.' };
  }
  const displayStatus = founderInviteStatus(row);
  if (['signed_up', 'partially_used'].includes(displayStatus)) {
    return {
      ok: false,
      status: 409,
      used: true,
      error: `Code ${row.code} is already signed up. Recall does not change that person's account, and a used Founder code cannot be recalled.`
    };
  }
  if (!['available', 'assigned'].includes(displayStatus)) {
    return {
      ok: false,
      status: 409,
      error: `Code ${row.code} is ${displayStatus} and cannot be recalled.`
    };
  }
  const previousEmail = row.sent_to_email || null;
  const previousName = row.sent_to_name || null;
  if (!previousEmail && !previousName) {
    return {
      ok: true,
      alreadyAvailable: true,
      code: row.code,
      previousEmail: null,
      previousName: null
    };
  }
  const updated = await db.query(
    `UPDATE beta_invites
     SET sent_to_name = NULL,
         sent_to_email = NULL
     WHERE id = $1
       AND ${FOUNDER_ACTIONABLE_SQL}
     RETURNING id, code, sent_to_name, sent_to_email, claimed_by_user_id, uses_count, max_uses`,
    [row.id]
  );
  if (!updated.rows[0]) {
    return {
      ok: false,
      status: 409,
      used: true,
      error: `Code ${row.code} is already signed up. Recall does not change that person's account, and a used Founder code cannot be recalled.`
    };
  }
  return {
    ok: true,
    alreadyAvailable: false,
    code: row.code,
    previousEmail,
    previousName
  };
}

/** Next ACTIVE Prime 100 code that has not been reserved for someone yet. */
async function findNextUnassignedInviteCode(db) {
  await ensureInviteCodeTable(db);
  const found = await db.query(
    `SELECT id, code, status, created_by, used_by, created_at, used_at,
            assigned_name, assigned_email, assigned_at
     FROM invite_codes
     WHERE status = 'ACTIVE'
       AND UPPER(code) LIKE 'P100-%'
       AND assigned_email IS NULL
       AND (assigned_name IS NULL OR assigned_name !~ '[^[:space:]]')
     ORDER BY id ASC
     LIMIT 1`
  );
  return mapInviteCode(found.rows[0]);
}

function formatInviteCode(prefix = INVITE_CODE_PREFIX) {
  const safePrefix = String(prefix || INVITE_CODE_PREFIX).toUpperCase();
  return `${safePrefix}-${randomSegment(4)}-${randomSegment(4)}`;
}

/**
 * Generate unique invite codes and save them under the current admin.
 * Format: `${prefix}-XXXX-XXXX` (default P100-XXXX-XXXX).
 * All administrators share this list; createdBy records who generated the batch.
 */
async function generateInviteCodes(db, count = 100, prefix = INVITE_CODE_PREFIX, createdBy) {
  if (typeof db === 'number') {
    createdBy = prefix;
    prefix = count;
    count = db;
    db = null;
  }
  if (!db || typeof db.query !== 'function') {
    throw new Error('generateInviteCodes requires a database connection.');
  }

  await ensureInviteCodeTable(db);
  const n = Math.max(1, Math.min(parseInt(count, 10) || 100, 500));
  const prefixValue = String(prefix || INVITE_CODE_PREFIX).toUpperCase();
  if (prefixValue === LAUNCH_INVITE_CODE_PREFIX || isLaunchInviteCode(`${prefixValue}-X`)) {
    const err = new Error(LAUNCH_INVITE_ERROR);
    err.status = 400;
    throw err;
  }
  const createdByValue = createdBy == null || createdBy === '' ? 'admin' : String(createdBy);
  const created = [];
  const inBatch = new Set();

  while (created.length < n) {
    let code = null;
    for (let attempt = 0; attempt < 24; attempt++) {
      const candidate = formatInviteCode(prefixValue);
      if (!inBatch.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      throw new Error('Failed to generate a unique invite code after multiple attempts.');
    }
    inBatch.add(code);
    try {
      const result = await db.query(
        `INSERT INTO invite_codes (code, status, created_by)
         VALUES ($1, 'ACTIVE', $2)
         RETURNING id, code, status, created_by, used_by, created_at, used_at`,
        [code, createdByValue]
      );
      created.push(mapInviteCode(result.rows[0]));
    } catch (err) {
      inBatch.delete(code);
      if (err && err.code === '23505') continue;
      throw err;
    }
  }
  return created;
}

function normalizeInviteCodeInput(rawCode) {
  // Email / mobile paste often includes zero-width chars, fancy dashes, or newlines.
  return String(rawCode || '')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .trim()
    .toUpperCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

async function findInviteCode(db, rawCode) {
  const code = normalizeInviteCodeInput(rawCode);
  if (!code || !db || isLaunchInviteCode(code)) return null;
  try {
    const found = await db.query(
      `SELECT id, code, status, created_by, used_by, created_at, used_at,
              assigned_name, assigned_email, assigned_at
       FROM invite_codes
       WHERE UPPER(code) = $1
       LIMIT 1`,
      [code]
    );
    return mapInviteCode(found.rows[0]);
  } catch (err) {
    if (err && err.code === '42P01') return null;
    throw err;
  }
}

async function findActiveInviteCode(db, rawCode) {
  const row = await findInviteCode(db, rawCode);
  if (!row || row.status !== INVITE_STATUS.ACTIVE) return null;
  return row;
}

async function redeemInviteCode(db, rawCode, usedBy) {
  const code = normalizeInviteCodeInput(rawCode);
  if (isLaunchInviteCode(code)) return null;
  const usedByValue = usedBy == null ? null : String(usedBy);
  const result = await db.query(
    `UPDATE invite_codes
     SET status = 'USED',
         used_by = $2,
         used_at = NOW()
     WHERE UPPER(code) = $1
       AND UPPER(code) NOT LIKE 'FIN-REV-%'
       AND status = 'ACTIVE'
     RETURNING id, code, status, created_by, used_by, created_at, used_at,
               assigned_name, assigned_email, assigned_at`,
    [code, usedByValue]
  );
  return mapInviteCode(result.rows[0]);
}

async function listInviteCodes(db, status) {
  await ensureInviteCodeTable(db);
  const params = [];
  let where = "WHERE UPPER(code) LIKE 'P100-%'";
  if (status) {
    params.push(String(status).toUpperCase());
    where += ' AND status = $1';
  }
  const result = await db.query(
    `SELECT id, code, status, created_by, used_by, created_at, used_at,
            assigned_name, assigned_email, assigned_at
     FROM invite_codes
     ${where}
     ORDER BY id ASC`,
    params
  );
  return result.rows.map(mapInviteCode);
}

async function listActiveInviteCodes(db) {
  return listInviteCodes(db, INVITE_STATUS.ACTIVE);
}

// Read-only listing for admin GET requests. Never creates tables or codes.
async function readInviteCodes(db) {
  try {
    const result = await db.query(
      `SELECT id, code, status, created_by, used_by, created_at, used_at,
              to_jsonb(ic)->>'assigned_name' AS assigned_name,
              to_jsonb(ic)->>'assigned_email' AS assigned_email,
              to_jsonb(ic)->>'assigned_at' AS assigned_at
       FROM invite_codes ic
       WHERE UPPER(code) LIKE 'P100-%'
       ORDER BY id ASC`
    );
    return result.rows.map(mapInviteCode);
  } catch (err) {
    if (err && err.code === '42P01') return [];
    throw err;
  }
}

async function readFounderBetaCodes(db) {
  try {
    return await ensureFounderBetaCodes(db, null, { readOnly: true });
  } catch (err) {
    if (err && err.code === '42P01') return [];
    throw err;
  }
}

function mapPrime100BetaInvite(row) {
  const meta = parseMeta(row && row.recipient_metadata);
  const claimed = inviteIsClaimed(row);
  const assignedEmail = row.sent_to_email || null;
  const assignedName = row.sent_to_name || null;
  return {
    id: row.id,
    betaInviteId: row.id,
    code: row.code,
    status: claimed ? INVITE_STATUS.USED : INVITE_STATUS.ACTIVE,
    inviteStatus: claimed ? INVITE_STATUS.USED : INVITE_STATUS.ACTIVE,
    source: 'beta_invites',
    recoveredFromResend: meta.recovered_from_resend === true,
    recipient_metadata: row.recipient_metadata || {},
    assignedName,
    assignedEmail,
    assignedAt: null,
    sent_to_name: assignedName,
    sent_to_email: assignedEmail,
    usedBy: row.claimed_by_user_id != null ? String(row.claimed_by_user_id) : null,
    claimed_by_user_id: row.claimed_by_user_id || null,
    claimed_at: row.claimed_at || null,
    claimed_by_email: row.claimed_by_email || null,
    uses_count: row.uses_count,
    max_uses: row.max_uses,
    createdAt: row.created_at,
    usedAt: row.claimed_at || null,
    last_emailed_at: row.last_emailed_at || null
  };
}

// Read-only. Recovered and targeted P100 codes live in beta_invites, not invite_codes.
async function readPrime100BetaInvites(db) {
  try {
    const result = await db.query(
      `SELECT bi.id, bi.code, bi.sent_to_name, bi.sent_to_email, bi.recipient_metadata,
              bi.claimed_by_user_id, bi.claimed_at, bi.max_uses, bi.uses_count, bi.created_at,
              bi.last_emailed_at, bi.last_email_error, claimer.email AS claimed_by_email
         FROM beta_invites bi
         LEFT JOIN users claimer ON claimer.id = bi.claimed_by_user_id
        WHERE UPPER(bi.code) LIKE 'P100-%'
          AND UPPER(bi.code) NOT LIKE 'FIN-REV-%'
          AND COALESCE(bi.recipient_metadata->>'pool', '') NOT IN ('founder', 'member')
        ORDER BY bi.id ASC`
    );
    return result.rows.map(mapPrime100BetaInvite);
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '42703')) return [];
    throw err;
  }
}

/**
 * Recall an unused assigned Prime 100 code stored in beta_invites.
 * Used / claimed codes are refused. The person's account is not changed.
 * Does not copy the row into invite_codes.
 */
async function recallAssignedPrime100BetaInvite(db, rawCode) {
  const code = normalizeInviteCodeInput(rawCode);
  if (!code) return { ok: false, status: 400, error: 'Code is required.' };
  if (isLaunchInviteCode(code)) {
    return { ok: false, status: 409, error: LAUNCH_INVITE_ERROR };
  }
  let found;
  try {
    found = await db.query(
      `SELECT id, code, sent_to_name, sent_to_email, claimed_by_user_id, claimed_at,
              uses_count, max_uses, recipient_metadata
         FROM beta_invites
        WHERE UPPER(code) = $1
        LIMIT 1`,
      [code]
    );
  } catch (err) {
    if (err && err.code === '42P01') {
      return { ok: false, status: 404, error: 'Invite code not found.' };
    }
    throw err;
  }
  const row = found.rows[0];
  if (!row || !/^P100-/i.test(row.code)) {
    return { ok: false, status: 404, error: 'Invite code not found.' };
  }
  const displayStatus = founderInviteStatus(row);
  if (['signed_up', 'partially_used'].includes(displayStatus)) {
    return {
      ok: false,
      status: 409,
      used: true,
      error: `Code ${row.code} is already used. Recall does not change that person's account, and a used code cannot be recalled.`
    };
  }
  if (!['available', 'assigned'].includes(displayStatus)) {
    return {
      ok: false,
      status: 409,
      error: `Code ${row.code} is ${displayStatus} and cannot be recalled.`
    };
  }
  const previousEmail = row.sent_to_email || null;
  const previousName = row.sent_to_name || null;
  if (!previousEmail && !previousName) {
    return {
      ok: true,
      alreadyAvailable: true,
      code: row.code,
      previousEmail: null,
      previousName: null,
      source: 'beta_invites'
    };
  }
  const updated = await db.query(
    `UPDATE beta_invites
        SET sent_to_name = NULL,
            sent_to_email = NULL
      WHERE id = $1
        AND claimed_by_user_id IS NULL
        AND COALESCE(uses_count, 0) <= 0
      RETURNING id, code, sent_to_name, sent_to_email, claimed_by_user_id, uses_count, max_uses`,
    [row.id]
  );
  if (!updated.rows[0]) {
    return { ok: false, status: 409, error: `Code ${code} could not be recalled.` };
  }
  return {
    ok: true,
    alreadyAvailable: false,
    code: row.code,
    previousEmail,
    previousName,
    source: 'beta_invites'
  };
}

/**
 * Keep one shared list of 100 ACTIVE codes for every administrator.
 * Tops up used codes; does not create a second private list per admin.
 */
async function ensureSharedInvitePool(db, createdBy, size = ADMIN_POOL_SIZE) {
  await ensureInviteCodeTable(db);
  const existing = await db.query(
    `SELECT COUNT(*)::int AS n FROM invite_codes WHERE status = 'ACTIVE' AND UPPER(code) LIKE 'P100-%'`
  );
  const missing = Math.max(0, size - existing.rows[0].n);
  let created = [];
  if (missing > 0) {
    created = await generateInviteCodes(db, missing, INVITE_CODE_PREFIX, createdBy);
  }
  const codes = await listInviteCodes(db);
  return { created, codes };
}

async function recordInviteEmailResult(db, inviteId, result) {
  if (!inviteId) return;
  try {
    await db.query(
      `UPDATE beta_invites
       SET last_emailed_at = CASE WHEN $2::boolean THEN NOW() ELSE last_emailed_at END,
           last_email_error = $3
       WHERE id = $1`,
      [inviteId, !!result.sent, result.sent ? null : (result.error || 'Send failed')]
    );
  } catch (err) {
    console.warn('Could not record beta invite email status:', err.message);
  }
}

module.exports = {
  generateInviteCode,
  generateInviteCodes,
  formatInviteCode,
  normalizeInviteCodeInput,
  parseMeta,
  parseRecipientMetadata,
  csvEscape,
  invitesToCsv,
  createTargetedInvites,
  createMasterAdminCode,
  findActiveBetaInvite,
  findActiveCohortInvite,
  bindCohortInviteToUser,
  ensureBetaInviteTables,
  ensureInviteCodeTable,
  ensureUsersInviteMetadata,
  findInviteCode,
  findActiveInviteCode,
  findNextUnassignedInviteCode,
  assignInviteCodeRecipient,
  recallAssignedInviteCode,
  recallAssignedFounderCode,
  recallAssignedPrime100BetaInvite,
  readPrime100BetaInvites,
  mapPrime100BetaInvite,
  redeemInviteCode,
  listInviteCodes,
  listActiveInviteCodes,
  readInviteCodes,
  readFounderBetaCodes,
  FOUNDER_ACTIONABLE_SQL,
  ensureSharedInvitePool,
  mapInviteCode,
  ADMIN_POOL_SIZE,
  MEMBER_MONTHLY_REFERRALS,
  INVITE_CODE_PREFIX,
  isLaunchInviteCode,
  LAUNCH_INVITE_ERROR,
  INVITE_STATUS,
  INVALID_INVITE_ERROR,
  betaInviteOnly,
  currentInviteMonth,
  inviteIsClaimed,
  inviteStatus,
  ensureAdminPool,
  ensureFounderBetaCodes,
  FOUNDER_BETA_COUNT,
  listAdminPool,
  memberReferralUsage,
  findMemberReferralInvite,
  assignPoolInvite,
  recordInviteEmailResult
};
