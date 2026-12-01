'use strict';

const { useSecureCookies } = require('./cookieSecure');

const NDA_COOKIE = 'nda_accepted';
const ONBOARDING_COOKIE = 'onboarding_completed';

function cookieOpts() {
  return {
    path: '/',
    sameSite: 'lax',
    httpOnly: true,
    secure: useSecureCookies(),
    maxAge: 60 * 60 * 24 * 180
  };
}

/**
 * Sync Next.js middleware gate cookies from Express auth state.
 */
function setGateCookies(res, { ndaAccepted, onboardingCompleted }) {
  if (!res || typeof res.cookie !== 'function') return;
  const opts = cookieOpts();
  res.cookie(NDA_COOKIE, ndaAccepted ? 'true' : 'false', opts);
  res.cookie(ONBOARDING_COOKIE, onboardingCompleted ? 'true' : 'false', opts);
}

function clearGateCookies(res) {
  if (!res || typeof res.clearCookie !== 'function') return;
  const opts = { path: '/', sameSite: 'lax', httpOnly: true };
  res.clearCookie(NDA_COOKIE, opts);
  res.clearCookie(ONBOARDING_COOKIE, opts);
}

module.exports = {
  NDA_COOKIE,
  ONBOARDING_COOKIE,
  setGateCookies,
  clearGateCookies
};
