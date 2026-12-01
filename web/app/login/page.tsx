'use client';

import Link from 'next/link';
import { FormEvent, useState } from 'react';
import { useAuth } from '@/hooks/useAuth';

export default function LoginPage() {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    login.mutate({ email, password });
  }

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-slate-950 p-6">
      <div className="z-10 w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-8 shadow-2xl">
        <div className="mb-8 text-center">
          <h1 className="text-3xl font-extrabold tracking-wider text-emerald-400">FACTS</h1>
          <p className="mt-1 text-sm text-slate-400">Sign in to your beta account</p>
        </div>

        <form onSubmit={onSubmit} className="space-y-4">
          <label className="block text-sm text-slate-300">
            Email
            <input
              type="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <label className="block text-sm text-slate-300">
            Password
            <input
              type="password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white focus:border-emerald-500 focus:outline-none"
            />
          </label>

          {login.isError ? (
            <p className="text-sm text-amber-300">Login failed. Check your credentials.</p>
          ) : null}

          <button
            type="submit"
            disabled={login.isPending}
            className="w-full rounded-lg bg-emerald-600 py-3 font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-slate-600"
          >
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>

        <p className="mt-4 text-center text-sm text-slate-400">
          Need an invite?{' '}
          <Link href="/register" className="text-emerald-400 underline hover:text-emerald-300">
            Register with a code
          </Link>
        </p>
      </div>

      <footer className="absolute bottom-0 w-full border-t border-slate-800 bg-slate-950/80 py-6 text-center">
        <p className="text-xs font-semibold text-slate-300">
          © {new Date().getFullYear()} T-Dagsis LLC. All Rights Reserved.
        </p>
        <p className="mx-auto mt-2 max-w-4xl px-4 text-[10px] leading-relaxed text-slate-500">
          CONFIDENTIAL &amp; PROPRIETARY. The FACTS Program and Sovereign application are protected
          by trademark, copyright, and trade secret laws. Unauthorized disclosure, reverse
          engineering, or distribution is prohibited.
        </p>
      </footer>
    </div>
  );
}
