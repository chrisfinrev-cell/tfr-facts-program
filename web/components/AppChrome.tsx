'use client';

import { usePathname } from 'next/navigation';
import Footer from '@/components/Footer';
import { useAuth } from '@/hooks/useAuth';

/** Routes with zero product chrome (hard NDA / auth shells). */
const BARE_PATHS = new Set(['/nda', '/login', '/register', '/welcome', '/initialization']);

export function AppChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { onboardingCompleted } = useAuth();
  const setupShell =
    !onboardingCompleted &&
    (pathname === '/welcome' ||
      pathname === '/initialization' ||
      pathname.startsWith('/allocations/customize'));
  const bare =
    BARE_PATHS.has(pathname) || pathname.startsWith('/nda') || setupShell;

  return (
    <>
      <div className="flex-1">{children}</div>
      {bare ? null : <Footer />}
    </>
  );
}
