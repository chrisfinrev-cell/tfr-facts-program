'use strict';

/**
 * Private live issue capture.
 * POST/GET /api/issues and PATCH /api/issues/:id/status
 * Crash logs stay at /api/mod_live_issues/errors.
 */

const express = require('express');
const { loadAdminFlags, userIsAdminAccount } = require('../../config/adminAccess');

const ALLOWED_OS = new Set(['Windows', 'macOS', 'iOS', 'Android', 'Linux', 'ChromeOS', 'Other']);
const ALLOWED_STATUS = new Set(['new', 'investigating', 'resolved']);
const POSTS_PER_WINDOW = 10;
const WINDOW_MS = 10 * 60 * 1000;
const ERRORS_PER_WINDOW = 20;
const postHits = new Map();

function getDb(req) {
  return (req && req.app && req.app.get('db')) || require('../../db/pool').pool;
}

function clean(value, max) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  return text.slice(0, max);
}

function sessionUserId(req) {
  const id = req.session && req.session.userId;
  const n = parseInt(id, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function clientKey(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return clean(forwarded || (req.socket && req.socket.remoteAddress) || 'unknown', 64) || 'unknown';
}

function detectOsFromUserAgent(ua) {
  if (!ua) return 'Other';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Other';
}

function tooManyPosts(ip) {
  const now = Date.now();
  const entry = postHits.get(ip);
  if (!entry || now - entry.start > WINDOW_MS) {
    postHits.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > POSTS_PER_WINDOW;
}

async function ensureLiveIssueTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS live_issue_reports (
      id BIGSERIAL PRIMARY KEY,
      operating_system VARCHAR(32) NOT NULL,
      page_url TEXT NOT NULL,
      summary TEXT NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'new',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE live_issue_reports ADD COLUMN IF NOT EXISTS summary TEXT`);
  await db.query(`ALTER TABLE live_issue_reports ADD COLUMN IF NOT EXISTS page_url TEXT`);
  await db.query(`ALTER TABLE live_issue_reports ADD COLUMN IF NOT EXISTS operating_system VARCHAR(32)`);
  await db.query(`ALTER TABLE live_issue_reports ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'new'`);
  await db.query(`ALTER TABLE live_issue_reports ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`);
  const legacy = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'live_issue_reports'
        AND column_name IN ('title', 'message')`
  );
  if (legacy.rows.length) {
    await db.query(`
      UPDATE live_issue_reports
         SET summary = COALESCE(summary, NULLIF(message, ''), NULLIF(title, ''), 'No summary'),
             page_url = COALESCE(NULLIF(page_url, ''), 'unknown'),
             operating_system = COALESCE(NULLIF(operating_system, ''), 'Other'),
             status = COALESCE(NULLIF(status, ''), 'new')
    `);
    await db.query(`ALTER TABLE live_issue_reports ALTER COLUMN title DROP NOT NULL`).catch(() => {});
    await db.query(`ALTER TABLE live_issue_reports ALTER COLUMN message DROP NOT NULL`).catch(() => {});
  }
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_live_issue_reports_status_created
      ON live_issue_reports (status, created_at DESC)
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS live_error_logs (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER,
      source VARCHAR(32) NOT NULL DEFAULT 'client',
      message TEXT NOT NULL,
      stack TEXT,
      digest VARCHAR(80),
      page_url TEXT,
      user_agent TEXT,
      client_key VARCHAR(64),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_live_error_logs_created ON live_error_logs (created_at DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_live_error_logs_client_created ON live_error_logs (client_key, created_at DESC)`);
}

async function requireAdmin(req, res) {
  const userId = sessionUserId(req);
  if (!userId) {
    res.status(401).json({ error: 'Sign in required.' });
    return false;
  }
  const flags = await loadAdminFlags(getDb(req), userId);
  if (!userIsAdminAccount(flags)) {
    res.status(403).json({ error: 'Only an admin can review live issues.' });
    return false;
  }
  return true;
}

const issues = express.Router();

issues.post('/', async (req, res) => {
  try {
    const body = req.body || {};
    const rawSummary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!rawSummary) {
      return res.status(400).json({ error: 'Please enter a brief description of the issue.' });
    }
    const ip = clientKey(req);
    if (tooManyPosts(ip)) {
      res.setHeader('Retry-After', '600');
      return res.status(429).json({ error: 'Too many reports from this network. Try again later.' });
    }
    const ua = req.get('user-agent') || null;
    const referer = req.get('referer') || null;
    const operatingSystem = typeof body.operating_system === 'string' && ALLOWED_OS.has(body.operating_system)
      ? body.operating_system
      : detectOsFromUserAgent(ua);
    const pageUrl = typeof body.page_url === 'string' && body.page_url.trim()
      ? body.page_url.trim().slice(0, 2048)
      : String(referer || 'unknown').slice(0, 2048);
    const db = getDb(req);
    await ensureLiveIssueTables(db);
    const result = await db.query(
      `INSERT INTO live_issue_reports (operating_system, page_url, summary)
       VALUES ($1, $2, $3)
       RETURNING id, operating_system, page_url, status, created_at`,
      [operatingSystem, pageUrl, rawSummary.slice(0, 4000)]
    );
    return res.status(201).json({ issue: result.rows[0] });
  } catch (err) {
    console.error('POST /api/issues failed:', err.message);
    return res.status(500).json({ error: 'Could not submit issue report.' });
  }
});

issues.get('/', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const status = clean(req.query.status, 20);
    if (status && !ALLOWED_STATUS.has(status)) {
      return res.status(400).json({ error: 'Invalid status value.' });
    }
    const db = getDb(req);
    await ensureLiveIssueTables(db);
    const result = status
      ? await db.query(
        `SELECT id, operating_system, page_url, summary, status, created_at
           FROM live_issue_reports WHERE status = $1
          ORDER BY created_at DESC LIMIT 100`,
        [status]
      )
      : await db.query(
        `SELECT id, operating_system, page_url, summary, status, created_at
           FROM live_issue_reports
          ORDER BY created_at DESC LIMIT 100`
      );
    return res.json({ issues: result.rows });
  } catch (err) {
    console.error('GET /api/issues failed:', err.message);
    return res.status(500).json({ error: 'Could not load issue reports.' });
  }
});

issues.patch('/:id/status', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const issueId = parseInt(req.params.id, 10);
    const status = clean(req.body && req.body.status, 20);
    if (!Number.isInteger(issueId) || issueId <= 0) {
      return res.status(400).json({ error: 'Invalid report ID.' });
    }
    if (!status || !ALLOWED_STATUS.has(status)) {
      return res.status(400).json({ error: 'Invalid status value.' });
    }
    const db = getDb(req);
    await ensureLiveIssueTables(db);
    const result = await db.query(
      `UPDATE live_issue_reports SET status = $1 WHERE id = $2
       RETURNING id, operating_system, page_url, status, created_at`,
      [status, issueId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Report not found.' });
    return res.json({ issue: result.rows[0] });
  } catch (err) {
    console.error('PATCH /api/issues/:id/status failed:', err.message);
    return res.status(500).json({ error: 'Failed to update status.' });
  }
});

const router = express.Router();
router.use(issues);

router.post('/errors', async (req, res) => {
  try {
    const body = req.body || {};
    const message = clean(body.message, 2000);
    if (!message) return res.status(400).json({ error: 'Missing error message.' });
    const db = getDb(req);
    await ensureLiveIssueTables(db);
    const key = clientKey(req);
    const recent = await db.query(
      `SELECT COUNT(*)::int AS n FROM live_error_logs
        WHERE client_key = $1 AND created_at > NOW() - INTERVAL '10 minutes'`,
      [key]
    );
    if (Number(recent.rows[0].n) >= ERRORS_PER_WINDOW) {
      return res.status(429).json({ ok: false });
    }
    await db.query(
      `INSERT INTO live_error_logs (user_id, source, message, stack, digest, page_url, user_agent, client_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        sessionUserId(req),
        clean(body.source, 32) || 'client',
        message,
        clean(body.stack, 4000),
        clean(body.digest, 80),
        clean(body.page_url, 2000),
        clean(req.get('user-agent'), 1000),
        key
      ]
    );
    console.error('[live-error]', clean(body.source, 32) || 'client', message.slice(0, 200));
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('POST /api/mod_live_issues/errors failed:', err.message);
    return res.status(500).json({ error: 'Could not save the error log.' });
  }
});

router.get('/errors', async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const db = getDb(req);
    await ensureLiveIssueTables(db);
    const result = await db.query(
      `SELECT id, user_id, source, message, stack, digest, page_url, created_at
         FROM live_error_logs ORDER BY created_at DESC LIMIT 100`
    );
    return res.json({ errors: result.rows });
  } catch (err) {
    console.error('GET /api/mod_live_issues/errors failed:', err.message);
    return res.status(500).json({ error: 'Could not load error logs.' });
  }
});

module.exports = {
  metadata: {
    name: 'Live Issue Reports',
    version: '1.0.0',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true
  },
  routes: router,
  aliasRouter: issues,
  aliasPath: '/api/issues',
  ensureLiveIssueTables,
  healthCheck: async () => ({
    module: 'mod_live_issues',
    status: 'ok',
    version: '1.0.0',
    timestamp: new Date().toISOString()
  })
};
