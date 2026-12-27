'use strict';

// Transactional governance operations used by the secured monthly cron endpoint.
const { userIsAdminAccount } = require('../config/adminAccess');
const { isPersonalContactTag, isAffiliateExcluded } = require('../lib/relationshipTags');
const { hasInvitedBetaMetadata, loadInvitedBetaProtection } = require('../lib/invitedBetaCleanupProtection');
const { strikeExclusion } = require('../lib/reconciliationLaunchGate');

const FIRST_AUDIT_MONTH = '2027-01';
const JOB = 'monthly-reconciliation';

function shiftMonth(month, offset) {
  const [y, m] = String(month).trim().split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 7);
}

function windowFor(auditMonth) {
  return {
    auditMonth,
    collectionMonth: shiftMonth(auditMonth, -1),
    start: `${auditMonth}-01T00:00:00.000Z`,
    deadline: `${auditMonth}-08T00:00:00.000Z`,
    hiatusDeadline: `${shiftMonth(auditMonth, 1)}-01T00:00:00.000Z`
  };
}

function truthy(value) {
  return value === true || value === 1 || value === '1'
    || String(value).toLowerCase() === 'true' || String(value).toLowerCase() === 't';
}

function clean(value) {
  return value == null ? '' : String(value).trim();
}

function parseMetadata(raw) {
  let value = raw;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try { value = JSON.parse(value); } catch (_) { return {}; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function time(value) {
  if (value == null) return NaN;
  if (value instanceof Date) return value.getTime();
  let s = String(value);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/(Z|[+-]\d{2}(:?\d{2})?)$/i.test(s)) {
    s = s.replace(' ', 'T') + 'Z';
  }
  return new Date(s).getTime();
}

function auditKey(userId, collectionMonth) {
  return `${JOB}:audit:${userId}:${String(collectionMonth).trim()}`;
}

function hiatusKey(hiatusId) {
  return `${JOB}:hiatus:${hiatusId}`;
}

async function checkSchema(db) {
  const required = [
    'users', 'user_governance_profiles', 'user_strike_logs', 'user_hiatus_periods',
    'commission_allocations', 'affiliate_heartbeats', 'cohort_agreements_signed'
  ];
  const { rows } = await db.query(
    `SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass('public.' || name) IS NULL`,
    [required]
  );
  if (rows.length) {
    const err = new Error('Monthly reconciliation schema is missing');
    err.code = 'monthly_schema_missing';
    throw err;
  }
}

async function exists(db, table) {
  const { rows } = await db.query('SELECT to_regclass($1) IS NOT NULL AS present', [table]);
  return rows[0].present === true;
}

async function signedCondition(db) {
  const invites = await exists(db, 'public.cohort_invites');
  return {
    join: invites ? 'LEFT JOIN public.cohort_invites i ON i.id = s.invite_id' : '',
    where: `UPPER(TRIM(s.cohort_type)) IN ('FOUNDER', 'PRIME100', 'PRIME_100')
      AND s.accepted_terms = TRUE AND s.accepted_audit_forfeiture = TRUE
      ${invites ? "AND UPPER(TRIM(COALESCE(i.code, ''))) NOT LIKE 'FIN-REV-%' AND UPPER(TRIM(COALESCE(i.status, ''))) <> 'REVOKED'" : ''}`
  };
}

async function listAuditCandidates(db, auditMonth) {
  const w = windowFor(auditMonth);
  const signed = await signedCondition(db);
  const migrated = await exists(db, 'mod_cron.items');
  const { rows } = await db.query(
    `SELECT g.user_id
       FROM public.user_governance_profiles g
      WHERE (
        EXISTS (
          SELECT 1 FROM public.commission_allocations c
           WHERE c.recipient_user_id = g.user_id
             AND c.collection_month = $1
             AND c.status = 'CLEARING'
             AND c.is_company_recipient = FALSE
        )
        OR (
          g.has_subscription_waiver = TRUE
          AND g.waiver_revoked_permanently = FALSE
          AND EXISTS (
            SELECT 1 FROM public.cohort_agreements_signed s
            ${signed.join}
            WHERE s.user_id = g.user_id AND ${signed.where}
          )
        )
      )
      ${migrated ? `AND NOT EXISTS (
        SELECT 1 FROM mod_cron.items it
         WHERE it.item_key = $2 || g.user_id::text || ':' || $1::text
      )` : ''}
      ORDER BY g.user_id`,
    migrated ? [w.collectionMonth, `${JOB}:audit:`] : [w.collectionMonth]
  );
  return rows.map((r) => String(r.user_id));
}

async function listOverdueHiatus(db, now) {
  const migrated = await exists(db, 'mod_cron.items');
  const { rows } = await db.query(
    `SELECT h.id, h.user_id, TRIM(h.target_audit_month) AS target_audit_month
       FROM public.user_hiatus_periods h
      WHERE h.status = 'ACTIVE'
        AND h.target_audit_month >= $1
        AND h.reconciliation_deadline_utc <= $2::timestamptz
        ${migrated ? `AND NOT EXISTS (
          SELECT 1 FROM mod_cron.items it WHERE it.item_key = $3 || h.id::text
        )` : ''}
      ORDER BY h.target_audit_month, h.user_id`,
    migrated ? [FIRST_AUDIT_MONTH, now.toISOString(), `${JOB}:hiatus:`] : [FIRST_AUDIT_MONTH, now.toISOString()]
  );
  return rows;
}

// The shared invitation lookup tolerates missing optional tables.
// Isolate those queries so a missing table does not abort the transaction.
function optionalQueryDb(db) {
  return {
    async query(sql, params) {
      await db.query('SAVEPOINT monthly_optional_lookup');
      try {
        const result = await db.query(sql, params);
        await db.query('RELEASE SAVEPOINT monthly_optional_lookup');
        return result;
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT monthly_optional_lookup');
        await db.query('RELEASE SAVEPOINT monthly_optional_lookup');
        throw err;
      }
    }
  };
}

async function eligibility(db, userId, governance, w) {
  const userRow = (await db.query(
    'SELECT to_jsonb(u) AS data FROM public.users u WHERE u.id = $1',
    [userId]
  )).rows[0];
  if (!userRow) return { excluded: 'unavailable' };
  const u = userRow.data;
  if (u.deleted_at || truthy(u.is_deleted)) return { excluded: 'unavailable', user: u };

  const admin = userIsAdminAccount({
    ...u,
    is_admin: truthy(u.is_admin)
  });
  if (admin || truthy(u.is_creator) || truthy(governance.is_company_root)
      || clean(u.role).toUpperCase() === 'OWNER') {
    return { excluded: 'admin', user: u };
  }
  if (isPersonalContactTag(u.relationship_tag)
      || isAffiliateExcluded({ ...u, is_affiliate_disabled: truthy(u.is_affiliate_disabled) })
      || truthy(u.income_programs_blocked)
      || governance.cohort === 'family_waived') {
    return { excluded: 'personal', user: u };
  }

  const signed = await signedCondition(db);
  const agreements = (await db.query(
    `SELECT MIN(s.signed_at) AS signed_at, COUNT(*)::int AS count
       FROM public.cohort_agreements_signed s
       ${signed.join}
      WHERE s.user_id = $1 AND ${signed.where}`,
    [userId]
  )).rows[0];

  const start = Date.parse(w.start);
  if (agreements.count > 0) {
    const signedAt = time(agreements.signed_at);
    if (!Number.isFinite(signedAt)) return { excluded: 'unsigned', user: u };
    if (signedAt > start) return { excluded: 'signed_after_window_start', user: u };
  } else {
    const cohort = clean(u.cohort).toUpperCase();
    const anyAgreement = (await db.query(
      'SELECT 1 FROM public.cohort_agreements_signed WHERE user_id = $1 LIMIT 1',
      [userId]
    )).rows.length > 0;
    if (['FOUNDER', 'PRIME100', 'PRIME_100'].includes(cohort)
        || ['forger', 'prime_100'].includes(governance.cohort)
        || hasInvitedBetaMetadata(parseMetadata(u.invite_metadata))
        || anyAgreement
        || await loadInvitedBetaProtection(optionalQueryDb(db), u)) {
      return { excluded: 'unsigned', user: u };
    }
  }

  const created = time(u.created_at);
  if (Number.isFinite(created) && created > start) {
    return { excluded: 'new_account', user: u };
  }
  return { user: u };
}

// Completion is stored per user. Members without an affiliate record save the
// same signed heartbeat, so this lookup must not depend on the affiliates table.
async function signedCompletion(db, userId, auditMonth, deadline) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.affiliate_heartbeats
      WHERE user_id = $1
        AND month_year = $2
        AND signature_confirmed = TRUE
        AND completed_at IS NOT NULL
        AND completed_at < $3::timestamptz
      LIMIT 1`,
    [userId, auditMonth, deadline]
  );
  return rows.length > 0;
}

async function existingStrike(db, userId, collectionMonth) {
  const { rows } = await db.query(
    'SELECT 1 FROM public.user_strike_logs WHERE user_id = $1 AND collection_month = $2',
    [userId, collectionMonth]
  );
  return rows.length > 0;
}

async function loadGovernance(db, userId, lock) {
  const { rows } = await db.query(
    `SELECT * FROM public.user_governance_profiles WHERE user_id = $1 ${lock ? 'FOR UPDATE' : ''}`,
    [userId]
  );
  return rows[0] || null;
}

async function evaluateAudit(db, userId, auditMonth, lock = false) {
  const w = windowFor(auditMonth);
  const governance = await loadGovernance(db, userId, lock);
  if (!governance) return { action: 'excluded', excluded: 'unavailable' };

  if (lock && await exists(db, 'mod_cron.items')) {
    const done = await db.query('SELECT 1 FROM mod_cron.items WHERE item_key = $1', [
      auditKey(userId, w.collectionMonth)
    ]);
    if (done.rows.length) return { action: 'already_processed' };
  }
  if (await existingStrike(db, userId, w.collectionMonth)) {
    return { action: 'duplicate' };
  }

  const eligible = await eligibility(db, userId, governance, w);
  if (eligible.excluded) return { action: 'excluded', excluded: eligible.excluded, user: eligible.user };

  const hiatus = (await db.query(
    `SELECT * FROM public.user_hiatus_periods
      WHERE user_id = $1 AND target_audit_month = $2
      ${lock ? 'FOR UPDATE' : ''}`,
    [userId, auditMonth]
  )).rows[0] || null;

  const completed = await signedCompletion(db, userId, auditMonth, w.deadline);
  const backlog = hiatus && hiatus.backlog_reconciled_at_utc
    && time(hiatus.backlog_reconciled_at_utc) < time(hiatus.reconciliation_deadline_utc);
  if (completed || backlog) return { action: 'reconciled', user: eligible.user, governance };

  const launchExclusion = await strikeExclusion(db, auditMonth, lock);
  if (launchExclusion) return { action: 'excluded', excluded: launchExclusion, user: eligible.user };

  if (hiatus && hiatus.status === 'ACTIVE') {
    const requested = time(hiatus.requested_at_utc);
    const valid = requested < Date.parse(w.deadline)
      && (requested < Date.parse(w.start)
        || requested <= time(hiatus.audit_notice_sent_at_utc) + 24 * 60 * 60 * 1000);
    if (valid) return { action: 'hiatus', user: eligible.user, governance, hiatus };
  }

  const nextStrikeCount = (Number(governance.strike_count) || 0) + 1;
  return {
    action: 'strike',
    user: eligible.user,
    governance,
    nextStrikeCount,
    revokeWaiver: nextStrikeCount >= 3 && !!governance.has_subscription_waiver
  };
}

async function evaluateHiatus(db, hiatusId, userId, now, lock = false) {
  const governance = await loadGovernance(db, userId, lock);
  if (!governance) return { action: 'excluded', excluded: 'unavailable' };
  const hiatus = (await db.query(
    `SELECT * FROM public.user_hiatus_periods WHERE id = $1 AND user_id = $2
      ${lock ? 'FOR UPDATE' : ''}`,
    [hiatusId, userId]
  )).rows[0];
  if (!hiatus || hiatus.status !== 'ACTIVE'
      || time(hiatus.reconciliation_deadline_utc) > now.getTime()) {
    return { action: 'already_processed' };
  }
  const auditMonth = String(hiatus.target_audit_month).trim();
  if (auditMonth < FIRST_AUDIT_MONTH) return { action: 'already_processed' };
  const w = windowFor(auditMonth);

  if (lock && await exists(db, 'mod_cron.items')) {
    const done = await db.query('SELECT 1 FROM mod_cron.items WHERE item_key = $1', [hiatusKey(hiatusId)]);
    if (done.rows.length) return { action: 'already_processed' };
  }

  const eligible = await eligibility(db, userId, governance, w);
  if (eligible.excluded) return { action: 'excluded', excluded: eligible.excluded, user: eligible.user, w };

  if ((hiatus.backlog_reconciled_at_utc
        && time(hiatus.backlog_reconciled_at_utc) < time(hiatus.reconciliation_deadline_utc))
      || await signedCompletion(db, userId, auditMonth, w.deadline)) {
    return { action: 'reconciled', user: eligible.user, governance, hiatus, w };
  }
  if (await existingStrike(db, userId, w.collectionMonth)) {
    return { action: 'duplicate', user: eligible.user, governance, hiatus, w };
  }
  const launchExclusion = await strikeExclusion(db, auditMonth, lock);
  if (launchExclusion) return { action: 'excluded', excluded: launchExclusion, user: eligible.user, w };
  const nextStrikeCount = (Number(governance.strike_count) || 0) + 1;
  return {
    action: 'strike',
    user: eligible.user,
    governance,
    hiatus,
    w,
    nextStrikeCount,
    revokeWaiver: nextStrikeCount >= 3 && !!governance.has_subscription_waiver
  };
}

async function saveItem(client, key, userId, period, status, runId) {
  await client.query(
    `INSERT INTO mod_cron.items (item_key, job, period, user_id, status, run_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [key, JOB, period, userId, status, runId]
  );
}

async function queueNotice(client, key, userId, w, user, strike, reason, runId) {
  const mailer = require('../lib/mailer');
  const { buildStrikeNotice } = require('../lib/masterCronNoticeHandlers');
  const forfeited = (await client.query(
    `SELECT COALESCE(SUM(amount_cents), 0)::bigint AS cents
       FROM public.commission_allocations
      WHERE recipient_user_id = $1 AND collection_month = $2 AND status = 'FORFEITED'`,
    [userId, w.collectionMonth]
  )).rows[0];
  const content = await buildStrikeNotice({
    user,
    auditMonth: w.auditMonth,
    collectionMonth: w.collectionMonth,
    strikeCount: strike.newStrikeCount,
    revokedWaiver: strike.revokeWaiverPermanently,
    forfeitedCommissionCents: Number(forfeited.cents) || 0,
    reason
  });
  const payload = { from: mailer.defaultFrom(), to: clean(user && user.email), ...content };
  await client.query(
    `INSERT INTO mod_cron.email_outbox
       (item_key, job, user_id, reminder_type, month_year, status, payload)
     VALUES ($1, $2, $3, 'strike', $4, 'pending', $5::jsonb)`,
    [key, JOB, userId, w.auditMonth, JSON.stringify(payload)]
  );
}

function createMonthlyRepository(insertStrike) {
  async function applyAudit(client, userId, auditMonth, { now, runId }) {
    const w = windowFor(auditMonth);
    if (auditMonth < FIRST_AUDIT_MONTH || now.getTime() < Date.parse(w.deadline) || now.getUTCDate() < 8) {
      const err = new Error('Monthly audit strikes are not allowed before the reconciliation deadline');
      err.code = 'monthly_audit_window_open';
      throw err;
    }
    const result = await evaluateAudit(client, userId, auditMonth, true);
    if (result.action === 'already_processed') return result;
    // A temporary pause must not permanently skip an otherwise eligible window.
    if (result.excluded === 'official_launch_disabled') return result;
    const key = auditKey(userId, w.collectionMonth);

    if (result.action === 'reconciled') {
      await client.query(
        `UPDATE public.commission_allocations
            SET status = 'APPROVED_FOR_PAYOUT', updated_at_utc = NOW()
          WHERE recipient_user_id = $1 AND collection_month = $2
            AND is_company_recipient = FALSE
            AND status IN ('CLEARING', 'PENDING_HIATUS_RECONCILIATION')`,
        [userId, w.collectionMonth]
      );
    } else if (result.action === 'hiatus') {
      await client.query(
        `UPDATE public.commission_allocations
            SET status = 'PENDING_HIATUS_RECONCILIATION',
                hiatus_reconciliation_deadline_utc = $3::timestamptz,
                payout_delivery_utc = $3::timestamptz,
                updated_at_utc = NOW()
          WHERE recipient_user_id = $1 AND collection_month = $2
            AND is_company_recipient = FALSE AND status = 'CLEARING'`,
        [userId, w.collectionMonth, new Date(result.hiatus.reconciliation_deadline_utc).toISOString()]
      );
    } else if (result.action === 'strike') {
      const strike = await insertStrike(client, result.governance, {
        userId, collectionMonth: w.collectionMonth, reason: 'MISSED_7TH_AUDIT_DEADLINE'
      });
      if (!strike.recorded) {
        await saveItem(client, key, userId, auditMonth, 'duplicate', runId);
        return { action: 'duplicate' };
      }
      await client.query(
        `UPDATE public.commission_allocations
            SET status = 'FORFEITED', forfeited_at_utc = NOW(), updated_at_utc = NOW()
          WHERE recipient_user_id = $1 AND collection_month = $2
            AND is_company_recipient = FALSE AND status = 'CLEARING'`,
        [userId, w.collectionMonth]
      );
      await saveItem(client, key, userId, auditMonth, 'strike', runId);
      await queueNotice(client, key, userId, w, result.user, strike, 'MISSED_7TH_AUDIT_DEADLINE', runId);
      return { ...result, strike };
    }

    await saveItem(client, key, userId, auditMonth, result.action, runId);
    return result;
  }

  async function applyHiatus(client, row, { now, runId }) {
    const userId = String(row.user_id);
    const result = await evaluateHiatus(client, row.id, userId, now, true);
    if (result.action === 'already_processed') return result;
    if (result.excluded === 'official_launch_disabled') return result;
    const key = hiatusKey(row.id);
    const w = result.w || windowFor(String(row.target_audit_month).trim());

    if (result.action === 'reconciled') {
      await client.query(
        `UPDATE public.user_hiatus_periods
            SET status = 'RECONCILED_ON_TIME',
                backlog_reconciled_at_utc = COALESCE(backlog_reconciled_at_utc,
                  (SELECT completed_at FROM public.affiliate_heartbeats
                    WHERE user_id = $2 AND month_year = $3 AND signature_confirmed = TRUE
                    LIMIT 1))
          WHERE id = $1 AND status = 'ACTIVE'`,
        [row.id, userId, w.auditMonth]
      );
      await client.query(
        `UPDATE public.commission_allocations
            SET status = 'APPROVED_FOR_PAYOUT', updated_at_utc = NOW()
          WHERE recipient_user_id = $1 AND collection_month = $2
            AND is_company_recipient = FALSE
            AND status IN ('CLEARING', 'PENDING_HIATUS_RECONCILIATION')`,
        [userId, w.collectionMonth]
      );
    } else if (result.action === 'duplicate') {
      await client.query(
        `UPDATE public.user_hiatus_periods SET status = 'DEFAULTED'
          WHERE id = $1 AND status = 'ACTIVE'`,
        [row.id]
      );
    } else if (result.action === 'strike') {
      const strike = await insertStrike(client, result.governance, {
        userId, collectionMonth: w.collectionMonth, reason: 'MISSED_HIATUS_1ST_BACKLOG_CUTOFF'
      });
      await client.query(
        `UPDATE public.user_hiatus_periods SET status = 'DEFAULTED'
          WHERE id = $1 AND status = 'ACTIVE'`,
        [row.id]
      );
      if (!strike.recorded) {
        await saveItem(client, key, userId, w.auditMonth, 'duplicate', runId);
        return { action: 'duplicate' };
      }
      await client.query(
        `UPDATE public.commission_allocations
            SET status = 'FORFEITED', forfeited_at_utc = NOW(), updated_at_utc = NOW()
          WHERE recipient_user_id = $1 AND collection_month = $2
            AND is_company_recipient = FALSE
            AND status IN ('CLEARING', 'PENDING_HIATUS_RECONCILIATION')`,
        [userId, w.collectionMonth]
      );
      await saveItem(client, key, userId, w.auditMonth, 'strike', runId);
      await queueNotice(client, key, userId, w, result.user, strike, 'MISSED_HIATUS_1ST_BACKLOG_CUTOFF', runId);
      return { ...result, strike };
    }

    await saveItem(client, key, userId, w.auditMonth, result.action, runId);
    return result;
  }

  return {
    checkSchema,
    listAuditCandidates,
    listOverdueHiatus,
    evaluateAudit,
    evaluateHiatus,
    applyAudit,
    applyHiatus
  };
}

module.exports = {
  FIRST_AUDIT_MONTH,
  JOB,
  shiftMonth,
  windowFor,
  createMonthlyRepository
};
