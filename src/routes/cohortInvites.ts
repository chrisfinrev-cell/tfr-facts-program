import crypto from 'crypto';
import { Pool } from 'pg';
import { buildCohortPacket, CohortType } from '../lib/cohortPackets';
import {
  dispatchCohortInviteEmail,
  dispatchSignedAgreementCopies
} from '../services/cohortEmailService';

function generateInviteCode(cohortType: CohortType): string {
  const prefix = cohortType === 'FOUNDER' ? 'FND' : 'P100';
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${suffix}`;
}

export async function requireSignedCohortGate(pool: Pool, userId: number): Promise<{
  allowed: boolean;
  reason?: string;
}> {
  const invRes = await pool.query(
    `SELECT id, cohort_type, status
     FROM cohort_invites
     WHERE invited_by_user_id = $1 OR id IN (
       SELECT invite_id FROM cohort_agreements_signed WHERE user_id = $1
     )
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId]
  );
  // Regular non-cohort users are not blocked by cohort gate
  if (invRes.rowCount === 0) {
    return { allowed: true };
  }
  const signedRes = await pool.query(
    `SELECT id
     FROM cohort_agreements_signed
     WHERE user_id = $1
       AND accepted_terms = TRUE
       AND accepted_audit_forfeiture = TRUE
       AND accepted_team_retention = TRUE
       AND accepted_automode_fee_carveout = TRUE
     LIMIT 1`,
    [userId]
  );
  if (signedRes.rowCount === 0) {
    return {
      allowed: false,
      reason: 'Welcome letter and cohort agreement must be signed before completing onboarding or unlocking referral links.'
    };
  }
  return { allowed: true };
}

export async function handleSendCohortInvite(pool: Pool, req: {
  body: {
    cohortType: CohortType;
    recipientEmail: string;
    recipientName?: string;
    invitedByUserId?: number | null;
    customCode?: string;
    expiresInDays?: number;
  };
}) {
  const cohortType = req.body.cohortType;
  const recipientEmail = req.body.recipientEmail?.trim().toLowerCase();
  const recipientName = req.body.recipientName?.trim() || null;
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
  const code = (req.body.customCode?.trim().toUpperCase() || generateInviteCode(cohortType));
  const expiresDays = req.body.expiresInDays && req.body.expiresInDays > 0 ? req.body.expiresInDays : 14;
  const insertRes = await pool.query(
    `INSERT INTO cohort_invites (
       code, cohort_type, invited_name, invited_email, invited_by_user_id, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, NOW() + ($6 || ' days')::interval)
     RETURNING id, code, cohort_type, invited_name, invited_email, status, expires_at`,
    [code, cohortType, recipientName, recipientEmail, req.body.invitedByUserId || null, String(expiresDays)]
  );
  const invite = insertRes.rows[0];
  await dispatchCohortInviteEmail({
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
      inviteId: invite.id,
      code: invite.code,
      cohortType: invite.cohort_type,
      recipientEmail: invite.invited_email,
      expiresAt: invite.expires_at
    }
  };
}

export async function handleGetCohortInvite(pool: Pool, codeParam: string) {
  const code = codeParam.trim().toUpperCase();
  const invRes = await pool.query(
    `SELECT id, code, cohort_type, invited_name, status, expires_at, signed_at
     FROM cohort_invites
     WHERE code = $1`,
    [code]
  );
  if (invRes.rowCount === 0) {
    return { status: 404, json: { error: 'Invite code not found.' } };
  }
  const invite = invRes.rows[0];
  const cohortType = invite.cohort_type as CohortType;
  const cap = cohortType === 'FOUNDER' ? 10 : 100;
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM cohort_agreements_signed WHERE cohort_type = $1`,
    [cohortType]
  );
  const filledSeats = countRes.rows[0].cnt;
  const packet = buildCohortPacket({
    cohortType,
    inviteCode: invite.code,
    recipientName: invite.invited_name,
    onboardingUrl: `${process.env.APP_BASE_URL || 'https://www.factsmoney.com'}/cohort/join?code=${encodeURIComponent(invite.code)}`
  });
  return {
    status: 200,
    json: {
      code: invite.code,
      cohortType,
      cohortTitle: packet.cohortTitle,
      status: invite.status,
      expiresAt: invite.expires_at,
      signedAt: invite.signed_at,
      filledSeats,
      seatCap: cap,
      remainingSeats: Math.max(0, cap - filledSeats),
      welcomeLetterPlain: packet.welcomeLetterPlain,
      agreementTextPlain: packet.agreementTextPlain,
      agreementVersion: packet.version
    }
  };
}

export async function handleSignCohortInvite(pool: Pool, req: {
  params: { code: string };
  body: {
    fullLegalName: string;
    signerEmail: string;
    signatureText: string;
    matrixOrWalletRef?: string;
    acceptedTerms: boolean;
    acceptedAuditForfeiture: boolean;
    acceptedTeamRetention: boolean;
    acceptedAutomodeFeeCarveout: boolean;
    userId?: number | null;
  };
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
}) {
  const code = req.params.code.trim().toUpperCase();
  const {
    fullLegalName,
    signerEmail,
    signatureText,
    matrixOrWalletRef,
    acceptedTerms,
    acceptedAuditForfeiture,
    acceptedTeamRetention,
    acceptedAutomodeFeeCarveout,
    userId
  } = req.body;
  if (
    !fullLegalName?.trim() ||
    !signerEmail?.trim() ||
    !signatureText?.trim() ||
    !acceptedTerms ||
    !acceptedAuditForfeiture ||
    !acceptedTeamRetention ||
    !acceptedAutomodeFeeCarveout
  ) {
    return { status: 400, json: { error: 'All required fields and rule acknowledgments must be completed.' } };
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inviteRes = await client.query(
      `SELECT id, code, cohort_type, status, expires_at
       FROM cohort_invites
       WHERE code = $1
       FOR UPDATE`,
      [code]
    );
    if (inviteRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return { status: 404, json: { error: 'Invalid invite code.' } };
    }
    const invite = inviteRes.rows[0];
    if (invite.status === 'REVOKED' || (invite.expires_at && new Date(invite.expires_at) < new Date())) {
      await client.query('ROLLBACK');
      return { status: 400, json: { error: 'This invite code is expired or revoked.' } };
    }
    const cohortType = invite.cohort_type as CohortType;
    const cap = cohortType === 'FOUNDER' ? 10 : 100;
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM cohort_agreements_signed WHERE cohort_type = $1`,
      [cohortType]
    );
    if (countRes.rows[0].cnt >= cap) {
      await client.query('ROLLBACK');
      return { status: 409, json: { error: `All ${cap} ${cohortType} seats are filled.` } };
    }
    const packet = buildCohortPacket({
      cohortType,
      inviteCode: invite.code,
      recipientName: fullLegalName.trim(),
      onboardingUrl: `${process.env.APP_BASE_URL || 'https://www.factsmoney.com'}/cohort/join?code=${encodeURIComponent(invite.code)}`
    });
    const userAgentHeader = req.headers['user-agent'];
    const userAgent = Array.isArray(userAgentHeader) ? userAgentHeader.join(' ') : (userAgentHeader || null);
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
        fullLegalName.trim(),
        signerEmail.trim().toLowerCase(),
        matrixOrWalletRef?.trim() || null,
        packet.version,
        packet.agreementTextPlain,
        signatureText.trim(),
        acceptedTerms,
        acceptedAuditForfeiture,
        acceptedTeamRetention,
        acceptedAutomodeFeeCarveout,
        req.ip || null,
        userAgent
      ]
    );
    const signedRow = insertRes.rows[0];
    const signedAtRaw = signedRow.signed_at;
    let signedAtIso: string;
    if (signedAtRaw instanceof Date && !Number.isNaN(signedAtRaw.getTime())) {
      signedAtIso = signedAtRaw.toISOString();
    } else if (typeof signedAtRaw === 'string' && signedAtRaw.trim()) {
      let normalized = signedAtRaw.trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
      if (!/(Z|[+-]\d{2}:\d{2})$/i.test(normalized)) normalized += 'Z';
      const parsed = new Date(normalized);
      signedAtIso = Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
    } else {
      signedAtIso = new Date().toISOString();
    }
    await client.query(
      `UPDATE cohort_invites SET status = 'SIGNED', signed_at = $2 WHERE id = $1`,
      [invite.id, signedAtIso]
    );
    await client.query('COMMIT');
    await dispatchSignedAgreementCopies({
      signedId: signedRow.id,
      code: invite.code,
      cohortType,
      fullLegalName: fullLegalName.trim(),
      signerEmail: signerEmail.trim().toLowerCase(),
      signatureText: signatureText.trim(),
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
    return {
      status: 200,
      json: {
        ok: true,
        signedId: signedRow.id,
        cohortType,
        signedAt: signedAtIso,
        copySentToAdmin: process.env.COHORT_SIGNED_COPY_EMAIL || 'admin@thefinancialrevolution.net',
        copySentToSigner: signerEmail.trim().toLowerCase()
      }
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
