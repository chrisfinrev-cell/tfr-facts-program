'use strict';

/**
 * Resolve the signed-in user for in-app pages.
 * Prefers session, then Bearer JWT, then email query/body (Freedom Engine workspace pattern).
 * Never invents a user — callers decide whether email fallback is allowed.
 */

function readBearerUserId(req) {
  const header = req.headers && req.headers.authorization;
  if (!header || typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const secret = process.env.JWT_SECRET;
  if (!secret) return null;
  try {
    const jwt = require('jsonwebtoken');
    const decoded = jwt.verify(header.slice(7).trim(), secret);
    const id = decoded && (decoded.userId != null ? decoded.userId : decoded.id);
    const n = typeof id === 'number' ? id : parseInt(id, 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch (_) {
    return null;
  }
}

function readEmailCandidate(req) {
  const q = req.query && req.query.email;
  const b = req.body && req.body.email;
  const raw = (typeof q === 'string' && q) || (typeof b === 'string' && b) || '';
  const email = String(raw).trim().toLowerCase();
  return email.includes('@') ? email : null;
}

/**
 * Middleware: session or Bearer JWT → req.userId.
 * Drop-in upgrade for requireAuth used across the program.
 */
function requireAuthSessionOrJwt(req, res, next) {
  if (req.session && req.session.userId) {
    req.userId = req.session.userId;
    return next();
  }
  const jwtUserId = readBearerUserId(req);
  if (jwtUserId) {
    req.userId = jwtUserId;
    return next();
  }
  return res.status(401).json({ error: 'Authentication required' });
}

function optionalAuthSessionOrJwt(req, res, next) {
  if (req.session && req.session.userId) {
    req.userId = req.session.userId;
  } else {
    const jwtUserId = readBearerUserId(req);
    if (jwtUserId) req.userId = jwtUserId;
  }
  next();
}

/**
 * Resolve user id for affiliate/workspace APIs.
 * @param {import('pg').Pool} pool
 * @param {object} req
 * @param {{ allowEmail?: boolean }} [opts]
 */
async function resolveRequestUserId(pool, req, opts = {}) {
  const allowEmail = opts.allowEmail !== false;

  if (req.userId && Number.isInteger(Number(req.userId)) && Number(req.userId) > 0) {
    return Number(req.userId);
  }
  if (req.session && req.session.userId) {
    return Number(req.session.userId);
  }
  const jwtUserId = readBearerUserId(req);
  if (jwtUserId) return jwtUserId;

  if (!allowEmail || !pool) return null;
  const email = readEmailCandidate(req);
  if (!email) return null;
  try {
    const r = await pool.query(
      `SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`,
      [email]
    );
    return r.rows[0] ? Number(r.rows[0].id) : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  readBearerUserId,
  readEmailCandidate,
  requireAuthSessionOrJwt,
  optionalAuthSessionOrJwt,
  resolveRequestUserId
};
