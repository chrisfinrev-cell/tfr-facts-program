'use strict';

// Identifies invited beta accounts for inactivity cleanup only.
// This does not change cohorts, subscriptions, or bank-linking access.

function clean(value) {
  return value == null ? '' : String(value).trim();
}

function upper(value) {
  return clean(value).toUpperCase();
}

function parseMetadata(raw) {
  let value = raw;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try { value = JSON.parse(value); } catch (_) { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function isBetaCohort(value) {
  return ['FOUNDER', 'PRIME100', 'PRIME_100'].includes(upper(value));
}

function isLaunchCode(code) {
  return upper(code).startsWith('FIN-REV-');
}

function hasInvitedBetaMetadata(raw) {
  const meta = parseMetadata(raw);
  if (isBetaCohort(meta.cohort) || upper(meta.cohort) === '100') return true;
  if (upper(meta.pool) === 'FOUNDER' || upper(meta.letter) === 'FOUNDER'
      || upper(meta.role) === 'FOUNDER') return true;
  if (upper(meta.letter) === 'HUNDRED') return true;
  // Master codes also use the admin pool, but are general beta accounts.
  return upper(meta.pool) === 'ADMIN'
    && !['MASTER', 'MATERIAL'].includes(upper(meta.letter));
}

async function optionalRows(client, sql, params) {
  try {
    const result = await client.query(sql, params);
    return (result && result.rows) || [];
  } catch (err) {
    // Older installations may not have every invite table.
    if (err && (err.code === '42P01' || err.code === '42703')) return [];
    throw err;
  }
}

async function loadInvitedBetaProtection(client, user, options = {}) {
  const readRows = options.strict
    ? async (db, sql, params) => (await db.query(sql, params)).rows
    : optionalRows;
  const id = String(user.id);
  const email = clean(user.email).toLowerCase();
  const account = await readRows(
    client,
    `/* invited-beta-cleanup */ SELECT to_jsonb(u)->'invite_metadata' AS invite_metadata
     FROM users u WHERE u.id = $1`,
    [user.id]
  );
  const meta = parseMetadata(account[0] ? account[0].invite_metadata : user.invite_metadata);
  if (hasInvitedBetaMetadata(meta)) return true;

  const claimedId = clean(meta.cohortInviteId);
  const cohorts = await readRows(
    client,
    `/* invited-beta-cleanup */ SELECT to_jsonb(c) AS invite
     FROM cohort_invites c
     WHERE c.id::text = $1
        OR ($2 <> '' AND LOWER(TRIM(c.invited_email)) = $2)`,
    [claimedId, email]
  );
  if (cohorts.some(({ invite }) => invite
      && isBetaCohort(invite.cohort_type)
      && !isLaunchCode(invite.code)
      && upper(invite.status) !== 'REVOKED')) {
    return true;
  }

  // Legacy signup could bind a packet through invited_by_user_id. That column
  // also stores the administrator who sent a packet, so only use it when the
  // packet has no recipient email or the recipient matches this account.
  const legacy = await readRows(
    client,
    `/* invited-beta-cleanup */ SELECT to_jsonb(c) AS invite
     FROM cohort_invites c
     WHERE to_jsonb(c)->>'invited_by_user_id' = $1
       AND COALESCE(TRIM(c.invited_email), '') = ''`,
    [id]
  );
  if (legacy.some(({ invite }) => invite
      && isBetaCohort(invite.cohort_type)
      && !isLaunchCode(invite.code)
      && upper(invite.status) !== 'REVOKED')) {
    return true;
  }

  const shared = await readRows(
    client,
    `/* invited-beta-cleanup */ SELECT code
     FROM invite_codes
     WHERE status = 'USED'
       AND UPPER(code) LIKE 'P100-%'
       AND (used_by::text = $1 OR ($2 <> '' AND LOWER(TRIM(used_by::text)) = $2))
     LIMIT 1`,
    [id, email]
  );
  if (shared.length) return true;

  const beta = await readRows(
    client,
    `/* invited-beta-cleanup */ SELECT to_jsonb(b) AS invite
     FROM beta_invites b
     WHERE to_jsonb(b)->>'claimed_by_user_id' = $1`,
    [id]
  );
  return beta.some(({ invite }) => {
    if (!invite || isLaunchCode(invite.code)) return false;
    return upper(invite.code).startsWith('FOUNDER-')
      || hasInvitedBetaMetadata(invite.recipient_metadata);
  });
}

module.exports = {
  hasInvitedBetaMetadata,
  loadInvitedBetaProtection
};
