'use strict';

const fs = require('fs');
const path = require('path');
const {
  BUCKET_SLUG_TO_NAME,
  TRANSACTION_HUB_VIEWS,
  TOOLS_HUB_VIEWS,
  resolveBucketNameFromQuery
} = require('../web/lib/transactionsHub');

describe('/transactions hub features', () => {
  test('maps dashboard ?bucket= slugs to display names', () => {
    expect(resolveBucketNameFromQuery('necessities')).toBe('Necessities');
    expect(resolveBucketNameFromQuery('velocity')).toBe('Velocity');
    expect(resolveBucketNameFromQuery('reserve')).toBe('Reserve');
    expect(resolveBucketNameFromQuery('growth')).toBe('Growth');
    expect(resolveBucketNameFromQuery('lifestyle')).toBe('Lifestyle');
    expect(resolveBucketNameFromQuery('legacy')).toBe('Legacy');
  });

  test('accepts display names and falls back safely', () => {
    expect(resolveBucketNameFromQuery('Growth')).toBe('Growth');
    expect(resolveBucketNameFromQuery(null)).toBe('Necessities');
    expect(resolveBucketNameFromQuery('unknown-bucket')).toBe('Necessities');
  });

  test('hub nav includes ledger, history, import, and customize allocations', () => {
    const hrefs = TRANSACTION_HUB_VIEWS.map((v) => v.href);
    expect(hrefs).toEqual([
      '/transactions',
      '/history',
      '/import',
      '/allocations/customize'
    ]);
  });

  test('tools hub includes accounts, family ledger, education, archive, freedom engine', () => {
    expect(TOOLS_HUB_VIEWS.map((v) => v.href)).toEqual([
      '/accounts-manager',
      '/family',
      '/education',
      '/archive',
      '/freedom-engine'
    ]);
    expect(TOOLS_HUB_VIEWS.find((v) => v.href === '/family')?.label).toBe('Family Ledger');
  });

  test('all six FACTS buckets are defined', () => {
    expect(Object.keys(BUCKET_SLUG_TO_NAME).sort()).toEqual([
      'growth',
      'legacy',
      'lifestyle',
      'necessities',
      'reserve',
      'velocity'
    ]);
  });

  test('transactions page wires bucket query helper and adjust-allocations link', () => {
    const pageSrc = fs.readFileSync(
      path.join(__dirname, '../web/app/transactions/page.tsx'),
      'utf8'
    );
    expect(pageSrc).toContain('resolveBucketNameFromQuery');
    expect(pageSrc).toContain('/allocations/customize');
    expect(pageSrc).toContain('useSearchParams');

    const navSrc = fs.readFileSync(
      path.join(__dirname, '../web/components/Navbar.tsx'),
      'utf8'
    );
    expect(navSrc).toContain("href: '/allocations/customize'");
    expect(navSrc).toContain("href: '/transactions'");
    expect(navSrc).toContain("href: '/import'");
    expect(navSrc).toContain("href: '/accounts-manager'");
    expect(navSrc).toContain('🛠️ Tools');
    expect(navSrc).toContain('Upgrade Plan');
  });
});
