'use strict';

function clean(value) {
  return value == null ? '' : String(value).trim();
}

function metadata(raw) {
  let value = raw;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try { value = JSON.parse(value); } catch (_) { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function cohortOf(value) {
  const key = clean(value).toUpperCase();
  if (key === 'PRIME_100') return 'PRIME100';
  return key === 'FOUNDER' || key === 'PRIME100' ? key : null;
}

// Read-only listing. Viewing this section does not create tables or invite codes.
async function listAdminCohortInvites(db) {
  const tables = await db.query(`
    SELECT to_regclass('cohort_invites') IS NOT NULL AS invites,
           to_regclass('cohort_agreements_signed') IS NOT NULL AS agreements
  `);
  if (!tables.rows[0] || !tables.rows[0].invites) return [];

  const rows = await db.query(`
    SELECT to_jsonb(c) AS invite
    FROM cohort_invites c
    WHERE UPPER(TRIM(c.cohort_type)) IN ('FOUNDER', 'PRIME100', 'PRIME_100')
      AND UPPER(c.code) NOT LIKE 'FIN-REV-%'
    ORDER BY c.id DESC
  `);
  const invites = rows.rows.map((row) => row.invite);
  if (!invites.length) return [];

  const agreements = new Map();
  if (tables.rows[0].agreements) {
    const signed = await db.query(`
      SELECT j.invite_id, j.user_id, j.full_legal_name, j.signer_email, j.signed_at
      FROM cohort_agreements_signed a
      CROSS JOIN LATERAL jsonb_to_record(to_jsonb(a)) AS j(
        invite_id text, user_id text, full_legal_name text, signer_email text, signed_at text
      )
      WHERE j.invite_id = ANY($1::text[])
    `, [invites.map((invite) => String(invite.id))]);
    for (const row of signed.rows) agreements.set(String(row.invite_id), row);
  }

  const inviteIds = invites.map((invite) => String(invite.id));
  const userIds = [...agreements.values()].map((a) => clean(a.user_id)).filter(Boolean);
  const emails = [...new Set(invites.map((invite) => clean(invite.invited_email).toLowerCase()).filter(Boolean))];
  const usersResult = await db.query(`
    WITH account AS (
      SELECT u.id, u.name, u.email, to_jsonb(u)->'invite_metadata' AS meta
      FROM users u
    )
    SELECT id, name, email, meta
    FROM account
    WHERE id::text = ANY($1::text[])
       OR LOWER(email) = ANY($2::text[])
       OR (CASE WHEN jsonb_typeof(meta) = 'object' THEN meta->>'cohortInviteId' END) = ANY($3::text[])
    ORDER BY id
  `, [userIds, emails, inviteIds]);

  const byId = new Map();
  const byEmail = new Map();
  const byInvite = new Map();
  for (const user of usersResult.rows) {
    byId.set(String(user.id), user);
    if (user.email) byEmail.set(clean(user.email).toLowerCase(), user);
    const claimed = clean(metadata(user.meta).cohortInviteId);
    if (claimed && !byInvite.has(claimed)) byInvite.set(claimed, user);
  }

  const now = Date.now();
  return invites.map((invite) => {
    const id = String(invite.id);
    const agreement = agreements.get(id) || null;
    let account = null;
    if (agreement) {
      const user = agreement.user_id != null ? byId.get(String(agreement.user_id)) : null;
      account = {
        name: clean(user && user.name) || clean(agreement.full_legal_name) || null,
        email: clean(user && user.email) || clean(agreement.signer_email) || null,
        linkedBy: 'signed'
      };
    } else if (byInvite.has(id)) {
      const user = byInvite.get(id);
      account = { name: clean(user.name) || null, email: clean(user.email) || null, linkedBy: 'claimed' };
    } else {
      const user = byEmail.get(clean(invite.invited_email).toLowerCase());
      if (user) {
        // An existing account may have received the packet after signing up.
        const claimedOther = clean(metadata(user.meta).cohortInviteId);
        if (!claimedOther || claimedOther === id) {
          account = { name: clean(user.name) || null, email: clean(user.email) || null, linkedBy: 'email' };
        }
      }
    }

    const storedStatus = clean(invite.status).toUpperCase() || 'PENDING';
    const expired = ['PENDING', 'CLAIMED'].includes(storedStatus)
      && invite.expires_at && new Date(invite.expires_at).getTime() <= now;
    return {
      id: invite.id,
      code: invite.code,
      cohort: cohortOf(invite.cohort_type),
      invitedName: clean(invite.invited_name) || null,
      invitedEmail: clean(invite.invited_email) || null,
      status: expired ? 'EXPIRED' : storedStatus,
      createdAt: invite.created_at || null,
      expiresAt: invite.expires_at || null,
      signedAt: invite.signed_at || (agreement && agreement.signed_at) || null,
      account
    };
  });
}

module.exports = { listAdminCohortInvites };
