'use strict';

/**
 * Beta bug board.
 * Mounted under the existing /api/beta router:
 *   GET/POST /api/beta/bugs
 *   PATCH /api/beta/bugs/:id/status
 *   GET/POST /api/beta/chatter
 */

const express = require('express');
const { loadAdminFlags, userIsAdminAccount } = require('../config/adminAccess');

const ALLOWED_OS = ['Windows', 'macOS', 'iOS', 'Android', 'Linux', 'ChromeOS', 'Other'];
const ALLOWED_STATUS = ['open', 'investigating', 'fixed', 'wont_fix'];

function getDb(req) {
  return (req && req.app && req.app.get('db')) || require('../db/pool').pool;
}

async function ensureBetaBugTables(db) {
  await db.query(`
    DO $$ BEGIN
      CREATE TYPE beta_os_type AS ENUM (
        'Windows', 'macOS', 'iOS', 'Android', 'Linux', 'ChromeOS', 'Other'
      );
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
  await db.query(`
    DO $$ BEGIN
      CREATE TYPE beta_bug_status AS ENUM ('open', 'investigating', 'fixed', 'wont_fix');
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS beta_bugs (
      id BIGSERIAL PRIMARY KEY,
      title VARCHAR(160) NOT NULL,
      description TEXT NOT NULL,
      steps_to_reproduce TEXT,
      operating_system beta_os_type NOT NULL,
      os_version VARCHAR(60),
      browser_or_device VARCHAR(100),
      page_url TEXT,
      user_agent TEXT,
      status beta_bug_status NOT NULL DEFAULT 'open',
      reporter_name VARCHAR(100) NOT NULL DEFAULT 'Beta Tester',
      user_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE beta_bugs ADD COLUMN IF NOT EXISTS user_id INTEGER`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS beta_comments (
      id BIGSERIAL PRIMARY KEY,
      bug_id BIGINT REFERENCES beta_bugs(id) ON DELETE CASCADE,
      author_name VARCHAR(100) NOT NULL DEFAULT 'Beta Tester',
      author_os beta_os_type,
      body TEXT NOT NULL,
      user_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE beta_comments ADD COLUMN IF NOT EXISTS user_id INTEGER`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_beta_bugs_status_created ON beta_bugs (status, created_at DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_beta_bugs_os ON beta_bugs (operating_system)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_beta_comments_bug_created ON beta_comments (bug_id, created_at ASC)`);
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

async function reporterName(db, req, fallback) {
  const given = clean(fallback, 100);
  if (given) return given;
  const userId = sessionUserId(req);
  if (!userId) return 'Beta Tester';
  try {
    const result = await db.query('SELECT name, email FROM users WHERE id = $1', [userId]);
    const row = result.rows[0];
    if (row && row.name) return String(row.name).slice(0, 100);
    if (row && row.email) return String(row.email).slice(0, 100);
  } catch (_) { /* name stays generic */ }
  return 'Beta Tester';
}

async function requireSignedIn(req, res) {
  if (!sessionUserId(req)) {
    res.status(401).json({ error: 'Sign in to use the beta board.' });
    return false;
  }
  return true;
}

function createBetaBugRouter() {
  const router = express.Router();

  router.get('/bugs', async (req, res) => {
    if (!(await requireSignedIn(req, res))) return;
    const status = clean(req.query.status, 32);
    const os = clean(req.query.os, 32);
    if (status && !ALLOWED_STATUS.includes(status)) {
      return res.status(400).json({ error: 'Unknown status filter.' });
    }
    if (os && !ALLOWED_OS.includes(os)) {
      return res.status(400).json({ error: 'Unknown operating system filter.' });
    }
    try {
      const db = getDb(req);
      await ensureBetaBugTables(db);
      const params = [];
      const where = [];
      if (status) {
        params.push(status);
        where.push(`status = $${params.length}`);
      }
      if (os) {
        params.push(os);
        where.push(`operating_system = $${params.length}`);
      }
      const result = await db.query(
        `SELECT id, title, description, steps_to_reproduce, operating_system, os_version,
                browser_or_device, page_url, status, reporter_name, created_at, updated_at
           FROM beta_bugs
           ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
           ORDER BY created_at DESC
           LIMIT 200`,
        params
      );
      res.json({ bugs: result.rows });
    } catch (err) {
      console.error('[beta-bugs] list failed:', err.message);
      res.status(500).json({ error: 'Could not load bug reports.' });
    }
  });

  router.post('/bugs', async (req, res) => {
    if (!(await requireSignedIn(req, res))) return;
    const body = req.body || {};
    const title = clean(body.title, 160);
    const description = clean(body.description, 8000);
    const operatingSystem = clean(body.operating_system, 32);
    if (!title || !description) {
      return res.status(400).json({ error: 'Title and description are required.' });
    }
    if (!ALLOWED_OS.includes(operatingSystem)) {
      return res.status(400).json({
        error: 'Please select the operating system experiencing the problem.'
      });
    }
    try {
      const db = getDb(req);
      await ensureBetaBugTables(db);
      const name = await reporterName(db, req, body.reporter_name);
      const result = await db.query(
        `INSERT INTO beta_bugs (
           title, description, steps_to_reproduce, operating_system, os_version,
           browser_or_device, page_url, user_agent, reporter_name, user_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING id, title, description, steps_to_reproduce, operating_system, os_version,
                   browser_or_device, page_url, status, reporter_name, created_at, updated_at`,
        [
          title,
          description,
          clean(body.steps_to_reproduce, 8000),
          operatingSystem,
          clean(body.os_version, 60),
          clean(body.browser_or_device, 100),
          clean(body.page_url, 2000),
          clean(req.get('user-agent'), 1000),
          name,
          sessionUserId(req)
        ]
      );
      res.status(201).json({ bug: result.rows[0] });
    } catch (err) {
      console.error('[beta-bugs] create failed:', err.message);
      res.status(500).json({ error: 'Could not save bug report.' });
    }
  });

  router.patch('/bugs/:id/status', async (req, res) => {
    if (!(await requireSignedIn(req, res))) return;
    const status = clean(req.body && req.body.status, 32);
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Unknown bug.' });
    }
    if (!ALLOWED_STATUS.includes(status)) {
      return res.status(400).json({ error: 'Status must be open, investigating, fixed, or wont_fix.' });
    }
    try {
      const db = getDb(req);
      const flags = await loadAdminFlags(db, sessionUserId(req));
      if (!userIsAdminAccount(flags)) {
        return res.status(403).json({ error: 'Only an admin can change bug status.' });
      }
      await ensureBetaBugTables(db);
      const result = await db.query(
        `UPDATE beta_bugs SET status = $1, updated_at = NOW() WHERE id = $2
         RETURNING id, title, status, operating_system, updated_at`,
        [status, id]
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Bug not found.' });
      res.json({ bug: result.rows[0] });
    } catch (err) {
      console.error('[beta-bugs] status failed:', err.message);
      res.status(500).json({ error: 'Could not update bug status.' });
    }
  });

  router.get('/chatter', async (req, res) => {
    if (!(await requireSignedIn(req, res))) return;
    const bugId = req.query.bugId != null && req.query.bugId !== ''
      ? parseInt(req.query.bugId, 10)
      : null;
    if (req.query.bugId != null && req.query.bugId !== '' && !Number.isInteger(bugId)) {
      return res.status(400).json({ error: 'Unknown bug thread.' });
    }
    try {
      const db = getDb(req);
      await ensureBetaBugTables(db);
      const result = bugId
        ? await db.query(
          `SELECT id, bug_id, author_name, author_os, body, created_at
             FROM beta_comments WHERE bug_id = $1 ORDER BY created_at ASC LIMIT 300`,
          [bugId]
        )
        : await db.query(
          `SELECT id, bug_id, author_name, author_os, body, created_at
             FROM beta_comments WHERE bug_id IS NULL ORDER BY created_at ASC LIMIT 300`
        );
      res.json({ comments: result.rows });
    } catch (err) {
      console.error('[beta-bugs] chatter list failed:', err.message);
      res.status(500).json({ error: 'Could not load chatter.' });
    }
  });

  router.post('/chatter', async (req, res) => {
    if (!(await requireSignedIn(req, res))) return;
    const body = req.body || {};
    const text = clean(body.body, 4000);
    const authorOs = clean(body.author_os, 32);
    const bugId = body.bug_id != null && body.bug_id !== '' ? parseInt(body.bug_id, 10) : null;
    if (!text) return res.status(400).json({ error: 'Write a message first.' });
    if (authorOs && !ALLOWED_OS.includes(authorOs)) {
      return res.status(400).json({ error: 'Unknown operating system.' });
    }
    if (body.bug_id != null && body.bug_id !== '' && !Number.isInteger(bugId)) {
      return res.status(400).json({ error: 'Unknown bug thread.' });
    }
    try {
      const db = getDb(req);
      await ensureBetaBugTables(db);
      const name = await reporterName(db, req, body.author_name);
      const result = await db.query(
        `INSERT INTO beta_comments (bug_id, author_name, author_os, body, user_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, bug_id, author_name, author_os, body, created_at`,
        [bugId, name, authorOs, text, sessionUserId(req)]
      );
      res.status(201).json({ comment: result.rows[0] });
    } catch (err) {
      console.error('[beta-bugs] chatter create failed:', err.message);
      res.status(500).json({ error: 'Could not save the message.' });
    }
  });

  return router;
}

module.exports = {
  ALLOWED_OS,
  ALLOWED_STATUS,
  ensureBetaBugTables,
  createBetaBugRouter
};
