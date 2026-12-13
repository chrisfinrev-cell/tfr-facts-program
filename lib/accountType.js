'use strict';

/**
 * Admin "Account type" label for code tables and related UIs.
 *
 * Mapping (user wording: Beta vs ongoing):
 * - Beta     → users.is_beta_tester is TRUE
 * - ongoing  → a users row resolved, but is_beta_tester is not TRUE
 * - null     → no resolvable user (UI shows —)
 *
 * Related fields (not the primary label source, but useful context):
 * - cohort: FOUNDER | PRIME100 | STANDARD (seat family; beta seats usually set is_beta_tester)
 * - cohort_authorized_tier: NONE | ELITE | BUSINESS (beta Elite/Business grant)
 * - pricing_tier / plan / subscription_status: product billing state
 */

function truthyBetaFlag(value) {
  return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 't'
    || String(value).toLowerCase() === 'true';
}

/**
 * @param {object|null|undefined} user — row-like object with at least is_beta_tester when present
 * @returns {'Beta'|'ongoing'|null}
 */
function accountTypeFromUser(user) {
  if (!user || typeof user !== 'object') return null;
  const hasId = user.id != null && String(user.id).trim() !== '';
  const hasBetaField = Object.prototype.hasOwnProperty.call(user, 'is_beta_tester')
    || Object.prototype.hasOwnProperty.call(user, 'isBetaTester');
  if (!hasId && !hasBetaField) return null;
  const flag = Object.prototype.hasOwnProperty.call(user, 'is_beta_tester')
    ? user.is_beta_tester
    : user.isBetaTester;
  return truthyBetaFlag(flag) ? 'Beta' : 'ongoing';
}

/**
 * Prefer claimed/redeemed user, else assignee looked up by email.
 * @returns {'Beta'|'ongoing'|null}
 */
function accountTypeFromResolvedUsers(claimedUser, assignedUser) {
  return accountTypeFromUser(claimedUser) || accountTypeFromUser(assignedUser) || null;
}

/**
 * Batch-load users by numeric ids and/or emails; return Map keys:
 *   id:<n> and email:<lower>
 */
async function loadUsersByIdsOrEmails(db, { ids = [], emails = [] } = {}) {
  const byKey = new Map();
  if (!db) return byKey;

  const idList = [...new Set(
    (ids || [])
      .map((v) => parseInt(v, 10))
      .filter((n) => Number.isFinite(n) && n > 0)
  )];
  const emailList = [...new Set(
    (emails || [])
      .map((v) => String(v || '').trim().toLowerCase())
      .filter((e) => e.includes('@'))
  )];

  if (!idList.length && !emailList.length) return byKey;

  const clauses = [];
  const params = [];
  if (idList.length) {
    params.push(idList);
    clauses.push(`id = ANY($${params.length}::int[])`);
  }
  if (emailList.length) {
    params.push(emailList);
    clauses.push(`LOWER(email) = ANY($${params.length}::text[])`);
  }
  const where = clauses.join(' OR ');

  async function runSelect(sql) {
    const result = await db.query(sql, params);
    for (const row of result.rows || []) {
      if (row.id != null) byKey.set('id:' + String(row.id), row);
      if (row.email) byKey.set('email:' + String(row.email).toLowerCase(), row);
    }
  }

  try {
    await runSelect(
      `SELECT id, email, is_beta_tester, pricing_tier,
              COALESCE(cohort_authorized_tier, 'NONE') AS cohort_authorized_tier,
              cohort, plan, subscription_status
       FROM users
       WHERE ${where}`
    );
  } catch (err) {
    // Older DBs may lack cohort columns — fall back to a minimal select.
    if (!/cohort|pricing_tier|is_beta|subscription/i.test(err.message || '')) throw err;
    byKey.clear();
    await runSelect(
      `SELECT id, email, is_beta_tester, pricing_tier, plan, subscription_status
       FROM users
       WHERE ${where}`
    );
  }
  return byKey;
}

/**
 * Attach account_type (+ resolved user id/email hints) onto invite_codes-shaped rows.
 */
async function attachAccountTypesToInviteCodes(db, codes) {
  const list = Array.isArray(codes) ? codes : [];
  const ids = [];
  const emails = [];
  for (const code of list) {
    if (!code) continue;
    const usedBy = code.usedBy != null ? String(code.usedBy).trim() : '';
    if (/^\d+$/.test(usedBy)) ids.push(usedBy);
    else if (usedBy.includes('@')) emails.push(usedBy);
    const assigned = code.assignedEmail || code.sent_to_email || '';
    if (assigned) emails.push(assigned);
    if (code.claimed_by_email) emails.push(code.claimed_by_email);
    if (code.claimed_by_user_id != null) ids.push(code.claimed_by_user_id);
  }
  const users = await loadUsersByIdsOrEmails(db, { ids, emails });

  return list.map((code) => {
    if (!code) return code;
    const usedBy = code.usedBy != null ? String(code.usedBy).trim() : '';
    let claimed = null;
    if (code.claimed_by_user_id != null && users.has('id:' + String(code.claimed_by_user_id))) {
      claimed = users.get('id:' + String(code.claimed_by_user_id));
    } else if (/^\d+$/.test(usedBy) && users.has('id:' + usedBy)) {
      claimed = users.get('id:' + usedBy);
    } else if (usedBy.includes('@') && users.has('email:' + usedBy.toLowerCase())) {
      claimed = users.get('email:' + usedBy.toLowerCase());
    }
    const assignedEmail = String(code.assignedEmail || code.sent_to_email || code.claimed_by_email || '')
      .trim()
      .toLowerCase();
    const assigned = assignedEmail && users.has('email:' + assignedEmail)
      ? users.get('email:' + assignedEmail)
      : null;
    const accountType = accountTypeFromResolvedUsers(claimed, assigned);
    const resolved = claimed || assigned || null;
    return {
      ...code,
      account_type: accountType,
      resolved_user_id: resolved ? resolved.id : (code.claimed_by_user_id || null),
      resolved_user_email: resolved ? resolved.email : null,
      is_beta_tester: resolved ? !!truthyBetaFlag(resolved.is_beta_tester) : null,
      pricing_tier: resolved ? (resolved.pricing_tier || null) : null,
      cohort_authorized_tier: resolved ? (resolved.cohort_authorized_tier || null) : null
    };
  });
}

module.exports = {
  accountTypeFromUser,
  accountTypeFromResolvedUsers,
  attachAccountTypesToInviteCodes,
  loadUsersByIdsOrEmails,
  truthyBetaFlag
};
