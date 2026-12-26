'use strict';

const crypto = require('crypto');
const { buildCohortPacket } = require('./packets');
const {
  dispatchCohortInviteEmail,
  dispatchSignedAgreementCopies
} = require('./emailService');
const { ensureTables } = require('./store');
const { normalizeCohortName } = require('../../lib/cohortNormalization');

function claimedInviteId(raw) {
  let meta = raw;
  if (typeof raw === 'string') {
    try { meta = JSON.parse(raw); } catch (_err) { meta = {}; }
  }
  return meta && meta.cohortInviteId != null ? String(meta.cohortInviteId) : null;
}

function toSignedAtIso(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    let normalized = value.trim().replace(' ', 'T');
    normalized = normalized.replace(/([+-]\d{2})$/, '$1:00');
    if (!/(Z|[+-]\d{2}:\d{2})$/i.test(normalized)) normalized += 'Z';
    const parsed = new Date(normalized);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  if (value != null) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

function generateInviteCode(cohortType) {
  const prefix = cohortType === 'FOUNDER' ? 'FND' : 'P100';
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${suffix}`;
}

async function requireSignedCohortGate(pool, userId) {
  await ensureTables(pool);
  const id = Number(userId);
  if (!Number.isInteger(id) || id < 1) {
    return { allowed: true, ok: true, required: false };
  }

  // Also treat invite_metadata cohort seats as gated (signup from Founder / Prime 100 codes).
  const metaRes = await pool.query(
    'SELECT invite_metadata, email, is_admin, is_creator FROM users WHERE id = $1',
    [id]
  );
  if (!metaRes.rows[0]) return { allowed: true, ok: true, required: false };
  const { isAllowlistedAdminEmail } = require('../../config/adminAccess');
  const row = metaRes.rows[0];
  if (row.is_admin === true || row.is_creator === true || isAllowlistedAdminEmail(row.email)) {
    return { allowed: true, ok: true, required: false };
  }

  const invRes = await pool.query(
    `SELECT id, cohort_type, status
     FROM cohort_invites
     WHERE invited_by_user_id = $1
        OR LOWER(invited_email) = LOWER($2)
        OR id IN (
          SELECT invite_id FROM cohort_agreements_signed WHERE user_id = $1
        )
        OR (
          status = 'CLAIMED'
          AND id::text = $3
        )
     ORDER BY created_at DESC
     LIMIT 1`,
    [id, row.email, claimedInviteId(row.invite_metadata)]
  );

  let needsGate = invRes.rowCount > 0;
  let cohort = invRes.rows[0] ? normalizeCohortName(invRes.rows[0].cohort_type) : null;
  if (!needsGate) {
    const meta = row.invite_metadata && typeof row.invite_metadata === 'object'
      ? row.invite_metadata
      : (() => { try { return JSON.parse(row.invite_metadata || '{}'); } catch (_e) { return {}; } })();
    const c = String(meta.cohort || '').toUpperCase();
    if (meta.pool === 'founder' || meta.letter === 'founder' || c === 'FOUNDER') {
      needsGate = true;
      cohort = 'FOUNDER';
    } else if (meta.pool === 'admin' || meta.letter === 'hundred' || c === 'PRIME100' || c === 'PRIME_100' || c === '100') {
      needsGate = true;
      cohort = 'PRIME100';
    }
  }

  if (!needsGate) {
    return { allowed: true, ok: true, required: false };
  }

  const signedRes = await pool.query(
    `SELECT id, cohort_type
     FROM cohort_agreements_signed
     WHERE user_id = $1
       AND accepted_terms = TRUE
       AND accepted_audit_forfeiture = TRUE
       AND accepted_team_retention = TRUE
       AND accepted_automode_fee_carveout = TRUE
     LIMIT 1`,
    [id]
  );
  if (signedRes.rowCount === 0) {
    return {
      allowed: false,
      ok: false,
      required: true,
      cohort,
      status: 403,
      code: 'COHORT_AGREEMENT_REQUIRED',
      reason: 'Welcome letter and cohort agreement must be signed before completing onboarding or unlocking referral links.',
      error: 'Welcome letter and cohort agreement must be signed before completing onboarding or unlocking referral links.'
    };
  }
  return {
    allowed: true,
    ok: true,
    required: true,
    cohort: normalizeCohortName(signedRes.rows[0].cohort_type) || cohort
  };
}

async function handleSendCohortInvite(pool, req) {
  await ensureTables(pool);
  const body = req.body || {};
  const cohortType = normalizeCohortName(String(body.cohortType || body.cohort || body.cohort_type || '').trim().toUpperCase());
  const recipientEmail = String(body.recipientEmail || body.email || '').trim().toLowerCase();
  const recipientName = String(body.recipientName || body.name || '').trim() || null;
  if ((cohortType !== 'FOUNDER' && cohortType !== 'PRIME100') || !recipientEmail) {
    return { status: 400, json: { error: 'Valid cohortType (FOUNDER or PRIME100) and recipientEmail are required.' } };
  }
  const cap = cohortType === 'FOUNDER' ? 10 : 100;
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM cohort_agreements_signed WHERE cohort_type = $1`,
    [cohortType]
  );
  if (countRes.rows[0].cnt >= cap) {
    return { status: 409, json: { error: `${cohortType} seat cap (${cap}) has already been reached.` } };
  }
  const code = (body.customCode && String(body.customCode).trim().toUpperCase()) || generateInviteCode(cohortType);
  const { isLaunchInviteCode, LAUNCH_INVITE_ERROR } = require('../../lib/inviteCodes');
  if (isLaunchInviteCode(code)) {
    return { status: 400, json: { error: LAUNCH_INVITE_ERROR } };
  }
  const expiresDays = body.expiresInDays && Number(body.expiresInDays) > 0 ? Number(body.expiresInDays) : 14;
  const insertRes = await pool.query(
    `INSERT INTO cohort_invites (
       code, cohort_type, invited_name, invited_email, invited_by_user_id, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, NOW() + ($6 || ' days')::interval)
     RETURNING id, code, cohort_type, invited_name, invited_email, status, expires_at`,
    [code, cohortType, recipientName, recipientEmail, body.invitedByUserId || body.createdByUserId || null, String(expiresDays)]
  );
  const invite = insertRes.rows[0];
  const mailed = await dispatchCohortInviteEmail({
    inviteId: invite.id,
    code: invite.code,
    cohortType,
    recipientEmail,
    recipientName
  });
  return {
    status: 201,
    json: {
      ok: true,
      success: true,
      inviteId: invite.id,
      code: invite.code,
      cohortType: invite.cohort_type,
      cohort: invite.cohort_type,
      recipientEmail: invite.invited_email,
      expiresAt: invite.expires_at,
      emailSent: Boolean(mailed && mailed.sent),
      seatsRemaining: Math.max(0, cap - countRes.rows[0].cnt),
      message: mailed && mailed.sent
        ? `Sent the ${cohortType === 'FOUNDER' ? 'Founder' : 'Prime 100'} welcome letter and agreement.`
        : 'The code is ready, but the email did not send. Copy the code and try again.'
    }
  };
}

async function handleGetCohortInvite(pool, codeParam) {
  await ensureTables(pool);
  const code = String(codeParam || '').trim().toUpperCase();
  const invRes = await pool.query(
    `SELECT id, code, cohort_type, invited_name, status, expires_at, signed_at
     FROM cohort_invites
     WHERE UPPER(code) = $1`,
    [code]
  );
  if (invRes.rowCount === 0) {
    return { status: 404, json: { error: 'Invite code not found.' } };
  }
  const invite = invRes.rows[0];
  const cohortType = normalizeCohortName(invite.cohort_type);
  const cap = cohortType === 'FOUNDER' ? 10 : 100;
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM cohort_agreements_signed WHERE cohort_type = $1`,
    [cohortType]
  );
  const filledSeats = countRes.rows[0].cnt;
  const packet = buildCohortPacket({
    cohortType,
    inviteCode: invite.code,
    recipientName: 'Member',
    onboardingUrl: `${process.env.APP_BASE_URL || 'https://www.factsmoney.com'}/cohort/join?code=${encodeURIComponent(invite.code)}`
  });
  return {
    status: 200,
    json: {
      code: invite.code,
      cohort: cohortType,
      cohortType,
      cohortTitle: packet.cohortTitle,
      status: invite.status,
      expiresAt: invite.expires_at,
      signedAt: invite.signed_at,
      filledSeats,
      seatCap: cap,
      seatLimit: cap,
      seatsSigned: filledSeats,
      seatsLocked: filledSeats,
      remainingSeats: Math.max(0, cap - filledSeats),
      seatsRemaining: Math.max(0, cap - filledSeats),
      welcomeLetter: packet.welcomeLetterPlain,
      welcomeLetterPlain: packet.welcomeLetterPlain,
      agreementText: packet.agreementTextPlain,
      agreementTextPlain: packet.agreementTextPlain,
      agreementVersion: packet.version,
      termsVersion: packet.version,
      acknowledgments: require('./packets').packet(cohortType).acknowledgments
    }
  };
}

async function handleSignCohortInvite(pool, req) {
  let step = 'ensure_schema';
  try {
    const { ensureSignatureTable } = require('../../lib/cohortBenefitSign');
    await ensureSignatureTable(pool);
  } catch (err) {
    err.step = err.step || step;
    throw err;
  }

  step = 'validate_payload';
  const code = String((req.params && req.params.code) || '').trim().toUpperCase();
  const body = req.body || {};
  const fullLegalName = String(body.fullLegalName || body.full_legal_name || body.signer_name || body.legal_name || body.signature || '').trim();
  const signerEmail = String(body.signerEmail || body.signer_email || '').trim().toLowerCase();
  const signatureText = String(body.signatureText || body.signature_text || body.signature || fullLegalName).trim();
  const matrixOrWalletRef = body.matrixOrWalletRef || body.matrix_or_wallet_ref || null;
  const checks = body.acknowledgments || {};
  const acceptedTerms = body.acceptedTerms === true || body.accepted_terms === true || checks.accepted_terms === true;
  const acceptedAuditForfeiture = body.acceptedAuditForfeiture === true || body.accepted_audit_forfeiture === true || checks.accepted_audit_forfeiture === true;
  const acceptedTeamRetention = body.acceptedTeamRetention === true || body.accepted_team_retention === true || checks.accepted_team_retention === true;
  const acceptedAutomodeFeeCarveout = body.acceptedAutomodeFeeCarveout === true || body.accepted_automode_fee_carveout === true || checks.accepted_automode_fee_carveout === true;
  const userId = body.userId || (req.session && req.session.userId) || req.userId || null;

  if (
    !fullLegalName ||
    !signerEmail ||
    !signatureText ||
    !acceptedTerms ||
    !acceptedAuditForfeiture ||
    !acceptedTeamRetention ||
    !acceptedAutomodeFeeCarveout
  ) {
    return {
      status: 400,
      json: {
        ok: false,
        code: 'VALIDATION',
        step: 'validate_payload',
        message: 'All required fields and rule acknowledgments must be completed.',
        error: 'All required fields and rule acknowledgments must be completed.'
      }
    };
  }

  const client = await pool.connect();
  try {
    step = 'begin_txn';
    await client.query('BEGIN');
    step = 'lock_invite';
    const inviteRes = await client.query(
      `SELECT id, code, cohort_type, status, expires_at
       FROM cohort_invites
       WHERE UPPER(code) = $1
       FOR UPDATE`,
      [code]
    );
    if (inviteRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return {
        status: 404,
        json: {
          ok: false,
          code: 'INVITE_NOT_FOUND',
          step: 'lock_invite',
          message: 'Invalid invite code.',
          error: 'Invalid invite code.'
        }
      };
    }
    const invite = inviteRes.rows[0];
    invite.cohort_type = normalizeCohortName(invite.cohort_type);
    if (invite.status === 'REVOKED' || (invite.expires_at && new Date(invite.expires_at) < new Date())) {
      await client.query('ROLLBACK');
      return {
        status: 400,
        json: {
          ok: false,
          code: 'INVITE_INACTIVE',
          step: 'lock_invite',
          message: 'This invite code is expired or revoked.',
          error: 'This invite code is expired or revoked.'
        }
      };
    }
    if (invite.status === 'SIGNED') {
      const existing = await client.query(
        `SELECT id FROM cohort_agreements_signed WHERE invite_id = $1 LIMIT 1`,
        [invite.id]
      );
      await client.query('COMMIT');
      let accountType = null;
      if (userId) {
        try {
          const { syncAccountTypeAfterSign } = require('../../lib/cohortBenefitSign');
          const synced = await syncAccountTypeAfterSign(pool, userId, invite.cohort_type);
          accountType = synced && synced.account_type;
        } catch (_syncErr) { /* already signed; sync is best-effort */ }
      }
      return {
        status: 200,
        json: {
          ok: true,
          success: true,
          alreadySigned: true,
          signed: true,
          signedId: existing.rows[0] ? existing.rows[0].id : null,
          cohortType: invite.cohort_type,
          cohort: invite.cohort_type,
          account_type: accountType,
          redirect: '/phase-zero'
        }
      };
    }

    const cohortType = invite.cohort_type;
    const cap = cohortType === 'FOUNDER' ? 10 : 100;
    step = 'seat_cap';
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cohort-seat-${cohortType}`]);
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM cohort_agreements_signed WHERE cohort_type = $1`,
      [cohortType]
    );
    if (countRes.rows[0].cnt >= cap) {
      await client.query('ROLLBACK');
      return {
        status: 409,
        json: {
          ok: false,
          code: 'SEAT_CAP',
          step: 'seat_cap',
          message: `All ${cap} ${cohortType} seats are filled.`,
          error: `All ${cap} ${cohortType} seats are filled.`
        }
      };
    }
    const packet = buildCohortPacket({
      cohortType,
      inviteCode: invite.code,
      recipientName: fullLegalName,
      onboardingUrl: `${process.env.APP_BASE_URL || 'https://www.factsmoney.com'}/cohort/join?code=${encodeURIComponent(invite.code)}`
    });
    const userAgentHeader = req.headers && req.headers['user-agent'];
    const userAgent = Array.isArray(userAgentHeader) ? userAgentHeader.join(' ') : (userAgentHeader || null);
    step = 'insert_agreement';
    const insertRes = await client.query(
      `INSERT INTO cohort_agreements_signed (
         invite_id, user_id, cohort_type, full_legal_name, signer_email,
         matrix_or_wallet_ref, agreement_version, agreement_text, signature_text,
         accepted_terms, accepted_audit_forfeiture, accepted_team_retention,
         accepted_automode_fee_carveout, ip_address, user_agent
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id, signed_at`,
      [
        invite.id,
        userId || null,
        cohortType,
        fullLegalName,
        signerEmail,
        matrixOrWalletRef ? String(matrixOrWalletRef).trim().slice(0, 255) : null,
        packet.version,
        packet.agreementTextPlain,
        signatureText.slice(0, 255),
        acceptedTerms,
        acceptedAuditForfeiture,
        acceptedTeamRetention,
        acceptedAutomodeFeeCarveout,
        req.ip || null,
        userAgent ? String(userAgent).slice(0, 500) : null
      ]
    );
    const signedRow = insertRes.rows[0];
    step = 'normalize_signed_at';
    const signedAtIso = toSignedAtIso(signedRow.signed_at);
    step = 'mark_invite_signed';
    await client.query(
      `UPDATE cohort_invites SET status = 'SIGNED', signed_at = $2 WHERE id = $1`,
      [invite.id, signedAtIso]
    );
    step = 'commit_txn';
    await client.query('COMMIT');

    let accountType = null;
    if (userId) {
      step = 'sync_account_type';
      try {
        const { syncAccountTypeAfterSign } = require('../../lib/cohortBenefitSign');
        const synced = await syncAccountTypeAfterSign(pool, userId, cohortType);
        accountType = synced && synced.account_type;
      } catch (syncErr) {
        console.error('[cohort-invites] account type sync skipped', {
          code: syncErr && syncErr.code,
          detail: syncErr && syncErr.detail,
          message: syncErr && syncErr.message,
          step: 'sync_account_type'
        });
      }
    }

    try {
      step = 'email_copies';
      await dispatchSignedAgreementCopies({
        signedId: signedRow.id,
        code: invite.code,
        cohortType,
        fullLegalName,
        signerEmail,
        signatureText,
        signedAtIso,
        agreementVersion: packet.version,
        agreementText: packet.agreementTextPlain
      });
      await pool.query(
        `UPDATE cohort_agreements_signed
         SET owner_copy_sent_at = NOW(), signer_copy_sent_at = NOW()
         WHERE id = $1`,
        [signedRow.id]
      );
    } catch (_mailErr) {
      console.error('[cohort-invites] signed copy email failed');
    }

    if (userId) {
      try {
        step = 'grant_waiver';
        const { grantWaiver } = require('../../lib/cohortBenefitSign');
        await grantWaiver(pool, userId, cohortType === 'FOUNDER' ? 'founder' : 'prime_100', packet.version);
      } catch (waiverErr) {
        console.error('[cohort-invites] waiver record skipped', {
          code: waiverErr && waiverErr.code,
          detail: waiverErr && waiverErr.detail,
          message: waiverErr && waiverErr.message,
          step: 'grant_waiver'
        });
      }
    }

    return {
      status: 200,
      json: {
        ok: true,
        success: true,
        signed: true,
        alreadySigned: false,
        signedId: signedRow.id,
        cohortType,
        cohort: cohortType,
        signedAt: signedAtIso,
        account_type: accountType,
        is_beta_tester: userId ? true : null,
        copySentToAdmin: process.env.COHORT_SIGNED_COPY_EMAIL || 'admin@thefinancialrevolution.net',
        copySentToSigner: signerEmail,
        redirect: '/phase-zero'
      }
    };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_rollbackErr) { /* already closed */ }
    err.step = err.step || step;
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  generateInviteCode,
  requireSignedCohortGate,
  handleSendCohortInvite,
  handleGetCohortInvite,
  handleSignCohortInvite
};
