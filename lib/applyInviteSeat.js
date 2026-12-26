'use strict';

/**
 * Attach a Founder / Prime 100 / FIN-REV seat to an existing logged-in user.
 * Used when someone signed up without a code, then receives (or already used) an invite link.
 */

const {
  normalizeInviteCodeInput,
  findInviteCode,
  findActiveBetaInvite,
  findActiveCohortInvite,
  redeemInviteCode,
  bindCohortInviteToUser,
  parseMeta,
  ensureBetaInviteTables,
  ensureUsersInviteMetadata,
  INVALID_INVITE_ERROR
} = require('./inviteCodes');

function founderPrimeMeta({ founder = false, prime = false } = {}) {
  if (founder) {
    return {
      pool: 'founder',
      role: 'founder',
      letter: 'founder',
      cohort: 'FOUNDER'
    };
  }
  if (prime) {
    return {
      pool: 'admin',
      letter: 'hundred',
      cohort: 'PRIME100'
    };
  }
  return {};
}

async function writeInviteMetadata(db, userId, meta) {
  await ensureUsersInviteMetadata(db);
  if (!meta || !Object.keys(meta).length) return;
  await db.query(
    `UPDATE users
     SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $2::jsonb,
         is_beta_tester = TRUE,
         updated_at = NOW()
     WHERE id = $1`,
    [userId, JSON.stringify(meta)]
  );
}

async function loadBetaInviteAny(db, code) {
  try {
    const found = await db.query(
      `SELECT * FROM beta_invites WHERE UPPER(code) = $1 LIMIT 1`,
      [code]
    );
    return found.rows[0] || null;
  } catch (err) {
    if (!err || err.code !== '42P01') throw err;
    return null;
  }
}

/**
 * @returns {{ ok: true, seat: string, code: string, alreadyOwned?: boolean } | { ok: false, status: number, error: string, code?: string }}
 */
async function applyInviteSeatToUser(db, userId, rawCode, userEmail) {
  await ensureBetaInviteTables(db);
  await ensureUsersInviteMetadata(db);

  const code = normalizeInviteCodeInput(rawCode);
  if (!code) {
    return { ok: false, status: 400, error: 'Invite code is required.' };
  }
  const { isLaunchInviteCode, LAUNCH_INVITE_ERROR } = require('./inviteCodes');
  if (isLaunchInviteCode(code)) {
    return { ok: false, status: 400, error: LAUNCH_INVITE_ERROR, code: 'INVITE_RESERVED_FOR_LAUNCH' };
  }

  const email = userEmail ? String(userEmail).trim().toLowerCase() : '';

  // 1) Shared FIN-REV / Prime 100 pool
  const shared = await findInviteCode(db, code);
  if (shared) {
    const usedBy = shared.usedBy != null ? String(shared.usedBy) : '';
    const owned = usedBy && (usedBy === String(userId) || (email && usedBy.toLowerCase() === email));
    if (shared.status === 'USED' && !owned) {
      return { ok: false, status: 400, error: INVALID_INVITE_ERROR, code: 'INVITE_USED' };
    }
    if (shared.status === 'REVOKED') {
      return { ok: false, status: 400, error: INVALID_INVITE_ERROR, code: 'INVITE_REVOKED' };
    }
    if (shared.status === 'ACTIVE') {
      const redeemed = await redeemInviteCode(db, code, userId);
      if (!redeemed) {
        return { ok: false, status: 400, error: INVALID_INVITE_ERROR, code: 'INVITE_USED' };
      }
    }
    await writeInviteMetadata(db, userId, founderPrimeMeta({ prime: true }));
    return {
      ok: true,
      seat: 'PRIME100',
      code: shared.code || code,
      alreadyOwned: shared.status === 'USED' && owned
    };
  }

  // 2) Founder / admin beta_invites (active or already owned by this user)
  const activeBeta = await findActiveBetaInvite(db, code);
  if (activeBeta && activeBeta.kind === 'invite') {
    const claimed = await db.query(
      `UPDATE beta_invites
       SET uses_count = uses_count + 1,
           claimed_by_user_id = COALESCE(claimed_by_user_id, $2),
           claimed_at = COALESCE(claimed_at, NOW())
       WHERE id = $1 AND uses_count < max_uses
       RETURNING id, code, recipient_metadata`,
      [activeBeta.row.id, userId]
    );
    if (!claimed.rows[0]) {
      return { ok: false, status: 400, error: 'This invite code has already been used.', code: 'INVITE_USED' };
    }
    const meta = parseMeta(claimed.rows[0].recipient_metadata);
    const founder = meta.pool === 'founder' || meta.letter === 'founder' || /^FOUNDER/i.test(code);
    const prime = meta.pool === 'admin' || meta.letter === 'hundred';
    await writeInviteMetadata(db, userId, founderPrimeMeta({ founder, prime: prime && !founder }));
    return {
      ok: true,
      seat: founder ? 'FOUNDER' : (prime ? 'PRIME100' : 'BETA'),
      code
    };
  }

  if (activeBeta && activeBeta.kind === 'master') {
    const claimed = await db.query(
      `UPDATE beta_codes
       SET uses_count = uses_count + 1
       WHERE id = $1 AND uses_count < max_uses
       RETURNING id, code`,
      [activeBeta.row.id]
    );
    if (!claimed.rows[0]) {
      return { ok: false, status: 400, error: 'This invite code has already been used.', code: 'INVITE_USED' };
    }
    await writeInviteMetadata(db, userId, { pool: 'admin', letter: 'master' });
    return { ok: true, seat: 'BETA', code };
  }

  const ownedBeta = await loadBetaInviteAny(db, code);
  if (ownedBeta) {
    const ownedBy = ownedBeta.claimed_by_user_id != null ? Number(ownedBeta.claimed_by_user_id) : null;
    if (ownedBy === Number(userId)) {
      const meta = parseMeta(ownedBeta.recipient_metadata);
      const founder = meta.pool === 'founder' || meta.letter === 'founder' || /^FOUNDER/i.test(code);
      const prime = meta.pool === 'admin' || meta.letter === 'hundred';
      await writeInviteMetadata(db, userId, founderPrimeMeta({ founder, prime: prime && !founder }));
      return {
        ok: true,
        seat: founder ? 'FOUNDER' : (prime ? 'PRIME100' : 'BETA'),
        code: ownedBeta.code || code,
        alreadyOwned: true
      };
    }
    return { ok: false, status: 400, error: INVALID_INVITE_ERROR, code: 'INVITE_USED' };
  }

  // 3) Cohort packet codes
  const cohort = await findActiveCohortInvite(db, code);
  if (cohort) {
    const bound = await bindCohortInviteToUser(db, cohort.row.id, userId, email);
    if (!bound) {
      return { ok: false, status: 400, error: INVALID_INVITE_ERROR, code: 'INVITE_USED' };
    }
    const cohortType = String(cohort.row.cohort_type || '').toUpperCase();
    const founder = cohortType === 'FOUNDER';
    const prime = cohortType === 'PRIME100' || cohortType === 'PRIME_100';
    await writeInviteMetadata(db, userId, founderPrimeMeta({ founder, prime }));
    return {
      ok: true,
      seat: founder ? 'FOUNDER' : (prime ? 'PRIME100' : 'COHORT'),
      code: cohort.row.code || code
    };
  }

  return { ok: false, status: 400, error: INVALID_INVITE_ERROR, code: 'INVITE_INVALID' };
}

module.exports = {
  applyInviteSeatToUser,
  founderPrimeMeta,
  writeInviteMetadata
};
