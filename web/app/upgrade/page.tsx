'use client';

import Link from 'next/link';
import FeatureHub from '@/components/FeatureHub';

export default function UpgradePage() {
  return (
    <div className="space-y-4">
      <FeatureHub
        title="Upgrade Plan"
        description="Move from beta / free access into paid FACTS tiers with full module unlocks."
        legacyHref="/pricing.html"
        legacyLabel="View pricing & upgrade"
      />
      <p className="px-4 text-center text-sm text-slate-400 md:px-8">
        Prefer the in-app disclosure flow?{' '}
        <Link href="/checkout?plan=individual_pro" className="text-sky-300 underline">
          Review terms &amp; subscribe
        </Link>
      </p>
    </div>
  );
}
