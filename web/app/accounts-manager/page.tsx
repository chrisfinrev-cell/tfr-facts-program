'use client';

import FeatureHub from '@/components/FeatureHub';
import AccountsManager from '@/components/AccountsManager';

export default function AccountsManagerPage() {
  return (
    <FeatureHub
      eyebrow="Plaid dashboard"
      title="Accounts Manager"
      description="Plaid-linked banks fill the matching pockets below. Manual accounts stay beside them. This is a balance picture only — FACTS never holds funds or moves money."
      legacyHref={null}
    >
      <AccountsManager />
    </FeatureHub>
  );
}
