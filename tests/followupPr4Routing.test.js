'use strict';

const fs = require('fs');
const path = require('path');
const {
  isLegacyFactsAppPath,
  isPublicNextExportPath,
  requestSearch
} = require('../lib/legacyAppPath');

const root = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

describe('follow-up PR 4 routing helpers', () => {
  test('normalizes legacy /app variants', () => {
    expect(isLegacyFactsAppPath('/app')).toBe(true);
    expect(isLegacyFactsAppPath('/app/')).toBe(true);
    expect(isLegacyFactsAppPath('/APP')).toBe(true);
    expect(isLegacyFactsAppPath('/App.html')).toBe(true);
    expect(isLegacyFactsAppPath('/app.html/')).toBe(true);
    expect(isLegacyFactsAppPath('/dashboard')).toBe(false);
    expect(isLegacyFactsAppPath('/application')).toBe(false);
  });

  test('keeps register and login as public Next export paths', () => {
    expect(isPublicNextExportPath('/register')).toBe(true);
    expect(isPublicNextExportPath('/register.html')).toBe(true);
    expect(isPublicNextExportPath('/register.txt')).toBe(true);
    expect(isPublicNextExportPath('/login.html')).toBe(true);
    expect(isPublicNextExportPath('/dashboard')).toBe(false);
    expect(isPublicNextExportPath('/dashboard.html')).toBe(false);
    expect(isPublicNextExportPath('/dashboard.txt')).toBe(false);
  });

  test('reads the original query string', () => {
    expect(requestSearch({ originalUrl: '/app/?workspace=abc&elite_upgraded=1' }))
      .toBe('?workspace=abc&elite_upgraded=1');
    expect(requestSearch({ url: '/APP' })).toBe('');
  });
});

describe('follow-up PR 4 source guards', () => {
  test('public workspace activation routes are gone', () => {
    const src = read('modules/mod_workspaces/index.js');
    expect(src).not.toMatch(/router\.post\('\/activate-elite'/);
    expect(src).not.toMatch(/router\.post\('\/provision-business'/);
    expect(src).not.toMatch(/x-internal/);
    expect(src).toMatch(/activatePersonalEliteForUser/);
    expect(src).toMatch(/provisionBusinessWithLinkedIndividual/);
  });

  test('production /app variants redirect to dashboard with the query string', () => {
    const src = read('server.js');
    expect(src).toMatch(/normalizeLegacyAppPath/);
    expect(src).toMatch(/res\.redirect\(302, '\/dashboard' \+ search\)/);
    expect(src).toMatch(/sendProtectedNextExport/);
  });

  test('TFR /about is sent to the education about page', () => {
    const src = read('server.js');
    expect(src).toMatch(/req\.path === '\/about' \|\| req\.path === '\/about\.html'/);
    expect(src).toMatch(/res\.redirect\(302, '\/tfr\/about\.html'\)/);
  });

  test('business dashboard and receipt scanner use the signed-in session', () => {
    const dash = read('public/business-pro-dashboard.html');
    const scanner = read('public/receipt-scanner.html');
    expect(dash).toMatch(/\/api\/auth\/me/);
    expect(dash).not.toMatch(/localStorage\.getItem\('token'\)/);
    expect(scanner).toMatch(/\/api\/auth\/me/);
    expect(scanner).not.toMatch(/localStorage\.getItem/);
    expect(read('server.js')).toMatch(/app\.get\('\/receipt-scanner', requireSignedInPage/);
    expect(read('server.js')).toMatch(/app\.get\('\/business-pro-dashboard\.html', requireSignedInPage/);
    expect(read('server.js')).toMatch(/app\.get\('\/business-pro-heartbeat\.html', requireSignedInPage/);
  });

  test('dashboard links to the workspace panels and Stripe returns keep query params', () => {
    const dash = read('web/components/Dashboard.tsx');
    expect(dash).toContain('href="/business-pro-dashboard.html"');
    expect(dash).toContain('href="/receipt-scanner"');
    expect(read('routes/billingEliteUpgrade.js')).toContain('/dashboard?workspace=');
    expect(read('routes/billingEliteUpgrade.js')).toContain('elite_upgraded=1');
    expect(read('routes/billingPortal.js')).toContain('portal_return=1');
    expect(read('routes/billingPortal.js')).not.toContain('/app.html?');
    expect(read('public/facts-nav.js')).toContain('https://app.factsmoney.com/dashboard');
    expect(read('public/facts-nav.js')).not.toContain('https://app.factsmoney.com/app"');
    expect(read('public/manifest.json')).toContain('"start_url": "/dashboard"');
    expect(read('public/manifest.json')).toContain('"url": "/transactions"');
  });
});
