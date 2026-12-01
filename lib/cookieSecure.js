'use strict';

/**
 * Cookie Secure flag for local vs production.
 * - Explicit COOKIE_SECURE=true|false wins
 * - Otherwise secure only in production, never on localhost/127.0.0.1 hosts
 */
function useSecureCookies(env = process.env, req) {
  const explicit = String(env.COOKIE_SECURE || '').trim().toLowerCase();
  if (explicit === 'false' || explicit === '0' || explicit === 'off') return false;
  if (explicit === 'true' || explicit === '1' || explicit === 'on') return true;

  const host = String(
    (req && (req.hostname || req.headers?.host)) || env.APP_URL || ''
  ).toLowerCase();
  if (host.includes('localhost') || host.includes('127.0.0.1')) return false;

  return String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

module.exports = { useSecureCookies };
