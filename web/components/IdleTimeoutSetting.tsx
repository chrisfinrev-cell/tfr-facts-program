'use client';

import { useEffect, useState } from 'react';

const CHOICES = [5, 10, 15, 30, 60];
const NEVER = 0;
const CUSTOM = 'custom';

type IdleApi = {
  setTimeoutMinutes?: (minutes: number) => void;
};

function parseCustomMinutes(value: string): { ok: true; minutes: number } | { ok: false; error: string } {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: false, error: 'Enter a custom time in minutes.' };
  if (!/^-?\d+$/.test(raw)) return { ok: false, error: 'Enter a whole number of minutes.' };
  const minutes = Number(raw);
  if (minutes === 0) return { ok: false, error: 'Custom time cannot be zero.' };
  if (minutes < 0) return { ok: false, error: 'Custom time cannot be negative.' };
  if (minutes < 1 || minutes > 1440) {
    return { ok: false, error: 'Custom time must be between 1 and 1440 minutes.' };
  }
  return { ok: true, minutes };
}

function choiceFromMinutes(minutes: number): string {
  if (minutes === NEVER) return String(NEVER);
  if (CHOICES.includes(minutes)) return String(minutes);
  return CUSTOM;
}

export function IdleTimeoutSetting() {
  const [minutes, setMinutes] = useState(15);
  const [choice, setChoice] = useState('15');
  const [customMinutes, setCustomMinutes] = useState('');
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/user/timeout-preference', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { timeout_minutes?: number } | null) => {
        if (cancelled || data?.timeout_minutes == null) return;
        const next = Number(data.timeout_minutes);
        setMinutes(next);
        setChoice(choiceFromMinutes(next));
        if (!CHOICES.includes(next) && next !== NEVER) {
          setCustomMinutes(String(next));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function persist(next: number) {
    setMinutes(next);
    setChoice(choiceFromMinutes(next));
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
    if (!CHOICES.includes(next) && next !== NEVER) {
      setCustomMinutes(String(next));
    }
    setSaved(true);
  }

  async function onChoiceChange(next: string) {
    setChoice(next);
    setSaved(false);
    setError(null);
    if (next === CUSTOM) {
      return;
    }
    await persist(Number(next));
  }

  async function onSaveCustom() {
    const parsed = parseCustomMinutes(customMinutes);
    if (!parsed.ok) {
      setSaved(false);
      setError(parsed.error);
      return;
    }
    await persist(parsed.minutes);
  }

  return (
    <section
      id="facts-idle-settings"
      className="rounded-xl border border-facts-line bg-facts-card p-6"
    >
      <h2 className="text-lg font-semibold text-white">Auto sign-out</h2>
      <p className="mt-1 text-sm text-slate-400">
        Choose how long FACTS can sit idle before it signs you out. A 60-second warning appears first.
        Never log off keeps the session open.
      </p>
      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
        <div className="min-w-0 flex-1">
          <label htmlFor="settings-timeout-select" className="block text-sm text-slate-400">
            Inactivity time
          </label>
          <select
            id="settings-timeout-select"
            value={choice}
            onChange={(event) => void onChoiceChange(event.target.value)}
            className="mt-2 min-h-11 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-base text-white sm:text-sm"
          >
            {CHOICES.map((option) => (
              <option key={option} value={option}>
                {option} minutes
              </option>
            ))}
            <option value={String(NEVER)}>Never log off</option>
            <option value={CUSTOM}>Custom</option>
          </select>
        </div>
        <div className="min-w-0 flex-1">
          <label htmlFor="settings-timeout-custom" className="block text-sm text-slate-400">
            Custom minutes
          </label>
          <input
            id="settings-timeout-custom"
            type="number"
            inputMode="numeric"
            min={1}
            max={1440}
            step={1}
            value={customMinutes}
            onChange={(event) => {
              setCustomMinutes(event.target.value);
              setChoice(CUSTOM);
              setSaved(false);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void onSaveCustom();
              }
            }}
            className="mt-2 min-h-11 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-base text-white sm:text-sm"
            placeholder="Minutes"
          />
        </div>
        <button
          type="button"
          onClick={() => void onSaveCustom()}
          className="min-h-11 w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white sm:w-auto"
        >
          Save custom
        </button>
      </div>
      {saved ? <p className="mt-3 text-sm text-emerald-300">Sign-out time saved.</p> : null}
      {error ? <p className="mt-3 text-sm text-red-300">{error}</p> : null}
    </section>
  );
}
