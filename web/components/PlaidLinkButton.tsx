'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useState
} from 'react';
import Link from 'next/link';
import { usePlaidLink, type PlaidLinkOnSuccessMetadata } from 'react-plaid-link';
import { Landmark, LoaderCircle } from 'lucide-react';
import { api, apiRoutes } from '@/lib/api';

type PlaidLinkButtonProps = {
  /** Called after a successful public_token exchange */
  onAccountLinked?: () => void;
  /** @deprecated Prefer onAccountLinked */
  onLinked?: () => void;
  className?: string;
  /** Hide the visible button; still exposes open() via ref */
  hidden?: boolean;
};

export type PlaidLinkButtonHandle = {
  open: () => void;
  ready: boolean;
};

type PlaidStatus = {
  can_access_plaid?: boolean;
  can_auto_dump?: boolean;
  plaid_mode?: 'none' | 'manual' | 'auto';
  plaid_configured?: boolean;
  tier?: string;
  message?: string;
};

function axiosMessage(err: unknown): string {
  return (
    (err as { response?: { data?: { message?: string; error?: string } }; message?: string })
      ?.response?.data?.message ||
    (err as { response?: { data?: { error?: string } } })?.response?.data?.error ||
    (err as { message?: string })?.message ||
    'Request failed'
  );
}

async function fetchPlaidStatus(): Promise<PlaidStatus> {
  const { data } = await api.get<PlaidStatus>(apiRoutes.plaidStatus);
  return data || {};
}

async function createLinkToken(): Promise<string> {
  const routes = [
    apiRoutes.plaidCreateLinkToken,
    apiRoutes.plaidCreateLinkTokenAlias,
    apiRoutes.plaidCreateLinkTokenV1
  ];
  let lastError: unknown;
  for (const route of routes) {
    try {
      const { data } = await api.post<{ link_token: string }>(route);
      if (data?.link_token) return data.link_token;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Failed to create Plaid link token');
}

async function exchangePublicToken(
  publicToken: string,
  metadata?: PlaidLinkOnSuccessMetadata
): Promise<void> {
  const body = {
    public_token: publicToken,
    institution_id: metadata?.institution?.institution_id,
    institution_name: metadata?.institution?.name
  };
  const routes = [
    apiRoutes.plaidExchangeToken,
    apiRoutes.plaidExchangeTokenAlias,
    apiRoutes.plaidExchangeTokenV1
  ];
  let lastError: unknown;
  for (const route of routes) {
    try {
      await api.post(route, body);
      try {
        await api.post(apiRoutes.plaidSyncTransactions, {});
      } catch (syncErr) {
        console.warn('Plaid linked but sync deferred:', syncErr);
      }
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Failed to exchange public token');
}

export const PlaidLinkButton = forwardRef<PlaidLinkButtonHandle, PlaidLinkButtonProps>(
  function PlaidLinkButton({ onAccountLinked, onLinked, className, hidden }, ref) {
    const [linkToken, setLinkToken] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [tierBlocked, setTierBlocked] = useState(false);

    useEffect(() => {
      let cancelled = false;
      async function boot() {
        try {
          const status = await fetchPlaidStatus();
          if (cancelled) return;
          if (!status.plaid_configured) {
            setError('Bank linking is not configured on this server yet.');
            return;
          }
          if (!status.can_access_plaid || status.plaid_mode === 'none') {
            setTierBlocked(true);
            setError(
              'Plaid is not included on Free. Individual/Family get manual sync; Elite/Business/Sovereign get auto sync.'
            );
            return;
          }
          const token = await createLinkToken();
          if (!cancelled) {
            setLinkToken(token);
            try {
              window.localStorage.setItem('plaid_link_token', token);
              window.localStorage.setItem('plaid_link_return', window.location.pathname || '/accounts');
            } catch {
              // Private browsing can block localStorage; OAuth resume then cannot recover the token.
            }
          }
        } catch (err) {
          console.error('Failed to start Plaid Link:', err);
          const msg = axiosMessage(err);
          if (!cancelled) {
            if (/elite|tier/i.test(msg)) setTierBlocked(true);
            setError(msg || 'Could not start Plaid Link.');
          }
        }
      }
      void boot();
      return () => {
        cancelled = true;
      };
    }, []);

    const onSuccess = useCallback(
      async (publicToken: string, metadata: PlaidLinkOnSuccessMetadata) => {
        setBusy(true);
        setError(null);
        try {
          await exchangePublicToken(publicToken, metadata);
          onAccountLinked?.();
          onLinked?.();
        } catch (err) {
          console.error('Error exchanging public token:', err);
          setError(axiosMessage(err) || 'Could not connect the bank account.');
        } finally {
          setBusy(false);
          try {
            const token = await createLinkToken();
            setLinkToken(token);
          } catch {
            setLinkToken(null);
          }
        }
      },
      [onAccountLinked, onLinked]
    );

    const { open, ready } = usePlaidLink({
      token: linkToken,
      onSuccess
    });

    useImperativeHandle(
      ref,
      () => ({
        open: () => {
          if (ready && linkToken && !busy && !tierBlocked) open();
        },
        ready: Boolean(ready && linkToken && !busy && !tierBlocked)
      }),
      [ready, linkToken, busy, open, tierBlocked]
    );

    if (hidden) {
      return error ? <p className="mt-2 text-sm text-amber-300">{error}</p> : null;
    }

    if (tierBlocked) {
      return (
        <div className="space-y-2">
          <p className="text-sm text-amber-200">
            Free has no Plaid. <strong>Individual / Family</strong> = manual Sync Now.{' '}
            <strong>Elite / Business / Sovereign</strong> = auto dump included.
          </p>
          <Link
            href="/upgrade"
            className="inline-flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm font-semibold text-amber-100 hover:bg-amber-500/20"
          >
            View upgrade options
          </Link>
        </div>
      );
    }

    return (
      <div>
        <button
          type="button"
          onClick={() => open()}
          disabled={!ready || !linkToken || busy}
          className={
            className ||
            'inline-flex items-center gap-2 rounded-lg bg-facts-action px-4 py-2.5 text-sm font-semibold text-white hover:bg-sky-800 disabled:cursor-not-allowed disabled:opacity-50'
          }
        >
          {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Landmark className="h-4 w-4" />}
          Connect Bank via Plaid
        </button>
        {error ? <p className="mt-2 text-sm text-amber-300">{error}</p> : null}
      </div>
    );
  }
);

export default PlaidLinkButton;
