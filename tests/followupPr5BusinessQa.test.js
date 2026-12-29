'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

describe('follow-up PR 5 Business workspace guards', () => {
  test('Personal dashboard shows Workspace panels only with an active Business workspace', () => {
    const dash = read('web/components/Dashboard.tsx');
    expect(dash).toContain("api.get('/api/workspaces')");
    expect(dash).toContain("workspace.kind === 'BUSINESS' && workspace.status === 'ACTIVE'");
    expect(dash).toContain('hasBusinessWorkspace ? (');
    expect(dash).toContain('href="/business-pro-dashboard.html"');
    expect(dash).toContain('href="/receipt-scanner"');
  });

  test('Business Pro dashboard and heartbeat status require Business access', () => {
    const src = read('routes/business.js');
    expect(src).toMatch(/async function userHasBusinessProAccess/);
    expect(src).toMatch(/router\.get\('\/dashboard'[\s\S]*userHasBusinessProAccess/);
    expect(src).toMatch(/router\.get\('\/heartbeat\/status'[\s\S]*userHasBusinessProAccess/);
    expect(src).toContain("message: 'Business access required.'");
  });

  test('Monthly Audit page uses the signed-in session instead of a localStorage token', () => {
    const heartbeat = read('public/business-pro-heartbeat.html');
    expect(heartbeat).toMatch(/\/api\/auth\/me/);
    expect(heartbeat).not.toMatch(/localStorage\.getItem\('token'\)/);
    expect(heartbeat).not.toMatch(/\\!/);
    expect(heartbeat).toMatch(/credentials: 'same-origin'/);
    expect(read('server.js')).toMatch(/app\.get\('\/business-pro-heartbeat\.html', requireSignedInPage/);
    expect(read('server.js')).toMatch(/'\/business-pro-heartbeat\.html'/);
  });

  test('Business access gate does not keep loading sweep history', () => {
    const dash = read('public/business-pro-dashboard.html');
    expect(dash).toMatch(/if \(!body\) return;/);
    expect(dash).toMatch(/if \(allowed !== false\) loadSweepHistory\(\)/);
  });

  test('Free Personal switcher label is Free, not Individual Included', () => {
    const src = read('public/js/workspace-switcher.js');
    expect(src).toMatch(/personal\.tierCode === 'INDIVIDUAL'/);
    expect(src).toMatch(/return 'Free'/);
  });

  test('Receipt scan reports OCR setup failures as unavailable instead of a generic 500', () => {
    const src = read('server.js');
    const scan = src.slice(src.indexOf("app.post('/api/receipts/scan'"), src.indexOf("app.post('/api/receipts/save'"));
    expect(scan).toMatch(/if \(!process\.env\.OPENAI_API_KEY\)/);
    expect(scan).toMatch(/const aiClient = getOpenAI\(\);/);
    expect(scan.indexOf('try {')).toBeLessThan(scan.indexOf('const aiClient = getOpenAI();'));
    expect(scan).toMatch(/Receipt scan service unavailable/);
    expect(scan).toMatch(/res\.status\(503\)/);
  });
});
