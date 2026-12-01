'use strict';

const fs = require('fs');
const path = require('path');
const {
  SETUP_ALLOW,
  resolveOnboardingRedirect,
  postAuthLandingPath
} = require('../web/lib/onboardingGate');

describe('NDA onboarding middleware routing matrix', () => {
  test('blocks un-onboarded users from /dashboard → /nda', () => {
    expect(
      resolveOnboardingRedirect('/dashboard', {
        ndaOk: false,
        onboardingCompleted: false
      })
    ).toBe('/nda');
  });

  test('blocks /transactions and /allocations without NDA', () => {
    expect(
      resolveOnboardingRedirect('/transactions', {
        ndaOk: false,
        onboardingCompleted: false
      })
    ).toBe('/nda');
    expect(
      resolveOnboardingRedirect('/allocations/customize', {
        ndaOk: false,
        onboardingCompleted: false
      })
    ).toBe('/nda');
  });

  test('allows /nda itself when NDA not accepted', () => {
    expect(
      resolveOnboardingRedirect('/nda', {
        ndaOk: false,
        onboardingCompleted: false
      })
    ).toBeNull();
  });

  test('NDA signed + setup pending → /initialization (not dashboard)', () => {
    expect(
      resolveOnboardingRedirect('/dashboard', {
        ndaOk: true,
        onboardingCompleted: false
      })
    ).toBe('/initialization');
    expect(
      resolveOnboardingRedirect('/transactions', {
        ndaOk: true,
        onboardingCompleted: false
      })
    ).toBe('/initialization');
  });

  test('allows /initialization, /welcome and /allocations/customize during setup', () => {
    expect(SETUP_ALLOW.has('/initialization')).toBe(true);
    expect(SETUP_ALLOW.has('/welcome')).toBe(true);
    expect(SETUP_ALLOW.has('/allocations/customize')).toBe(true);
    expect(
      resolveOnboardingRedirect('/initialization', {
        ndaOk: true,
        onboardingCompleted: false
      })
    ).toBeNull();
    expect(
      resolveOnboardingRedirect('/welcome', {
        ndaOk: true,
        onboardingCompleted: false
      })
    ).toBeNull();
    expect(
      resolveOnboardingRedirect('/allocations/customize', {
        ndaOk: true,
        onboardingCompleted: false
      })
    ).toBeNull();
  });

  test('fully onboarded users are bounced out of /initialization to /dashboard', () => {
    expect(
      resolveOnboardingRedirect('/initialization', {
        ndaOk: true,
        onboardingCompleted: true
      })
    ).toBe('/dashboard');
    expect(
      resolveOnboardingRedirect('/initialization/resume', {
        ndaOk: true,
        onboardingCompleted: true
      })
    ).toBe('/dashboard');
    expect(
      resolveOnboardingRedirect('/nda', {
        ndaOk: true,
        onboardingCompleted: true
      })
    ).toBe('/dashboard');
    expect(
      resolveOnboardingRedirect('/welcome', {
        ndaOk: true,
        onboardingCompleted: true
      })
    ).toBe('/dashboard');
    expect(
      resolveOnboardingRedirect('/', {
        ndaOk: true,
        onboardingCompleted: true
      })
    ).toBe('/dashboard');
  });

  test('fully onboarded users can stay on /dashboard and /transactions', () => {
    expect(
      resolveOnboardingRedirect('/dashboard', {
        ndaOk: true,
        onboardingCompleted: true
      })
    ).toBeNull();
    expect(
      resolveOnboardingRedirect('/transactions', {
        ndaOk: true,
        onboardingCompleted: true
      })
    ).toBeNull();
  });

  test('middleware.ts exports matcher covering gate routes', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../web/middleware.ts'),
      'utf8'
    );
    expect(src).toContain("'/nda'");
    expect(src).toContain("'/welcome'");
    expect(src).toContain("'/dashboard/:path*'");
    expect(src).toContain("'/transactions/:path*'");
    expect(src).toContain('resolveOnboardingRedirect');
  });

  test('post-auth landing path follows onboarding_completed → dashboard else initialization', () => {
    expect(postAuthLandingPath(null)).toBe('/login');
    expect(
      postAuthLandingPath({ ndaAccepted: false, onboardingCompleted: false })
    ).toBe('/initialization');
    expect(
      postAuthLandingPath({ ndaAccepted: true, onboardingCompleted: false })
    ).toBe('/initialization');
    expect(
      postAuthLandingPath({ ndaAccepted: true, onboardingCompleted: true })
    ).toBe('/dashboard');
  });
});
