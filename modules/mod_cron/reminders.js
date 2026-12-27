'use strict';

const mailer = require('../../lib/mailer');
const { hasInvitedBetaMetadata } = require('../../lib/invitedBetaCleanupProtection');
const runtime = require('./runtime');

const JOB = 'send-reminders';
const MAX_EMAILS = 500;
// Resend retains idempotency keys for 24 hours.
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

function schedule(date) {
  const day = date.getUTCDate();
  const month = date.toISOString().slice(0, 7);
  return {
    day,
    month,
    date: date.toISOString().slice(0, 10),
    phase: day <= 4 ? 'opening' : day <= 7 ? 'final' : null,
    daysLeft: Math.max(0, 8 - day)
  };
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truthy(value) {
  return value === true || value === 'true' || value === 't' || value === 1;
}

function clean(value) {
  return value == null ? '' : String(value).trim();
}

function firstName(user, fallback) {
  return clean(user && user.name).split(/\s+/)[0] || fallback;
}

function metadata(raw) {
  let value = raw;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try { value = JSON.parse(value); } catch (_) { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function scopeApplies(scope, phase) {
  if (!phase) return false;
  if (scope === 'opening') return phase === 'opening';
  if (['final', 'squad', 'family'].includes(scope)) return phase === 'final';
  return true;
}

async function loadState(db, when) {
  const tables = await db.query(`
    SELECT to_regclass('public.users') IS NOT NULL AS users,
           to_regclass('public.affiliates') IS NOT NULL AS affiliates,
           to_regclass('public.affiliate_heartbeats') IS NOT NULL AS heartbeats,
           to_regclass('public.cohort_agreements_signed') IS NOT NULL AS agreements,
           to_regclass('public.cohort_invites') IS NOT NULL AS invites,
           to_regclass('public.user_hiatus_periods') IS NOT NULL AS hiatus
  `);
  const t = tables.rows[0];
  if (!t.users || !t.affiliates || !t.heartbeats || !t.agreements) {
    throw new runtime.CronError('reminder_schema_missing');
  }

  const affiliates = (await db.query(`
    SELECT to_jsonb(a) AS data FROM public.affiliates a ORDER BY a.id
  `)).rows.map((r) => r.data);

  const signedRows = (await db.query(`
    SELECT DISTINCT s.user_id
      FROM public.cohort_agreements_signed s
      ${t.invites ? 'LEFT JOIN public.cohort_invites i ON i.id = s.invite_id' : ''}
     WHERE s.user_id IS NOT NULL
       AND UPPER(s.cohort_type) IN ('FOUNDER', 'PRIME100', 'PRIME_100')
       AND s.accepted_terms = TRUE
       AND s.accepted_audit_forfeiture = TRUE
       ${t.invites ? "AND UPPER(COALESCE(i.code, '')) NOT LIKE 'FIN-REV-%' AND UPPER(COALESCE(i.status, '')) <> 'REVOKED'" : ''}
  `)).rows;
  const signed = new Set(signedRows.map((r) => String(r.user_id)));

  const ids = new Set(signed);
  for (const a of affiliates) if (a.user_id != null) ids.add(String(a.user_id));

  const userRows = (await db.query(`
    SELECT jsonb_build_object(
      'id', u.id, 'email', u.email, 'name', u.name,
      'cohort', to_jsonb(u)->'cohort',
      'invite_metadata', to_jsonb(u)->'invite_metadata',
      'deleted_at', to_jsonb(u)->'deleted_at',
      'is_deleted', to_jsonb(u)->'is_deleted'
    ) AS data
    FROM public.users u
    WHERE u.id::text = ANY($1::text[])
    ORDER BY u.id
  `, [[...ids]])).rows;
  const users = new Map(userRows.map((r) => [String(r.data.id), r.data]));

  const completed = new Set((await db.query(
    `SELECT user_id FROM public.affiliate_heartbeats
      WHERE month_year = $1 AND signature_confirmed = TRUE`,
    [when.month]
  )).rows.map((r) => String(r.user_id)));

  const hiatus = new Set();
  if (t.hiatus) {
    const rows = (await db.query(
      `SELECT user_id FROM public.user_hiatus_periods
        WHERE target_audit_month = $1 AND status = 'ACTIVE'`,
      [when.month]
    )).rows;
    for (const r of rows) hiatus.add(String(r.user_id));
  }

  const unsignedInvites = new Set();
  if (t.invites) {
    const invites = (await db.query(`
      SELECT id, LOWER(TRIM(invited_email)) AS email
        FROM public.cohort_invites
       WHERE UPPER(cohort_type) IN ('FOUNDER', 'PRIME100', 'PRIME_100')
         AND UPPER(COALESCE(code, '')) NOT LIKE 'FIN-REV-%'
         AND UPPER(COALESCE(status, '')) <> 'REVOKED'
    `)).rows;
    const byEmail = new Set(invites.map((i) => i.email).filter(Boolean));
    const byId = new Set(invites.map((i) => String(i.id)));
    for (const [id, u] of users) {
      if (byEmail.has(clean(u.email).toLowerCase())
          || byId.has(clean(metadata(u.invite_metadata).cohortInviteId))) {
        unsignedInvites.add(id);
      }
    }
  }

  const unsigned = new Set();
  const unavailable = new Set();
  for (const [id, u] of users) {
    const cohort = clean(u.cohort).toUpperCase();
    if (!signed.has(id) && (
      ['FOUNDER', 'PRIME100', 'PRIME_100'].includes(cohort)
      || hasInvitedBetaMetadata(u.invite_metadata)
      || unsignedInvites.has(id)
    )) unsigned.add(id);
    if (u.deleted_at || truthy(u.is_deleted)) unavailable.add(id);
  }

  // Lean installations may lack columns that later migrations add.
  for (const a of affiliates) {
    if (!Object.prototype.hasOwnProperty.call(a, 'status')) a.status = 'active';
    if (!Object.prototype.hasOwnProperty.call(a, 'heartbeat_status')) a.heartbeat_status = 'active';
  }

  return { affiliates, signed, users, completed, hiatus, unsigned, unavailable };
}

function buildMessages(state, when, scope = 'all') {
  const hb = require('../../jobs/heartbeat-compliance');
  const templates = hb.reminderTemplates;
  const monthLabel = hb.getMonthLabel(when.month);
  const { affiliates, signed, users, completed, hiatus, unsigned, unavailable } = state;
  const messages = new Map();
  const audience = new Map();

  const usable = (id) => users.has(id) && !unavailable.has(id) && !unsigned.has(id) && !hiatus.has(id);
  const emailFor = (id, affiliate) => {
    const u = users.get(id);
    return clean(u && u.email) || clean(affiliate && affiliate.email);
  };

  for (const a of affiliates) {
    if (a.user_id == null || truthy(a.is_master_node)) continue;
    const id = String(a.user_id);
    if (!['active', 'at_risk'].includes(a.status)) continue;
    if (!['active', 'pending'].includes(a.heartbeat_status)) continue;
    if (!audience.has(id)) audience.set(id, { affiliate: a });
  }
  for (const id of signed) {
    if (!audience.has(id)) {
      const affiliate = affiliates.find((a) => String(a.user_id) === id && !truthy(a.is_master_node));
      audience.set(id, { affiliate: affiliate || null });
    }
  }

  let completedCount = 0;
  let hiatusCount = 0;
  let unsignedCount = 0;
  for (const id of audience.keys()) {
    if (completed.has(id)) completedCount++;
    else if (hiatus.has(id)) hiatusCount++;
    else if (unsigned.has(id)) unsignedCount++;
  }

  function add(type, id, suffix, to, subject, html, extra = {}) {
    const key = `${JOB}:${when.month}:${type}:${id}${suffix ? `:${suffix}` : ''}`;
    if (messages.has(key)) return;
    messages.set(key, {
      key,
      type,
      userId: id,
      payload: { from: mailer.defaultFrom(), to, subject, html },
      ...extra
    });
  }

  const individual = scope === 'all' || scope === 'opening' || scope === 'final';
  if (individual && when.phase) {
    const urgent = when.phase === 'final';
    for (const [id, entry] of [...audience].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      if (!usable(id) || completed.has(id)) continue;
      const user = users.get(id);
      const days = when.daysLeft;
      const subject = urgent
        ? `⏰ ${days} day${days === 1 ? '' : 's'} left — Complete Your ${monthLabel} Monthly Audit Now`
        : `🏛️ ${monthLabel} Monthly Audit is Open — Complete by the 7th`;
      const html = templates.heartbeatReminderEmail({
        firstName: escapeHtml(firstName(user, 'there')),
        daysLeft: days,
        monthLabel,
        isUrgent: urgent,
        nonAffiliate: !entry.affiliate
      });
      add(urgent ? 'final' : 'opening', id, '', emailFor(id, entry.affiliate), subject, html);
    }
  }

  const affiliateById = new Map(affiliates.map((a) => [String(a.id), a]));

  if (when.phase === 'final' && ['all', 'final', 'squad'].includes(scope)) {
    const leaders = new Map();
    for (const child of affiliates) {
      if (child.parent_affiliate_id == null || child.user_id == null || truthy(child.is_master_node)) continue;
      if (!['active', 'at_risk'].includes(child.status)) continue;
      const parent = affiliateById.get(String(child.parent_affiliate_id));
      if (!parent || parent.user_id == null || parent.status !== 'active' || truthy(parent.is_master_node)) continue;
      const parentId = String(parent.user_id);
      const childId = String(child.user_id);
      if (!usable(parentId) || !usable(childId)) continue;
      if (!leaders.has(parentId)) leaders.set(parentId, { parent, children: new Map() });
      leaders.get(parentId).children.set(childId, child);
    }
    for (const [id, { parent, children }] of leaders) {
      const teamRows = [...children].map(([childId, child]) => ({
        name: escapeHtml(users.get(childId).name || 'Team Member'),
        email: escapeHtml(emailFor(childId, child)),
        level: escapeHtml(child.affiliate_level == null ? '' : child.affiliate_level),
        completed: completed.has(childId),
        rawLevel: Number(child.affiliate_level)
      }));
      const days = when.daysLeft;
      add(
        'squad', id, '', emailFor(id, parent),
        `📋 Squad Compliance Alert [${days} day${days === 1 ? '' : 's'} left to complete Monthly Audit]`,
        templates.squadHealthReportEmail({
          firstName: escapeHtml(firstName(users.get(id), 'Leader')),
          monthLabel,
          daysLeft: days,
          teamRows,
          anchorAlert: teamRows.some((r) => r.rawLevel === 5 && !r.completed)
        })
      );
    }
  }

  if (when.phase === 'final' && ['all', 'final', 'family'].includes(scope)) {
    for (const child of affiliates) {
      if (child.referral_link_mode !== 'family_legacy' || child.status !== 'active' || child.user_id == null) continue;
      const parent = affiliateById.get(String(child.parent_affiliate_id));
      if (!parent || parent.user_id == null || parent.status !== 'active' || truthy(parent.is_master_node)) continue;
      const id = String(parent.user_id);
      const childId = String(child.user_id);
      if (!usable(id) || !usable(childId) || completed.has(childId)) continue;
      const member = users.get(childId);
      add(
        'family', id, childId, emailFor(id, parent),
        `👨‍👩‍👧 Family Legacy Alert: ${clean(member.name).replace(/[\r\n]+/g, ' ') || 'Family member'} Monthly Audit Pending`,
        templates.familyLegacyAlertEmail({
          sponsorFirstName: escapeHtml(firstName(users.get(id), 'Sponsor')),
          memberName: escapeHtml(member.name || 'Family member'),
          memberEmail: escapeHtml(emailFor(childId, child)),
          monthLabel,
          daysLeft: when.daysLeft
        })
      );
    }
  }

  return {
    messages: [...messages.values()],
    counts: {
      audience: audience.size,
      completed: completedCount,
      hiatus: hiatusCount,
      unsigned: unsignedCount
    }
  };
}

function validEmail(to) {
  return typeof to === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to);
}

async function deliver(payload, key) {
  if (!validEmail(payload.to)) return { sent: false, definite: true, error: 'missing_or_invalid_email' };
  if (!mailer.emailConfigured()) return { sent: false, definite: true, error: 'email_not_configured' };

  let httpStatus = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const result = await mailer.sendEmail(
      { ...payload, idempotencyKey: key },
      {
        quiet: true,
        fetch: async (url, init) => {
          const response = await fetch(url, { ...init, signal: controller.signal });
          httpStatus = response.status;
          return response;
        }
      }
    );
    if (result && result.sent) return { sent: true, id: result.id || null };
    // 408, 409 and 5xx responses can occur after the provider accepted a message.
    const definite = httpStatus != null && httpStatus >= 400 && httpStatus < 500
      && httpStatus !== 408 && httpStatus !== 409;
    return {
      sent: false,
      definite,
      error: httpStatus ? `email_http_${httpStatus}` : 'email_delivery_uncertain'
    };
  } catch (_) {
    return { sent: false, definite: false, error: 'email_delivery_uncertain' };
  } finally {
    clearTimeout(timer);
  }
}

async function setItemStatus(client, key, status) {
  await client.query(
    `UPDATE mod_cron.items SET status = $2, updated_at = clock_timestamp() WHERE item_key = $1`,
    [key, status]
  );
}

function clockFrom(options) {
  if (typeof options.now === 'function') return () => new Date(options.now());
  if (options.now) {
    const fixed = new Date(options.now()).getTime();
    return () => new Date(fixed);
  }
  return () => new Date();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runReminders(pool, options = {}) {
  const clock = clockFrom(options);
  const when = schedule(clock());
  const scope = options.scope || 'all';
  const live = runtime.isLive('CRON_REMINDERS_MODE', options.dryRun === true);
  const mode = live ? 'live' : 'dry-run';

  if (runtime.isDisabled()) {
    return { httpStatus: 200, body: { success: true, job: JOB, status: 'skipped', reason: 'disabled' } };
  }
  if (!scopeApplies(scope, when.phase)) {
    return {
      httpStatus: 200,
      body: { success: true, job: JOB, mode, status: 'skipped', reason: 'outside_reminder_window', month: when.month }
    };
  }
  if (!pool) throw new runtime.CronError('database_unavailable');

  if (!live) {
    const body = await runtime.transaction(pool, async (client) => {
      const state = await loadState(client, when);
      const built = buildMessages(state, when, scope);
      const migrated = await runtime.hasCronSchema(client);
      const existing = new Map();
      if (migrated) {
        const rows = (await client.query(
          `SELECT item_key, status FROM mod_cron.email_outbox WHERE job = $1 AND month_year = $2`,
          [JOB, when.month]
        )).rows;
        for (const r of rows) existing.set(r.item_key, r.status);
      }
      const byType = {};
      let wouldSend = 0;
      let alreadySent = 0;
      let invalidEmail = 0;
      let needsReview = 0;
      for (const m of built.messages) {
        const status = existing.get(m.key);
        if (status === 'sent') { alreadySent++; continue; }
        if (status === 'review') { needsReview++; continue; }
        if (!validEmail(m.payload.to)) invalidEmail++;
        wouldSend++;
        byType[m.type] = (byType[m.type] || 0) + 1;
      }
      return {
        success: true,
        job: JOB,
        mode: 'dry-run',
        status: 'completed',
        month: when.month,
        phase: when.phase,
        daysLeft: when.daysLeft,
        migrationApplied: migrated,
        ...built.counts,
        wouldSend,
        alreadySent,
        invalidEmail,
        needsReview,
        byType
      };
    }, true);
    return { httpStatus: 200, body };
  }

  const period = scope === 'all' ? when.date : `${when.date}:${scope}`;
  return runtime.runLiveJob(pool, { job: JOB, period, budgetMs: options.budgetMs }, async (ctx) => {
    const initial = buildMessages(await loadState(pool, when), when, scope);
    const previous = new Map((await pool.query(
      `SELECT item_key, status, attempts FROM mod_cron.email_outbox WHERE job = $1 AND month_year = $2`,
      [JOB, when.month]
    )).rows.map((r) => [r.item_key, r]));

    // Retry previously failed items after items that have not been attempted.
    const queue = initial.messages
      .filter((m) => !previous.has(m.key) || previous.get(m.key).status !== 'sent')
      .sort((a, b) => {
        const aa = previous.has(a.key) ? previous.get(a.key).attempts : 0;
        const ba = previous.has(b.key) ? previous.get(b.key).attempts : 0;
        return aa - ba;
      });

    const summary = {
      month: when.month,
      phase: when.phase,
      ...initial.counts,
      candidates: initial.messages.length,
      sent: 0,
      alreadySent: initial.messages.length - queue.length,
      skipped: 0,
      failed: 0,
      needsReview: 0,
      remaining: 0,
      failedUserIds: []
    };

    const interval = options.emailIntervalMs == null ? 550 : options.emailIntervalMs;
    let attempted = 0;
    let lastSend = 0;

    for (let i = 0; i < queue.length; i++) {
      const current = schedule(clock());
      if (ctx.shouldStop() || attempted >= MAX_EMAILS
          || !runtime.isLive('CRON_REMINDERS_MODE')
          || current.month !== when.month || current.phase !== when.phase) {
        summary.remaining = queue.length - i;
        break;
      }

      if (lastSend && interval > 0) {
        const wait = interval - (Date.now() - lastSend);
        if (wait > 0) await sleep(wait);
      }

      // Recheck completion and eligibility immediately before sending.
      const freshWhen = schedule(clock());
      if (freshWhen.month !== when.month || freshWhen.phase !== when.phase) {
        summary.remaining = queue.length - i;
        break;
      }
      const fresh = buildMessages(await loadState(pool, freshWhen), freshWhen, scope);
      const message = fresh.messages.find((m) => m.key === queue[i].key);

      const prepared = await ctx.fenced(async (client) => {
        const key = queue[i].key;
        const existing = (await client.query(
          `SELECT * FROM mod_cron.email_outbox WHERE item_key = $1 FOR UPDATE`,
          [key]
        )).rows[0];

        if (existing && existing.status === 'sent') return { action: 'sent' };
        if (existing && existing.status === 'review') return { action: 'review' };

        if (!message) {
          if (existing && !existing.uncertain_since) {
            await client.query(
              `UPDATE mod_cron.email_outbox SET status = 'cancelled', payload = NULL, updated_at = clock_timestamp()
                WHERE item_key = $1`,
              [key]
            );
            await setItemStatus(client, key, 'cancelled');
          }
          return { action: 'skip' };
        }

        const uncertain = existing && (existing.uncertain_since || existing.status === 'sending' || existing.status === 'uncertain');
        if (uncertain) {
          const age = await client.query(
            `SELECT EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(uncertain_since, updated_at))) * 1000 AS ms
               FROM mod_cron.email_outbox WHERE item_key = $1`,
            [key]
          );
          if (Number(age.rows[0].ms) >= RETRY_WINDOW_MS) {
            await client.query(
              `UPDATE mod_cron.email_outbox SET status = 'review', last_error = 'idempotency_window_expired',
                      updated_at = clock_timestamp() WHERE item_key = $1`,
              [key]
            );
            await setItemStatus(client, key, 'review');
            return { action: 'review' };
          }
        }

        const payload = uncertain && existing.payload ? existing.payload : message.payload;
        await client.query(
          `INSERT INTO mod_cron.items (item_key, job, period, user_id, status, run_id)
           VALUES ($1, $2, $3, $4, 'sending', $5)
           ON CONFLICT (item_key) DO UPDATE
             SET status = 'sending', run_id = EXCLUDED.run_id, updated_at = clock_timestamp()`,
          [key, JOB, when.month, message.userId, ctx.lease.runId]
        );
        await client.query(
          `INSERT INTO mod_cron.email_outbox
             (item_key, job, user_id, reminder_type, month_year, status, payload, attempts, uncertain_since)
           VALUES ($1, $2, $3, $4, $5, 'sending', $6::jsonb, 1, clock_timestamp())
           ON CONFLICT (item_key) DO UPDATE
             SET status = 'sending',
                 payload = EXCLUDED.payload,
                 attempts = mod_cron.email_outbox.attempts + 1,
                 uncertain_since = COALESCE(mod_cron.email_outbox.uncertain_since, clock_timestamp()),
                 updated_at = clock_timestamp()`,
          [key, JOB, message.userId, message.type, when.month, JSON.stringify(payload)]
        );
        return { action: 'send', payload, previouslyUncertain: Boolean(uncertain) };
      });

      if (prepared.action === 'sent') { summary.alreadySent++; continue; }
      if (prepared.action === 'skip') { summary.skipped++; continue; }
      if (prepared.action === 'review') {
        summary.needsReview++;
        if (summary.failedUserIds.length < 50) summary.failedUserIds.push(Number(queue[i].userId));
        continue;
      }

      // The lease and environment may have changed while preparing the message.
      const beforeSend = schedule(clock());
      let result;
      if (ctx.shouldStop() || !runtime.isLive('CRON_REMINDERS_MODE')
          || beforeSend.month !== when.month || beforeSend.phase !== when.phase) {
        result = { sent: false, definite: true, error: 'stopped_before_send' };
      } else {
        await ctx.fenced(async () => {});
        attempted++;
        lastSend = Date.now();
        result = await deliver(prepared.payload, message.key);
      }

      await ctx.fenced(async (client) => {
        const status = result.sent
          ? 'sent'
          : (result.definite && !prepared.previouslyUncertain ? 'failed' : 'uncertain');
        await client.query(
          `UPDATE mod_cron.email_outbox
              SET status = $2,
                  payload = CASE WHEN $2 = 'sent' THEN NULL ELSE payload END,
                  uncertain_since = CASE WHEN $2 IN ('sent', 'failed') THEN NULL ELSE uncertain_since END,
                  provider_id = $3,
                  last_error = $4,
                  sent_at = CASE WHEN $2 = 'sent' THEN clock_timestamp() ELSE sent_at END,
                  updated_at = clock_timestamp()
            WHERE item_key = $1`,
          [message.key, status, result.sent ? result.id : null, result.sent ? null : result.error]
        );
        await setItemStatus(client, message.key, status);
      });

      if (result.error === 'stopped_before_send') {
        summary.remaining = queue.length - i;
        break;
      }
      if (result.sent) {
        summary.sent++;
      } else {
        summary.failed++;
        if (summary.failedUserIds.length < 50) summary.failedUserIds.push(Number(message.userId));
        console.error(`[mod_cron] Reminder failed for user ${message.userId}: ${result.error}`);
      }
    }

    const failed = summary.failed > 0 || summary.needsReview > 0;
    const status = failed ? 'failed' : summary.remaining > 0 ? 'partial' : 'completed';
    return { status, summary };
  });
}

// Preserve the entry points used by existing admin and in-process schedulers.
async function runLegacy(pool, scope, options = {}) {
  const { body } = await runReminders(pool, { ...options, scope });
  const errors = (body.failed || 0) + (body.needsReview || 0) + (body.remaining || 0)
    + (!body.success && !body.failed && !body.needsReview && !body.remaining ? 1 : 0);
  return {
    ...body,
    monthYear: body.month || schedule(clockFrom(options)()).month,
    sent: body.sent || 0,
    sentCount: body.sent || 0,
    alertsSent: body.sent || 0,
    errors,
    errorCount: errors
  };
}

module.exports = { runReminders, runLegacy, schedule, deliver };
