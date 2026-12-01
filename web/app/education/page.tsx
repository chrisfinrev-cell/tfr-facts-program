'use client';

import FeatureHub from '@/components/FeatureHub';
import EducationPortal from '@/components/EducationPortal';

export default function EducationPortalPage() {
  return (
    <FeatureHub
      eyebrow="Training & mastery"
      title="Education Portal"
      description="Courses, training paths, and masterclass modules that teach FACTS methodology and bucket discipline."
      legacyHref={null}
    >
      <EducationPortal />
    </FeatureHub>
  );
}
