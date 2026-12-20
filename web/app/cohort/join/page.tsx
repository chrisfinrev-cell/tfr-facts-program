'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import CohortInviteGate from '@/components/CohortInviteGate';

function CohortJoinInner() {
  const searchParams = useSearchParams();
  return (
    <main className="min-h-screen bg-slate-100 px-4 py-10">
      <CohortInviteGate initialCode={searchParams.get('code') ?? ''} />
    </main>
  );
}

export default function CohortJoinPage() {
  return (
    <Suspense fallback={null}>
      <CohortJoinInner />
    </Suspense>
  );
}
