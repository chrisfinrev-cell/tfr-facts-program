'use strict';

/**
 * Pure routing decisions for first-login initialization → NDA → welcome → customize → dashboard.
 * Used by Next middleware and unit tests.
 */

const SETUP_ALLOW = new Set([
  '/initialization',
  '/welcome',
  '/allocations/customize'
]);

function isSetupPath(pathname) {
  return (
    pathname === '/initialization' ||
    pathname.startsWith('/initialization/') ||
    pathname === '/welcome' ||
    pathname.startsWith('/welcome/') ||
    pathname === '/nda' ||
    pathname.startsWith('/nda/') ||
    pathname === '/allocations/customize' ||
    pathname.startsWith('/allocations/customize/')
  );
}

/**
 * @param {string} pathname
 * @param {{ ndaOk: boolean, onboardingCompleted: boolean }} state
 * @returns {string | null} redirect path or null to continue
 */
function resolveOnboardingRedirect(pathname, state) {
  const ndaOk = Boolean(state && state.ndaOk);
  const onboardingCompleted = Boolean(state && state.onboardingCompleted);

  // If already completed, bounce them out of the initialization sequence
  if (
    onboardingCompleted &&
    (pathname === '/initialization' || pathname.startsWith('/initialization/'))
  ) {
    return '/dashboard';
  }

  // 1. Hard NDA gate
  if (!ndaOk && pathname !== '/nda') {
    return '/nda';
  }

  // 2. Post-NDA setup (initialization + welcome + customize)
  if (ndaOk && !onboardingCompleted && !SETUP_ALLOW.has(pathname)) {
    // Also allow nested initialization paths
    if (pathname.startsWith('/initialization/')) return null;
    return '/initialization';
  }

  // 3. Fully onboarded users leave remaining setup screens
  if (
    ndaOk &&
    onboardingCompleted &&
    (pathname === '/' || pathname === '/nda' || pathname === '/welcome')
  ) {
    return '/dashboard';
  }

  return null;
}

/**
 * Login / post-auth destination from user flags.
 * @param {{ ndaAccepted?: boolean, onboardingCompleted?: boolean } | null} user
 */
function postAuthLandingPath(user) {
  if (!user) return '/login';
  if (user.onboardingCompleted) return '/dashboard';
  return '/initialization';
}

module.exports = {
  SETUP_ALLOW,
  isSetupPath,
  resolveOnboardingRedirect,
  postAuthLandingPath
};
