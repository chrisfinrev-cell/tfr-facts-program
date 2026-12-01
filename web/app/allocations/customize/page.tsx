'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Navbar from '@/components/Navbar';
import { OnboardingProgress } from '@/components/OnboardingProgress';
import { useAuth } from '@/hooks/useAuth';
import { completeOnboarding as completeOnboardingRequest } from '@/lib/auth';
import { api, apiRoutes } from '@/lib/api';

const DEFAULT_BUCKETS = [
  { slug: 'necessities', name: 'Necessities', icon: '🏠', percentage: 50 },
  { slug: 'velocity', name: 'Velocity', icon: '⚡', percentage: 10 },
  { slug: 'reserve', name: 'Reserve', icon: '🛡️', percentage: 10 },
  { slug: 'growth', name: 'Growth', icon: '📈', percentage: 10 },
  { slug: 'lifestyle', name: 'Lifestyle', icon: '🌿', percentage: 10 },
  { slug: 'legacy', name: 'Legacy', icon: '👑', percentage: 10 }
];

type AllocRow = {
  slug: string;
  name: string;
  icon: string;
  percentage: number;
};

export default function CustomizeAllocationsPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { onboardingCompleted, completeOnboarding } = useAuth();
  const [rows, setRows] = useState<AllocRow[]>(DEFAULT_BUCKETS);
  const [busy, setBusy] = useState<'permanent' | 'temporary' | 'finish' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const firstLogin = !onboardingCompleted;

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const { data } = await api.get<{
          categories?: Array<{
            slug?: string;
            name?: string;
            percentage?: number;
            icon?: string;
          }>;
        }>(apiRoutes.categories);
        if (cancelled || !Array.isArray(data?.categories)) return;
        setRows((prev) =>
          prev.map((row) => {
            const match = data.categories!.find(
              (c) =>
                String(c.slug || '').toLowerCase() === row.slug ||
                String(c.name || '').toLowerCase() === row.name.toLowerCase()
            );
            if (!match) return row;
            return {
              ...row,
              percentage: Number(match.percentage ?? row.percentage)
            };
          })
        );
      } catch {
        // Keep defaults if categories API is unavailable.
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const total = useMemo(
    () => rows.reduce((sum, row) => sum + (Number(row.percentage) || 0), 0),
    [rows]
  );
  const totalValid = Math.abs(total - 100) < 0.05;

  function setPercentage(slug: string, value: number) {
    const next = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
    setRows((prev) =>
      prev.map((row) => (row.slug === slug ? { ...row, percentage: next } : row))
    );
    setMessage(null);
    setError(null);
  }

  async function save(mode: 'permanent' | 'temporary') {
    if (!totalValid) {
      setError(`Percentages must total 100% (currently ${total.toFixed(1)}%).`);
      return;
    }
    setBusy(mode);
    setError(null);
    setMessage(null);
    const allocations = rows.map((row) => ({
      slug: row.slug,
      name: row.name,
      percentage: row.percentage
    }));
    try {
      const route =
        mode === 'permanent'
          ? apiRoutes.allocationsPermanent
          : apiRoutes.allocationsTemporary;
      await api.put(route, { allocations });

      if (mode === 'permanent' && !onboardingCompleted) {
        // Finish setup without the mutation's default /dashboard redirect.
        await completeOnboardingRequest();
        await queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      }

      router.replace('/transactions');
    } catch (err) {
      const msg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ||
        'Could not save allocations.';
      setError(msg);
    } finally {
      setBusy(null);
    }
  }

  async function finishOnboarding() {
    if (!totalValid) {
      setError(`Percentages must total 100% (currently ${total.toFixed(1)}%).`);
      return;
    }
    setBusy('finish');
    setError(null);
    try {
      const allocations = rows.map((row) => ({
        slug: row.slug,
        name: row.name,
        percentage: row.percentage
      }));
      await api.put(apiRoutes.allocationsPermanent, { allocations });
      await completeOnboardingRequest();
      await queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      router.replace('/transactions');
    } catch (err) {
      const msg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ||
        'Could not finish setup.';
      setError(msg);
      setBusy(null);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 font-sans text-slate-100">
      {firstLogin ? <OnboardingProgress current="allocations" /> : <Navbar />}

      <main className="mx-auto w-full max-w-2xl flex-1 px-6 py-8">
        {firstLogin ? (
          <Link
            href="/welcome"
            className="text-sm text-slate-400 transition hover:text-white"
          >
            ← Back to Welcome
          </Link>
        ) : (
          <Link
            href="/transactions"
            className="text-sm text-slate-400 transition hover:text-white"
          >
            ← Back to Transactions
          </Link>
        )}

        <h1 className="mt-4 text-3xl font-bold tracking-tight text-white">
          {firstLogin ? 'Set Your Allocations' : 'Customize Allocations'}
        </h1>
        <p className="mt-2 text-sm text-slate-400">
          {firstLogin
            ? 'Choose how income is divided across FACTS buckets to finish setup. Total must equal 100%.'
            : 'Adjust how income is divided across FACTS buckets. Total must equal 100%.'}
        </p>

        <div className="mt-6 space-y-5 rounded-2xl border border-slate-800 bg-slate-900/80 p-6 shadow-xl">
          {rows.map((row) => (
            <div key={row.slug} className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-sm font-semibold text-white">
                  <span>{row.icon}</span> {row.name}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    value={row.percentage}
                    onChange={(e) => setPercentage(row.slug, Number(e.target.value))}
                    className="w-16 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-center text-sm text-white"
                  />
                  <span className="text-xs text-slate-400">%</span>
                </div>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                value={row.percentage}
                onChange={(e) => setPercentage(row.slug, Number(e.target.value))}
                className="w-full accent-emerald-500"
              />
            </div>
          ))}

          <div
            className={`pt-2 text-sm font-semibold ${
              totalValid ? 'text-emerald-400' : 'text-amber-300'
            }`}
          >
            Total: {total.toFixed(0)}%
          </div>

          {error ? (
            <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
              {error}
            </p>
          ) : null}
          {message ? (
            <p className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
              {message}
            </p>
          ) : null}

          <div className="flex flex-wrap gap-3 border-t border-slate-800 pt-4">
            {firstLogin ? (
              <button
                type="button"
                disabled={busy !== null || !totalValid || completeOnboarding.isPending}
                onClick={() => void finishOnboarding()}
                className="rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy === 'finish' || completeOnboarding.isPending
                  ? 'Finishing…'
                  : 'Save & Continue to Dashboard'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy !== null || !totalValid}
                  onClick={() => void save('temporary')}
                  className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy === 'temporary' ? 'Saving…' : 'Save as One-Time'}
                </button>
                <button
                  type="button"
                  disabled={busy !== null || !totalValid}
                  onClick={() => void save('permanent')}
                  className="rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy === 'permanent' ? 'Saving…' : 'Save as Permanent'}
                </button>
              </>
            )}
          </div>

          <p className="text-xs text-slate-500">
            {firstLogin ? (
              <>These become your permanent defaults. You can fine-tune them anytime from Transactions.</>
            ) : (
              <>
                <strong>One-Time:</strong> applies to the next income only, then reverts.
                <br />
                <strong>Permanent:</strong> becomes the default for future income.
              </>
            )}
          </p>
        </div>
      </main>
    </div>
  );
}
