'use client';

import { FormEvent, useEffect, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/hooks/useAuth';

const OS_OPTIONS = ['Windows', 'macOS', 'iOS', 'Android', 'Linux', 'ChromeOS', 'Other'] as const;
const STATUSES = ['open', 'investigating', 'fixed', 'wont_fix'] as const;

type Os = (typeof OS_OPTIONS)[number];
type BugStatus = (typeof STATUSES)[number];

type Bug = {
  id: number;
  title: string;
  description: string;
  operating_system: Os;
  os_version: string | null;
  browser_or_device: string | null;
  status: BugStatus;
  reporter_name: string;
};

type Comment = {
  id: number;
  author_name: string;
  author_os: string | null;
  body: string;
};

function guessOs(ua: string): Os {
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/CrOS/i.test(ua)) return 'ChromeOS';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Other';
}

function guessBrowser(ua: string): string {
  if (/Edg\//.test(ua)) return 'Edge';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  if (/Firefox\//.test(ua)) return 'Firefox';
  return '';
}

async function readJson(res: Response): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, data };
}

export default function BetaPage() {
  const { user } = useAuth();
  const [operatingSystem, setOperatingSystem] = useState<Os>('Windows');
  const [osVersion, setOsVersion] = useState('');
  const [browser, setBrowser] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [formMessage, setFormMessage] = useState('');
  const [formError, setFormError] = useState(false);
  const [bugs, setBugs] = useState<Bug[]>([]);
  const [listError, setListError] = useState('');
  const [activeBug, setActiveBug] = useState<number | null>(null);
  const [comments, setComments] = useState<Comment[]>([]);
  const [chatter, setChatter] = useState('');
  const [chatterMessage, setChatterMessage] = useState('');

  useEffect(() => {
    const ua = navigator.userAgent || '';
    setOperatingSystem(guessOs(ua));
    setBrowser(guessBrowser(ua));
  }, []);

  async function loadBugs() {
    const res = await fetch('/api/beta/bugs', { credentials: 'same-origin' });
    const result = await readJson(res);
    if (!result.ok) {
      setListError(String(
        result.data.error
        || (res.status === 401 ? 'Sign in to see the board.' : 'Could not load bug reports.')
      ));
      setBugs([]);
      return;
    }
    setListError('');
    setBugs((result.data.bugs as Bug[]) || []);
  }

  async function loadChatter(bugId: number | null) {
    const url = bugId ? `/api/beta/chatter?bugId=${bugId}` : '/api/beta/chatter';
    const result = await readJson(await fetch(url, { credentials: 'same-origin' }));
    setComments(result.ok ? ((result.data.comments as Comment[]) || []) : []);
  }

  useEffect(() => {
    loadBugs().catch(() => setListError('Could not load bug reports.'));
  }, []);

  useEffect(() => {
    loadChatter(activeBug).catch(() => setComments([]));
  }, [activeBug]);

  async function submitBug(event: FormEvent) {
    event.preventDefault();
    setFormMessage('');
    const result = await readJson(
      await fetch('/api/beta/bugs', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          description,
          operating_system: operatingSystem,
          os_version: osVersion,
          browser_or_device: browser,
          page_url: window.location.href
        })
      })
    );
    setFormError(!result.ok);
    setFormMessage(result.ok ? 'Bug filed.' : String(result.data.error || 'Could not save the bug.'));
    if (result.ok) {
      setTitle('');
      setDescription('');
      setOsVersion('');
      loadBugs().catch(() => setListError('Could not load bug reports.'));
    }
  }

  async function postChatter() {
    const text = chatter.trim();
    if (!text) return;
    const result = await readJson(
      await fetch('/api/beta/chatter', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: text,
          author_os: operatingSystem,
          bug_id: activeBug
        })
      })
    );
    setChatterMessage(result.ok ? 'Posted.' : String(result.data.error || 'Could not post.'));
    if (result.ok) {
      setChatter('');
      loadChatter(activeBug).catch(() => setComments([]));
    }
  }

  async function updateStatus(id: number, status: string) {
    const result = await readJson(
      await fetch(`/api/beta/bugs/${id}/status`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      })
    );
    if (!result.ok) {
      setListError(String(result.data.error || 'Failed to update status.'));
      return;
    }
    loadBugs().catch(() => setListError('Could not load bug reports.'));
  }

  return (
    <AppShell>
      <main className="mx-auto grid w-full max-w-6xl gap-4 px-4 py-8 lg:grid-cols-[1.4fr_0.8fr]">
        <section className="space-y-4">
          <div>
            <h1 className="text-2xl font-bold text-white">Beta bugs</h1>
            <p className="mt-1 text-sm text-slate-400">
              Confirm the operating system, then file what you hit. Other testers can see the platform and talk it through.
            </p>
          </div>

          <form onSubmit={submitBug} className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900 p-4">
            <label className="block text-sm text-slate-300">
              What broke
              <input
                value={title}
                maxLength={160}
                required
                onChange={(event) => setTitle(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              />
            </label>
            <label className="block text-sm text-slate-300">
              Operating system
              <select
                value={operatingSystem}
                required
                onChange={(event) => setOperatingSystem(event.target.value as Os)}
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              >
                {OS_OPTIONS.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-sm text-slate-300">
                OS version
                <input
                  value={osVersion}
                  maxLength={60}
                  placeholder="11, Sonoma 14.5, Android 15"
                  onChange={(event) => setOsVersion(event.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </label>
              <label className="block text-sm text-slate-300">
                Browser or device
                <input
                  value={browser}
                  maxLength={100}
                  onChange={(event) => setBrowser(event.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
                />
              </label>
            </div>
            <label className="block text-sm text-slate-300">
              What happened
              <textarea
                value={description}
                required
                onChange={(event) => setDescription(event.target.value)}
                className="mt-1 min-h-24 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100"
              />
            </label>
            {formMessage ? (
              <p className={formError ? 'text-sm text-rose-400' : 'text-sm text-emerald-400'}>{formMessage}</p>
            ) : null}
            <button type="submit" className="rounded-full bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950">
              Submit bug
            </button>
          </form>

          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
            {listError ? <p className="text-sm text-rose-400">{listError}</p> : null}
            {!listError && bugs.length === 0 ? <p className="text-sm text-slate-400">No bug reports yet.</p> : null}
            <ul className="divide-y divide-slate-800">
              {bugs.map((bug) => (
                <li key={bug.id} className="py-3">
                  <div className="mb-1 flex flex-wrap gap-2">
                    <span className="rounded-full bg-slate-800 px-2 py-0.5 text-xs uppercase text-slate-200">{bug.status}</span>
                    <span className="rounded-full bg-blue-950 px-2 py-0.5 text-xs uppercase text-blue-100">{bug.operating_system}</span>
                  </div>
                  <p className="font-semibold text-white">{bug.title}</p>
                  <p className="mt-1 text-sm text-slate-300">{bug.description}</p>
                  <p className="mt-1 text-xs text-slate-500">
                    {[bug.os_version, bug.browser_or_device, bug.reporter_name].filter(Boolean).join(' · ')}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setActiveBug(bug.id)}
                      className="rounded-full border border-slate-700 px-3 py-1 text-xs text-slate-200"
                    >
                      Open thread
                    </button>
                    {user?.is_admin ? (
                      <select
                        value={bug.status}
                        onChange={(event) => updateStatus(bug.id, event.target.value)}
                        className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
                      >
                        {STATUSES.map((status) => (
                          <option key={status} value={status}>{status.replace('_', ' ')}</option>
                        ))}
                      </select>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        <aside className="rounded-2xl border border-slate-800 bg-slate-900 p-4">
          <h2 className="text-lg font-semibold text-white">Chatter</h2>
          <p className="mt-1 text-sm text-slate-400">
            {activeBug ? `Thread for bug #${activeBug}` : 'General thread. Select a bug to talk about that one.'}
          </p>
          {activeBug ? (
            <button type="button" onClick={() => setActiveBug(null)} className="mt-2 text-xs text-emerald-400">
              Back to general chatter
            </button>
          ) : null}
          <div className="mt-3 space-y-3">
            {comments.length === 0 ? <p className="text-sm text-slate-500">No messages yet.</p> : null}
            {comments.map((row) => (
              <div key={row.id} className="border-t border-slate-800 pt-2">
                <p className="text-sm font-semibold text-slate-100">
                  {row.author_name}
                  {row.author_os ? <span className="ml-2 text-xs uppercase text-blue-200">{row.author_os}</span> : null}
                </p>
                <p className="text-sm text-slate-300">{row.body}</p>
              </div>
            ))}
          </div>
          <textarea
            value={chatter}
            onChange={(event) => setChatter(event.target.value)}
            placeholder="Same issue on Android here"
            className="mt-4 min-h-24 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
          />
          {chatterMessage ? <p className="mt-2 text-sm text-slate-400">{chatterMessage}</p> : null}
          <button
            type="button"
            onClick={postChatter}
            className="mt-3 rounded-full bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950"
          >
            Post
          </button>
        </aside>
      </main>
    </AppShell>
  );
}
