'use strict';

const bcrypt = require('bcrypt');
const store = require('./store');
const { fail } = store;
const {
  FORCE_EXCLUDED_EMAILS,
  isAffiliateExcluded,
  normalizeRelationshipTag
} = require('../../lib/relationshipTags');

function sendError(res, err, fallback) {
  if (err && err.publicCode) {
    return res.status(err.status).json({ error: err.message, code: err.publicCode });
  }
  if (err && err.status && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err && err.code === '23505') {
    return res.status(409).json({ error: 'An account with this email or User ID already exists.' });
  }
  console.error('[mod_official_launch]', err && err.message);
  return res.status(500).json({ error: fallback });
}

async function signup(req, res, db, overrideCode) {
  try {
    if (!db) throw fail(503, 'Service temporarily unavailable. Please try again in a moment.');
    const body = req.body || {};
    const rawCode = overrideCode !== undefined
      ? overrideCode
      : (body.invite_code || body.inviteCode || body.code || '');

    if (typeof body.email !== 'string') throw fail(400, 'Valid email required');
    const email = body.email.trim().toLowerCase();
    if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw fail(400, 'Valid email required');
    }
    const password = body.password;
    if (typeof password !== 'string' || password.length < 10) {
      throw fail(400, 'Password must be at least 10 characters');
    }
    if (!/[a-zA-Z]/.test(password)) throw fail(400, 'Password must contain at least 1 letter');
    if (!/[0-9]/.test(password)) throw fail(400, 'Password must contain at least 1 number');

    if (body.name != null && typeof body.name !== 'string') throw fail(400, 'Enter a valid name.');
    const name = body.name ? body.name.trim() : null;
    if (name && name.length > 255) throw fail(400, 'Name must be 255 characters or fewer.');

    let username = null;
    if (body.user_id) {
      if (typeof body.user_id !== 'string') throw fail(400, 'Enter a valid User ID.');
      username = body.user_id.toLowerCase().trim();
      if (username.length < 3 || username.length > 30) {
        throw fail(400, 'User ID must be between 3 and 30 characters');
      }
      if (!/^[a-z0-9_]+$/.test(username)) {
        throw fail(400, 'User ID can only contain lowercase letters, numbers, or underscores');
      }
    }

    if (typeof rawCode !== 'string' || !rawCode.trim()) {
      throw fail(400, 'Enter an official launch code.');
    }
    await store.precheck(db, rawCode, email);

    const existing = await db.query('SELECT id, password_hash FROM users WHERE LOWER(email) = $1', [email]);
    if (existing.rows[0] && existing.rows[0].password_hash) {
      throw fail(409, 'An account with this email already exists. Please log in.');
    }
    if (username) {
      const taken = await db.query('SELECT id FROM users WHERE LOWER(user_id) = $1', [username]);
      if (taken.rows.length) throw fail(409, 'This User ID is already taken. Please choose another.');
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const tag = normalizeRelationshipTag(body.relationshipTag || body.relationship_tag);
    const excluded = FORCE_EXCLUDED_EMAILS.has(email) || isAffiliateExcluded({ email });
    const creatorEmail = String(process.env.CREATOR_EMAIL || 'owner@example.com').toLowerCase();

    const result = await store.transaction(db, async (client) => {
      // Hold the toggle lock until the account and redemption commit together.
      const settings = await store.getSettings(client, 'share');
      if (!settings.enabled) throw store.disabledError();

      let userId;
      let completed = false;
      if (existing.rows[0]) {
        const updated = await client.query(
          `UPDATE users
           SET password_hash = $1, name = $2, user_id = COALESCE($3, user_id), updated_at = NOW()
           WHERE id = $4 AND (password_hash IS NULL OR password_hash = '')
           RETURNING id, phase_zero_completed_at`,
          [passwordHash, name, username, existing.rows[0].id]
        );
        if (!updated.rows[0]) {
          throw fail(409, 'An account with this email already exists. Please log in.');
        }
        userId = updated.rows[0].id;
        completed = Boolean(updated.rows[0].phase_zero_completed_at);
      } else {
        const referral = excluded ? null : await store.uniqueReferralCode(client);
        const inserted = await client.query(
          `INSERT INTO users
             (email, password_hash, name, user_id, is_creator, is_beta_tester,
              referral_code, relationship_tag, is_affiliate_disabled, monthly_invites_remaining,
              created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7, $8, $9, NOW(), NOW())
           RETURNING id`,
          [email, passwordHash, name, username, email === creatorEmail, referral,
            tag, excluded, excluded ? 0 : 5]
        );
        userId = inserted.rows[0].id;
      }

      const invite = await store.redeem(client, rawCode, userId, email);
      const metadata = {
        pool: 'official_launch',
        officialLaunchCode: invite.code,
        officialLaunchRedeemedAt: new Date().toISOString()
      };
      await client.query(
        `UPDATE users
         SET invite_metadata = COALESCE(invite_metadata, '{}'::jsonb) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [userId, JSON.stringify(metadata)]
      );

      const { ensureDefaultFactsSetup } = require('../../routes/allocations');
      await ensureDefaultFactsSetup(userId, { dbClient: client });

      if (body.disclaimer_accepted === true && await store.tableExists(client, 'disclaimer_acceptances')) {
        await client.query('SAVEPOINT launch_disclaimer');
        try {
          await client.query(
            `INSERT INTO disclaimer_acceptances (user_id, acceptance_type, page, ip_address, user_agent)
             VALUES ($1, 'signup', '/official-launch', $2, $3)`,
            [userId, req.ip || null, String(req.headers['user-agent'] || '').substring(0, 500)]
          );
          await client.query(
            'UPDATE users SET disclaimer_accepted_at = NOW(), updated_at = NOW() WHERE id = $1',
            [userId]
          );
          await client.query('RELEASE SAVEPOINT launch_disclaimer');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT launch_disclaimer');
          console.warn('[mod_official_launch] disclaimer record skipped:', err.message);
        }
      }
      return { userId, completed };
    });

    if (!existing.rows[0] && email !== creatorEmail) {
      const legacy = require('../mod_affiliate/legacy-placement');
      try {
        await legacy.place(db, result.userId);
      } catch (err) {
        console.warn('[mod_official_launch] placement deferred:', err.message);
        try {
          if (!(await legacy.accountExcluded(db, result.userId)) && await store.tableExists(db, 'orphan_pool')) {
            await db.query(
              `INSERT INTO orphan_pool (user_id, status, created_at) VALUES ($1, 'waiting_upgrade', NOW())
               ON CONFLICT (user_id) DO NOTHING`,
              [result.userId]
            );
          }
        } catch (fallbackErr) {
          console.warn('[mod_official_launch] holding pool placement skipped:', fallbackErr.message);
        }
      }
    }

    if (!req.session) throw new Error('Session is unavailable.');
    req.session.userId = result.userId;
    req.session.email = email;
    delete req.session.pzComplete;
    delete req.session.ndaAcceptedAt;
    await new Promise((resolve, reject) => req.session.save((err) => err ? reject(err) : resolve()));
    require('../../lib/gateCookies').clearGateCookies(res);

    return res.status(201).json({
      success: true,
      userId: result.userId,
      redirect: result.completed ? '/dashboard' : '/phase-zero'
    });
  } catch (err) {
    return sendError(res, err, 'Failed to create account. Please try again.');
  }
}

module.exports = { signup, sendError };
