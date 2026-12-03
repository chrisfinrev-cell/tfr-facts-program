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
    console.error('[cohort-invites] sign failed');
    return res.status(500).json({ error: 'Could not save the signature.' });
  }
});

async function healthCheck() {
  return { status: 'ok', version: '1.0.0', lastMigration: '20261203070000' };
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
    version: '1.0.0',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true
  }
};
