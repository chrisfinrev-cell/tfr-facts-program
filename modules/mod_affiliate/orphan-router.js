/**
 * 10-Tier Orphan User Split Engine
 *
 * Every referred user stays with the member whose affiliate link they used.
 * Users who register without an affiliate link share one organic sequence:
 * the company receives the first 50, then splits organic users with the orphan pool.
 * Company personal invites always go to the company.
 *
 * Split is company:field. Cycle size = company slots + field slots.
 * Within a cycle, the last slot (pos % cycleSize === 0) goes to company.
 *
 * Pure helpers are exported for tests. routeOrphanUser is the registration hook.
 */

'use strict';

const ORPHAN_TIERS = [
  { level: 1, min: 1,     max: 50,     company: 1, field: 0,  cycleSize: 1,  label: '1:0' },
  { level: 2, min: 51,    max: 200,    company: 1, field: 1,  cycleSize: 2,  label: '1:1' },
  { level: 3, min: 201,   max: 500,    company: 1, field: 2,  cycleSize: 3,  label: '1:2' },
  { level: 4, min: 501,   max: 1000,   company: 1, field: 3,  cycleSize: 4,  label: '1:3' },
  { level: 5, min: 1001,  max: 1750,   company: 1, field: 4,  cycleSize: 5,  label: '1:4' },
  { level: 6, min: 1751,  max: 2800,   company: 1, field: 5,  cycleSize: 6,  label: '1:5' },
  { level: 7, min: 2801,  max: 5550,   company: 1, field: 10, cycleSize: 11, label: '1:10' },
  { level: 8, min: 5551,  max: 10800,  company: 1, field: 20, cycleSize: 21, label: '1:20' },
  { level: 9, min: 10801, max: 19550,  company: 1, field: 35, cycleSize: 36, label: '1:35' },
  { level: 10, min: 19551, max: Infinity, company: 1, field: 50, cycleSize: 51, label: '1:50' }
];

function getTierForCount(nextIndex) {
  const n = Math.max(1, parseInt(nextIndex, 10) || 1);
  return ORPHAN_TIERS.find(t => n >= t.min && n <= t.max) || ORPHAN_TIERS[ORPHAN_TIERS.length - 1];
}

/**
 * @param {number} nextIndex 1-based cumulative assignment number for this affiliate
 * @returns {boolean} true when this slot is the company keep
 */
function assignsToCompany(nextIndex) {
  const tier = getTierForCount(nextIndex);
  const posInTier = nextIndex - tier.min + 1;
  if (tier.cycleSize <= 1) return true;
  return posInTier % tier.cycleSize === 0;
}

function decidePlacement(nextIndex, affiliateId, companyRootId) {
  const tier = getTierForCount(nextIndex);
  const toCompany = assignsToCompany(nextIndex);
  return {
    tierLevel: tier.level,
    splitLabel: tier.label,
    cycleSize: tier.cycleSize,
    nextIndex,
    assignedToId: toCompany ? companyRootId : affiliateId,
    destination: toCompany ? 'company' : 'affiliate'
  };
}

async function resolveCompanyRootId(client) {
  const envId = parseInt(process.env.COMPANY_ROOT_ID, 10);
  if (Number.isInteger(envId) && envId > 0) return envId;

  const master = await client.query(
    `SELECT id FROM affiliates WHERE is_master_node = true ORDER BY id ASC LIMIT 1`
  ).catch(() => ({ rows: [] }));
  if (master.rows[0]) return master.rows[0].id;

  const first = await client.query(
    `SELECT id FROM affiliates ORDER BY id ASC LIMIT 1`
  ).catch(() => ({ rows: [] }));
  return first.rows[0] ? first.rows[0].id : null;
}

async function resolveAffiliateId(client, { affiliateId, refCode }) {
  if (affiliateId) {
    const check = await client.query('SELECT id FROM affiliates WHERE id = $1', [affiliateId]);
    if (check.rows[0]) return check.rows[0].id;
  }
  if (!refCode) return null;
  const code = String(refCode).trim();
  if (!code || /^FIN-REV-/i.test(code)) return null;

  const byAffCode = await client.query(
    `SELECT id FROM affiliates WHERE UPPER(referral_code) = UPPER($1) LIMIT 1`,
    [code]
  );
  if (byAffCode.rows[0]) return byAffCode.rows[0].id;

  const user = await findUserByCode(client, code);
  if (user) {
    const affiliate = await affiliateForReferrer(client, user.id);
    return affiliate ? affiliate.id : null;
  }
  return null;
}

async function findUserByCode(client, code) {
  if (!code || /^FIN-REV-/i.test(String(code).trim())) return null;
  const result = await client.query(
    `SELECT id FROM users u
      WHERE UPPER(to_jsonb(u)->>'referral_code') = UPPER($1)
         OR UPPER(to_jsonb(u)->>'affiliate_code') = UPPER($1)
      ORDER BY CASE WHEN UPPER(to_jsonb(u)->>'referral_code') = UPPER($1) THEN 0 ELSE 1 END, id
      LIMIT 1`,
    [String(code).trim()]
  );
  return result.rows[0] || null;
}

// Every eligible member keeps referrals made through their own link, including
// members who have not opened the affiliate dashboard and created a profile yet.
async function affiliateForReferrer(client, userId) {
  await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
  const existing = await client.query(
    `SELECT * FROM affiliates WHERE user_id = $1
      ORDER BY CASE WHEN status IS DISTINCT FROM 'revoked' THEN 0 ELSE 1 END, id LIMIT 1`,
    [userId]
  );
  if (existing.rows[0]) {
    return existing.rows[0].status === 'revoked' ? null : existing.rows[0];
  }
  const user = (await client.query('SELECT to_jsonb(u) AS data FROM users u WHERE id = $1', [userId])).rows[0]?.data;
  if (!user) return null;
  if (require('./legacy-placement').isExcludedAccount(user)) return null;
  return require('../../lib/affiliateWorkspace').ensureLeanAffiliate(client, user);
}

function isCompanyInvite(user) {
  const meta = require('../../lib/disclosureBadges').readMeta(user.invite_metadata);
  return meta.pool === 'founder' || meta.pool === 'admin'
    || meta.companyInvite === true
    || !!(meta.reactAffiliatePlacement && meta.reactAffiliatePlacement.adminBetaSeat);
}

async function findOrphanRecipient(client, newUserId, companyRootId) {
  // Existing merit gate: active, certified affiliates with an open gift slot,
  // receiving at most three company gifts.
  const result = await client.query(
    `SELECT to_jsonb(a) AS a, to_jsonb(u) AS u
       FROM affiliates a
       JOIN users u ON u.id = a.user_id
      WHERE a.id <> $1 AND a.user_id <> $2
        AND a.status = 'active'
        AND COALESCE(a.is_master_node, false) = false
        AND COALESCE((to_jsonb(a)->>'is_ghost_slot')::boolean, false) = false
      ORDER BY a.id`,
    [companyRootId, newUserId]
  );
  const { isAdminIncomeBlockedUser } = require('../../config/adminIncomePolicy');
  const candidates = result.rows.filter(({ a, u }) =>
    a.orphan_placement_eligible === true
    && (u.is_facts_certified === true || a.is_facts_certified === true)
    && a.next_orphan_slot != null
    && a.orphan_waiting_since != null
    && Number(a.company_gifts_received || 0) < 3
    && (Number(a.next_orphan_slot) !== 5 || Number(a.personal_recruit_count || 0) >= 3)
    && !isAdminIncomeBlockedUser(u)
  );
  candidates.sort((x, y) => new Date(x.a.orphan_waiting_since) - new Date(y.a.orphan_waiting_since));
  if (candidates.length) return candidates[0].a;

  // Production uses the registration split engine and may not have the legacy
  // merit-queue columns. Distribute pooled users among active affiliates there.
  const legacyQueue = await client.query(
    `SELECT 1 FROM pg_attribute
      WHERE attrelid = to_regclass('affiliates')
        AND attname = 'next_orphan_slot' AND NOT attisdropped`
  );
  if (legacyQueue.rows.length) return null;

  const received = await client.query(
    `SELECT assigned_to_id, COUNT(*)::int AS count
       FROM orphan_assignment_events
      WHERE destination = 'orphan_pool' AND assigned_to_id <> affiliate_id
      GROUP BY assigned_to_id`
  );
  const counts = new Map(received.rows.map((r) => [String(r.assigned_to_id), r.count]));
  const eligible = [];
  for (const { a, u } of result.rows) {
    if (a.orphan_placement_eligible === false || isAdminIncomeBlockedUser(u)) continue;
    if (a.heartbeat_status === 'forfeited') continue;
    if ((counts.get(String(a.id)) || 0) >= 3) continue;
    eligible.push(a);
  }
  eligible.sort((x, y) =>
    (counts.get(String(x.id)) || 0) - (counts.get(String(y.id)) || 0) || Number(x.id) - Number(y.id)
  );
  return eligible[0] || null;
}

async function setOrphanPool(client, userId, status, recipientId = null) {
  const present = await client.query("SELECT to_regclass('orphan_pool') IS NOT NULL AS present");
  if (!present.rows[0].present) return;
  await client.query(
    `INSERT INTO orphan_pool (user_id, status, created_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (user_id) DO UPDATE SET status = EXCLUDED.status`,
    [userId, status]
  );
  if (recipientId != null) {
    const cols = await client.query(
      `SELECT attname FROM pg_attribute
        WHERE attrelid = to_regclass('orphan_pool') AND attnum > 0 AND NOT attisdropped`
    );
    const names = new Set(cols.rows.map((r) => r.attname));
    if (names.has('placement_affiliate_id') && names.has('placed_at')) {
      await client.query(
        `UPDATE orphan_pool SET placement_affiliate_id = $2, placed_at = NOW() WHERE user_id = $1`,
        [userId, recipientId]
      );
    }
  }
}

// Registration handler. Never throws to the caller — logs and returns null on failure.
async function routeOrphanUser(pool, args) {
  const newUserId = parseInt(args && args.newUserId, 10);
  if (!Number.isInteger(newUserId) || newUserId <= 0) {
    console.error('[routeOrphanUser] missing newUserId');
    return null;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query('SELECT to_jsonb(u) AS data FROM users u WHERE id = $1 FOR UPDATE', [newUserId]);
    const user = userResult.rows[0] && userResult.rows[0].data;
    if (!user) {
      await client.query('ROLLBACK');
      return null;
    }

    const prior = await client.query(
      `SELECT affiliate_id, new_user_id, assigned_to_id, tier_level, destination, split_label, next_index
         FROM orphan_assignment_events
        WHERE new_user_id = $1
        ORDER BY id ASC
        LIMIT 1`,
      [newUserId]
    );
    if (prior.rows[0]) {
      await client.query('ROLLBACK');
      const row = prior.rows[0];
      return {
        affiliateId: row.affiliate_id,
        newUserId: row.new_user_id,
        assignedToId: row.assigned_to_id,
        tierLevel: row.tier_level,
        destination: row.destination,
        nextIndex: row.next_index,
        splitLabel: row.split_label,
        replayed: true
      };
    }

    const companyRootId = await resolveCompanyRootId(client);
    if (!companyRootId) {
      console.warn('[routeOrphanUser] COMPANY_ROOT_ID unresolved — skip placement');
      await client.query('ROLLBACK');
      return null;
    }

    const { isAdminIncomeBlockedUser } = require('../../config/adminIncomePolicy');
    if (require('./legacy-placement').isExcludedAccount(user)) {
      await client.query('ROLLBACK');
      return { skipped: true, reason: 'affiliate_excluded' };
    }
    const meta = require('../../lib/disclosureBadges').readMeta(user.invite_metadata);
    const companyInvite = isCompanyInvite(user);
    let affiliateId = null;
    let companyOwned = companyInvite;

    const savedReferrer = user.referred_by_user_id || user.referrer_id || null;
    if (!companyInvite && savedReferrer && String(savedReferrer) !== String(newUserId)) {
      const referrer = (await client.query(
        'SELECT to_jsonb(u) AS data FROM users u WHERE id = $1', [savedReferrer]
      )).rows[0]?.data;
      if (referrer && require('./legacy-placement').isExcludedPersonalAccount(referrer)) {
        // Referrals from excluded personal accounts enter the organic split.
        // Remove the excluded attribution so the new user is not credited to them.
        await client.query(
          `UPDATE users SET referred_by_user_id = NULL
            WHERE id = $1 AND referred_by_user_id = $2`,
          [newUserId, referrer.id]
        );
        if (user.referrer_id != null && String(user.referrer_id) === String(referrer.id)) {
          await client.query('UPDATE users SET referrer_id = NULL WHERE id = $1', [newUserId]);
        }
      } else if (referrer && require('./legacy-placement').isExcludedAccount(referrer)) {
        companyOwned = true;
      } else if (referrer) {
        const affiliate = await affiliateForReferrer(client, referrer.id);
        affiliateId = affiliate ? affiliate.id : null;
      }
    } else if (!companyInvite && !meta.reactAffiliatePlacement) {
      affiliateId = await resolveAffiliateId(client, {
        affiliateId: args.affiliateId,
        refCode: args.refCode
      });
      if (affiliateId) {
        const owner = (await client.query(
          `SELECT a.id, to_jsonb(u) AS data
             FROM affiliates a LEFT JOIN users u ON u.id = a.user_id
            WHERE a.id = $1`,
          [affiliateId]
        )).rows[0];
        if (owner && owner.data) {
          if (String(owner.data.id) === String(newUserId)) {
            affiliateId = null;
          } else if (require('./legacy-placement').isExcludedPersonalAccount(owner.data)
              && String(affiliateId) !== String(companyRootId)) {
            companyOwned = false;
            affiliateId = null;
          } else if (require('./legacy-placement').isExcludedAccount(owner.data)) {
            companyOwned = true;
            affiliateId = null;
          } else {
            // Persist attribution for registration flows that only pass the link.
            await client.query(
              `UPDATE users SET referred_by_user_id = COALESCE(referred_by_user_id, $2) WHERE id = $1`,
              [newUserId, owner.data.id]
            );
          }
        }
      }
    }

    let event;
    if (!companyOwned && affiliateId && String(affiliateId) !== String(companyRootId)) {
      const locked = await client.query(
        `SELECT id, COALESCE(orphans_assigned_count, 0)::INTEGER AS orphans_assigned_count
           FROM affiliates WHERE id = $1 FOR UPDATE`,
        [affiliateId]
      );
      if (!locked.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      const nextIndex = locked.rows[0].orphans_assigned_count + 1;
      await client.query(
        `UPDATE affiliates SET orphans_assigned_count = $1, updated_at = NOW() WHERE id = $2`,
        [affiliateId, nextIndex]
      );
      event = {
        affiliateId,
        newUserId,
        assignedToId: affiliateId,
        tierLevel: 1,
        destination: 'affiliate',
        nextIndex,
        splitLabel: '0:1'
      };
      await persistAssignment(client, event);
      const poolTable = await client.query("SELECT to_regclass('orphan_pool') IS NOT NULL AS present");
      if (poolTable.rows[0].present) {
        await client.query(
          `DELETE FROM orphan_pool WHERE user_id = $1 AND status = 'waiting_upgrade'`,
          [newUserId]
        );
      }
    } else if (companyOwned || (affiliateId && String(affiliateId) === String(companyRootId))) {
      event = {
        affiliateId: companyRootId,
        newUserId,
        assignedToId: companyRootId,
        tierLevel: 1,
        destination: 'company',
        nextIndex: null,
        splitLabel: 'company'
      };
      await persistAssignment(client, event);
      await setOrphanPool(client, newUserId, 'corp_placed');
    } else {
      // One shared sequence for all non-affiliated signups.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('facts-organic-affiliate-placement'))");
      const count = await client.query(
        `SELECT COALESCE(MAX(next_index), 0)::int AS count
           FROM orphan_assignment_events
          WHERE affiliate_id = $1
            AND destination IN ('company', 'orphan_pool')
            AND next_index IS NOT NULL`,
        [companyRootId]
      );
      let previousCount = count.rows[0].count;
      const audit = await client.query("SELECT to_regclass('mod_cron.items') IS NOT NULL AS present");
      if (audit.rows[0].present) {
        // Cleanup retains the numeric organic position of deleted accounts.
        const retained = await client.query(
          `SELECT COALESCE(MAX(split_part(item_key, ':', 4)::int), 0)::int AS count
             FROM mod_cron.items
            WHERE job = 'inactive-account-cleanup'
              AND item_key LIKE 'inactive-account-cleanup:organic:%'
              AND split_part(item_key, ':', 3) = $1`,
          [String(companyRootId)]
        );
        previousCount = Math.max(previousCount, retained.rows[0].count);
      }
      const nextIndex = previousCount + 1;
      const placement = decidePlacement(nextIndex, null, companyRootId);
      if (nextIndex <= 50 || placement.destination === 'company') {
        event = {
          affiliateId: companyRootId,
          newUserId,
          assignedToId: companyRootId,
          tierLevel: placement.tierLevel,
          destination: 'company',
          nextIndex,
          splitLabel: placement.splitLabel
        };
        await persistAssignment(client, event);
        await setOrphanPool(client, newUserId, 'corp_placed');
      } else {
        const recipient = await findOrphanRecipient(client, newUserId, companyRootId);
        event = {
          affiliateId: companyRootId,
          newUserId,
          assignedToId: recipient ? recipient.id : companyRootId,
          tierLevel: placement.tierLevel,
          destination: 'orphan_pool',
          nextIndex,
          splitLabel: placement.splitLabel
        };
        await persistAssignment(client, event);
        await setOrphanPool(
          client, newUserId,
          recipient ? 'placed' : 'waiting_upgrade',
          recipient ? recipient.id : null
        );
        if (recipient) {
          await client.query(
            `UPDATE users SET referred_by_user_id = COALESCE(referred_by_user_id, $2) WHERE id = $1`,
            [newUserId, recipient.user_id]
          );
        }
      }
    }

    await client.query('COMMIT');
    console.log('[routeOrphanUser]', JSON.stringify({ ...event, timestamp: new Date().toISOString() }));
    return event;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    console.error('[routeOrphanUser] failed:', err.message);
    return null;
  } finally {
    client.release();
  }
}

async function persistAssignment(client, event, _opts) {
  await client.query(
    `INSERT INTO orphan_assignment_events
       (affiliate_id, new_user_id, assigned_to_id, tier_level, destination, split_label, next_index, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
    [
      event.affiliateId,
      event.newUserId,
      event.assignedToId,
      event.tierLevel,
      event.destination,
      event.splitLabel || null,
      event.nextIndex
    ]
  );

  const waiting = event.destination === 'orphan_pool'
    && String(event.assignedToId) === String(event.affiliateId);
  await client.query(
    `UPDATE users SET referred_by_affiliate_id = $1 WHERE id = $2`,
    [waiting ? null : event.assignedToId, event.newUserId]
  );

  await placeAffiliateChild(client, { ...event, waiting });
}

async function placeAffiliateChild(client, event) {
  const user = await client.query(
    `SELECT id, email, referral_code FROM users WHERE id = $1`,
    [event.newUserId]
  );
  const email = user.rows[0] && user.rows[0].email;
  if (!email) return;

  const parentId = event.waiting ? null : event.assignedToId;
  const method = event.destination === 'affiliate' ? 'ghost'
    : event.destination === 'orphan_pool' ? 'orphan' : 'orphan_split';
  const existing = await client.query(
    `SELECT id FROM affiliates WHERE user_id = $1 LIMIT 1`,
    [event.newUserId]
  );

  if (existing.rows[0]) {
    await client.query(
      `UPDATE affiliates
          SET parent_affiliate_id = $1,
              placement_method = $3,
              updated_at = NOW()
        WHERE user_id = $2
          AND parent_affiliate_id IS DISTINCT FROM $1`,
      [parentId, event.newUserId, method]
    );
    return;
  }

  await client.query(
    `INSERT INTO affiliates
       (user_id, email, referral_code, status, parent_affiliate_id, affiliate_level,
        placement_method, is_ghost_slot, created_at, updated_at)
     VALUES ($1, $2, $3, 'active', $4, 1, $5, $6, NOW(), NOW())`,
    [event.newUserId, email, user.rows[0].referral_code || null, parentId, method, false]
  );
}

async function upgradePooledOrphan(client, userId) {
  const companyRootId = await resolveCompanyRootId(client);
  const recipient = companyRootId ? await findOrphanRecipient(client, userId, companyRootId) : null;
  if (!recipient) {
    await client.query(
      `UPDATE orphan_pool SET status = 'ready_to_place', upgraded_at = NOW() WHERE user_id = $1`,
      [userId]
    );
    return;
  }
  await client.query(
    `UPDATE affiliates
        SET parent_affiliate_id = $2, placement_method = 'orphan', updated_at = NOW()
      WHERE user_id = $1`,
    [userId, recipient.id]
  );
  await client.query(
    `UPDATE users
        SET referred_by_user_id = COALESCE(referred_by_user_id, $2),
            referred_by_affiliate_id = $3
      WHERE id = $1`,
    [userId, recipient.user_id, recipient.id]
  );
  await client.query(
    `UPDATE orphan_assignment_events SET assigned_to_id = $2 WHERE new_user_id = $1`,
    [userId, recipient.id]
  );
  await setOrphanPool(client, userId, 'placed', recipient.id);
  await client.query('UPDATE orphan_pool SET upgraded_at = NOW() WHERE user_id = $1', [userId]);
}

module.exports = {
  upgradePooledOrphan,
  ORPHAN_TIERS,
  getTierForCount,
  assignsToCompany,
  decidePlacement,
  resolveCompanyRootId,
  affiliateForReferrer,
  routeOrphanUser
};
