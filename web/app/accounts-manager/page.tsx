'use client';

import FeatureHub from '@/components/FeatureHub';
import AccountsManager from '@/components/AccountsManager';

export default function AccountsManagerPage() {
  return (
    <FeatureHub
      eyebrow="Plaid dashboard"
      title="Accounts Manager"
      description="Plaid-linked banks fill the matching pockets below. Manual accounts stay beside them. Investment trades stay inside Brokerage, IRA, and Roth IRA accounts. FACTS never holds funds or moves money."
      legacyHref={null}
    >
      <AccountsManager />
    </FeatureHub>
  );
}
