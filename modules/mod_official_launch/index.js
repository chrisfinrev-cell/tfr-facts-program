'use strict';

const path = require('path');
const express = require('express');
const { pool: sharedPool } = require('../../db/pool');
const { loadAdminFlags, userIsAdminAccount } = require('../../config/adminAccess');
const { applyPrivateCache } = require('../../lib/privateCache');
const store = require('./store');
const { signup, sendError } = require('./signup');

const router = express.Router();

function getDb(req) {
  return (req.app && req.app.get('db')) || sharedPool;
}

function handle(fn, fallback = 'Official launch request failed. Please try again.') {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (!res.headersSent) sendError(res, err, fallback);
    }
  };
}

async function adminFor(req) {
  const id = req.session && req.session.userId;
  if (!id) return { status: 401, error: 'Unauthorized. Please log in.' };
  const db = getDb(req);
  if (!db) return { status: 503, error: 'Service temporarily unavailable.' };
  const row = await loadAdminFlags(db, id);
  if (!userIsAdminAccount(row)) return { status: 403, error: 'Forbidden: Admin access required.' };
  return { admin: { id, email: row.email } };
}

async function requireAdmin(req, res, next) {
  applyPrivateCache(res);
  try {
    const result = await adminFor(req);
    if (!result.admin) return res.status(result.status).json({ error: result.error });
    req.launchAdmin = result.admin;
    return next();
  } catch (err) {
    return sendError(res, err, 'Could not verify administrator access.');
  }
}

function requireJson(req, res, next) {
  if (!req.is('application/json')) {
    return res.status(415).json({ error: 'Send this request as application/json.' });
  }
  return next();
}

router.use((req, res, next) => {
  applyPrivateCache(res);
  next();
});

// Public status reveals only whether official launch signup is open.
router.get('/status', handle(async (req, res) => {
  const settings = await store.getSettings(getDb(req));
  res.json({ enabled: settings.enabled });
}));

router.post('/signup', requireJson, (req, res) => signup(req, res, getDb(req)));

router.use('/admin', requireAdmin);

router.get('/admin', handle(async (req, res) => {
  res.json(await store.overview(getDb(req)));
}, 'Could not load official launch codes.'));

router.put('/admin/toggle', requireJson, handle(async (req, res) => {
  const settings = await store.setEnabled(getDb(req), (req.body || {}).enabled, req.launchAdmin);
  res.json({ success: true, settings });
}));

router.post('/admin/codes', requireJson, handle(async (req, res) => {
  const codes = await store.generate(getDb(req), (req.body || {}).count, req.launchAdmin);
  res.status(201).json({ success: true, codes });
}));

router.post('/admin/codes/:source/:id/revoke', requireJson, handle(async (req, res) => {
  const revoked = await store.revoke(getDb(req), req.params.source, req.params.id, req.launchAdmin);
  res.json({ success: true, revoked });
}));

async function adminPage(req, res) {
  applyPrivateCache(res);
  try {
    const result = await adminFor(req);
    if (result.status === 401) {
      return res.redirect(302, '/login.html?next=' + encodeURIComponent('/admin/official-launch'));
    }
    if (!result.admin) {
      return res.status(result.status).type('html').send(
        '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin access</title></head>' +
        '<body><h1>Administrator access required</h1><p>Only an administrator can open Official Launch Codes.</p><a href="/dashboard">Back to the app</a></body></html>'
      );
    }
    return res.sendFile(path.join(__dirname, 'views', 'admin.html'));
  } catch (err) {
    console.error('[mod_official_launch] admin page:', err.message);
    return res.status(500).type('text').send('Could not open Official Launch Codes. Please try again.');
  }
}

function mountRoot(app) {
  app.get('/admin/official-launch', adminPage);
  app.get(['/official-launch', '/official-launch.html'], (req, res) => {
    applyPrivateCache(res);
    res.sendFile(path.join(__dirname, '..', '..', 'public', 'official-launch.html'));
  });
}

module.exports = {
  routes: router,
  mountRoot,
  metadata: {
    name: 'Official Launch Codes',
    version: '1.0.0',
    requiredCoreVersion: '1.0.0',
    // The admin panel must be reachable; redemptions remain off until an admin enables them.
    defaultEnabled: true
  },
  healthCheck: async (db) => {
    try {
      const settings = await store.getSettings(db || sharedPool);
      return {
        module: 'mod_official_launch',
        status: 'ok',
        version: '1.0.0',
        lastMigration: store.MIGRATION,
        launchEnabled: settings.enabled
      };
    } catch (err) {
      return { module: 'mod_official_launch', status: 'error', version: '1.0.0', error: err.message };
    }
  }
};
