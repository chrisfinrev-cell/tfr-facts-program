'use client';

import { FormEvent, useEffect, useState } from 'react';

export function AccountSecurity() {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordMsg, setPasswordMsg] = useState<string | null>(null);
  const [passwordOk, setPasswordOk] = useState(false);

  const [twoFaOn, setTwoFaOn] = useState(false);
  const [twoFaPassword, setTwoFaPassword] = useState('');
  const [twoFaMsg, setTwoFaMsg] = useState<string | null>(null);
  const [twoFaOk, setTwoFaOk] = useState(false);
  const [method, setMethod] = useState<'email' | 'sms'>('email');
  const [phone, setPhone] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/2fa/status', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then(async (data: { enabled?: boolean } | null) => {
        if (cancelled || !data) return;
        setTwoFaOn(!!data.enabled);
        if (!data.enabled) return;
        const methodRes = await fetch('/api/user/verification-method', { credentials: 'same-origin' });
        if (!methodRes.ok || cancelled) return;
        const saved = await methodRes.json();
        setMethod(saved.method === 'sms' ? 'sms' : 'email');
        setPhone(saved.phone || '');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function onPassword(event: FormEvent) {
    event.preventDefault();
    setPasswordMsg(null);
    const res = await fetch('/api/settings/change-password', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
        confirm_password: confirmPassword
      })
    });
    const data = await res.json().catch(() => ({}));
    setPasswordOk(res.ok);
    setPasswordMsg(res.ok ? 'Password updated.' : data.error || 'Could not update the password.');
    if (res.ok) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    }
  }

  async function toggleTwoFa() {
    setTwoFaMsg(null);
    if (!twoFaPassword) {
      setTwoFaOk(false);
      setTwoFaMsg('Enter your password to change two-factor authentication.');
      return;
    }
    const res = await fetch(twoFaOn ? '/api/auth/2fa/disable' : '/api/auth/2fa/enable', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: twoFaPassword })
    });
    const data = await res.json().catch(() => ({}));
    setTwoFaOk(res.ok);
    setTwoFaMsg(data.message || data.error || (res.ok ? 'Updated.' : 'Could not update two-factor authentication.'));
    if (res.ok) {
      setTwoFaOn(!twoFaOn);
      setTwoFaPassword('');
    }
  }

  async function saveMethod() {
    const res = await fetch('/api/user/verification-method', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, phone })
    });
    const data = await res.json().catch(() => ({}));
    setTwoFaOk(res.ok);
    setTwoFaMsg(res.ok ? 'Code delivery saved.' : data.error || 'Could not save code delivery.');
  }

  return (
    <div id="facts-account-security" className="space-y-6">
      <section className="rounded-xl border border-facts-line bg-facts-card p-6">
        <h2 className="text-lg font-semibold text-white">Password</h2>
        <p className="mt-1 text-sm text-slate-400">At least 10 characters, with one letter and one number.</p>
        <form id="facts-password-form" className="mt-4 space-y-3" onSubmit={(event) => void onPassword(event)}>
          <label className="block text-sm text-slate-400" htmlFor="facts-current-password">Current password</label>
          <input id="facts-current-password" type="password" autoComplete="current-password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
          <label className="block text-sm text-slate-400" htmlFor="facts-new-password">New password</label>
          <input id="facts-new-password" type="password" autoComplete="new-password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
          <label className="block text-sm text-slate-400" htmlFor="facts-confirm-password">Confirm new password</label>
          <input id="facts-confirm-password" type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
          {passwordMsg ? <p className={passwordOk ? 'text-sm text-emerald-300' : 'text-sm text-rose-300'}>{passwordMsg}</p> : null}
          <button type="submit" className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white">Update password</button>
        </form>
      </section>

      <section className="rounded-xl border border-facts-line bg-facts-card p-6">
        <h2 className="text-lg font-semibold text-white">Two-factor authentication</h2>
        <p className="mt-1 text-sm text-slate-400">When this is on, sign-in also requires a 6-digit code by email or SMS.</p>
        <p className="mt-3 text-sm text-slate-300">{twoFaOn ? 'Two-factor authentication is on.' : 'Two-factor authentication is off.'}</p>
        <label className="mt-4 block text-sm text-slate-400" htmlFor="facts-2fa-password">Password</label>
        <input id="facts-2fa-password" type="password" autoComplete="current-password" value={twoFaPassword} onChange={(event) => setTwoFaPassword(event.target.value)} className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
        {twoFaMsg ? <p className={twoFaOk ? 'mt-3 text-sm text-emerald-300' : 'mt-3 text-sm text-rose-300'}>{twoFaMsg}</p> : null}
        <button type="button" onClick={() => void toggleTwoFa()} className="mt-4 rounded-lg border border-emerald-500 px-4 py-2 text-sm font-semibold text-emerald-300">
          {twoFaOn ? 'Turn off two-factor authentication' : 'Enable two-factor authentication'}
        </button>
        {twoFaOn ? (
          <div className="mt-4 space-y-2 border-t border-slate-800 pt-4">
            <p className="text-sm font-semibold text-white">Code delivery</p>
            <label className="block text-sm text-slate-300"><input type="radio" name="facts-2fa-method" checked={method === 'email'} onChange={() => setMethod('email')} /> Email</label>
            <label className="block text-sm text-slate-300"><input type="radio" name="facts-2fa-method" checked={method === 'sms'} onChange={() => setMethod('sms')} /> SMS</label>
            {method === 'sms' ? (
              <input id="facts-2fa-phone" type="tel" value={phone} placeholder="+12025551234" onChange={(event) => setPhone(event.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white" />
            ) : null}
            <button type="button" onClick={() => void saveMethod()} className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white">Save code delivery</button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
