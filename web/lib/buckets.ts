import type { BucketSlug, BucketState } from './types';

export const DEFAULT_BUCKETS: BucketState[] = [
  { slug: 'necessities', name: 'Necessities', target_pct: 50, deposited_cents: 0, spent_cents: 0, remaining_cents: 0 },
  { slug: 'reserve', name: 'Reserve', target_pct: 10, deposited_cents: 0, spent_cents: 0, remaining_cents: 0 },
  { slug: 'velocity', name: 'Velocity', target_pct: 10, deposited_cents: 0, spent_cents: 0, remaining_cents: 0 },
  { slug: 'growth', name: 'Growth', target_pct: 10, deposited_cents: 0, spent_cents: 0, remaining_cents: 0 },
  { slug: 'lifestyle', name: 'Lifestyle', target_pct: 10, deposited_cents: 0, spent_cents: 0, remaining_cents: 0 },
  { slug: 'legacy', name: 'Legacy', target_pct: 10, deposited_cents: 0, spent_cents: 0, remaining_cents: 0 }
];

const NAMES: Record<BucketSlug, string> = {
  necessities: 'Necessities',
  reserve: 'Reserve',
  velocity: 'Velocity',
  growth: 'Growth',
  lifestyle: 'Lifestyle',
  legacy: 'Legacy'
};

const DEFAULT_TARGETS: Record<BucketSlug, number> = {
  necessities: 50,
  reserve: 10,
  velocity: 10,
  growth: 10,
  lifestyle: 10,
  legacy: 10
};

export function formatCents(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD'
  }).format((cents || 0) / 100);
}

type BucketRowLike = Omit<Partial<BucketState>, 'slug'> & {
  bucket_slug?: string;
  slug?: string;
  target_pct?: number | string;
  deposited_cents?: number | string;
  spent_cents?: number | string;
  remaining_cents?: number | string;
  name?: string;
};

function coerceRows(payload: unknown): BucketRowLike[] {
  if (Array.isArray(payload)) return payload as BucketRowLike[];

  const obj = payload as {
    rows?: unknown[];
    buckets?: unknown;
  } | null;

  if (Array.isArray(obj?.rows)) return obj.rows as BucketRowLike[];

  if (obj?.buckets && typeof obj.buckets === 'object' && !Array.isArray(obj.buckets)) {
    return Object.entries(obj.buckets as Record<string, BucketRowLike>).map(([slug, row]) => ({
      ...row,
      slug,
      bucket_slug: slug
    }));
  }

  if (Array.isArray(obj?.buckets)) return obj.buckets as BucketRowLike[];

  return [];
}

export function normalizeBuckets(payload: unknown): BucketState[] {
  const rows = coerceRows(payload);
  if (rows.length === 0) return DEFAULT_BUCKETS;

  return DEFAULT_BUCKETS.map((fallback) => {
    const match = rows.find((row) => {
      const slug = String(row.slug || row.bucket_slug || '').toLowerCase();
      return slug === fallback.slug;
    });

    const rawTarget = Number(match?.target_pct);
    const target_pct =
      Number.isFinite(rawTarget) && rawTarget > 0
        ? rawTarget
        : DEFAULT_TARGETS[fallback.slug];

    return {
      ...fallback,
      name: match?.name || NAMES[fallback.slug],
      target_pct,
      deposited_cents: Number(match?.deposited_cents ?? 0) || 0,
      spent_cents: Number(match?.spent_cents ?? 0) || 0,
      remaining_cents: Number(match?.remaining_cents ?? 0) || 0
    };
  });
}
