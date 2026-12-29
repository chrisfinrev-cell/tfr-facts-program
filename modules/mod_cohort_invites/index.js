'use strict';

const express = require('express');
const { pool: sharedPool } = require('../../db/pool');
const { userCanOpenAdmin } = require('../../config/adminAccess');
const { packet } = require('./packets');
const {
  requireSignedCohortGate,
  handleSendCohortInvite,
  handleGetCohortInvite,
  handleSignCohortInvite
} = require('./handlers');
const { cohortGateMiddleware } = require('./gate');
const { ensureReservedInvite, seatCounts } = require('./store');

const router = express.Router();

function getDb(req) {
  return (req.app && req.app.get && req.app.get('db')) || sharedPool;
}

function userId(req) {
  return (req.session && req.session.userId) || req.userId || null;
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim().slice(0, 64);
  return (req.ip || '').slice(0, 64) || null;
}

router.get('/health', async (_req, res) => {
  res.json({ status: 'ok', version: '1.0.0', module: 'mod_cohort_invites' });
});

router.post('/send', async (req, res) => {
  const id = userId(req);
  if (!id) return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  try {
    const db = getDb(req);
    const allowed = await userCanOpenAdmin(db, id);
    if (!allowed) return res.status(403).json({ error: 'Admin only.' });
    const body = Object.assign({}, req.body || {}, {
      invitedByUserId: id,
      cohortType: (req.body && (req.body.cohortType || req.body.cohort || req.body.cohort_type)) || null,
      recipientEmail: (req.body && (req.body.recipientEmail || req.body.email)) || null,
      recipientName: (req.body && (req.body.recipientName || req.body.name)) || null
    });
    const result = await handleSendCohortInvite(db, { body });
    console.log(`[cohort-invites] packet ${result.json.emailSent ? 'sent' : 'not-sent'} cohort=${result.json.cohortType || 'n/a'}`);
    return res.status(result.status).json(result.json);
  } catch (err) {
    console.error('[cohort-invites] send failed');
    return res.status(500).json({ error: 'Could not send that invite.' });
  }
});

router.get('/mine', async (req, res) => {
  const id = userId(req);
  if (!id) return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  try {
    const db = getDb(req);
    const gate = await requireSignedCohortGate(db, id);
    if (!gate.required) return res.json({ required: false, signed: true });
    const invite = gate.allowed ? null : await ensureReservedInvite(db, id, gate.cohort);
    const letter = packet(gate.cohort, {
      inviteCode: invite ? invite.code : 'YOUR-CODE',
      recipientName: null
    });
    const seats = await seatCounts(db, gate.cohort);
    return res.json({
      required: true,
      signed: gate.allowed,
      cohort: gate.cohort,
      code: invite ? invite.code : null,
      welcomeLetter: letter.welcomeLetter,
      agreementText: letter.agreementText,
      acknowledgments: letter.acknowledgments,
      termsVersion: letter.termsVersion,
      cohortTitle: letter.cohortTitle,
      ...seats
    });
  } catch (err) {
    console.error('[cohort-invites] mine failed');
    return res.status(500).json({ error: 'Could not load your letter.' });
  }
});

async function requireAdminSession(req, res) {
  const { applyPrivateCache } = require('../../lib/privateCache');
  applyPrivateCache(res);
  const id = req.session && req.session.userId;
  if (!id) {
    res.status(401).json({ error: 'Unauthorized. Please log in.' });
    return null;
  }
  const db = getDb(req);
  const allowed = await userCanOpenAdmin(db, id);
  if (!allowed) {
    res.status(403).json({ error: 'Forbidden: Admin access required.' });
    return null;
  }
  return { id, db };
}

router.get('/admin/cohort-members', async (req, res) => {
  try {
    const admin = await requireAdminSession(req, res);
    if (!admin) return;
    const { listCohortMembers } = require('../../lib/cohortAdmin');
    const data = await listCohortMembers(admin.db);
    return res.json({ success: true, ...data });
  } catch (err) {
    console.error('[cohort-invites] cohort member list failed:', err && err.code ? err.code : 'unknown error');
    return res.status(500).json({ success: false, error: 'Could not load cohort members.' });
  }
});

router.post('/admin/cohort-change', async (req, res) => {
  try {
    const admin = await requireAdminSession(req, res);
    if (!admin) return;
    const body = req.body || {};
    const { changeUserCohort } = require('../../lib/cohortAdmin');
    const result = await changeUserCohort(admin.db, {
      userId: body.userId || body.user_id,
      cohort: body.cohort || body.toCohort,
      confirm: body.confirm === true,
      actorUserId: admin.id,
      actorKind: 'admin',
      action: 'admin_cohort_change',
      reason: body.reason || body.note || null
    });
    if (!result.ok) {
      return res.status(result.status || 409).json({ success: false, error: result.error });
    }
    return res.json({
      success: true,
      user: result.user,
      fromCohort: result.fromCohort,
      toCohort: result.toCohort,
      audit: result.audit,
      message: `Moved account from ${result.fromCohort} to ${result.toCohort}.`
    });
  } catch (err) {
    console.error('[cohort-invites] cohort change failed:', err && err.code ? err.code : 'unknown error');
    return res.status(500).json({ success: false, error: 'Could not change that cohort.' });
  }
});

router.get('/admin/packets', async (req, res) => {
  const { applyPrivateCache } = require('../../lib/privateCache');
  applyPrivateCache(res);
  const id = req.session && req.session.userId;
  if (!id) return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  try {
    const db = getDb(req);
    const allowed = await userCanOpenAdmin(db, id);
    if (!allowed) return res.status(403).json({ error: 'Forbidden: Admin access required.' });
    const { listAdminCohortInvites } = require('./adminList');
    return res.json({ success: true, invites: await listAdminCohortInvites(db) });
  } catch (err) {
    console.error('[cohort-invites] admin list failed:', err && err.code ? err.code : 'unknown error');
    return res.status(500).json({ success: false, error: 'Could not load cohort packet invites.' });
  }
});

router.get('/:code', async (req, res) => {
  try {
    const db = getDb(req);
    const result = await handleGetCohortInvite(db, req.params.code);
    return res.status(result.status).json(result.json);
  } catch (err) {
    console.error('[cohort-invites] lookup failed');
    return res.status(500).json({ error: 'Could not load that invite.' });
  }
});

router.post('/:code/sign', async (req, res) => {
  const id = userId(req);
  try {
    const db = getDb(req);
    let accountEmail = null;
    let accountName = null;
    if (id) {
      const user = await db.query('SELECT email, name FROM users WHERE id = $1', [id]);
      if (!user.rows[0]) return res.status(404).json({ error: 'Account not found.' });
      accountEmail = user.rows[0].email;
      accountName = user.rows[0].name;
    }
    const body = Object.assign({}, req.body || {}, {
      userId: id || (req.body && req.body.userId) || null,
      signerEmail: (req.body && (req.body.signerEmail || req.body.signer_email)) || accountEmail,
      fullLegalName: (req.body && (req.body.fullLegalName || req.body.full_legal_name || req.body.legal_name || req.body.signature)) || accountName,
      signatureText: (req.body && (req.body.signatureText || req.body.signature_text || req.body.signature)) || null
    });
    if (!body.signerEmail) {
      return res.status(400).json({ error: 'Enter the email that will receive your signed copy.' });
    }
    const result = await handleSignCohortInvite(db, {
      params: { code: req.params.code },
      body,
      ip: clientIp(req),
      headers: req.headers || {},
      session: req.session,
      userId: body.userId
    });
    if (result.status < 400) {
      console.log(`[cohort-invites] signed cohort=${result.json.cohortType} already=${result.json.alreadySigned ? 'yes' : 'no'}`);
    }
    return res.status(result.status).json(result.json);
  } catch (err) {
    console.error('[cohort-invites] sign failed', {
      code: err && err.code,
      detail: err && err.detail,
      message: err && err.message,
      step: err && err.step,
      constraint: err && err.constraint,
      table: err && err.table
    });
    const friendly = mapSignError(err);
    return res.status(friendly.status).json({
      ok: false,
      error: friendly.error,
      code: friendly.code,
      step: friendly.step,
      message: friendly.message,
      detail: friendly.detail
    });
  }
});

function mapSignError(err) {
  const pgCode = err && err.code ? String(err.code) : null;
  const detail = err && err.detail ? String(err.detail) : null;
  const step = (err && err.step) || 'persist_signature';
  const rawMessage = String((err && err.message) || '').trim();
  const diag = [pgCode, detail].filter(Boolean).join(' · ');

  function pack(status, code, message) {
    return {
      status,
      code,
      step,
      message,
      detail,
      error: message
    };
  }

  if (pgCode === '42P01') {
    return pack(
      503,
      '42P01',
      diag
        ? `Signature storage is still setting up (${diag}). Wait a moment and try again.`
        : 'Signature storage is still setting up. Wait a moment and try again.'
    );
  }
  if (pgCode === '42703') {
    return pack(
      503,
      '42703',
      diag
        ? `Signature storage is missing a required field (${diag}). Please try again in a moment.`
        : 'Signature storage is missing a required field. Please try again in a moment.'
    );
  }
  if (pgCode === '23505') {
    return pack(409, '23505', 'This seat signature was already recorded.');
  }
  if (pgCode === '23503') {
    return pack(
      400,
      '23503',
      diag
        ? `That invite or account could not be linked for signing (${diag}).`
        : 'That invite or account could not be linked for signing.'
    );
  }
  if (/invalid time value/i.test(rawMessage)) {
    return pack(500, 'INVALID_TIME', 'Signature timestamp could not be recorded. Please try again.');
  }
  if (err && err.status && rawMessage) {
    return pack(err.status, pgCode || 'SIGN_ERROR', rawMessage);
  }
  const message = rawMessage && rawMessage.length < 180
    ? `Could not save the signature (${diag ? diag + ': ' : ''}${rawMessage}).`
    : (diag
      ? `Could not save the signature (${diag}).`
      : `Could not save the signature (step=${step}).`);
  return pack(500, pgCode || 'SIGN_SAVE_FAILED', message);
}

async function healthCheck(pool) {
  try {
    if (pool) {
      const { ensureTables } = require('./store');
      await ensureTables(pool);
    }
    return { status: 'ok', version: '1.0.1', lastMigration: '20261211184500' };
  } catch (err) {
    return {
      status: 'error',
      version: '1.0.1',
      lastMigration: '20261211184500',
      error: err && err.message
    };
  }
}

module.exports = {
  routes: router,
  healthCheck,
  requireSignedCohortGate,
  cohortGateMiddleware,
  aliasPath: '/api/invites',
  aliasRouter: router,
  metadata: {
    name: 'Cohort Invites',
    version: '1.0.1',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true
  }
};
