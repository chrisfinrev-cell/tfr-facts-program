'use strict';

const crypto = require('crypto');
const {
  normalizeInviteCodeInput,
  isLaunchInviteCode,
  formatInviteCode,
  LAUNCH_INVITE_ERROR,
  INVALID_INVITE_ERROR
} = require('../../lib/inviteCodes');

const SOURCES = ['invite_codes', 'beta_invites', 'beta_codes', 'cohort_invites'];
const MIGRATION = '20261226161000';

function fail(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.publicCode = code;
  return err;
}

function disabledError() {
  return fail(400, LAUNCH_INVITE_ERROR, 'INVITE_RESERVED_FOR_LAUNCH');
}

function invalidError() {
  return fail(400, INVALID_INVITE_ERROR, 'INVALID_LAUNCH_CODE');
}

async function transaction(db, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* connection may be lost */ }
    throw err;
  } finally {
    client.release();
  }
}

async function createSchema(client) {
  await client.query(`SELECT pg_advisory_xact_lock(20261226, 75)`);
  await client.query(`CREATE SCHEMA IF NOT EXISTS mod_official_launch`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS mod_official_launch.settings (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ,
      updated_by VARCHAR(255)
    )
  `);
  await client.query(`
    INSERT INTO mod_official_launch.settings (id, enabled)
    VALUES (1, FALSE)
    ON CONFLICT (id) DO NOTHING
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS mod_official_launch.redemptions (
      id SERIAL PRIMARY KEY,
      source_table VARCHAR(32) NOT NULL,
      source_id TEXT NOT NULL,
      code VARCHAR(64) NOT NULL,
      user_id INTEGER NOT NULL,
      user_email VARCHAR(255) NOT NULL,
      redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (source_table, source_id, user_id)
    )
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS mod_official_launch.admin_events (
      id SERIAL PRIMARY KEY,
      action VARCHAR(32) NOT NULL,
      admin_user_id INTEGER,
      admin_email VARCHAR(255),
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function tableExists(db, name) {
  const result = await db.query('SELECT to_regclass($1) AS t', [name]);
  return Boolean(result.rows[0] && result.rows[0].t);
}

async function ensureSchema(db) {
  if (await tableExists(db, 'mod_official_launch.admin_events')) return;
  await transaction(db, createSchema);
}

async function getSettings(db, lock) {
  if (!lock && !(await tableExists(db, 'mod_official_launch.settings'))) {
    return { enabled: false, updatedAt: null, updatedBy: null };
  }
  try {
    const result = await db.query(
      `SELECT enabled, updated_at, updated_by
       FROM mod_official_launch.settings
       WHERE id = 1 ${lock === 'share' ? 'FOR SHARE' : lock === 'update' ? 'FOR UPDATE' : ''}`
    );
    const row = result.rows[0];
    return {
      enabled: Boolean(row && row.enabled === true),
      updatedAt: row ? row.updated_at : null,
      updatedBy: row ? row.updated_by : null
    };
  } catch (err) {
    if (err && (err.code === '42P01' || err.code === '3F000')) {
      if (lock) throw disabledError();
      return { enabled: false, updatedAt: null, updatedBy: null };
    }
    throw err;
  }
}

async function audit(client, admin, action, details) {
  await client.query(
    `INSERT INTO mod_official_launch.admin_events (action, admin_user_id, admin_email, details)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [action, admin.id, admin.email || null, JSON.stringify(details || {})]
  );
}

async function setEnabled(db, enabled, admin) {
  if (typeof enabled !== 'boolean') throw fail(400, 'enabled must be true or false.');
  await ensureSchema(db);
  return transaction(db, async (client) => {
    const result = await client.query(
      `UPDATE mod_official_launch.settings
       SET enabled = $1, updated_at = NOW(), updated_by = $2
       WHERE id = 1
       RETURNING enabled, updated_at, updated_by`,
      [enabled, String(admin.email || admin.id)]
    );
    const row = result.rows[0];
    if (!row) throw new Error('Official launch settings are missing.');
    await audit(client, admin, enabled ? 'enabled' : 'disabled', { enabled });
    return { enabled: row.enabled, updatedAt: row.updated_at, updatedBy: row.updated_by };
  });
}

function expired(value) {
  return Boolean(value && new Date(value).getTime() <= Date.now());
}

function describeCode(source, row) {
  let status = 'REVOKED';
  let uses = 0;
  let maxUses = 1;
  let usedBy = null;
  let usedAt = null;
  let assignedName = null;
  let assignedEmail = null;

  if (source === 'invite_codes') {
    status = row.status;
    uses = row.status === 'USED' || row.used_by != null || row.used_at != null ? 1 : 0;
    usedBy = row.used_by;
    usedAt = row.used_at;
    assignedName = row.assigned_name;
    assignedEmail = row.assigned_email;
    if (status === 'ACTIVE' && uses > 0) status = 'USED';
  } else if (source === 'beta_invites' || source === 'beta_codes') {
    uses = Number(row.uses_count || 0);
    maxUses = row.max_uses == null ? (source === 'beta_codes' ? 5 : 1) : Number(row.max_uses);
    usedBy = row.claimed_by_user_id != null ? String(row.claimed_by_user_id) : null;
    usedAt = row.claimed_at || null;
    assignedName = row.sent_to_name;
    assignedEmail = row.sent_to_email;
    const stored = String(row.status || '').toUpperCase();
    if (row.revoked_at || ['REVOKED', 'DISABLED', 'EXPIRED', 'INACTIVE'].includes(stored) || row.is_active === false) {
      status = 'REVOKED';
    } else if (uses >= maxUses || (source === 'beta_invites' && row.claimed_by_user_id != null && maxUses <= 1)) {
      status = 'USED';
    } else {
      status = 'ACTIVE';
    }
  } else if (source === 'cohort_invites') {
    assignedName = row.invited_name;
    assignedEmail = row.invited_email;
    usedAt = row.signed_at || null;
    if (row.status === 'PENDING') status = 'ACTIVE';
    else if (row.status === 'CLAIMED' || row.status === 'SIGNED') {
      status = 'USED';
      uses = 1;
    }
  }

  if (status === 'ACTIVE' && expired(row.expires_at)) status = 'EXPIRED';
  // Cohort packets belong to the Founder and Prime 100 beta agreement flow.
  if (source === 'cohort_invites' && status === 'ACTIVE') status = 'BETA_ONLY';
  if (!['ACTIVE', 'USED', 'REVOKED', 'EXPIRED', 'BETA_ONLY'].includes(status)) status = 'REVOKED';

  return {
    id: String(row.id),
    source,
    code: row.code,
    status,
    uses,
    maxUses,
    createdBy: row.created_by || null,
    createdAt: row.created_at || null,
    usedBy: usedBy == null ? null : String(usedBy),
    usedAt: usedAt || null,
    assignedName: assignedName || null,
    assignedEmail: assignedEmail || null,
    expiresAt: row.expires_at || null
  };
}

async function existingSources(db) {
  const result = await db.query(
    `SELECT name FROM unnest($1::text[]) WITH ORDINALITY AS s(name, ord)
     WHERE to_regclass(name) IS NOT NULL
     ORDER BY ord`,
    [SOURCES]
  );
  return result.rows.map((r) => r.name);
}

async function listCodes(db) {
  const codes = [];
  for (const source of await existingSources(db)) {
    const result = await db.query(
      `SELECT to_jsonb(t) AS data FROM ${source} t
       WHERE UPPER(t.code) LIKE 'FIN-REV-%'
       ORDER BY t.id ASC`
    );
    for (const { data } of result.rows) codes.push(describeCode(source, data));
  }

  const users = await db.query(
    `SELECT id::text AS id, email FROM users
     WHERE id::text = ANY($1::text[]) OR LOWER(email) = ANY($2::text[])`,
    [
      codes.map((c) => c.usedBy).filter(Boolean),
      codes.map((c) => c.usedBy).filter(Boolean).map((v) => v.toLowerCase())
    ]
  );
  const byId = new Map(users.rows.map((u) => [u.id, u.email]));
  for (const code of codes) {
    code.usedByEmail = code.usedBy
      ? (byId.get(code.usedBy) || (code.usedBy.includes('@') ? code.usedBy : null))
      : null;
  }
  return codes;
}

async function overview(db) {
  await ensureSchema(db);
  const settings = await getSettings(db);
  const codes = await listCodes(db);
  const redemptions = await db.query(
    `SELECT id, source_table AS source, source_id AS "sourceId", code,
            user_id AS "userId", user_email AS email, redeemed_at AS "redeemedAt"
     FROM mod_official_launch.redemptions
     ORDER BY redeemed_at DESC, id DESC`
  );
  const events = await db.query(
    `SELECT id, action, admin_email AS "adminEmail", details, created_at AS "createdAt"
     FROM mod_official_launch.admin_events
     ORDER BY id DESC LIMIT 50`
  );
  const counts = { total: codes.length, available: 0, assigned: 0, used: 0, revoked: 0, expired: 0, betaOnly: 0 };
  for (const c of codes) {
    if (c.status === 'ACTIVE') {
      if (c.assignedEmail) counts.assigned++;
      else counts.available++;
    } else if (c.status === 'USED') counts.used++;
    else if (c.status === 'EXPIRED') counts.expired++;
    else if (c.status === 'BETA_ONLY') counts.betaOnly++;
    else counts.revoked++;
  }
  return { settings, counts, codes, redemptions: redemptions.rows, events: events.rows };
}

async function findCode(db, rawCode, lock = false) {
  if (typeof rawCode !== 'string') return null;
  const code = normalizeInviteCodeInput(rawCode);
  if (!isLaunchInviteCode(code) || code.length <= 8) return null;
  for (const source of await existingSources(db)) {
    const result = await db.query(
      `SELECT to_jsonb(t) AS data FROM ${source} t
       WHERE UPPER(t.code) = $1
       ORDER BY t.id ASC
       ${lock ? 'FOR UPDATE' : ''}`,
      [code]
    );
    // The first matching source owns the code. Never fall through to a duplicate,
    // which could make an already used or revoked code redeemable again.
    if (result.rows.length) {
      const matches = result.rows.map((r) => describeCode(source, r.data));
      if (matches.length > 1) return { ...matches[0], status: 'REVOKED' };
      return matches[0];
    }
  }
  return null;
}

function checkRecipient(invite, email) {
  // Cohort packets were issued to a specific email address.
  if (invite.source === 'cohort_invites' && invite.assignedEmail &&
      String(invite.assignedEmail).trim().toLowerCase() !== email) {
    throw fail(400, 'This invite code was issued to a different email address.', 'LAUNCH_CODE_EMAIL_MISMATCH');
  }
}

async function precheck(db, rawCode, email) {
  const settings = await getSettings(db);
  if (!settings.enabled) throw disabledError();
  const invite = await findCode(db, rawCode);
  if (!invite || invite.status !== 'ACTIVE') throw invalidError();
  if (email) checkRecipient(invite, email);
  return invite;
}

async function redeem(client, rawCode, userId, email) {
  const settings = await getSettings(client, 'share');
  if (!settings.enabled) throw disabledError();
  const invite = await findCode(client, rawCode, true);
  if (!invite || invite.status !== 'ACTIVE') throw invalidError();
  checkRecipient(invite, email);

  if (invite.source === 'invite_codes') {
    await client.query(
      `UPDATE invite_codes SET status = 'USED', used_by = $2, used_at = NOW() WHERE id = $1`,
      [invite.id, String(userId)]
    );
  } else if (invite.source === 'beta_invites') {
    await client.query(
      `UPDATE beta_invites
       SET uses_count = COALESCE(uses_count, 0) + 1,
           claimed_by_user_id = COALESCE(claimed_by_user_id, $2),
           claimed_at = COALESCE(claimed_at, NOW())
       WHERE id = $1`,
      [invite.id, userId]
    );
  } else if (invite.source === 'beta_codes') {
    await client.query(
      `UPDATE beta_codes SET uses_count = COALESCE(uses_count, 0) + 1 WHERE id = $1`,
      [invite.id]
    );
  } else if (invite.source === 'cohort_invites') {
    throw invalidError();
  }

  await client.query(
    `INSERT INTO mod_official_launch.redemptions (source_table, source_id, code, user_id, user_email)
     VALUES ($1, $2, $3, $4, $5)`,
    [invite.source, invite.id, invite.code, userId, email]
  );
  return invite;
}

async function generate(db, count, admin) {
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw fail(400, 'Enter a whole number of codes between 1 and 100.');
  }
  await ensureSchema(db);
  return transaction(db, async (client) => {
    if (!(await tableExists(client, 'invite_codes'))) {
      await require('../../lib/inviteCodes').ensureInviteCodeTable(client);
    }
    const created = [];
    const sources = await existingSources(client);
    for (let i = 0; i < count; i++) {
      let saved = null;
      for (let attempt = 0; attempt < 24 && !saved; attempt++) {
        const code = formatInviteCode('FIN-REV');
        let collision = false;
        for (const source of sources) {
          const found = await client.query(`SELECT 1 FROM ${source} WHERE UPPER(code) = $1 LIMIT 1`, [code]);
          if (found.rows.length) collision = true;
        }
        if (collision) continue;
        await client.query('SAVEPOINT launch_generate');
        try {
          const result = await client.query(
            `INSERT INTO invite_codes (code, status, created_by)
             VALUES ($1, 'ACTIVE', $2)
             RETURNING to_jsonb(invite_codes.*) AS data`,
            [code, String(admin.email || admin.id)]
          );
          saved = describeCode('invite_codes', result.rows[0].data);
          await client.query('RELEASE SAVEPOINT launch_generate');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT launch_generate');
          await client.query('RELEASE SAVEPOINT launch_generate');
          if (!err || err.code !== '23505') throw err;
        }
      }
      if (!saved) throw new Error('Could not generate a unique launch code.');
      created.push(saved);
    }
    await audit(client, admin, 'generated', { count: created.length });
    return created;
  });
}

async function revoke(db, source, id, admin) {
  if (!SOURCES.includes(source) || !/^\d+$/.test(String(id))) {
    throw fail(400, 'Invalid launch code identifier.');
  }
  await ensureSchema(db);
  return transaction(db, async (client) => {
    if (!(await tableExists(client, source))) throw fail(404, 'Launch code not found.');
    const result = await client.query(
      `SELECT to_jsonb(t) AS data FROM ${source} t
       WHERE t.id::text = $1 AND UPPER(t.code) LIKE 'FIN-REV-%'
       FOR UPDATE`,
      [String(id)]
    );
    if (!result.rows[0]) throw fail(404, 'Launch code not found.');
    const row = result.rows[0].data;
    const invite = describeCode(source, row);
    if (invite.status !== 'ACTIVE' && invite.status !== 'EXPIRED') {
      throw fail(409, invite.status === 'USED'
        ? 'This launch code has already been used.'
        : 'This launch code is already inactive.');
    }
    if (source !== 'invite_codes') {
      throw fail(409, 'This legacy launch code cannot be revoked from this panel.');
    }
    await client.query(`UPDATE invite_codes SET status = 'REVOKED' WHERE id = $1`, [id]);
    await audit(client, admin, 'revoked', { source, id: String(id), code: invite.code });
    return { code: invite.code, source, id: String(id) };
  });
}

async function uniqueReferralCode(client) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = 'FACTS-';
    for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(alphabet.length)];
    const found = await client.query('SELECT 1 FROM users WHERE referral_code = $1 LIMIT 1', [code]);
    if (!found.rows.length) return code;
  }
  throw new Error('Could not generate a referral code.');
}

module.exports = {
  SOURCES, MIGRATION, fail, disabledError, transaction, createSchema, ensureSchema,
  tableExists, getSettings, setEnabled, overview, findCode, precheck, redeem,
  generate, revoke, uniqueReferralCode
};
