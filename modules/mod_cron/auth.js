'use strict';

const crypto = require('crypto');

const KNOWN_PATHS = new Set([
  '/api/admin/cron/send-reminders',
  '/api/admin/cron/daily-backup',
  '/api/admin/cron/monthly-reconciliation',
  '/api/admin/cron/missed-payment-warnings',
  '/api/admin/cron/affiliate-commissions',
  '/api/admin/cron/inactive-account-cleanup'
]);

function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (typeof secret !== 'string' || !secret.trim()) return false;
  const header = req.headers && req.headers.authorization;
  if (typeof header !== 'string') return false;
  const expected = crypto.createHash('sha256').update(`Bearer ${secret}`).digest();
  const actual = crypto.createHash('sha256').update(header).digest();
  return crypto.timingSafeEqual(expected, actual);
}

function isExtendedCronRequest(req) {
  return req.method === 'GET' && KNOWN_PATHS.has(req.path) && isAuthorized(req);
}

module.exports = { isAuthorized, isExtendedCronRequest };
