'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/hooks/useAuth';

const PUBLIC_PATHS = new Set(['/login', '/register', '/cohort/join']);
const WIZARD_PATHS = new Set(['/register']);
const ONBOARDING_ALLOW = new Set([
  '/initialization',
  '/welcome',
  '/allocations/customize',
  '/cohort/join'
]);
const AUTH_WAIT_MS = 12000;

function isAdminPath(pathname: string) {
  return pathname === '/admin' || pathname.startsWith('/admin/');
}

export function NdaGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { isLoading, isAuthenticated, ndaAccepted, onboardingCompleted } = useAuth();
  const [waitExpired, setWaitExpired] = useState(false);

  useEffect(() => {
    if (!isLoading) {
      setWaitExpired(false);
      return;
    }
    const timer = setTimeout(() => setWaitExpired(true), AUTH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [isLoading]);

  const authReady = !isLoading || waitExpired;

  useEffect(() => {
    if (!authReady) return;

    if (!isAuthenticated && !PUBLIC_PATHS.has(pathname)) {
      router.replace('/login');
      return;
    }

    // Admin console is session-gated by Express requireAdmin; skip NDA redirect.
    if (isAuthenticated && isAdminPath(pathname)) {
      return;
    }

    if (isAuthenticated && !ndaAccepted && pathname !== '/nda' && !WIZARD_PATHS.has(pathname)) {
      router.replace('/nda');
      return;
    }

    if (
      isAuthenticated &&
      ndaAccepted &&
      !onboardingCompleted &&
      !ONBOARDING_ALLOW.has(pathname) &&
      !WIZARD_PATHS.has(pathname)
    ) {
      router.replace('/initialization');
      return;
    }

    if (
      isAuthenticated &&
      ndaAccepted &&
      onboardingCompleted &&
      (pathname === '/nda' ||
        pathname === '/welcome' ||
        pathname === '/initialization' ||
        pathname === '/login')
    ) {
      router.replace('/dashboard');
    }
  }, [authReady, isAuthenticated, ndaAccepted, onboardingCompleted, pathname, router]);

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center text-slate-400">
        Loading FACTS…
      </div>
    );
  }

  return <>{children}</>;
}
