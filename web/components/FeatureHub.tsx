'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import Navbar from '@/components/Navbar';

type FeatureHubProps = {
  eyebrow?: string;
  title: string;
  description: string;
  capabilities?: string[];
  /** Pass null/undefined to hide the legacy workspace CTA. */
  legacyHref?: string | null;
  legacyLabel?: string;
  legacyNote?: string;
  children?: ReactNode;
};

export default function FeatureHub({
  eyebrow = 'Module hub',
  title,
  description,
  capabilities = [],
  legacyHref = '/dashboard',
  legacyLabel = 'Open in FACTS workspace',
  legacyNote = 'Full operational controls for this module remain available in the legacy FACTS workspace while the Next.js surface stays the clean command center.',
  children
}: FeatureHubProps) {
  return (
    <div className="flex min-h-screen flex-col bg-slate-950 font-sans text-slate-100">
      <Navbar />
      <main className="mx-auto w-full max-w-4xl flex-1 px-6 py-10">
        <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
          {eyebrow}
        </p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-white">{title}</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-400">{description}</p>

        {capabilities.length > 0 ? (
          <ul className="mt-6 grid gap-3 sm:grid-cols-2">
            {capabilities.map((item) => (
              <li
                key={item}
                className="rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3 text-sm text-slate-300"
              >
                {item}
              </li>
            ))}
          </ul>
        ) : null}

        {children}

        {legacyHref ? (
          <div className="mt-8 rounded-2xl border border-slate-800 bg-slate-900 p-6">
            <p className="text-sm text-slate-300">{legacyNote}</p>
            <a
              href={legacyHref}
              className="mt-4 inline-flex rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-500"
            >
              {legacyLabel}
            </a>
          </div>
        ) : null}

        <Link href="/dashboard" className="mt-6 inline-block text-sm text-slate-400 hover:text-white">
          ← Back to Dashboard
        </Link>
      </main>
    </div>
  );
}
