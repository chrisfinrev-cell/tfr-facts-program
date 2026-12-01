'use client';

import Link from 'next/link';
import { OnboardingProgress } from '@/components/OnboardingProgress';

export default function WelcomePage() {
  return (
    <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
      <OnboardingProgress current="welcome" />

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center px-6 py-12">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-amber-400">
          Beta access unlocked
        </p>
        <h1 className="mt-3 text-4xl font-bold tracking-tight text-white sm:text-5xl">
          Welcome to FACTS
        </h1>
        <p className="mt-4 text-base leading-relaxed text-slate-300">
          You’re an early beta tester helping shape the Financial Allocation Control &amp; Tracking
          System. Before the full workspace opens, set your baseline so every dollar has a job.
        </p>

        <ul className="mt-8 space-y-4 text-sm text-slate-300">
          <li className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3">
            <strong className="text-white">Read-only Dashboard</strong>
            <span className="mt-1 block text-slate-400">
              A live snapshot of buckets and linked accounts — informational only.
            </span>
          </li>
          <li className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3">
            <strong className="text-white">Transactions Hub</strong>
            <span className="mt-1 block text-slate-400">
              Where income and spending are entered against your six purpose-driven buckets.
            </span>
          </li>
          <li className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3">
            <strong className="text-white">Custom Allocations</strong>
            <span className="mt-1 block text-slate-400">
              Next you’ll set permanent targets across Necessities, Velocity, Reserve, Lifestyle,
              Growth, and Legacy (must total 100%).
            </span>
          </li>
        </ul>

        <Link
          href="/allocations/customize"
          className="mt-10 inline-flex items-center justify-center rounded-xl bg-emerald-600 px-6 py-3.5 text-sm font-semibold text-white transition hover:bg-emerald-500"
        >
          Continue to Allocations →
        </Link>
      </main>
    </div>
  );
}
