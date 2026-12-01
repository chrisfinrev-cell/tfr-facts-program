'use strict';

/**
 * Transactions hub helpers (bucket deep-link + nav targets).
 */

const BUCKET_SLUG_TO_NAME = {
  necessities: 'Necessities',
  velocity: 'Velocity',
  reserve: 'Reserve',
  lifestyle: 'Lifestyle',
  growth: 'Growth',
  legacy: 'Legacy'
};

const TRANSACTION_HUB_VIEWS = [
  { href: '/transactions', label: '+ Add Transaction (Entry Ledger)' },
  { href: '/history', label: 'History Log' },
  { href: '/import', label: 'Import Ledger' },
  { href: '/allocations/customize', label: 'Adjust Allocations' }
];

const TOOLS_HUB_VIEWS = [
  { href: '/accounts-manager', label: 'Accounts Manager' },
  { href: '/family', label: 'Family Ledger' },
  { href: '/education', label: 'Education Portal' },
  { href: '/archive', label: 'Archive' },
  { href: '/freedom-engine', label: 'Freedom Engine' }
];

/**
 * Map ?bucket= slug/name from dashboard cards into a display bucket name.
 * @param {string | null | undefined} queryBucket
 * @param {string} [fallback='Necessities']
 */
function resolveBucketNameFromQuery(queryBucket, fallback) {
  const fb = fallback || 'Necessities';
  if (!queryBucket) return fb;
  const raw = String(queryBucket).trim();
  if (!raw) return fb;

  const lower = raw.toLowerCase();
  if (BUCKET_SLUG_TO_NAME[lower]) return BUCKET_SLUG_TO_NAME[lower];

  const byName = Object.values(BUCKET_SLUG_TO_NAME).find(
    (name) => name.toLowerCase() === lower
  );
  return byName || fb;
}

module.exports = {
  BUCKET_SLUG_TO_NAME,
  TRANSACTION_HUB_VIEWS,
  TOOLS_HUB_VIEWS,
  resolveBucketNameFromQuery
};
