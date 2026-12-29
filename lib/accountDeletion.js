'use strict';

// Account deletion shared by self-service deletion and administrator deletion.
// The user's workspace transfer and sweep records are removed together with the
// account in one transaction. Other records that reference the account are left
// untouched and block the deletion with a clear error.

const RECORDS = [
  ['holding_sweep_items', 'owner_user_id', 'subsidiary_workspace_id'],
  ['holding_sweep_runs', 'owner_user_id', 'holding_workspace_id'],
  ['holding_sweep_rules', 'owner_user_id', ['holding_workspace_id', 'subsidiary_workspace_id']],
  ['intercompany_transfers', 'owner_user_id', ['holding_workspace_id', 'from_workspace_id', 'to_workspace_id']],
  ['owner_draw_transfers', 'initiator_user_id', ['business_workspace_id', 'personal_workspace_id']]
];

const BLOCKED_MESSAGE = 'This account could not be deleted because other records still refer to it. Nothing was changed. Please contact support.';
const RETRY_MESSAGE = 'This account could not be deleted right now because another change was in progress. Nothing was changed. Please try again.';

class AccountDeletionError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function optionalTables(db) {
  const { rows } = await db.query(
    `SELECT name, to_regclass('public.' || name) IS NOT NULL AS present
       FROM unnest($1::text[]) AS name`,
    [RECORDS.map((r) => r[0]).concat(['affiliates'])]
  );
  return new Set(rows.filter((r) => r.present).map((r) => r.name));
}

async function deleteOwnedRecords(client, userId, present) {
  for (const [table, owner, workspaceColumns] of RECORDS) {
    if (!present.has(table)) continue;
    const columns = Array.isArray(workspaceColumns) ? workspaceColumns : [workspaceColumns];
    const foreign = columns.map((c) => `NOT EXISTS (
        SELECT 1 FROM workspaces w WHERE w.id = r.${c} AND w.owner_user_id = r.${owner})`).join(' OR ');
    const shared = await client.query(`SELECT 1 FROM ${table} r WHERE r.${owner} = $1 AND (${foreign}) LIMIT 1`, [userId]);
    if (shared.rows.length) throw new AccountDeletionError(409, BLOCKED_MESSAGE, 'DELETE_BLOCKED');
    await client.query(`DELETE FROM ${table} WHERE ${owner} = $1`, [userId]);
  }
}

async function relinkReferrals(client, user, present) {
  const parentId = user.referred_by_user_id || null;
  const children = await client.query(
    `SELECT id FROM users
      WHERE id <> $1
        AND (referred_by_user_id = $1 OR referrer_id = $1)
      FOR UPDATE`,
    [user.id]
  );
  const childCount = children.rows.length;
  if (childCount > 0) {
    await client.query(
      `UPDATE users
          SET referred_by_user_id = CASE
                WHEN referred_by_user_id = $2 THEN $1
                ELSE referred_by_user_id
              END,
              referrer_id = CASE
                WHEN referrer_id = $2 THEN $1
                ELSE referrer_id
              END
        WHERE referred_by_user_id = $2 OR referrer_id = $2`,
      [parentId, user.id]
    );
  }

  let affiliateChildrenCount = 0;
  if (present.has('affiliates')) {
    const affiliate = await client.query('SELECT id, parent_affiliate_id FROM affiliates WHERE user_id = $1', [user.id]);
    if (affiliate.rows.length) {
      const moved = await client.query(
        'UPDATE affiliates SET parent_affiliate_id = $1 WHERE parent_affiliate_id = $2',
        [affiliate.rows[0].parent_affiliate_id || null, affiliate.rows[0].id]
      );
      affiliateChildrenCount = moved.rowCount || 0;
    }
  }
  return { childCount, affiliateChildrenCount };
}

/**
 * Deletes one account. With `relinkReferrals`, the user's referral and
 * affiliate children move to the user's parent first, as administrator
 * deletion has always done. Resolves with the relink counts, or rejects with
 * an AccountDeletionError after rolling back every change.
 */
async function deleteAccount(pool, userId, { relink = false } = {}) {
  // Remove billable Plaid Items while the local access token still exists.
  // A failed remove is recorded by mod_plaid and stops deletion.
  try {
    await require('../modules/mod_plaid').removePlaidItemsForAccountDeletion(pool, userId);
  } catch (err) {
    if (err && err.code === 'PLAID_ITEM_REMOVE_FAILED') {
      throw new AccountDeletionError(err.status || 502, err.message, err.code);
    }
    throw err;
  }

  const client = await pool.connect();
  let retryable = true;
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    // Shares the owner lock used by workspace provisioning and every ledger write.
    await client.query('SELECT pg_advisory_xact_lock(74231, $1::int)', [userId]);
    const locked = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!locked.rows.length) throw new AccountDeletionError(404, 'User not found', 'USER_NOT_FOUND');
    retryable = false;
    const user = locked.rows[0];
    const present = await optionalTables(client);
    const counts = relink ? await relinkReferrals(client, user, present) : { childCount: 0, affiliateChildrenCount: 0 };
    await deleteOwnedRecords(client, userId, present);
    const deleted = await client.query('DELETE FROM users WHERE id = $1', [userId]);
    if (deleted.rowCount !== 1) throw new AccountDeletionError(409, BLOCKED_MESSAGE, 'DELETE_BLOCKED');
    await client.query('COMMIT');
    return { user, ...counts };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* the connection is released below */ }
    if (err instanceof AccountDeletionError) throw err;
    if (['23503', '23001'].includes(err.code)) throw new AccountDeletionError(409, BLOCKED_MESSAGE, 'DELETE_BLOCKED');
    if (['55P03', '40P01', '40001'].includes(err.code)) throw new AccountDeletionError(409, RETRY_MESSAGE, 'DELETE_RETRY');
    if (retryable && err.code === '57014') throw new AccountDeletionError(409, RETRY_MESSAGE, 'DELETE_RETRY');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { deleteAccount, AccountDeletionError, BLOCKED_MESSAGE, RETRY_MESSAGE };
