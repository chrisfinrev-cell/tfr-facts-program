'use strict';

async function tableExists(db, name) {
  const result = await db.query('SELECT to_regclass($1) IS NOT NULL AS present', [name]);
  return result.rows[0].present === true;
}

async function columns(db, name) {
  const result = await db.query(
    `SELECT attname FROM pg_attribute
      WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped`,
    [name]
  );
  return new Set(result.rows.map((row) => row.attname));
}

function quote(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

async function updateUser(db, userId, values) {
  const available = await columns(db, 'users');
  const entries = Object.entries(values).filter(([key]) => available.has(key));
  if (!entries.length) return;
  const sets = entries.map(([key], i) => `${quote(key)} = $${i + 2}`);
  await db.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, [
    userId, ...entries.map(([, value]) => value)
  ]);
}

function excludedText(value) {
  const text = String(value == null ? '' : value).toLowerCase();
  return /plaid|auto[_\s-]*mode|utility|add[_\s-]*on/.test(text);
}

function metadataExcluded(metadata) {
  if (!metadata || typeof metadata !== 'object') return false;
  if (metadata.commissionable === false || String(metadata.commissionable).toLowerCase() === 'false') return true;
  return Object.entries(metadata).some(([key, value]) => {
    if (/^(kind|type|purpose|product|product_type|plan|tier|upgrade_type|billing_type|category)$/i.test(key)) {
      return excludedText(value) || /LINKED_PERSONAL_ELITE/i.test(String(value));
    }
    return false;
  });
}

function lineExcluded(line) {
  if (!line) return false;
  const price = line.price || (line.pricing && line.pricing.price_details) || {};
  const priceId = typeof price === 'string' ? price : (price.id || price.price);
  const configured = [
    process.env.STRIPE_AUTO_MODE_UTILITY_PRICE_ID,
    process.env.STRIPE_PLAID_ADDON_PRICE_ID,
    process.env.STRIPE_PLAID_PRICE_ID
  ].filter(Boolean);
  if (priceId && configured.includes(priceId)) return true;
  return metadataExcluded(line.metadata)
    || metadataExcluded(price && price.metadata)
    || excludedText(line.description)
    || excludedText(price && (price.nickname || price.lookup_key));
}

function isExcludedPayment(object) {
  if (!object) return false;
  return metadataExcluded(object.metadata)
    || metadataExcluded(object.subscription_details && object.subscription_details.metadata)
    || metadataExcluded(object.parent && object.parent.subscription_details && object.parent.subscription_details.metadata)
    || excludedText(object.plan)
    || excludedText(object.plan_type)
    || excludedText(object.kind)
    || object.commissionable === false;
}

async function findAffiliateByCode(db, referralCode) {
  const code = String(referralCode || '').trim();
  if (!code || /^FIN-REV-/i.test(code)) return null;
  const result = await db.query(
    `SELECT a.*
       FROM affiliates a
       LEFT JOIN users u ON u.id = a.user_id
      WHERE UPPER(to_jsonb(a)->>'referral_code') = UPPER($1)
         OR UPPER(to_jsonb(u)->>'referral_code') = UPPER($1)
         OR UPPER(to_jsonb(u)->>'affiliate_code') = UPPER($1)
      ORDER BY CASE WHEN to_jsonb(a)->>'referral_code' = $1 THEN 0 ELSE 1 END,
               CASE WHEN a.status = 'active' THEN 0 ELSE 1 END,
               a.id ASC
      LIMIT 1`,
    [code]
  );
  if (result.rows.length) return result.rows[0];

  if (await tableExists(db, 'partners')) {
    const partner = await db.query(
      `SELECT a.*
         FROM partners p
         JOIN affiliates a ON a.user_id = p.user_id
        WHERE p.partner_code = $1
        ORDER BY CASE WHEN a.status = 'active' THEN 0 ELSE 1 END, a.id ASC
        LIMIT 1`,
      [code]
    );
    if (partner.rows.length) return partner.rows[0];
  }
  return null;
}

// Resolve the referring user from the referral fields and tables used in production.
async function referrerForUser(db, user) {
  if (!user) return { userId: null, affiliateId: null };
  if (user.referred_by_user_id) {
    return { userId: user.referred_by_user_id, affiliateId: user.referred_by_affiliate_id || null };
  }
  if (user.referred_by_affiliate_id) {
    const aff = await db.query('SELECT id, user_id FROM affiliates WHERE id = $1', [user.referred_by_affiliate_id]);
    if (aff.rows.length) return { userId: aff.rows[0].user_id, affiliateId: aff.rows[0].id };
  }
  if (user.referrer_id) return { userId: user.referrer_id, affiliateId: null };

  if (await tableExists(db, 'affiliate_referrals')) {
    const cols = await columns(db, 'affiliate_referrals');
    if (cols.has('referred_user_id') && cols.has('affiliate_id')) {
      const direct = await db.query(
        `SELECT a.id, a.user_id
           FROM affiliate_referrals r JOIN affiliates a ON a.id = r.affiliate_id
          WHERE r.referred_user_id = $1 ORDER BY r.id ASC LIMIT 1`,
        [user.id]
      );
      if (direct.rows.length) return { userId: direct.rows[0].user_id, affiliateId: direct.rows[0].id };
    }
    if (cols.has('referred_user_id') && cols.has('partner_id') && await tableExists(db, 'partners')) {
      const partner = await db.query(
        `SELECT a.id, a.user_id
           FROM affiliate_referrals r
           JOIN partners p ON p.id = r.partner_id
           JOIN affiliates a ON a.user_id = p.user_id
          WHERE r.referred_user_id = $1
          ORDER BY r.id ASC, CASE WHEN a.status = 'active' THEN 0 ELSE 1 END, a.id ASC
          LIMIT 1`,
        [user.id]
      );
      if (partner.rows.length) return { userId: partner.rows[0].user_id, affiliateId: partner.rows[0].id };
    }
  }

  const aff = await db.query(
    `SELECT p.id, p.user_id
       FROM affiliates a
       JOIN affiliates p ON p.id::text = to_jsonb(a)->>'parent_affiliate_id'
      WHERE a.user_id = $1
      ORDER BY a.id ASC LIMIT 1`,
    [user.id]
  );
  if (aff.rows.length) return { userId: aff.rows[0].user_id, affiliateId: aff.rows[0].id };
  return { userId: null, affiliateId: null };
}

async function recordPartnerReferral(db, affiliate, referredUserId) {
  if (!(await tableExists(db, 'affiliate_referrals'))) return;
  const cols = await columns(db, 'affiliate_referrals');
  if (!cols.has('referred_user_id')) return;

  if (cols.has('affiliate_id')) {
    await db.query(
      `INSERT INTO affiliate_referrals (affiliate_id, referred_user_id, status)
       SELECT $1::integer, $2::integer, 'registered'
        WHERE NOT EXISTS (
          SELECT 1 FROM affiliate_referrals WHERE affiliate_id = $1::integer AND referred_user_id = $2::integer
        )`,
      [affiliate.id, referredUserId]
    );
    return;
  }
  if (cols.has('partner_id') && affiliate.user_id != null && await tableExists(db, 'partners')) {
    await db.query(
      `INSERT INTO affiliate_referrals (partner_id, referred_user_id, status)
       SELECT p.id, $2::integer, 'registered'
         FROM partners p
        WHERE p.user_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM affiliate_referrals r
             WHERE r.partner_id = p.id AND r.referred_user_id = $2::integer
          )
        ORDER BY p.id ASC LIMIT 1`,
      [affiliate.user_id, referredUserId]
    );
  }
}

async function trackProductionReferral(db, email, referralCode) {
  const affiliate = await findAffiliateByCode(db, referralCode);
  if (!affiliate) return;
  if (affiliate.status !== 'active'
      && !(await require('./affiliateCommissionWaiver').canWaivedAffiliateEarn(db, affiliate.user_id, affiliate))) {
    return;
  }

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'SELECT to_jsonb(u) AS data FROM users u WHERE LOWER(u.email) = LOWER($1) FOR UPDATE',
      [email]
    );
    if (!result.rows.length) {
      await client.query('COMMIT');
      return;
    }
    const user = result.rows[0].data;
    if (affiliate.user_id != null && String(affiliate.user_id) === String(user.id)) {
      await client.query('COMMIT');
      return;
    }

    const existing = await referrerForUser(client, user);
    let hasRecordedReferrer = user.referred_by_user_id || user.referred_by_affiliate_id || user.referrer_id;
    if (!hasRecordedReferrer && await tableExists(client, 'orphan_assignment_events')) {
      const placement = await client.query(
        'SELECT 1 FROM orphan_assignment_events WHERE new_user_id = $1 LIMIT 1',
        [user.id]
      );
      hasRecordedReferrer = placement.rows.length > 0;
    }

    // Do not create a cycle in the referral tree.
    const seen = new Set([String(user.id)]);
    let ancestorId = affiliate.user_id;
    for (let hop = 0; ancestorId != null && hop < 30; hop++) {
      if (seen.has(String(ancestorId))) {
        await client.query('COMMIT');
        return;
      }
      seen.add(String(ancestorId));
      const ancestor = await client.query('SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1', [ancestorId]);
      if (!ancestor.rows.length) break;
      ancestorId = (await referrerForUser(client, ancestor.rows[0].data)).userId;
    }

    if (!hasRecordedReferrer) {
      const values = { updated_at: new Date() };
      if (affiliate.user_id != null) values.referred_by_user_id = affiliate.user_id;
      values.referred_by_affiliate_id = affiliate.id;
      values.referred_by_code = String(referralCode).trim();
      await updateUser(client, user.id, values);

      await recordPartnerReferral(client, affiliate, user.id);

      const affCols = await columns(client, 'affiliates');
      if (affCols.has('parent_affiliate_id')) {
        const own = await client.query('SELECT * FROM affiliates WHERE user_id = $1 ORDER BY id ASC FOR UPDATE', [user.id]);
        for (const row of own.rows) {
          if (row.parent_affiliate_id != null || String(row.id) === String(affiliate.id)) continue;
          const sets = ['parent_affiliate_id = $2'];
          const params = [row.id, affiliate.id];
          if (affCols.has('affiliate_level')) {
            params.push(Math.min((Number(affiliate.affiliate_level) || 1) + 1, 5));
            sets.push(`affiliate_level = $${params.length}`);
          }
          if (affCols.has('placement_method')) sets.push("placement_method = 'code'");
          if (affCols.has('updated_at')) sets.push('updated_at = NOW()');
          await client.query(`UPDATE affiliates SET ${sets.join(', ')} WHERE id = $1`, params);
        }
      }
    } else if (
      (affiliate.user_id != null && String(existing.userId) === String(affiliate.user_id))
      || String(existing.affiliateId) === String(affiliate.id)
    ) {
      await recordPartnerReferral(client, affiliate, user.id);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function markPartnerReferralConverted(db, sourceUserId) {
  if (!(await tableExists(db, 'affiliate_referrals'))) return;
  const cols = await columns(db, 'affiliate_referrals');
  if (!cols.has('referred_user_id') || !cols.has('status')) return;
  const conversion = cols.has('conversion_date') ? ', conversion_date = COALESCE(conversion_date, NOW())' : '';
  await db.query(
    `UPDATE affiliate_referrals SET status = 'converted'${conversion} WHERE referred_user_id = $1`,
    [sourceUserId]
  );
}

module.exports = {
  tableExists,
  columns,
  updateUser,
  isExcludedPayment,
  lineExcluded,
  findAffiliateByCode,
  referrerForUser,
  trackProductionReferral,
  markPartnerReferralConverted
};
