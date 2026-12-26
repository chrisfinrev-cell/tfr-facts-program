'use strict';

function text(value) {
  return value == null ? '' : String(value).trim();
}

function redeemerOf(code) {
  if (!code) return '';
  return text(code.claimed_by_user_id) || text(code.usedBy);
}

function numericKey(value) {
  return /^\d+$/.test(value) ? value.replace(/^0+(?=\d)/, '') : null;
}

// Display-only identity of the account that redeemed each code.
// The stored usedBy value is preserved for account actions.
async function attachInviteCodeRedeemers(db, codes) {
  const list = Array.isArray(codes) ? codes : [];
  const ids = new Set();
  const emails = new Set();
  for (const code of list) {
    const key = redeemerOf(code);
    const id = numericKey(key);
    if (id) ids.add(id);
    else if (key.includes('@')) emails.add(key.toLowerCase());
  }
  if (!ids.size && !emails.size) return list;

  try {
    const result = await db.query(
      `SELECT id, name, email
       FROM users
       WHERE id::text = ANY($1::text[])
          OR LOWER(email) = ANY($2::text[])`,
      [[...ids], [...emails]]
    );
    const byId = new Map();
    const byEmail = new Map();
    for (const user of result.rows || []) {
      byId.set(String(user.id), user);
      if (user.email) byEmail.set(String(user.email).trim().toLowerCase(), user);
    }
    return list.map((code) => {
      if (!code) return code;
      const key = redeemerOf(code);
      if (!key) return code;
      const id = numericKey(key);
      const user = id ? byId.get(id) : (key.includes('@') ? byEmail.get(key.toLowerCase()) : null);
      return {
        ...code,
        used_by_name: user ? (text(user.name) || null) : null,
        used_by_email: user
          ? (text(user.email) || null)
          : (key.includes('@') ? key : null)
      };
    });
  } catch (err) {
    console.warn('[invite-codes] redeemer lookup skipped:', err && err.code ? err.code : 'unknown error');
    return list;
  }
}

module.exports = { attachInviteCodeRedeemers };
