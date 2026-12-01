import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { isSetupPath, resolveOnboardingRedirect } from './lib/onboardingGate';

const NDA_COOKIE = 'nda_accepted';
const ONBOARDING_COOKIE = 'onboarding_completed';

function cookieOptions() {
  const explicit = String(process.env.COOKIE_SECURE || '').trim().toLowerCase();
  let secure = process.env.NODE_ENV === 'production';
  if (explicit === 'false' || explicit === '0' || explicit === 'off') secure = false;
  if (explicit === 'true' || explicit === '1' || explicit === 'on') secure = true;
  return {
    path: '/',
    sameSite: 'lax' as const,
    httpOnly: true,
    secure,
    maxAge: 60 * 60 * 24 * 180
  };
}

function applyGateCookies(
  res: NextResponse,
  state: { ndaAccepted: boolean; onboardingCompleted: boolean }
) {
  const opts = cookieOptions();
  res.cookies.set(NDA_COOKIE, state.ndaAccepted ? 'true' : 'false', opts);
  res.cookies.set(ONBOARDING_COOKIE, state.onboardingCompleted ? 'true' : 'false', opts);
  return res;
}

async function resolveGateFromMe(req: NextRequest): Promise<{
  ndaAccepted: boolean;
  onboardingCompleted: boolean;
} | null> {
  try {
    const apiBase =
      process.env.API_PROXY_URL ||
      process.env.NEXT_PUBLIC_API_URL ||
      'http://localhost:3000';
    const meRes = await fetch(`${apiBase.replace(/\/$/, '')}/api/auth/me`, {
      headers: {
        cookie: req.headers.get('cookie') || '',
        authorization: req.headers.get('authorization') || ''
      },
      cache: 'no-store'
    });
    if (!meRes.ok) return null;
    const data = (await meRes.json()) as {
      authenticated?: boolean;
      user?: {
        nda_required?: boolean;
        nda_accepted?: boolean;
        nda_accepted_at?: string | null;
        onboarding_completed?: boolean;
      };
    };
    if (!data.authenticated || !data.user) return null;
    const ndaAccepted =
      data.user.nda_required === false ||
      Boolean(data.user.nda_accepted || data.user.nda_accepted_at);
    const onboardingCompleted =
      data.user.nda_required === false || Boolean(data.user.onboarding_completed);
    return { ndaAccepted, onboardingCompleted };
  } catch {
    return null;
  }
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  const ndaRequired = process.env.REQUIRE_BETA_NDA !== 'false';

  let hasAcceptedNda = req.cookies.get(NDA_COOKIE)?.value === 'true';
  let onboardingCompleted = req.cookies.get(ONBOARDING_COOKIE)?.value === 'true';
  let shouldSyncCookies = false;

  const hasSession = Boolean(req.cookies.get('connect.sid')?.value);
  const cookiesMissing =
    req.cookies.get(NDA_COOKIE) === undefined ||
    req.cookies.get(ONBOARDING_COOKIE) === undefined;

  // Prefer DB truth over stale cookies on setup routes (prevents wizard traps).
  if (hasSession && (cookiesMissing || isSetupPath(pathname))) {
    const fromMe = await resolveGateFromMe(req);
    if (fromMe) {
      hasAcceptedNda = fromMe.ndaAccepted;
      onboardingCompleted = fromMe.onboardingCompleted;
      shouldSyncCookies = true;
    }
  }

  // Explicit guard: completed users never stay in /initialization*
  if (
    onboardingCompleted &&
    (pathname === '/initialization' || pathname.startsWith('/initialization/'))
  ) {
    const res = NextResponse.redirect(new URL('/dashboard', req.url));
    return applyGateCookies(res, {
      ndaAccepted: true,
      onboardingCompleted: true
    });
  }

  const ndaOk = !ndaRequired || hasAcceptedNda;
  const redirectTo = resolveOnboardingRedirect(pathname, {
    ndaOk,
    onboardingCompleted
  });

  if (redirectTo) {
    const res = NextResponse.redirect(new URL(redirectTo, req.url));
    if (shouldSyncCookies || ndaOk) {
      return applyGateCookies(res, {
        ndaAccepted: ndaOk,
        onboardingCompleted
      });
    }
    return res;
  }

  const res = NextResponse.next();
  if (shouldSyncCookies) {
    return applyGateCookies(res, {
      ndaAccepted: ndaOk,
      onboardingCompleted
    });
  }
  return res;
}

export const config = {
  matcher: [
    '/',
    '/nda',
    '/welcome',
    '/initialization',
    '/initialization/:path*',
    '/dashboard/:path*',
    '/transactions/:path*',
    '/allocations/:path*',
    '/accounts/:path*',
    '/history/:path*',
    '/settings/:path*',
    '/import/:path*',
    '/accounts-manager/:path*',
    '/family/:path*',
    '/education/:path*',
    '/archive/:path*',
    '/upgrade/:path*',
    '/freedom-engine/:path*'
  ]
};
