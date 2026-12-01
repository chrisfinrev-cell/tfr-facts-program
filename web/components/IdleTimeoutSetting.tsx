'use client';

import { useEffect, useState } from 'react';

const CHOICES = [5, 10, 15, 30, 60];

type IdleApi = {
  setTimeoutMinutes?: (minutes: number) => void;
};

export function IdleTimeoutSetting() {
  const [minutes, setMinutes] = useState(15);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/user/timeout-preference', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { timeout_minutes?: number } | null) => {
        if (cancelled || !data?.timeout_minutes) return;
        setMinutes(data.timeout_minutes);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function onChange(next: number) {
    setMinutes(next);
    setSaved(false);
    setError(null);
    const res = await fetch('/api/user/timeout-preference', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ timeout_minutes: next })
    });
    if (!res.ok) {
      setError('Could not save the sign-out time.');
      return;
    }
    const idle = (window as Window & { FactsInactivityLogout?: IdleApi }).FactsInactivityLogout;
    idle?.setTimeoutMinutes?.(next);
    setSaved(true);
  }

  return (
    <section
      id="facts-idle-settings"
      className="rounded-xl border border-facts-line bg-facts-card p-6"
    >
      <h2 className="text-lg font-semibold text-white">Auto sign-out</h2>
      <p className="mt-1 text-sm text-slate-400">
        Choose how long FACTS can sit idle before it signs you out. A 60-second warning appears first.
      </p>
      <label htmlFor="settings-timeout-select" className="mt-4 block text-sm text-slate-400">
        Inactivity time
      </label>
      <select
        id="settings-timeout-select"
        value={minutes}
        onChange={(event) => void onChange(Number(event.target.value))}
        className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
      >
        {CHOICES.map((choice) => (
          <option key={choice} value={choice}>
            {choice} minutes{choice === 15 ? ' (preset)' : ''}
          </option>
        ))}
      </select>
      {saved ? <p className="mt-3 text-sm text-emerald-300">Sign-out time saved.</p> : null}
      {error ? <p className="mt-3 text-sm text-red-300">{error}</p> : null}
    </section>
  );
}
