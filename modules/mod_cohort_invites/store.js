'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TERMS_VERSION, SEAT_LIMIT, buildCohortPacket } = require('./packets');

let tablesReady = false;

function schemaSql() {
  return fs.readFileSync(path.join(__dirname, '..', '..', 'db', '003_cohort_invite_signatures.sql'), 'utf8');
}

async function ensureTables(db) {
  if (tablesReady) return;
  try {
    // Neon poolers are unreliable with multi-statement queries; run one DDL at a time.
    const statements = schemaSql()
      .split(';')
      .map((part) => part.replace(/--[^\n]*/g, '').trim())
      .filter(Boolean);
    for (const statement of statements) {
      await db.query(statement);
    }
    // Idempotent column backfill if an older partial table already exists.
    await db.query(`
      ALTER TABLE cohort_agreements_signed
        ADD COLUMN IF NOT EXISTS full_legal_name VARCHAR(255),
        ADD COLUMN IF NOT EXISTS signer_email VARCHAR(255),
        ADD COLUMN IF NOT EXISTS matrix_or_wallet_ref VARCHAR(255),
        ADD COLUMN IF NOT EXISTS agreement_version VARCHAR(32),
        ADD COLUMN IF NOT EXISTS agreement_text TEXT,
        ADD COLUMN IF NOT EXISTS signature_text VARCHAR(255),
        ADD COLUMN IF NOT EXISTS accepted_terms BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS accepted_audit_forfeiture BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS accepted_team_retention BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS accepted_automode_fee_carveout BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64),
        ADD COLUMN IF NOT EXISTS user_agent TEXT,
        ADD COLUMN IF NOT EXISTS owner_copy_sent_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS signer_copy_sent_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    `);
    await db.query(`
      ALTER TABLE cohort_invites
        ADD COLUMN IF NOT EXISTS welcome_letter_version VARCHAR(32) NOT NULL DEFAULT '2026-12-v4',
        ADD COLUMN IF NOT EXISTS agreement_version VARCHAR(32) NOT NULL DEFAULT '2026-12-v4',
        ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ADD COLUMN IF NOT EXISTS signed_at TIMESTAMPTZ
    `);
    await require('../../lib/cohortNormalization').ensureClaimedCohortStatus(db);
    tablesReady = true;
  } catch (err) {
    tablesReady = false;
    throw err;
  }
}

function normalizeCohort(value) {
  const key = String(value || '').trim().toUpperCase();
  if (key === 'PRIME_100') return 'PRIME100';
  return key === 'FOUNDER' || key === 'PRIME100' ? key : null;
}

function makeCode(cohort) {
  const prefix = cohort === 'FOUNDER' ? 'FND' : 'P100';
  return `${prefix}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

async function seatCounts(db, cohort) {
  const result = await db.query(
    `SELECT COUNT(*)::int AS signed_count
     FROM cohort_agreements_signed
     WHERE cohort_type = $1`,
    [cohort]
  );
  const signed = result.rows[0] ? result.rows[0].signed_count : 0;
  const limit = SEAT_LIMIT[cohort];
  return {
    seatLimit: limit,
    seatsSigned: signed,
    seatsLocked: signed,
    seatsRemaining: Math.max(0, limit - signed)
  };
}

async function createOrRotateInvite(db, { cohort, email, name, createdByUserId }) {
  await ensureTables(db);
  const counts = await seatCounts(db, cohort);
  if (counts.seatsRemaining < 1) {
    const error = new Error(cohort === 'FOUNDER'
      ? 'All 10 Founder seats are already signed.'
      : 'All 100 Prime 100 seats are already signed.');
    error.status = 409;
    throw error;
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const prior = await client.query(
      `SELECT id
       FROM cohort_invites
       WHERE LOWER(invited_email) = LOWER($1)
         AND cohort_type = $2
         AND status = 'PENDING'
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [email, cohort]
    );
    let code = makeCode(cohort);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const clash = await client.query(
        'SELECT 1 FROM cohort_invites WHERE UPPER(code) = UPPER($1) LIMIT 1',
        [code]
      );
      if (!clash.rows.length) break;
      code = makeCode(cohort);
    }
    const inserted = await client.query(
      `INSERT INTO cohort_invites
         (code, cohort_type, invited_name, invited_email, invited_by_user_id,
          status, welcome_letter_version, agreement_version)
       VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $6)
       RETURNING id, code, cohort_type, status, welcome_letter_version, agreement_version, created_at`,
      [code, cohort, name || null, email, createdByUserId || null, TERMS_VERSION]
    );
    const row = inserted.rows[0];
    if (prior.rows[0]) {
      await client.query(
        `UPDATE cohort_invites
         SET status = 'EXPIRED'
         WHERE id = $1`,
        [prior.rows[0].id]
      );
    }
    await client.query('COMMIT');
    return {
      invite: {
        id: row.id,
        code: row.code,
        cohort: row.cohort_type,
        cohort_type: row.cohort_type,
        status: row.status,
        terms_version: row.agreement_version,
        created_at: row.created_at
      },
      rotated: Boolean(prior.rows[0]),
      seats: counts
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* already closed */ }
    throw err;
  } finally {
    client.release();
  }
}

async function publicInviteView(db, code) {
  await ensureTables(db);
  const result = await db.query(
    `SELECT code, cohort_type, status, agreement_version, invited_name
     FROM cohort_invites
     WHERE UPPER(code) = UPPER($1)
     LIMIT 1`,
    [String(code || '').trim()]
  );
  if (!result.rows[0]) return null;
  const row = result.rows[0];
  const seats = await seatCounts(db, row.cohort_type);
  return {
    code: row.code,
    cohort: row.cohort_type,
    cohort_type: row.cohort_type,
    status: row.status,
    terms_version: row.agreement_version,
    invited_name: row.invited_name,
    ...seats
  };
}

function userCohortFromMeta(raw) {
  let meta = raw;
  if (typeof raw === 'string') {
    try { meta = JSON.parse(raw); } catch (_err) { meta = {}; }
  }
  meta = meta || {};
  const cohort = String(meta.cohort || '').trim().toUpperCase();
  if (cohort === 'FOUNDER' || cohort === 'PRIME100' || cohort === 'PRIME_100') {
    return cohort === 'PRIME_100' ? 'PRIME100' : cohort;
  }
  if (meta.pool === 'founder' || meta.letter === 'founder' || meta.role === 'founder') return 'FOUNDER';
  if (meta.pool === 'admin' || meta.letter === 'hundred' || cohort === '100') return 'PRIME100';
  return null;
}

async function cohortForUser(db, userId) {
  await ensureTables(db);
  const user = await db.query(
    'SELECT invite_metadata, is_admin, is_creator, email FROM users WHERE id = $1',
    [userId]
  );
  if (!user.rows[0]) return null;
  const { isAllowlistedAdminEmail } = require('../../config/adminAccess');
  const row = user.rows[0];
  if (row.is_admin === true || row.is_creator === true || isAllowlistedAdminEmail(row.email)) {
    return null;
  }
  const signed = await db.query(
    `SELECT cohort_type
     FROM cohort_agreements_signed
     WHERE user_id = $1
     ORDER BY CASE cohort_type WHEN 'FOUNDER' THEN 0 ELSE 1 END, id DESC
     LIMIT 1`,
    [userId]
  );
  if (signed.rows[0]) return normalizeCohort(signed.rows[0].cohort_type) || signed.rows[0].cohort_type;
  const pending = await db.query(
    `SELECT cohort_type
     FROM cohort_invites
     WHERE status IN ('PENDING', 'CLAIMED')
       AND (
         invited_by_user_id = $1
         OR LOWER(invited_email) = LOWER((SELECT email FROM users WHERE id = $1))
         OR (
           status = 'CLAIMED'
           AND id::text = (
             SELECT to_jsonb(u) -> 'invite_metadata' ->> 'cohortInviteId'
             FROM users u WHERE u.id = $1
           )
         )
       )
     ORDER BY CASE cohort_type WHEN 'FOUNDER' THEN 0 ELSE 1 END, id DESC
     LIMIT 1`,
    [userId]
  );
  if (pending.rows[0]) return normalizeCohort(pending.rows[0].cohort_type) || pending.rows[0].cohort_type;
  return userCohortFromMeta(row.invite_metadata);
}

async function hasSigned(db, userId, cohort) {
  await ensureTables(db);
  const result = await db.query(
    `SELECT 1
     FROM cohort_agreements_signed
     WHERE user_id = $1
       AND cohort_type = $2
       AND agreement_version = $3
     LIMIT 1`,
    [userId, cohort, TERMS_VERSION]
  );
  return result.rows.length > 0;
}

async function ensureReservedInvite(db, userId, requestedCohort) {
  await ensureTables(db);
  const cohort = normalizeCohort(requestedCohort) || requestedCohort;
  const user = await db.query('SELECT email, name FROM users WHERE id = $1', [userId]);
  if (!user.rows[0] || !user.rows[0].email) {
    const error = new Error('Account not found.');
    error.status = 404;
    throw error;
  }
  const email = String(user.rows[0].email).trim().toLowerCase();
  const existing = await db.query(
    `SELECT i.id, i.code, i.status
     FROM cohort_invites i
     WHERE (CASE WHEN UPPER(i.cohort_type) = 'PRIME_100' THEN 'PRIME100' ELSE i.cohort_type END) = $1
       AND i.status IN ('PENDING', 'CLAIMED')
       AND (
         LOWER(i.invited_email) = LOWER($2)
         OR (
           i.status = 'CLAIMED'
           AND i.id::text = (
             SELECT to_jsonb(u) -> 'invite_metadata' ->> 'cohortInviteId'
             FROM users u WHERE u.id = $3
           )
         )
       )
       AND (
         i.status <> 'CLAIMED'
         OR NOT EXISTS (
           SELECT 1 FROM users other
           WHERE other.id <> $3
             AND to_jsonb(other) -> 'invite_metadata' ->> 'cohortInviteId' = i.id::text
         )
       )
     ORDER BY
       CASE WHEN i.id::text = (
         SELECT to_jsonb(u) -> 'invite_metadata' ->> 'cohortInviteId'
         FROM users u WHERE u.id = $3
       ) THEN 0 ELSE 1 END,
       i.id DESC
     LIMIT 1`,
    [cohort, email, userId]
  );
  if (existing.rows[0]) return existing.rows[0];
  const signed = await db.query(
    `SELECT i.id, i.code, i.status
     FROM cohort_agreements_signed a
     JOIN cohort_invites i ON i.id = a.invite_id
     WHERE a.user_id = $1 AND a.cohort_type = $2
     ORDER BY a.id DESC
     LIMIT 1`,
    [userId, cohort]
  );
  if (signed.rows[0]) return signed.rows[0];
  let code = makeCode(cohort);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const clash = await db.query(
      'SELECT 1 FROM cohort_invites WHERE UPPER(code) = UPPER($1) LIMIT 1',
      [code]
    );
    if (!clash.rows.length) break;
    code = makeCode(cohort);
  }
  const inserted = await db.query(
    `INSERT INTO cohort_invites
       (code, cohort_type, invited_name, invited_email, invited_by_user_id,
        status, welcome_letter_version, agreement_version)
     VALUES ($1, $2, $3, $4, NULL, 'PENDING', $5, $5)
     RETURNING id, code, status`,
    [code, cohort, user.rows[0].name || null, email, TERMS_VERSION]
  );
  return inserted.rows[0];
}

async function signInvite(db, {
  code,
  userId,
  signerName,
  signerEmail,
  signature,
  acknowledgments,
  matrixOrWalletRef,
  ipAddress,
  userAgent
}) {
  await ensureTables(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const inviteResult = await client.query(
      `SELECT id, code, cohort_type, status, agreement_version, invited_name
       FROM cohort_invites
       WHERE UPPER(code) = UPPER($1)
       LIMIT 1
       FOR UPDATE`,
      [code]
    );
    const invite = inviteResult.rows[0];
    if (invite) invite.cohort_type = normalizeCohort(invite.cohort_type) || invite.cohort_type;
    if (!invite || invite.status === 'EXPIRED' || invite.status === 'REVOKED') {
      const error = new Error('This invite code is not active.');
      error.status = 404;
      throw error;
    }
    const existing = await client.query(
      `SELECT id FROM cohort_agreements_signed
       WHERE user_id = $1 AND cohort_type = $2 AND agreement_version = $3
       LIMIT 1`,
      [userId, invite.cohort_type, TERMS_VERSION]
    );
    if (existing.rows[0]) {
      await client.query('COMMIT');
      return { alreadySigned: true, cohort: invite.cohort_type, agreementId: existing.rows[0].id };
    }
    if (invite.status === 'SIGNED') {
      const error = new Error('This invite code is already signed.');
      error.status = 409;
      throw error;
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cohort-seat-${invite.cohort_type}`]);
    const countResult = await client.query(
      `SELECT COUNT(*)::int AS signed_count
       FROM cohort_invites
       WHERE cohort_type = $1 AND status = 'SIGNED'`,
      [invite.cohort_type]
    );
    const signedCount = countResult.rows[0] ? countResult.rows[0].signed_count : 0;
    if (signedCount >= SEAT_LIMIT[invite.cohort_type]) {
      const error = new Error(invite.cohort_type === 'FOUNDER'
        ? 'All 10 Founder seats are filled.'
        : 'All 100 Prime 100 seats are filled.');
      error.status = 409;
      throw error;
    }

    const base = (process.env.APP_BASE_URL || 'https://www.factsmoney.com').replace(/\/$/, '');
    const onboardingUrl = `${base}/cohort/join?code=${encodeURIComponent(invite.code)}`;
    const packet = buildCohortPacket({
      cohortType: invite.cohort_type,
      inviteCode: invite.code,
      recipientName: invite.invited_name || signerName,
      onboardingUrl
    });

    const inserted = await client.query(
      `INSERT INTO cohort_agreements_signed
         (invite_id, user_id, cohort_type, full_legal_name, signer_email, matrix_or_wallet_ref,
          agreement_version, agreement_text, signature_text,
          accepted_terms, accepted_audit_forfeiture, accepted_team_retention, accepted_automode_fee_carveout,
          ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        invite.id,
        userId,
        invite.cohort_type,
        signerName,
        signerEmail,
        matrixOrWalletRef || null,
        TERMS_VERSION,
        packet.agreementTextPlain,
        signature,
        acknowledgments.accepted_terms === true,
        acknowledgments.accepted_audit_forfeiture === true,
        acknowledgments.accepted_team_retention === true,
        acknowledgments.accepted_automode_fee_carveout === true,
        ipAddress || null,
        userAgent || null
      ]
    );
    const agreementId = inserted.rows[0].id;
    await client.query(
      `UPDATE cohort_invites
       SET status = 'SIGNED', signed_at = NOW()
       WHERE id = $1`,
      [invite.id]
    );
    const metaPayload = JSON.stringify({
      cohort: invite.cohort_type,
      pool: invite.cohort_type === 'FOUNDER' ? 'founder' : 'admin',
      letter: invite.cohort_type === 'FOUNDER' ? 'founder' : 'hundred',
      role: invite.cohort_type === 'FOUNDER' ? 'founder' : 'prime_100',
      cohortAgreementSigned: true,
      termsVersion: TERMS_VERSION
    });
    try {
      await client.query(
        `UPDATE users
         SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $2::jsonb,
             is_beta_tester = TRUE,
             cohort = $3,
             updated_at = NOW()
         WHERE id = $1`,
        [userId, metaPayload, invite.cohort_type]
      );
    } catch (userUpdateErr) {
      // Older hosts may lack cohort/updated_at until ensureUserAccountTypeColumns runs.
      if (!/column|does not exist|42703/i.test(String(userUpdateErr && userUpdateErr.message || ''))) {
        throw userUpdateErr;
      }
      await client.query(
        `UPDATE users
         SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $2::jsonb,
             is_beta_tester = TRUE
         WHERE id = $1`,
        [userId, metaPayload]
      );
    }
    await client.query('COMMIT');
    return {
      alreadySigned: false,
      agreementId,
      cohort: invite.cohort_type,
      code: invite.code,
      signerKey: `cohort-sign-${agreementId}-signer`,
      adminKey: `cohort-sign-${agreementId}-admin`
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* already closed */ }
    throw err;
  } finally {
    client.release();
  }
}

async function markCopiesSent(db, agreementId, { owner, signer }) {
  const sets = [];
  if (owner) sets.push('owner_copy_sent_at = NOW()');
  if (signer) sets.push('signer_copy_sent_at = NOW()');
  if (!sets.length) return;
  await db.query(
    `UPDATE cohort_agreements_signed SET ${sets.join(', ')} WHERE id = $1`,
    [agreementId]
  );
}

async function agreementCopy(db, agreementId) {
  const result = await db.query(
    `SELECT a.id, a.cohort_type, a.full_legal_name, a.signer_email, a.signature_text,
            a.agreement_text, a.agreement_version, a.signed_at, i.code
     FROM cohort_agreements_signed a
     JOIN cohort_invites i ON i.id = a.invite_id
     WHERE a.id = $1`,
    [agreementId]
  );
  if (!result.rows[0]) return null;
  const row = result.rows[0];
  return {
    id: row.id,
    cohort: row.cohort_type,
    signer_name: row.full_legal_name,
    signer_email: row.signer_email,
    typed_signature: row.signature_text,
    agreement_text: row.agreement_text,
    terms_version: row.agreement_version,
    signed_at: row.signed_at,
    code: row.code
  };
}

module.exports = {
  ensureTables,
  normalizeCohort,
  seatCounts,
  createOrRotateInvite,
  publicInviteView,
  userCohortFromMeta,
  cohortForUser,
  ensureReservedInvite,
  hasSigned,
  signInvite,
  markCopiesSent,
  agreementCopy
};
