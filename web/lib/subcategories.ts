import type { BucketSlug } from './types';

/** Default expense subcategories by FACTS bucket (matches server seed). */
export const DEFAULT_SUBCATEGORIES_BY_SLUG: Record<BucketSlug, readonly string[]> = {
  necessities: [
    'Rent / Mortgage',
    'Groceries',
    'Electric',
    'Water',
    'Gas (utility)',
    'Internet',
    'Phone',
    'Car payment',
    'Car insurance',
    'Auto fuel',
    'Health insurance',
    'Healthcare / medical',
    'Transit',
    'Trash / sewer',
    'Childcare'
  ],
  reserve: [
    'Emergency fund',
    'Buffer transfer',
    'Insurance deductible reserve'
  ],
  velocity: [
    'Debt payment',
    'Business ops',
    'Inventory',
    'Contractor / vendor',
    'Shipping / logistics'
  ],
  growth: [
    'Taxable brokerage',
    'Traditional 401(k)',
    'Roth 401(k)',
    'Traditional IRA',
    'Roth IRA',
    'SEP IRA',
    'Solo 401(k)',
    'HSA (invested)',
    '529 education plan',
    'Index fund / ETF',
    'Mutual fund',
    'Bonds / Treasuries',
    'REIT / real estate',
    'Annuity',
    'Pension contribution',
    'Business equity / ownership'
  ],
  lifestyle: [
    'Dining out',
    'Entertainment',
    'Subscriptions',
    'Shopping',
    'Travel',
    'Hobbies',
    'Personal care'
  ],
  legacy: [
    'Charity / giving',
    'Family support',
    'Estate / trust',
    'Life insurance',
    'Education gift'
  ]
};

export function defaultsForBucket(bucketSlug: string): string[] {
  const key = String(bucketSlug || '').toLowerCase() as BucketSlug;
  return [...(DEFAULT_SUBCATEGORIES_BY_SLUG[key] || [])];
}

export function mergeSubcategoryNames(
  bucketSlug: string,
  remoteNames: string[],
  extras: string[] = []
): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const name of [...defaultsForBucket(bucketSlug), ...remoteNames, ...extras]) {
    const trimmed = String(name || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
  }
  return merged;
}
