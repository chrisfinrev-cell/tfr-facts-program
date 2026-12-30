const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { pool } = require('../db/pool');
const {
  parseRecipientMetadata,
  findInviteCode,
  findActiveCohortInvite,
  bindCohortInviteToUser,
  findMemberReferralInvite,
  redeemInviteCode,
  normalizeInviteCodeInput,
  INVALID_INVITE_ERROR
} = require('../lib/inviteCodes');
const {
  FORCE_EXCLUDED_EMAILS,
  isAffiliateEligible,
  isAffiliateExcluded,
  isPersonalContactTag,
  normalizeRelationshipTag,
  resolveCommissionRates,
  resolveInviterRelationshipTag
} = require('../lib/relationshipTags');
const { setGateCookies } = require('../lib/gateCookies');
const { letterCopy, normalizeLetter, readMeta } = require('../lib/disclosureBadges');
const { resolveLetterCopy } = require('../lib/betaLetterCopy');
const { benefitLetter, listBenefitLetters } = require('../lib/cohortBenefitTerms');
const { seatFromMeta, hasSigned, signBenefitLetter } = require('../lib/cohortBenefitSign');
const { isAdminIncomeBlockedUser } = require('../config/adminIncomePolicy');

function getDb(req) {
  return req.app.get('db') || pool;
}

// --- HELPER: GENERATE UNIQUE 8-CHAR REFERRAL CODE ---
function generateReferralCode() {
  return 'FACTS-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

// --- MIDDLEWARE: ENFORCE NDA ACCEPTANCE ON PROTECTED ROUTES ---
async function enforceNda(req, res, next) {
  // If beta NDA flag is disabled globally, skip check
  if (process.env.REQUIRE_BETA_NDA === 'false') {
    return next();
  }

  // Ensure user is authenticated
  if (!req.session || !req.session.userId) {
    const nextPath = req.originalUrl || req.path || '/dashboard';
    return res.redirect('/login?next=' + encodeURIComponent(nextPath));
  }

  // Exclude NDA page and NDA submit endpoint from redirect loop
  if (req.path === '/nda' || req.path === '/nda.html' || req.path === '/api/nda/accept') {
    return next();
  }

  if (req.session.ndaAcceptedAt) {
    return next();
  }

  try {
    const db = getDb(req);
    const result = await db.query(
      'SELECT nda_accepted_at FROM users WHERE id = $1',
      [req.session.userId]
    );
    const acceptedAt = result.rows[0] && result.rows[0].nda_accepted_at;
    if (acceptedAt) {
      req.session.ndaAcceptedAt = acceptedAt;
      return next();
    }
  } catch (err) {
    console.error('NDA enforcement check failed:', err);
    return next();
  }

  return res.redirect('/nda');
}

// --- 0. GET /api/auth/invite-context ---
// Preview inviter relationship for disclosure banner (no auth required).
router.get('/api/auth/invite-context', async (req, res) => {
  const code = normalizeInviteCodeInput(String(req.query.code || req.query.inviteCode || ''));
  if (!code) {
    return res.status(400).json({ error: 'Invite code is required.' });
  }

  const db = getDb(req);
  const launch = require('../lib/inviteCodes');
  if (launch.isLaunchInviteCode(code)) {
    return res.status(400).json({ code: 'INVITE_RESERVED_FOR_LAUNCH', error: launch.LAUNCH_INVITE_ERROR });
  }
  try {
    const inviterRelationshipTag = await resolveInviterRelationshipTag(db, code);
    const showPersonalContactDisclosure = isPersonalContactTag(inviterRelationshipTag);
    let letter = showPersonalContactDisclosure ? 'material' : 'hundred';
    let cohort = null;
    let targetedInvite = null;
    const sharedInvite = await findInviteCode(db, code);
    if (sharedInvite && sharedInvite.status === 'ACTIVE') {
      cohort = 'PRIME100';
    }
    if (!sharedInvite) {
      try {
        const inviteRes = await db.query(
          `SELECT recipient_metadata,
                  (uses_count < max_uses AND (claimed_by_user_id IS NULL OR max_uses > 1)) AS active
           FROM beta_invites WHERE UPPER(code) = $1 LIMIT 1`,
          [code]
        );
        targetedInvite = inviteRes.rows[0] || null;
        const storedMeta = readMeta(targetedInvite && targetedInvite.recipient_metadata);
        const storedLetter = storedMeta.pool === 'founder' ? 'founder' : storedMeta.letter;
        if (storedLetter === 'material' || storedLetter === 'hundred' || storedLetter === 'founder' || storedLetter === 'member') {
          letter = storedLetter;
        }
        if (targetedInvite && targetedInvite.active) {
          if (storedLetter === 'founder') cohort = 'FOUNDER';
          else if ((!storedLetter || storedLetter === 'hundred')
              && (storedMeta.pool === 'admin' || require('../lib/cohortNormalization').isPrime100(storedMeta.cohort))) {
            cohort = 'PRIME100';
          }
        }
      } catch (lookupErr) {
        if (!lookupErr || lookupErr.code !== '42P01') throw lookupErr;
      }
    }
    if (!sharedInvite && !(targetedInvite && targetedInvite.active)) {
      const cohortInvite = await findActiveCohortInvite(db, code);
      if (cohortInvite) {
        if (String(cohortInvite.row.cohort_type || '').toUpperCase() === 'FOUNDER') {
          cohort = 'FOUNDER';
          letter = 'founder';
        } else {
          cohort = 'PRIME100';
          letter = 'hundred';
        }
      }
    }
    if (!sharedInvite && !cohort && letter !== 'founder') {
      const referral = await findMemberReferralInvite(db, code);
      if (referral && referral.user) {
        letter = isAdminIncomeBlockedUser(referral.user)
          ? 'hundred'
          : (isPersonalContactTag(inviterRelationshipTag) ? 'material' : 'member');
      }
    }
    return res.json({
      success: true,
      code,
      letter: normalizeLetter(letter),
      cohort,
      inviterRelationshipTag,
      showPersonalContactDisclosure,
      disclosure: (await resolveLetterCopy(db, letter)).disclosure,
      ...(showPersonalContactDisclosure && letter !== 'material'
        ? { personalContactDisclosure: (await resolveLetterCopy(db, 'material')).disclosure }
        : {}),
      // Explicit payout parity signal for clients
      commissionRates: resolveCommissionRates(inviterRelationshipTag)
    });
  } catch (err) {
    console.error('invite-context error:', err.message);
    return res.status(500).json({ error: 'Failed to resolve invite context.' });
  }
});

async function withSavepoint(client, name, fn) {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const result = await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    await client.query(`RELEASE SAVEPOINT ${name}`);
    throw err;
  }
}

// --- 1. POST /api/auth/register-beta ---
router.post('/api/auth/register-beta', async (req, res) => {
  const { email, password, inviteCode, name, fullName, relationshipTag } = req.body || {};
  const db = getDb(req);

  if (!email || !password || !inviteCode) {
    return res.status(400).json({ error: 'Email, password, and invite code are required.' });
  }

  const normalizedCode = normalizeInviteCodeInput(inviteCode);
  const launch = require('../lib/inviteCodes');
  if (launch.isLaunchInviteCode(normalizedCode)) {
    return res.status(400).json({ code: 'INVITE_RESERVED_FOR_LAUNCH', error: launch.LAUNCH_INVITE_ERROR });
  }
  if (typeof email !== 'string' || !email.trim()
      || typeof password !== 'string' || typeof inviteCode !== 'string') {
    return res.status(400).json({ error: 'Email, password, and invite code must be valid text values.' });
  }

  let assignedTag = normalizeRelationshipTag(relationshipTag);
  const clientSentTag = relationshipTag != null && String(relationshipTag).trim() !== '';
  const displayNameInput = name || fullName;

  let client = null;
  let inTransaction = false;
  let brokenClient = null;

  async function rollback() {
    if (client && inTransaction) {
      inTransaction = false;
      try {
        await client.query('ROLLBACK');
      } catch (err) {
        brokenClient = err;
      }
    }
  }

  function release() {
    if (client) {
      const current = client;
      client = null;
      current.release(brokenClient || undefined);
    }
  }

  async function rejectRedemption() {
    await rollback();
    release();
    return res.status(400).json({ error: INVALID_INVITE_ERROR });
  }

  try {
    let masterCode = null;
    let referralQuotaUserId = null;
    let referrerId = null;
    let claimedInvite = null;
    let affiliateCode = null;
    let referredByCode = null;
    let affiliateTier = null;
    let inviteMetadata = {};
    let inviterRelationshipTag = 'STANDARD';

    // A0) Shared admin invite_codes (P100 beta list)
    const sharedInvite = await findInviteCode(db, normalizedCode);
    if (sharedInvite) {
      if (sharedInvite.status !== 'ACTIVE') {
        return res.status(400).json({ error: INVALID_INVITE_ERROR });
      }
    }

    // A) Targeted beta_invites (recipient-mapped codes)
    try {
      if (sharedInvite) {
        affiliateCode = sharedInvite.code;
      } else {
      const inviteRes = await db.query(
        `SELECT *
         FROM beta_invites
         WHERE UPPER(code) = $1
           AND uses_count < max_uses
           AND (claimed_by_user_id IS NULL OR max_uses > 1)
         LIMIT 1`,
        [normalizedCode]
      );
      if (inviteRes.rows[0]) {
        claimedInvite = inviteRes.rows[0];
        affiliateCode = claimedInvite.code;
        referredByCode = claimedInvite.parent_code || null;
        const { tier, normalized } = parseRecipientMetadata(claimedInvite.recipient_metadata);
        inviteMetadata = normalized;
        affiliateTier = tier || 'STANDARD';

        if (referredByCode) {
          const parentUser = await db.query(
            `SELECT id, email, relationship_tag, affiliate_tier, is_affiliate_disabled, income_programs_blocked
             FROM users
             WHERE UPPER(referral_code) = UPPER($1)
                OR UPPER(affiliate_code) = UPPER($1)
             LIMIT 1`,
            [referredByCode]
          );
          if (parentUser.rows[0]) {
            if (isAdminIncomeBlockedUser(parentUser.rows[0])) {
              referredByCode = null;
            } else if (!isAffiliateEligible(parentUser.rows[0])) {
              return res.status(400).json({
                error: 'This invite cannot be used for affiliate attribution.',
                code: 'AFFILIATE_EXCLUDED'
              });
            } else {
              referrerId = parentUser.rows[0].id;
              inviterRelationshipTag = normalizeRelationshipTag(parentUser.rows[0].relationship_tag);
            }
          }
        }
      }
      }
    } catch (inviteLookupErr) {
      console.warn('beta_invites lookup skipped:', inviteLookupErr.message);
    }

    if (!inviterRelationshipTag || inviterRelationshipTag === 'STANDARD') {
      inviterRelationshipTag = await resolveInviterRelationshipTag(db, normalizedCode);
    }

    // A1) Cohort Founder / Prime 100 packet codes (FND-* / P100-*)
    let claimedCohort = null;
    if (!sharedInvite && !claimedInvite) {
      claimedCohort = await findActiveCohortInvite(db, normalizedCode);
      if (claimedCohort) {
        affiliateCode = claimedCohort.row.code;
        const ct = String(claimedCohort.row.cohort_type || '').toUpperCase();
        if (ct === 'FOUNDER') {
          inviteMetadata = { pool: 'founder', letter: 'founder', role: 'founder', cohort: 'FOUNDER' };
        } else {
          inviteMetadata = { pool: 'admin', letter: 'hundred', cohort: 'PRIME100' };
        }
      }
    }

    // B) Master beta_codes
    if (!sharedInvite && !claimedInvite && !claimedCohort) {
      const masterCodeRes = await db.query(
        'SELECT * FROM beta_codes WHERE UPPER(code) = $1 AND uses_count < max_uses',
        [normalizedCode]
      );

      if (masterCodeRes.rows.length > 0) {
        masterCode = masterCodeRes.rows[0];
        affiliateCode = masterCode.code;
      } else {
        // C) User referral code lineage — closed while beta is admin-invite only.
        const betaInviteOnly = String(process.env.BETA_INVITE_ONLY || 'true').toLowerCase() !== 'false';
        if (betaInviteOnly) {
          const referral = await findMemberReferralInvite(db, normalizedCode);
          if (referral) {
            return res.status(403).json({
              code: 'ADMIN_INVITE_REQUIRED',
              error: 'Signups are admin-invite only right now. Member referral links are not open yet.'
            });
          }
          return res.status(400).json({ error: INVALID_INVITE_ERROR });
        }

        const userCodeRes = await db.query(
          `SELECT id, email, monthly_invites_remaining, referral_code, relationship_tag,
                  affiliate_tier, is_affiliate_disabled, income_programs_blocked
           FROM users
           WHERE UPPER(referral_code) = $1 AND monthly_invites_remaining > 0`,
          [normalizedCode]
        );

        if (userCodeRes.rows.length === 0) {
          return res.status(400).json({ error: INVALID_INVITE_ERROR });
        }

        if (isAdminIncomeBlockedUser(userCodeRes.rows[0])) {
          affiliateCode = normalizedCode;
        } else if (!isAffiliateEligible(userCodeRes.rows[0])) {
          return res.status(400).json({
            error: 'This referral link is not eligible for affiliate enrollment.',
            code: 'AFFILIATE_EXCLUDED'
          });
        } else {
          referrerId = userCodeRes.rows[0].id;
          referredByCode = userCodeRes.rows[0].referral_code;
          affiliateCode = normalizedCode;
          inviterRelationshipTag = normalizeRelationshipTag(userCodeRes.rows[0].relationship_tag);
          referralQuotaUserId = referrerId;
        }
      }
    }

    // Payout parity: never use inviter relationship_tag to alter commission schedule.
    const commissionRates = resolveCommissionRates(inviterRelationshipTag);

    const adminBetaSeat = !!(
      sharedInvite ||
      claimedCohort ||
      inviteMetadata.pool === 'founder' ||
      inviteMetadata.pool === 'admin'
    );
    if (adminBetaSeat) {
      referrerId = null;
      referredByCode = null;
    }

    const emailLower = String(email).toLowerCase();
    const forceExcluded = FORCE_EXCLUDED_EMAILS.has(emailLower) || isAffiliateExcluded({
      email: emailLower,
      affiliate_tier: affiliateTier
    });
    const storedAffiliateTier = forceExcluded ? 'EXCLUDED' : affiliateTier;
    const storedAffiliateCode = forceExcluded ? null : affiliateCode;
    const storedReferredBy = forceExcluded ? null : referredByCode;
    const storedReferrerId = forceExcluded ? null : referrerId;
    const newUserReferralCode = forceExcluded ? null : generateReferralCode();

    if (sharedInvite) {
      inviteMetadata = Object.assign({}, readMeta(inviteMetadata), {
        pool: 'admin',
        letter: 'hundred',
        cohort: 'PRIME100'
      });
    } else {
      const stored = readMeta(inviteMetadata);
      if (stored.pool === 'founder') {
        stored.letter = 'founder';
        stored.role = 'founder';
      } else if (stored.pool === 'admin' && stored.letter !== 'material') stored.letter = 'hundred';
      if (!clientSentTag && stored.letter === 'material' && assignedTag === 'STANDARD') {
        assignedTag = String(stored.relationship || '').toUpperCase() === 'FAMILY'
          ? 'FAMILY'
          : 'CLOSE_CONTACT';
      }
      inviteMetadata = require('../lib/cohortNormalization').normalizeCohortMetadata(stored);
    }

    const placement = require('../modules/mod_affiliate/react-registration');
    const placementState = {
      status: 'pending',
      refCode: adminBetaSeat || forceExcluded ? null : placement.separateReferral(req.body, normalizedCode),
      adminBetaSeat
    };
    inviteMetadata = Object.assign({}, readMeta(inviteMetadata), {
      reactAffiliatePlacement: placementState
    });

    const passwordHash = await bcrypt.hash(password, 10);
    const displayName =
      (displayNameInput && String(displayNameInput).trim()) ||
      (claimedInvite && claimedInvite.sent_to_name) ||
      null;

    // Schema checks run before the registration transaction begins.
    if (claimedCohort) {
      await require('../lib/cohortNormalization').ensureClaimedCohortStatus(db);
    }

    client = await db.connect();
    await client.query('BEGIN');
    inTransaction = true;
    const tx = client;

    let newUserRes;
    try {
      newUserRes = await withSavepoint(tx, 'registration_user', () => tx.query(
        `INSERT INTO users (
            email, name, password_hash, referral_code, referrer_id, is_beta_tester,
            affiliate_code, referred_by_code, affiliate_tier, invite_metadata, relationship_tag,
            is_affiliate_disabled, monthly_invites_remaining
          )
         VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, $8, $9::jsonb, $10, $11, $12)
         RETURNING id, email, nda_accepted_at, affiliate_code, referred_by_code, affiliate_tier, relationship_tag`,
        [
          emailLower,
          displayName,
          passwordHash,
          newUserReferralCode,
          storedReferrerId,
          storedAffiliateCode,
          storedReferredBy,
          storedAffiliateTier,
          JSON.stringify(inviteMetadata || {}),
          assignedTag,
          forceExcluded,
          forceExcluded ? 0 : 5
        ]
      ));
    } catch (columnErr) {
      if (!columnErr || columnErr.code !== '42703') throw columnErr;
      console.warn('Attribution columns missing; inserting base user row.', columnErr.message);
      newUserRes = await withSavepoint(tx, 'registration_base_user', () => tx.query(
        `INSERT INTO users (email, name, password_hash, referral_code, referrer_id, is_beta_tester)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         RETURNING id, email, nda_accepted_at`,
        [emailLower, displayName, passwordHash, newUserReferralCode, storedReferrerId]
      ));
    }

    const newUser = newUserRes.rows[0];

    if (sharedInvite) {
      const redeemed = await redeemInviteCode(tx, sharedInvite.code, newUser.id);
      if (!redeemed) return await rejectRedemption();
    }

    if (claimedInvite) {
      const redeemed = await tx.query(
        `UPDATE beta_invites
         SET uses_count = uses_count + 1,
             claimed_by_user_id = COALESCE(claimed_by_user_id, $2),
             claimed_at = COALESCE(claimed_at, NOW())
         WHERE id = $1
           AND uses_count < max_uses
           AND (claimed_by_user_id IS NULL OR max_uses > 1)
         RETURNING id`,
        [claimedInvite.id, newUser.id]
      );
      if (!redeemed.rows.length) return await rejectRedemption();
    }

    if (claimedCohort) {
      const bound = await bindCohortInviteToUser(
        tx, claimedCohort.row.id, newUser.id, emailLower, { schemaReady: true }
      );
      if (!bound) return await rejectRedemption();
    }

    if (masterCode) {
      const redeemed = await tx.query(
        `UPDATE beta_codes
            SET uses_count = uses_count + 1
          WHERE id = $1 AND uses_count < max_uses
          RETURNING id`,
        [masterCode.id]
      );
      if (!redeemed.rows.length) return await rejectRedemption();
    }

    if (referralQuotaUserId) {
      const redeemed = await tx.query(
        `UPDATE users
            SET monthly_invites_remaining = monthly_invites_remaining - 1
          WHERE id = $1 AND monthly_invites_remaining > 0
          RETURNING id`,
        [referralQuotaUserId]
      );
      if (!redeemed.rows.length) return await rejectRedemption();
    }

    try {
      await withSavepoint(tx, 'registration_profile', () => tx.query(
        `INSERT INTO user_profiles (user_id, display_name, preferences)
         VALUES ($1, $2, $3::jsonb)
         ON CONFLICT (user_id) DO UPDATE
           SET display_name = COALESCE(EXCLUDED.display_name, user_profiles.display_name),
               preferences = user_profiles.preferences || EXCLUDED.preferences,
               updated_at = NOW()`,
        [
          newUser.id,
          displayName,
          JSON.stringify({ invite: inviteMetadata || {}, affiliate_tier: affiliateTier })
        ]
      ));
    } catch (_) {
      // user_profiles optional
    }

    try {
      await withSavepoint(tx, 'registration_affiliate_houses', async () => {
        const { isAdminIncomeBlockedUser } = require('../config/adminIncomePolicy');
        const roleRes = await tx.query(
          `SELECT is_admin, is_creator, email, affiliate_tier, is_affiliate_disabled, income_programs_blocked
           FROM users WHERE id = $1`,
          [newUser.id]
        );
        const eligible =
          !forceExcluded &&
          isAffiliateEligible(roleRes.rows[0]) &&
          !isAdminIncomeBlockedUser(roleRes.rows[0]);
        if (eligible) {
          await tx.query(
            `INSERT INTO affiliate_houses (user_id, house_number, status) VALUES ($1, 1, 'active'), ($1, 2, 'active')
             ON CONFLICT (user_id, house_number) DO NOTHING`,
            [newUser.id]
          );
        }
      });
    } catch (houseErr) {
      console.warn('affiliate_houses bootstrap skipped:', houseErr.message);
    }

    const committed = await tx.query('COMMIT');
    inTransaction = false;
    if (committed.command !== 'COMMIT') {
      throw new Error('Registration transaction did not commit.');
    }
    release();

    req.session.userId = newUser.id;
    req.session.ndaAcceptedAt = newUser.nda_accepted_at;

    let affiliatePlacement;
    try {
      const affiliate = require('../modules/mod_affiliate');
      const saved = await placement.getState(db, newUser.id);
      if (!saved) {
        // Legacy user inserts may omit invite metadata.
        await db.query(
          `UPDATE users SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb)
             || jsonb_build_object('reactAffiliatePlacement', $2::jsonb)
           WHERE id = $1`,
          [newUser.id, JSON.stringify(placementState)]
        );
      }
      affiliatePlacement = await placement.completeReactPlacement(db, newUser.id, affiliate.handleNewRegistration);
    } catch (placementErr) {
      console.error('React registration placement error:', placementErr.message);
      affiliatePlacement = { status: 'failed', placement: null, referredByCode: null };
    }

    const showPersonalContactDisclosure =
      !forceExcluded && isPersonalContactTag(inviterRelationshipTag);
    const activatedLetter = readMeta(inviteMetadata).letter
      || (showPersonalContactDisclosure ? 'material' : 'hundred');

    return res.status(201).json({
      success: true,
      message: 'Account created successfully.',
      referralCode: forceExcluded ? null : newUserReferralCode,
      affiliateCode: forceExcluded ? null : newUser.affiliate_code || storedAffiliateCode,
      referredByCode: forceExcluded ? null
        : (affiliatePlacement.status === 'completed' ? affiliatePlacement.referredByCode
          : newUser.referred_by_code || storedReferredBy),
      affiliatePlacement: { status: affiliatePlacement.status },
      affiliateTier: newUser.affiliate_tier || storedAffiliateTier,
      relationshipTag: newUser.relationship_tag || assignedTag,
      disclosureBadges: [
        assignedTag === 'FAMILY' || assignedTag === 'CLOSE_CONTACT'
          ? { key: 'family_partner', label: 'Family / Business Partner' }
          : null,
        readMeta(inviteMetadata).pool === 'admin'
          ? { key: 'hundred', label: 'The Prime 100' }
          : null
      ].filter(Boolean),
      affiliateEligible: !forceExcluded,
      inviterRelationshipTag: forceExcluded ? null : inviterRelationshipTag,
      showPersonalContactDisclosure,
      letter: normalizeLetter(activatedLetter),
      disclosure: letterCopy(activatedLetter).disclosure,
      commissionRates: forceExcluded ? [] : commissionRates,
      requiresNda: !newUser.nda_accepted_at
    });
  } catch (err) {
    await rollback();
    release();
    console.error('Beta registration error:', err);
    return res.status(500).json({ error: 'Internal server error during registration.' });
  } finally {
    await rollback();
    release();
  }
});

// --- 2. POST /api/nda/accept (+ /api/v1/nda/accept alias for React client) ---
async function handleNdaAccept(req, res) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  }

  const db = getDb(req);

  try {
    const typedSignature = String(
      (req.body && (req.body.typedSignature || req.body.ndaSignature || req.body.signature)) || ''
    ).trim();
    const userAgent = String(req.headers['user-agent'] || '');
    const forwarded = req.headers['x-forwarded-for'];
    const ipAddress = (Array.isArray(forwarded) ? forwarded[0] : forwarded || req.ip || '')
      .toString()
      .split(',')[0]
      .trim() || null;

    let result;
    try {
      result = await db.query(
        `UPDATE users
         SET nda_accepted_at = NOW(),
             nda_version = '1.0',
             nda_typed_signature = COALESCE(NULLIF($2, ''), nda_typed_signature),
             nda_user_agent = COALESCE(NULLIF($3, ''), nda_user_agent),
             nda_signed_ip = COALESCE($4, nda_signed_ip)
         WHERE id = $1
         RETURNING nda_accepted_at`,
        [req.session.userId, typedSignature, userAgent, ipAddress]
      );
    } catch (columnErr) {
      console.warn('NDA audit columns missing; recording acceptance without signature metadata.', columnErr && columnErr.message);
      result = await db.query(
        `UPDATE users
         SET nda_accepted_at = NOW(), nda_version = '1.0'
         WHERE id = $1
         RETURNING nda_accepted_at`,
        [req.session.userId]
      );
    }

    if (!result.rows[0]) {
      return res.status(404).json({ error: 'User not found.' });
    }

    await db.query(
      `INSERT INTO nda_acceptances (user_id, accepted_at, nda_version, ip_address)
       VALUES ($1, NOW(), $2, $3)
       ON CONFLICT (user_id, nda_version) DO UPDATE SET accepted_at = NOW()`,
      [req.session.userId, 'v1', ipAddress]
    );

    // Keep first-login allocation setup open until customize completes.
    let onboardingCompleted = false;
    try {
      const onboardRes = await db.query(
        `UPDATE users
         SET onboarding_completed = COALESCE(onboarding_completed, FALSE)
         WHERE id = $1
         RETURNING onboarding_completed`,
        [req.session.userId]
      );
      onboardingCompleted = Boolean(onboardRes.rows[0]?.onboarding_completed);
    } catch (onboardErr) {
      console.warn(
        'NDA accept: onboarding_completed unavailable:',
        onboardErr && onboardErr.message
      );
    }

    // Update Session
    req.session.ndaAcceptedAt = result.rows[0].nda_accepted_at;

    setGateCookies(res, { ndaAccepted: true, onboardingCompleted });

    const redirectUrl = onboardingCompleted ? '/dashboard' : '/welcome';

    return res.json({ success: true, redirectUrl, onboarding_completed: onboardingCompleted });
  } catch (err) {
    console.error('NDA Acceptance Error:', err);
    return res.status(500).json({ error: 'Failed to record NDA acceptance.' });
  }
}

router.post('/api/nda/accept', handleNdaAccept);
router.post('/api/v1/nda/accept', handleNdaAccept);

// --- 3. POST /api/v1/onboarding/complete — mark first-login allocation setup done ---
router.post('/api/v1/onboarding/complete', async (req, res) => {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  }

  const db = getDb(req);
  try {
    const { requireSignedCohortGate } = require('../modules/mod_cohort_invites/gate');
    const cohortGate = await requireSignedCohortGate(db, req.session.userId);
    if (!cohortGate.allowed) {
      return res.status(403).json({
        error: cohortGate.reason || cohortGate.error,
        code: cohortGate.code || 'COHORT_AGREEMENT_REQUIRED',
        redirect: '/beta-benefits.html'
      });
    }
    const result = await db.query(
      `UPDATE users
       SET onboarding_completed = TRUE
       WHERE id = $1
       RETURNING onboarding_completed, nda_accepted_at`,
      [req.session.userId]
    );
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'User not found.' });
    }

    setGateCookies(res, {
      ndaAccepted: Boolean(result.rows[0].nda_accepted_at),
      onboardingCompleted: true
    });

    return res.json({
      success: true,
      onboarding_completed: true,
      redirectUrl: '/dashboard'
    });
  } catch (err) {
    console.error('Onboarding complete error:', err);
    return res.status(500).json({ error: 'Failed to complete onboarding.' });
  }
});

function requestIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return (Array.isArray(forwarded) ? forwarded[0] : forwarded || req.ip || '')
    .toString()
    .split(',')[0]
    .trim() || null;
}

router.get('/api/cohort-benefits/mine', async (req, res) => {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: 'Sign in to read your benefit letter.' });
  }
  const db = getDb(req);
  try {
    const { requireSignedCohortGate } = require('../modules/mod_cohort_invites/gate');
    const { ensureReservedInvite } = require('../modules/mod_cohort_invites/store');
    const gate = await requireSignedCohortGate(db, req.session.userId);
    const user = await db.query('SELECT invite_metadata FROM users WHERE id = $1', [req.session.userId]);
    const seat = seatFromMeta(user.rows[0] && user.rows[0].invite_metadata);
    if (!gate.required && !seat) {
      return res.status(403).json({ error: 'This letter is only for a Founder seat or a Prime 100 seat.' });
    }
    const cohort = gate.cohort || (seat === 'founder' ? 'FOUNDER' : 'PRIME100');
    const invite = gate.allowed ? null : await ensureReservedInvite(db, req.session.userId, cohort);
    const letter = benefitLetter(cohort === 'FOUNDER' ? 'founder' : 'prime_100');
    return res.json({
      success: true,
      signed: Boolean(gate.allowed),
      code: invite ? invite.code : null,
      letter
    });
  } catch (err) {
    console.error('cohort benefit letter error:', err.message);
    return res.status(500).json({ error: 'Could not load the benefit letter.' });
  }
});

router.get('/api/cohort-benefits/letters', (req, res) => {
  res.json({ success: true, letters: listBenefitLetters() });
});

router.post('/api/cohort-benefits/sign', async (req, res) => {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: 'Sign in before signing the benefit letter.' });
  }
  const body = req.body || {};
  const acknowledgments = body.acknowledgments || {
    accepted_terms: body.accepted_terms === true || body.agreed === true,
    accepted_audit_forfeiture: body.accepted_audit_forfeiture === true || body.agreed === true,
    accepted_team_retention: body.accepted_team_retention === true || body.agreed === true,
    accepted_automode_fee_carveout: body.accepted_automode_fee_carveout === true || body.agreed === true
  };
  const db = getDb(req);
  try {
    const signed = await signBenefitLetter(db, {
      userId: req.session.userId,
      signature: body.signature,
      acknowledgments,
      ipAddress: requestIp(req),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 500)
    });
    return res.json({
      success: true,
      ok: true,
      cohort: signed.cohort,
      account_type: signed.account_type || 'Beta',
      is_beta_tester: signed.is_beta_tester !== false,
      redirect: '/phase-zero'
    });
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    const step = (err && err.step) || 'persist_signature';
    const code = (err && err.code) || 'SIGN_SAVE_FAILED';
    const message = err && err.message
      ? err.message
      : 'Could not record that signature.';
    console.error('cohort benefit sign error', {
      code,
      detail: err && err.detail,
      message,
      step,
      status
    });
    return res.status(status).json({
      ok: false,
      error: message,
      code,
      step,
      message,
      detail: err && err.detail || null
    });
  }
});

module.exports = { router, enforceNda };
