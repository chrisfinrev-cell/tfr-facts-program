'use strict';

const fs = require('fs');
const path = require('path');
const { resolveOnboardingRedirect } = require('../web/lib/onboardingGate');

describe('/welcome page routing', () => {
  const welcomePage = path.join(__dirname, '../web/app/welcome/page.tsx');

  test('welcome page module exists', () => {
    expect(fs.existsSync(welcomePage)).toBe(true);
  });

  test('welcome page continues to allocations customize', () => {
    const src = fs.readFileSync(welcomePage, 'utf8');
    expect(src).toContain('href="/allocations/customize"');
    expect(src).toContain('OnboardingProgress');
    expect(src).toContain('current="welcome"');
  });

  test('NDA accept handlers redirect to /welcome when setup pending', () => {
    const authSrc = fs.readFileSync(
      path.join(__dirname, '../web/lib/auth.ts'),
      'utf8'
    );
    expect(authSrc).toContain("|| '/welcome'");
    expect(authSrc).toContain('postAuthPath');
    expect(authSrc).toContain("'/initialization'");

    const betaNda = fs.readFileSync(
      path.join(__dirname, '../routes/betaNda.js'),
      'utf8'
    );
    expect(betaNda).toContain("'/welcome'");
    expect(betaNda).toContain('/api/v1/onboarding/complete');
  });

  test('Express proxies /welcome to Next in dev', () => {
    const serverSrc = fs.readFileSync(
      path.join(__dirname, '../server.js'),
      'utf8'
    );
    expect(serverSrc).toMatch(/NEXT_PAGE_PATHS\s*=\s*\[[\s\S]*'\/welcome'/);
  });

  test('gate sends unfinished users hitting /dashboard to /initialization', () => {
    expect(
      resolveOnboardingRedirect('/dashboard', {
        ndaOk: true,
        onboardingCompleted: false
      })
    ).toBe('/initialization');
  });
});
