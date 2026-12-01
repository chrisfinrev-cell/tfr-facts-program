'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const web = path.join(root, 'web');

function read(rel) {
  return fs.readFileSync(path.join(web, rel), 'utf8');
}

function exists(rel) {
  return fs.existsSync(path.join(web, rel));
}

describe('Master Feature Migration audit', () => {
  const nav = read('components/Navbar.tsx');

  test('Navbar has Dashboard, Transactions, and Tools dropdowns', () => {
    expect(nav).toContain("toggleDropdown('dashboard')");
    expect(nav).toContain("toggleDropdown('transactions')");
    expect(nav).toContain("toggleDropdown('tools')");
    expect(nav).toContain('Dashboard');
    expect(nav).toContain('💳 Transactions');
    expect(nav).toContain('🛠️ Tools');
  });

  test('Transactions dropdown routes are complete', () => {
    expect(nav).toContain("href: '/transactions'");
    expect(nav).toContain("href: '/history'");
    expect(nav).toContain("href: '/import'");
    expect(nav).toContain("href: '/allocations/customize'");
  });

  test('Tools dropdown routes are complete', () => {
    expect(nav).toContain("href: '/accounts-manager'");
    expect(nav).toContain("href: '/family'");
    expect(nav).toContain('Family Ledger');
    expect(nav).toContain("href: '/education'");
    expect(nav).toContain("href: '/archive'");
    expect(nav).toContain("href: '/freedom-engine'");
  });

  test('tier badge is popover, not a route link', () => {
    expect(nav).toContain("toggleDropdown('tier')");
    expect(nav).toContain('role="dialog"');
    expect(nav).toContain('aria-label="Tier progress"');
    expect(nav).not.toMatch(/href=["']\/app["'][\s\S]{0,80}tier/i);
  });

  test('account menu contains Upgrade, Present Mode, Install App, Log Out', () => {
    expect(nav).toContain('Upgrade Plan');
    expect(nav).toContain('Present Mode');
    expect(nav).toContain('Install App');
    expect(nav).toContain('Log Out');
    expect(nav).toContain("href=\"/upgrade\"");
    expect(nav).toContain('presentation-user-guide.html');
  });

  test('feature hub pages exist with Navbar + slate-950 theme', () => {
    const hubs = [
      'app/accounts-manager/page.tsx',
      'app/family/page.tsx',
      'app/education/page.tsx',
      'app/archive/page.tsx',
      'app/freedom-engine/page.tsx',
      'app/import/page.tsx'
    ];
    for (const hub of hubs) {
      expect(exists(hub)).toBe(true);
      const src = read(hub);
      expect(src).toContain('FeatureHub');
    }
    const featureHub = read('components/FeatureHub.tsx');
    expect(featureHub).toContain("from '@/components/Navbar'");
    expect(featureHub).toContain('bg-slate-950');
  });

  test('history page renders live audit table without FeatureHub wrapper button', () => {
    const history = read('app/history/page.tsx');
    expect(history).toContain('<table');
    expect(history).toContain('History Log');
    expect(history).toContain('apiRoutes.transactions');
    expect(history).not.toContain('FeatureHub');
    expect(history).not.toContain('Open transaction history');
  });
});
