'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/hooks/useAuth';
import { ndaIsAccepted, onboardingIsCompleted } from '@/lib/auth';

/**
 * Post-login initialization router.
 * Sends incomplete users into the hard gate sequence:
 *   /nda → /welcome → /allocations/customize → /dashboard
 */
export default function InitializationPage() {
  const router = useRouter();
  const { user, isLoading, isAuthenticated } = useAuth();

  useEffect(() => {
    if (isLoading) return;

    if (!isAuthenticated) {
      router.replace('/login');
      return;
    }

    if (onboardingIsCompleted(user)) {
      router.replace('/dashboard');
      return;
    }

    if (!ndaIsAccepted(user)) {
      router.replace('/nda');
      return;
    }

    router.replace('/welcome');
  }, [isAuthenticated, isLoading, router, user]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 px-6 text-slate-300">
      <div className="max-w-md text-center">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-emerald-400">
          Initialization
        </p>
        <h1 className="mt-3 text-2xl font-bold text-white">Preparing your FACTS workspace…</h1>
        <p className="mt-2 text-sm text-slate-400">
          Checking NDA status and onboarding progress before unlocking the dashboard.
        </p>
      </div>
    </div>
  );
}
