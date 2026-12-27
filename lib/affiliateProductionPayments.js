'use strict';

const crypto = require('crypto');
const source = require('./affiliateCommissionSource');

const PLANS = {
  individual_pro: { monthly: 1499, annual: 14990, env: 'STRIPE_INDIVIDUAL' },
  tfr_pro: { monthly: 2599, annual: 25990, env: 'STRIPE_TFR_PRO' },
  business_core: { monthly: 9700, env: 'STRIPE_BUSINESS_CORE' },
  business_bundle: { monthly: 29700, annual: 297000, env: 'STRIPE_BUSINESS_BUNDLE' },
  tfr_elite: { monthly: 19700, annual: 150000, env: 'STRIPE_TFR_ELITE' },
  sovereign_executive: { one_time: 1999700, env: 'STRIPE_SOVEREIGN' }
};

function idOf(value) {
  if (!value) return null;
  return typeof value === 'object' ? (value.id || null) : String(value);
}

function normalizePlan(plan) {
  if (plan === 'pro') return 'individual_pro';
  if (plan === 'household_pro') return 'tfr_pro';
  return Object.prototype.hasOwnProperty.call(PLANS, plan) ? plan : null;
}

function signingKey() {
  return process.env.STRIPE_SECRET_KEY || process.env.STRIPE_WEBHOOK_SECRET || process.env.SESSION_SECRET || '';
}

function signature(payload) {
  const key = signingKey();
  if (!key) throw new Error('Stripe checkout signing is not configured');
  return crypto.createHmac('sha256', key).update(`facts-checkout:${payload}`).digest('hex').slice(0, 24);
}

function encodeReference({ userId, plan, billing, affiliateId }) {
  const period = billing === 'annual' ? 'a' : billing === 'one_time' ? 'o' : 'm';
  const payload = [
    'facts', userId || 0, period, plan, affiliateId || 0, crypto.randomBytes(6).toString('hex')
  ].join('-');
  return `${payload}-${signature(payload)}`;
}

function decodeReference(reference) {
  if (typeof reference !== 'string' || !reference.startsWith('facts-')) return null;
  const parts = reference.split('-');
  if (parts.length !== 7) return null;
  const sig = parts.pop();
  const payload = parts.join('-');
  const expected = signature(payload);
  if (sig.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const [, user, period, plan, affiliate] = parts;
  if (!/^\d+$/.test(user) || !/^\d+$/.test(affiliate) || !normalizePlan(plan)) return null;
  const billing = { a: 'annual', o: 'one_time', m: 'monthly' }[period];
  if (!billing || !PLANS[plan][billing]) return null;
  return {
    userId: Number(user) || null,
    plan,
    billing,
    affiliateId: Number(affiliate) || null
  };
}

function cleanUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch (_) {
    return null;
  }
}

function configuredLinks() {
  const links = [];
  for (const [plan, prices] of Object.entries(PLANS)) {
    for (const billing of ['monthly', 'annual', 'one_time']) {
      if (!prices[billing]) continue;
      const key = plan === 'sovereign_executive'
        ? 'STRIPE_SOVEREIGN_LINK'
        : `${prices.env}_${billing.toUpperCase()}_LINK`;
      if (process.env[key]) links.push({ plan, billing, url: cleanUrl(process.env[key]) });
    }
  }
  return links;
}

function separateLinkConfigured(url) {
  const target = cleanUrl(url);
  if (!target) return false;
  return Object.entries(process.env).some(([key, value]) =>
    /^STRIPE_.*(PLAID|AUTO_MODE|UTILITY|ADDON|ADD_ON).*LINK/.test(key)
    && value && cleanUrl(value) === target
  );
}

async function resolveCheckout(session) {
  const ref = session.client_reference_id;
  if (ref && String(ref).startsWith('facts-')) return decodeReference(ref);
  // Numeric, legacy, and other products' references belong to their own handlers.
  if (ref) return null;

  const metadata = session.metadata || {};
  const metadataPlan = normalizePlan(metadata.plan || metadata.pricing_tier || metadata.tier);
  let resolved = null;

  const linkId = idOf(session.payment_link);
  if (linkId) {
    let link = typeof session.payment_link === 'object' ? session.payment_link : null;
    if (!link || !link.url) {
      const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
      link = await stripe.paymentLinks.retrieve(linkId);
    }
    if (source.isExcludedPayment(link) || separateLinkConfigured(link.url)) return null;
    const match = configuredLinks().find((item) => item.url && item.url === cleanUrl(link.url));
    if (!match) return null;
    resolved = { plan: match.plan, billing: match.billing };
  } else if (metadataPlan) {
    const plan = metadataPlan;
    const billing = plan === 'sovereign_executive' ? 'one_time'
      : (metadata.plan_type === 'annual' || metadata.billing === 'annual' ? 'annual' : 'monthly');
    if (!PLANS[plan][billing]) return null;
    resolved = { plan, billing };
  }
  if (!resolved) return null;

  return {
    ...resolved,
    userId: null,
    affiliateId: null,
    referralCode: metadata.referral_code || null
  };
}

function paymentKey(id) {
  return `facts-payment:${crypto.createHash('sha256').update(String(id)).digest('hex')}`;
}

async function claimPayment(client, id, type) {
  const result = await client.query(
    `INSERT INTO processed_stripe_events (event_id, event_type)
     VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
    [paymentKey(id), type]
  );
  return result.rowCount > 0;
}

function expiry(billing, from = new Date()) {
  const date = new Date(from);
  if (billing === 'one_time') date.setFullYear(date.getFullYear() + 100);
  else if (billing === 'annual') date.setFullYear(date.getFullYear() + 1);
  else date.setMonth(date.getMonth() + 1);
  return date;
}

function commissionAmount(object, plan, billing) {
  const raw = object.object === 'invoice' || object.amount_paid !== undefined
    ? object.amount_paid
    : object.amount_total;
  if (raw == null) return 0;
  let amount = Number(raw);
  if (!Number.isFinite(amount) || amount <= 0) return 0;

  const tax = Number(
    (object.total_details && object.total_details.amount_tax)
    || object.tax
    || 0
  );
  if (tax > 0) amount -= tax;

  const lines = (object.lines && object.lines.data)
    || (object.line_items && object.line_items.data)
    || [];
  let excluded = 0;
  let included = 0;
  for (const line of lines) {
    const value = Number(line.amount != null ? line.amount : line.amount_total) || 0;
    if (source.lineExcluded(line)) excluded += Math.max(0, value);
    else included += Math.max(0, value);
  }
  if (excluded > 0) {
    amount = Math.min(amount - excluded, included);
  }
  const corePrice = PLANS[plan] && PLANS[plan][billing];
  if (corePrice) amount = Math.min(amount, corePrice);
  return Math.max(0, Math.round(amount));
}

async function syncStripeSubscription(client, userId, values) {
  if (!(await source.tableExists(client, 'stripe_subscriptions')) || !values.stripe_subscription_id) return;
  const cols = await source.columns(client, 'stripe_subscriptions');
  if (!cols.has('user_id') || !cols.has('stripe_subscription_id')) return;
  const entries = Object.entries(values).filter(([key, value]) => cols.has(key) && value !== undefined);
  const existing = await client.query(
    'SELECT 1 FROM stripe_subscriptions WHERE user_id = $1 AND stripe_subscription_id = $2 LIMIT 1',
    [userId, values.stripe_subscription_id]
  );
  const q = (name) => `"${name.replace(/"/g, '""')}"`;
  if (existing.rows.length) {
    const updates = entries.filter(([key]) => key !== 'stripe_subscription_id');
    if (updates.length) {
      await client.query(
        `UPDATE stripe_subscriptions SET ${updates.map(([key], i) => `${q(key)} = $${i + 3}`).join(', ')}
          WHERE user_id = $1 AND stripe_subscription_id = $2`,
        [userId, values.stripe_subscription_id, ...updates.map(([, value]) => value)]
      );
    }
  } else {
    const insert = [['user_id', userId], ...entries];
    await client.query(
      `INSERT INTO stripe_subscriptions (${insert.map(([key]) => q(key)).join(', ')})
       VALUES (${insert.map((_, i) => `$${i + 1}`).join(', ')})`,
      insert.map(([, value]) => value)
    );
  }
}

async function createCheckout(pool, req, res, options) {
  const { email, plan, referral_code, balanceToApply, billingIsAnnual, stripeLink, planAmount } = options;
  if (balanceToApply > 0) {
    return res.status(400).json({
      error: 'Referral balance cannot be applied to this checkout. Please pay through Stripe.'
    });
  }
  if (balanceToApply < 0) {
    return res.status(400).json({ error: 'Invalid balance' });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const user = (await pool.query(
    'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [normalizedEmail]
  )).rows[0];

  let affiliateId = null;
  if (referral_code) {
    const affiliate = await source.findAffiliateByCode(pool, referral_code);
    if (affiliate) {
      const allowed = affiliate.status === 'active'
        || await require('./affiliateCommissionWaiver').canWaivedAffiliateEarn(pool, affiliate.user_id, affiliate);
      if (allowed) affiliateId = affiliate.id;
    }
    try {
      await source.trackProductionReferral(pool, normalizedEmail, referral_code);
    } catch (err) {
      console.error('trackReferral error:', err.message);
    }
  }

  const billing = plan === 'sovereign_executive' ? 'one_time' : (billingIsAnnual ? 'annual' : 'monthly');
  const reference = encodeReference({
    userId: user ? user.id : null,
    plan,
    billing,
    affiliateId
  });
  const paymentUrl = new URL(stripeLink);
  paymentUrl.searchParams.set('prefilled_email', normalizedEmail);
  paymentUrl.searchParams.set('client_reference_id', reference);
  return res.json({
    subscription_id: reference,
    payment_url: paymentUrl.toString(),
    balance_used: 0,
    stripe_amount: planAmount,
    message: 'Proceed to Stripe checkout.'
  });
}

async function verifyCheckout(pool, reference, res) {
  const decoded = decodeReference(String(reference));
  if (!decoded) return res.status(404).json({ error: 'Subscription not found' });
  if (!decoded.userId) {
    return res.json({ verified: false, status: 'pending' });
  }
  const result = await pool.query(
    'SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1', [decoded.userId]
  );
  const user = result.rows[0] && result.rows[0].data;
  if (!user) return res.status(404).json({ error: 'Subscription not found' });
  const active = user.subscription_status === 'active'
    && user.paid_until && new Date(user.paid_until) > new Date();
  return res.json({ verified: !!active, status: active ? 'completed' : 'pending' });
}

async function applyReferral(pool, user, checkout) {
  let code = checkout.referralCode || null;
  if (checkout.affiliateId) {
    const result = await pool.query(
      `SELECT COALESCE(to_jsonb(a)->>'referral_code',
                       to_jsonb(u)->>'referral_code',
                       to_jsonb(u)->>'affiliate_code') AS code
         FROM affiliates a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.id = $1`,
      [checkout.affiliateId]
    );
    code = result.rows[0] && result.rows[0].code;
    if (!code && await source.tableExists(pool, 'partners')) {
      const partner = await pool.query(
        `SELECT p.partner_code FROM partners p
           JOIN affiliates a ON a.user_id = p.user_id
          WHERE a.id = $1 ORDER BY p.id LIMIT 1`,
        [checkout.affiliateId]
      );
      code = partner.rows[0] && partner.rows[0].partner_code;
    }
  }
  if (code) await source.trackProductionReferral(pool, user.email, code);
}

function invoiceSubscription(invoice) {
  return idOf(invoice.subscription)
    || idOf(invoice.parent && invoice.parent.subscription_details && invoice.parent.subscription_details.subscription);
}

async function handleWebhook(event, deps) {
  const { pool, processCommission, exemptEmails } = deps;
  const object = event.data && event.data.object;
  if (!object) return false;

  const checkoutEvent = event.type === 'checkout.session.completed'
    || event.type === 'checkout.session.async_payment_succeeded';
  const renewalEvent = event.type === 'invoice.payment_succeeded';
  if (!checkoutEvent && !renewalEvent) return false;

  if (source.isExcludedPayment(object)) {
    console.log('[Stripe Webhook] Separate or non-commissionable payment skipped:', event.type);
    return true;
  }

  if (checkoutEvent) {
    const session = object;
    const checkout = await resolveCheckout(session);
    if (!checkout) {
      if (session.client_reference_id && String(session.client_reference_id).startsWith('facts-')) {
        console.warn('[Stripe Webhook] Invalid subscription checkout reference');
      }
      return true;
    }
    if (session.payment_status !== 'paid') {
      console.log('[Stripe Webhook] Checkout is not paid; waiting for payment:', session.id);
      return true;
    }
    if (session.currency && String(session.currency).toLowerCase() !== 'usd') return true;
    if (!session.id) throw new Error('Stripe checkout session has no ID');

    const stripeEmail = String(
      (session.customer_details && session.customer_details.email) || session.customer_email || ''
    ).trim().toLowerCase();

    const client = await pool.connect();
    let user;
    let activated = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [paymentKey(session.id)]);

      let result;
      if (checkout.userId) {
        result = await client.query(
          'SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1 FOR UPDATE', [checkout.userId]
        );
        if (!result.rows.length) throw new Error('Checkout user no longer exists');
      } else {
        if (!stripeEmail || !stripeEmail.includes('@')) throw new Error('Stripe checkout has no customer email');
        if (exemptEmails.includes(stripeEmail)) {
          await client.query('ROLLBACK');
          return true;
        }
        await client.query(
          `INSERT INTO users (email, plan, created_at) VALUES ($1, 'free', NOW())
           ON CONFLICT (LOWER(email)) DO NOTHING`,
          [stripeEmail]
        );
        result = await client.query(
          'SELECT to_jsonb(u) AS data FROM users u WHERE LOWER(u.email) = LOWER($1) FOR UPDATE',
          [stripeEmail]
        );
      }
      user = result.rows[0].data;
      if (exemptEmails.includes(String(user.email).toLowerCase())) {
        await client.query('ROLLBACK');
        return true;
      }

      activated = await claimPayment(client, session.id, 'facts.subscription.checkout');
      if (activated) {
        const paidUntil = expiry(checkout.billing);
        const stripeSubscriptionId = idOf(session.subscription);
        const values = {
          plan: 'paid',
          paid_until: paidUntil,
          subscription_status: 'active',
          subscription_plan: checkout.plan,
          subscription_plan_type: checkout.billing,
          pricing_tier: checkout.plan,
          subscription_expires_at: paidUntil,
          subscription_updated_at: new Date(),
          updated_at: new Date()
        };
        if (stripeSubscriptionId) values.stripe_subscription_id = stripeSubscriptionId;
        if (idOf(session.customer)) values.stripe_customer_id = idOf(session.customer);
        await source.updateUser(client, user.id, values);
        await syncStripeSubscription(client, user.id, {
          stripe_subscription_id: stripeSubscriptionId,
          stripe_customer_id: idOf(session.customer),
          plan: checkout.plan,
          status: 'active',
          current_period_start: new Date(),
          current_period_end: paidUntil,
          paid_until: paidUntil
        });
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    await applyReferral(pool, user, checkout);
    const amount = commissionAmount(session, checkout.plan, checkout.billing);
    if (amount > 0) {
      await processCommission(session.id, false, {
        user_id: user.id,
        email: user.email,
        plan: checkout.plan,
        plan_type: checkout.billing,
        amount_cents: amount
      });
    }
    if (activated && deps.afterCheckout) await deps.afterCheckout(user.id, checkout.plan, idOf(session.subscription));
    return true;
  }

  const invoice = object;
  if (invoice.billing_reason === 'subscription_create') return true;
  const stripeSubId = invoiceSubscription(invoice);
  if (!stripeSubId) return true;

  const lines = (invoice.lines && invoice.lines.data) || [];
  if (lines.length && lines.every((line) => source.lineExcluded(line))) return true;

  const client = await pool.connect();
  let user;
  let plan;
  let billing;
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT to_jsonb(u) AS data FROM users u
        WHERE to_jsonb(u)->>'stripe_subscription_id' = $1 FOR UPDATE`,
      [stripeSubId]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      console.warn('[Stripe Webhook] Renewal has no matching subscription user:', stripeSubId);
      return true;
    }
    user = result.rows[0].data;
    if (exemptEmails.includes(String(user.email).toLowerCase())) {
      await client.query('ROLLBACK');
      return true;
    }

    plan = normalizePlan(user.pricing_tier) || normalizePlan(user.subscription_plan);
    if (!plan) {
      await client.query('ROLLBACK');
      console.warn('[Stripe Webhook] Renewal user has no recognized subscription plan:', user.id);
      return true;
    }

    const recurring = lines.map((line) =>
      (line.price && line.price.recurring)
      || (line.plan && line.plan.interval ? line.plan : null)
      || (line.pricing && line.pricing.recurring)
    ).find(Boolean);
    if (recurring && recurring.interval) {
      billing = recurring.interval === 'year' ? 'annual' : 'monthly';
    } else if (user.subscription_plan_type === 'annual' || user.subscription_plan_type === 'monthly') {
      billing = user.subscription_plan_type;
    } else if (PLANS[plan].annual && Number(invoice.amount_paid) === PLANS[plan].annual) {
      billing = 'annual';
    } else {
      billing = plan === 'sovereign_executive' ? 'one_time' : 'monthly';
    }

    if (!invoice.id) throw new Error('Stripe invoice has no ID');
    const first = await claimPayment(client, invoice.id, 'facts.subscription.renewal');
    if (first) {
      const current = user.paid_until ? new Date(user.paid_until) : new Date();
      const base = current > new Date() ? current : new Date();
      const paidUntil = expiry(billing, base);
      await source.updateUser(client, user.id, {
        plan: 'paid',
        paid_until: paidUntil,
        subscription_status: 'active',
        subscription_expires_at: paidUntil,
        subscription_updated_at: new Date(),
        updated_at: new Date()
      });
      await syncStripeSubscription(client, user.id, {
        stripe_subscription_id: stripeSubId,
        plan,
        status: 'active',
        current_period_end: paidUntil,
        paid_until: paidUntil
      });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const amount = commissionAmount(invoice, plan, billing);
  if (amount > 0) {
    await processCommission(invoice.id, true, {
      user_id: user.id,
      email: user.email,
      plan,
      plan_type: billing,
      amount_cents: amount
    });
  }
  return true;
}

module.exports = {
  PLANS,
  createCheckout,
  verifyCheckout,
  handleWebhook,
  encodeReference,
  decodeReference,
  invoiceSubscription
};
