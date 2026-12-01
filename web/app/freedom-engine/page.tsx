'use client';

import FeatureHub from '@/components/FeatureHub';
import FreedomEngineHub from '@/components/FreedomEngineHub';

export default function FreedomEnginePage() {
  return (
    <FeatureHub
      eyebrow="Growth & distribution"
      title="Freedom Engine"
      description="Affiliate ops, Aura Restored loyalty, estate planning (Future Generations), downline tools, and the Sovereign Command Center."
      legacyHref={null}
    >
      <FreedomEngineHub />
    </FeatureHub>
  );
}
