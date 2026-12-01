'use client';

import FeatureHub from '@/components/FeatureHub';

export default function AllocationsPage() {
  return (
    <FeatureHub
      title="Adjust Allocations"
      description="Set permanent or one-time bucket percentages. Must total 100%. Beta access requires accepting the NDA before entering the full workspace."
      legacyHref="/nda"
      legacyLabel="Open Allocations settings"
    />
  );
}
