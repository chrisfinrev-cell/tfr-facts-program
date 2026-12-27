import { api, apiRoutes } from './api';
import { clearAccessToken } from './auth-storage';
import type { AuthMeResponse, FactsUser } from './types';

export function ndaIsAccepted(user?: FactsUser | null): boolean {
  if (!user) return false;
  if (user.nda_required === false) return true;
  return Boolean(user.nda_accepted || user.nda_accepted_at);
}

export function onboardingIsCompleted(user?: FactsUser | null): boolean {
  if (!user) return false;
  if (user.nda_required === false) return true;
  return Boolean(user.onboarding_completed);
}

/** Post-auth destination for first-login initialization → NDA → welcome → customize → dashboard. */
export function postAuthPath(user?: FactsUser | null): string {
  if (!user) return '/login';
  if (onboardingIsCompleted(user)) return '/dashboard';
  return '/initialization';
}

export async function fetchCurrentUser(): Promise<FactsUser | null> {
  const { data } = await api.get<AuthMeResponse>(apiRoutes.me);
  if (!data.authenticated || !data.user) return null;
  return data.user;
}

export async function completeOnboarding(): Promise<string> {
  const { data } = await api.post<{ redirectUrl?: string }>(apiRoutes.onboardingComplete);
  return data.redirectUrl || '/dashboard';
}

export async function login(
  email: string,
  password: string
): Promise<{ user: FactsUser | null; redirectUrl: string }> {
  const { data } = await api.post<{
    success?: boolean;
    redirect?: string;
    redirectUrl?: string;
  }>(apiRoutes.login, { email, password });
  const user = await fetchCurrentUser();
  const redirectUrl =
    data.redirectUrl || data.redirect || postAuthPath(user);
  return { user, redirectUrl };
}

export async function registerBeta(input: {
  email: string;
  password: string;
  inviteCode: string;
  refCode?: string;
  name?: string;
  fullName?: string;
  relationshipTag?: 'STANDARD' | 'FAMILY' | 'CLOSE_CONTACT';
  ndaAccepted?: boolean;
}): Promise<{
  requiresNda: boolean;
  affiliatePlacement?: 'completed' | 'skipped' | 'failed';
  referralCode?: string;
  relationshipTag?: string;
  showPersonalContactDisclosure?: boolean;
  disclosure?: string | null;
}> {
  const { data } = await api.post(apiRoutes.register, input);
  return {
    requiresNda: Boolean(data.requiresNda ?? true),
    referralCode: data.referralCode,
    relationshipTag: data.relationshipTag,
    showPersonalContactDisclosure: Boolean(data.showPersonalContactDisclosure),
    disclosure: data.disclosure || null,
    affiliatePlacement: data.affiliatePlacement?.status
  };
}

export async function retryAffiliatePlacement(): Promise<void> {
  const { data } = await api.post('/api/mod_affiliate/on-register', {});
  if (!data || data.ok !== true || !data.placement) {
    throw new Error('Affiliate setup is incomplete. Please try again.');
  }
}

export async function acceptNda(input?: { typedSignature?: string }): Promise<string> {
  const payload = { typedSignature: input?.typedSignature || '', ndaSignature: input?.typedSignature || '' };
  try {
    const { data } = await api.post(apiRoutes.ndaAccept, payload);
    return data.redirectUrl || '/welcome';
  } catch {
    const { data } = await api.post(apiRoutes.ndaAcceptV1, payload);
    return data.redirectUrl || '/welcome';
  }
}

export async function logout(): Promise<void> {
  const hardLeave = (window as Window & { factsLogout?: (path?: string) => Promise<void> }).factsLogout;
  if (typeof hardLeave === 'function') {
    await hardLeave('/login');
    return;
  }
  try {
    await api.post(apiRoutes.logout);
  } finally {
    clearAccessToken();
    try { localStorage.clear(); } catch { /* storage may be blocked */ }
    try { sessionStorage.clear(); } catch { /* storage may be blocked */ }
    window.location.replace('/login');
  }
}
