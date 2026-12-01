'use client';

import FeatureHub from '@/components/FeatureHub';
import FamilyLedger from '@/components/FamilyLedger';

export default function FamilyLedgerPage() {
  return (
    <FeatureHub
      eyebrow="Household & affiliates"
      title="Family Ledger"
      description="Coordinate family accounts, shared allocation visibility, incubator sub-accounts, and affiliate household tools."
      legacyHref={null}
    >
      <FamilyLedger />
    </FeatureHub>
  );
}
