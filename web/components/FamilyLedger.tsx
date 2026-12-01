'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';

type SectionId = 'roster' | 'ledger' | 'incubator' | 'invites' | 'fi' | 'affiliate';

type Household = {
  id: number;
  name: string;
  role?: string;
  owner_id?: number;
  is_incubator?: boolean;
};

type Member = {
  id?: number;
  user_id: number;
  role: string;
  email?: string;
  name?: string | null;
  is_you?: boolean;
  joined_at?: string;
};

type Invite = {
  id: number;
  email: string;
  role: string;
  status: string;
  expires_at?: string;
};

type Section = {
  id: SectionId;
  label: string;
  hint: string;
};

const SECTIONS: Section[] = [
  {
    id: 'roster',
    label: '👥 Household member roster',
    hint: 'See who is in this household and create a household if you do not have one yet.'
  },
  {
    id: 'ledger',
    label: '🧾 Shared / tagged ledger visibility',
    hint: 'Family income, spending, and bucket usage across active members.'
  },
  {
    id: 'incubator',
    label: '🎓 Incubator educational sub-accounts',
    hint: '1+5 educational sub-accounts under the household owner.'
  },
  {
    id: 'invites',
    label: '🔗 Invite & relationship tags',
    hint: 'Send household invites and track pending relationship roles.'
  },
  {
    id: 'fi',
    label: '📊 Family FI and progress snapshots',
    hint: 'Household financial-independence inputs and progress snapshot.'
  },
  {
    id: 'affiliate',
    label: '🤝 Affiliate household coordination',
    hint: 'Linked households and family commission coordination for owners.'
  }
];

function money(value: unknown) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '$0.00';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

function errorText(err: unknown, fallback: string) {
  const data = (err as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
  return data?.error || data?.message || fallback;
}

function fieldClass() {
  return 'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500';
}

function dangerBtnClass() {
  return 'rounded-lg border border-rose-500/40 px-3 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/10 disabled:opacity-50';
}

function when(iso?: string | null) {
  if (!iso) return '—';
  // Neon sometimes returns "+00Z" which Date rejects; normalize to Zulu.
  const normalized = String(iso).replace(/\+00Z$/i, 'Z');
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString();
}

export default function FamilyLedger() {
  const [section, setSection] = useState<SectionId>('roster');
  const [households, setHouseholds] = useState<Household[]>([]);
  const [householdId, setHouseholdId] = useState<number | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [dashboard, setDashboard] = useState<{
    household_name?: string;
    total_income?: string;
    total_expenses?: string;
    net_balance?: string;
    member_count?: number;
    categories?: Array<Record<string, unknown>>;
  } | null>(null);
  const [sharing, setSharing] = useState<Array<Record<string, unknown>>>([]);
  const [incubator, setIncubator] = useState<Record<string, unknown> | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [fiData, setFiData] = useState<Record<string, unknown> | null>(null);
  const [links, setLinks] = useState<Array<Record<string, unknown>>>([]);
  const [commissions, setCommissions] = useState<Array<Record<string, unknown>> | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const loadTokenRef = useRef(0);

  const activeHousehold = useMemo(
    () => households.find((h) => h.id === householdId) || null,
    [households, householdId]
  );

  const canManageMembers = useMemo(() => {
    const role = (activeHousehold?.role || '').toLowerCase();
    return role === 'owner' || role === 'co_admin';
  }, [activeHousehold]);

  const loadHouseholds = useCallback(async () => {
    const { data } = await api.get<{ households?: Household[] }>('/api/households');
    const list = data.households || [];
    setHouseholds(list);
    setHouseholdId((prev) => {
      if (prev && list.some((h) => h.id === prev)) return prev;
      return list[0]?.id ?? null;
    });
    return list;
  }, []);

  const loadSection = useCallback(
    async (id: SectionId, hhId: number | null) => {
      const token = ++loadTokenRef.current;
      setLoading(true);
      setError(null);
      try {
        if (!hhId) {
          if (token !== loadTokenRef.current) return;
          setMembers([]);
          setDashboard(null);
          setSharing([]);
          setIncubator(null);
          setInvites([]);
          setFiData(null);
          setLinks([]);
          setCommissions([]);
          return;
        }

        if (id === 'roster') {
          const { data } = await api.get<{ members?: Member[] }>(`/api/households/${hhId}/members`);
          if (token !== loadTokenRef.current) return;
          setMembers(data.members || []);
        } else if (id === 'ledger') {
          const [dashRes, shareRes] = await Promise.all([
            api.get(`/api/households/${hhId}/dashboard`),
            api.get<{ settings?: Array<Record<string, unknown>> }>(`/api/households/${hhId}/members-sharing`).catch(() => ({ data: { settings: [] } }))
          ]);
          if (token !== loadTokenRef.current) return;
          setDashboard(dashRes.data);
          setSharing(shareRes.data.settings || []);
        } else if (id === 'incubator') {
          const { data } = await api.get(`/api/households/${hhId}/incubator-status`);
          if (token !== loadTokenRef.current) return;
          setIncubator(data);
        } else if (id === 'invites') {
          try {
            const { data } = await api.get<{ invites?: Invite[] }>(`/api/households/${hhId}/invites`);
            if (token !== loadTokenRef.current) return;
            setInvites(data.invites || []);
          } catch (err) {
            if (token !== loadTokenRef.current) return;
            const status = (err as { response?: { status?: number } })?.response?.status;
            if (status === 403) {
              setInvites([]);
              setError('Only the owner or co-admin can view invites.');
            } else {
              throw err;
            }
          }
        } else if (id === 'fi') {
          const { data } = await api.get<{ data?: Record<string, unknown> | null }>(
            `/api/households/${hhId}/fi-calculator`
          );
          if (token !== loadTokenRef.current) return;
          setFiData(data.data || null);
        } else {
          const [linksOutcome, commissionsOutcome] = await Promise.allSettled([
            api.get<{ links?: Array<Record<string, unknown>> }>(`/api/households/${hhId}/links`),
            api.get<{ members?: Array<Record<string, unknown>> }>(
              `/api/households/${hhId}/family-commissions`
            )
          ]);
          if (token !== loadTokenRef.current) return;

          if (linksOutcome.status === 'fulfilled') {
            setLinks(linksOutcome.value.data.links || []);
          } else {
            setLinks([]);
            setError(errorText(linksOutcome.reason, 'Could not load linked households.'));
          }

          if (commissionsOutcome.status === 'fulfilled') {
            setCommissions(commissionsOutcome.value.data.members || []);
          } else {
            const status = (commissionsOutcome.reason as { response?: { status?: number } })?.response
              ?.status;
            if (status === 403) setCommissions(null);
            else {
              setCommissions([]);
              if (linksOutcome.status === 'fulfilled') {
                setError(errorText(commissionsOutcome.reason, 'Could not load family commissions.'));
              }
            }
          }
        }
      } catch (err) {
        if (token !== loadTokenRef.current) return;
        setError(errorText(err, 'Could not load this family card.'));
      } finally {
        if (token === loadTokenRef.current) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadHouseholds();
      } catch (err) {
        if (!cancelled) setError(errorText(err, 'Could not load households.'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadHouseholds]);

  useEffect(() => {
    void loadSection(section, householdId);
  }, [loadSection, section, householdId]);

  async function createHousehold(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { data } = await api.post<{ household?: Household; family?: Household }>(
        '/api/households/create',
        { name: body.name }
      );
      const created = data.household || data.family;
      form.reset();
      setNotice('Household created.');
      const list = await loadHouseholds();
      if (created?.id) setHouseholdId(created.id);
      else if (list[0]) setHouseholdId(list[0].id);
    } catch (err) {
      setError(errorText(err, 'Could not create household.'));
    } finally {
      setBusy(false);
    }
  }

  async function sendInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!householdId) return;
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { data } = await api.post<{ invite_url?: string }>(`/api/households/${householdId}/invite`, {
        email: body.email,
        role: body.role || 'adult'
      });
      form.reset();
      setNotice(data.invite_url ? `Invite sent. Link: ${data.invite_url}` : 'Invite sent.');
      await loadSection('invites', householdId);
    } catch (err) {
      setError(errorText(err, 'Could not send invite.'));
    } finally {
      setBusy(false);
    }
  }

  async function enableIncubator() {
    if (!householdId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { data } = await api.post<{ message?: string }>(`/api/households/${householdId}/enable-incubator`);
      setNotice(data.message || 'Incubator enabled.');
      await Promise.all([loadHouseholds(), loadSection('incubator', householdId)]);
    } catch (err) {
      setError(errorText(err, 'Could not enable incubator.'));
    } finally {
      setBusy(false);
    }
  }

  async function saveFi(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!householdId) return;
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post(`/api/households/${householdId}/fi-calculator`, {
        total_monthly_expenses: Number(body.expenses || 0),
        total_current_savings: Number(body.savings || 0),
        total_monthly_savings: Number(body.monthly_savings || 0),
        safe_withdrawal_rate: Number(body.swr || 4),
        expected_return_rate: Number(body.returns || 7),
        member_count: Number(body.member_count || members.length || 1)
      });
      setNotice('Family FI snapshot saved.');
      await loadSection('fi', householdId);
    } catch (err) {
      setError(errorText(err, 'Could not save Family FI snapshot.'));
    } finally {
      setBusy(false);
    }
  }

  async function linkHousehold(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!householdId) return;
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.post(`/api/households/${householdId}/link`, {
        target_household_id: Number(body.target_household_id)
      });
      form.reset();
      setNotice('Household linked.');
      await loadSection('affiliate', householdId);
    } catch (err) {
      setError(errorText(err, 'Could not link household.'));
    } finally {
      setBusy(false);
    }
  }

  async function removeMember(member: Member) {
    if (!householdId || member.is_you) return;
    const label = member.name || member.email || `User ${member.user_id}`;
    if (!window.confirm(`Remove ${label} from this household?`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.delete(`/api/households/${householdId}/members/${member.user_id}`);
      setNotice(`${label} removed.`);
      await loadSection('roster', householdId);
    } catch (err) {
      setError(errorText(err, 'Could not remove member.'));
    } finally {
      setBusy(false);
    }
  }

  async function deleteOrLeaveHousehold(targetId?: number) {
    const id = targetId ?? householdId;
    const target = households.find((h) => h.id === id) || (id === householdId ? activeHousehold : null);
    if (!id || !target) return;
    if (
      !window.confirm(
        `Delete “${target.name}”? If you are the only member it will be removed permanently. If other members remain and you are the owner, transfer ownership first.`
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { data } = await api.delete<{ action?: string; household_name?: string }>(
        `/api/households/${id}/leave`
      );
      if (data.action === 'dissolved') {
        setNotice(`Deleted household “${data.household_name || target.name}”.`);
      } else {
        setNotice(`Left “${data.household_name || target.name}”.`);
      }
      const list = await loadHouseholds();
      const nextId = list.find((h) => h.id !== id)?.id ?? list[0]?.id ?? null;
      setHouseholdId(nextId);
      if (!nextId) {
        setMembers([]);
        setDashboard(null);
        setSharing([]);
        setIncubator(null);
        setInvites([]);
        setFiData(null);
        setLinks([]);
        setCommissions([]);
        setSection('roster');
      }
    } catch (err) {
      setError(errorText(err, 'Could not delete or leave household.'));
    } finally {
      setBusy(false);
    }
  }

  async function cancelInvite(invite: Invite) {
    if (!householdId || invite.status !== 'pending') return;
    if (!window.confirm(`Cancel invite to ${invite.email}?`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.delete(`/api/households/${householdId}/invites/${invite.id}`);
      setNotice(`Invite to ${invite.email} cancelled.`);
      await loadSection('invites', householdId);
    } catch (err) {
      setError(errorText(err, 'Could not cancel invite.'));
    } finally {
      setBusy(false);
    }
  }

  async function clearFiSnapshot() {
    if (!householdId || !fiData) return;
    if (!window.confirm('Clear the Family FI snapshot for this household?')) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.delete(`/api/households/${householdId}/fi-calculator`);
      setNotice('Family FI snapshot cleared.');
      await loadSection('fi', householdId);
    } catch (err) {
      setError(errorText(err, 'Could not clear Family FI snapshot.'));
    } finally {
      setBusy(false);
    }
  }

  async function unlinkHousehold(targetId: number, name: string) {
    if (!householdId) return;
    if (!window.confirm(`Unlink “${name}” from this household?`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.delete(`/api/households/${householdId}/link/${targetId}`);
      setNotice(`Unlinked “${name}”.`);
      await loadSection('affiliate', householdId);
    } catch (err) {
      setError(errorText(err, 'Could not unlink household.'));
    } finally {
      setBusy(false);
    }
  }

  const active = SECTIONS.find((item) => item.id === section)!;

  return (
    <div className="mt-6 space-y-4">
      <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald-400">Household hub</p>
            <p className="mt-2 text-sm text-slate-300">
              {households.length > 0
                ? `${households.length} household${households.length === 1 ? '' : 's'} available — select one to manage or delete`
                : 'No household yet — create one to unlock the cards below'}
            </p>
          </div>
          {households.length > 0 ? (
            <div className="flex flex-wrap items-end gap-2">
              <label className="text-xs text-slate-400">
                Active household
                <select
                  value={householdId ?? ''}
                  onChange={(e) => {
                    setError(null);
                    setNotice(null);
                    setHouseholdId(Number(e.target.value));
                  }}
                  className={fieldClass()}
                >
                  {households.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name} {h.role ? `(${h.role})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={busy || !householdId}
                onClick={() => void deleteOrLeaveHousehold(householdId ?? undefined)}
                className={dangerBtnClass()}
              >
                Delete selected
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="tablist" aria-label="Family Ledger cards">
        {SECTIONS.map((item) => {
          const selected = item.id === section;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => {
                setNotice(null);
                setSection(item.id);
              }}
              className={
                selected
                  ? 'rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-left text-sm font-medium text-white'
                  : 'rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3 text-left text-sm text-slate-300 hover:border-slate-700 hover:text-white'
              }
            >
              {item.label}
            </button>
          );
        })}
      </div>

      <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5" aria-label={active.label}>
        <h2 className="text-lg font-semibold text-white">{active.label}</h2>
        <p className="mt-1 text-sm text-slate-400">{active.hint}</p>
        {activeHousehold ? (
          <p className="mt-1 text-xs text-slate-500">
            Viewing {activeHousehold.name}
            {activeHousehold.is_incubator ? ' · Incubator' : ''}
          </p>
        ) : null}

        {error ? (
          <p className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
            {notice}
          </p>
        ) : null}

        {!householdId ? (
          <div className="mt-4 space-y-4">
            <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
              Create a household to populate these cards.
            </p>
            <form onSubmit={createHousehold} className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs text-slate-400 sm:col-span-2">
                Household name
                <input name="name" required placeholder="Parks Household" className={fieldClass()} />
              </label>
              <div>
                <button
                  type="submit"
                  disabled={busy}
                  className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  Create household
                </button>
              </div>
            </form>
          </div>
        ) : loading ? (
          <p className="mt-4 rounded-xl border border-slate-800 px-4 py-6 text-sm text-slate-400">Loading…</p>
        ) : (
          <div className="mt-4 space-y-4">
            {section === 'roster' ? (
              <>
                {members.length === 0 ? (
                  <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
                    No active members found.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {members.map((m) => (
                      <li key={m.user_id} className="rounded-xl border border-slate-800 px-4 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <p className="text-sm font-medium text-white">
                              {m.name || m.email || `User ${m.user_id}`}
                              {m.is_you ? ' (you)' : ''}
                            </p>
                            <p className="text-xs text-slate-400">
                              {m.role} · joined {when(m.joined_at)}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="rounded-full border border-slate-700 px-2 py-0.5 text-[10px] uppercase tracking-wide text-slate-400">
                              {m.role}
                            </span>
                            {!m.is_you && canManageMembers ? (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void removeMember(m)}
                                className={dangerBtnClass()}
                              >
                                Remove
                              </button>
                            ) : null}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="rounded-xl border border-rose-500/20 bg-rose-500/5 px-4 py-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-rose-300">
                    {members.length <= 1 ? 'Delete household' : 'Leave household'}
                  </p>
                  <p className="mt-1 text-sm text-slate-400">
                    {members.length <= 1
                      ? 'Permanently delete this household. You can create another anytime.'
                      : 'Leave this household. Owners with other members must transfer ownership first.'}
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void deleteOrLeaveHousehold()}
                    className={`mt-3 ${dangerBtnClass()}`}
                  >
                    {members.length <= 1 ? 'Delete household' : 'Leave household'}
                  </button>
                </div>

                <form onSubmit={createHousehold} className="grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-2">
                  <p className="sm:col-span-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Create another household
                  </p>
                  <label className="text-xs text-slate-400 sm:col-span-2">
                    Household name
                    <input name="name" required className={fieldClass()} />
                  </label>
                  <div>
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Create household
                    </button>
                  </div>
                </form>
              </>
            ) : null}

            {section === 'ledger' ? (
              <>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3">
                    <p className="text-xs text-slate-400">Family income</p>
                    <p className="mt-1 text-xl font-bold text-emerald-300">{money(dashboard?.total_income)}</p>
                  </div>
                  <div className="rounded-xl border border-rose-500/20 bg-rose-500/5 px-4 py-3">
                    <p className="text-xs text-slate-400">Family expenses</p>
                    <p className="mt-1 text-xl font-bold text-rose-300">{money(dashboard?.total_expenses)}</p>
                  </div>
                  <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-4 py-3">
                    <p className="text-xs text-slate-400">Net</p>
                    <p className="mt-1 text-xl font-bold text-amber-200">{money(dashboard?.net_balance)}</p>
                  </div>
                </div>
                <p className="text-xs text-slate-500">
                  {dashboard?.member_count ?? 0} active member
                  {(dashboard?.member_count ?? 0) === 1 ? '' : 's'} feeding this shared ledger view
                </p>
                {(dashboard?.categories || []).length > 0 ? (
                  <ul className="space-y-2">
                    {(dashboard?.categories || []).map((cat) => (
                      <li
                        key={String(cat.id || cat.slug)}
                        className="flex items-center justify-between rounded-xl border border-slate-800 px-4 py-3 text-sm"
                      >
                        <span className="text-slate-200">
                          {String(cat.icon || '')} {String(cat.name || cat.slug)}
                        </span>
                        <span className="text-slate-400">
                          Spent {money(cat.spent)} · Set aside {money(cat.actual_set_aside)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className="rounded-xl border border-slate-800 px-4 py-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Tagged sharing visibility
                  </p>
                  {sharing.length === 0 ? (
                    <p className="mt-2 text-sm text-slate-400">No member sharing tags yet.</p>
                  ) : (
                    <ul className="mt-2 space-y-2">
                      {sharing.slice(0, 12).map((row, idx) => (
                        <li key={`${row.user_id}-${row.category_id}-${idx}`} className="text-sm text-slate-300">
                          {String(row.user_name || row.user_email || 'Member')}
                          {row.category_name ? ` · ${String(row.category_name)}` : ' · all buckets'}
                          {row.share_allocations ? ' · allocations' : ''}
                          {row.share_transactions ? ' · transactions' : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </>
            ) : null}

            {section === 'incubator' ? (
              <>
                {incubator?.is_incubator ? (
                  <div className="space-y-3">
                    <p className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
                      Incubator active · {String(incubator.active_sub_accounts || 0)} of{' '}
                      {String(incubator.max_sub_accounts || 5)} educational sub-accounts in use
                    </p>
                    <ul className="space-y-2">
                      {((incubator.sub_accounts as Array<Record<string, unknown>>) || []).map((s) => (
                        <li key={String(s.user_id)} className="rounded-xl border border-slate-800 px-4 py-3 text-sm">
                          <p className="font-medium text-white">{String(s.name || s.email)}</p>
                          <p className="text-xs text-slate-400">
                            Joined {when(String(s.joined_at || ''))}
                            {s.commission_eligible ? ' · commission eligible' : ''}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
                      This household is not in incubator mode yet. Enabling it turns non-owner members into
                      educational sub-accounts under the owner.
                    </p>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void enableIncubator()}
                      className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Enable incubator
                    </button>
                  </div>
                )}
              </>
            ) : null}

            {section === 'invites' ? (
              <>
                {invites.length === 0 ? (
                  <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
                    No pending invites.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {invites.map((invite) => (
                      <li
                        key={invite.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 px-4 py-3 text-sm"
                      >
                        <div>
                          <p className="font-medium text-white">{invite.email}</p>
                          <p className="text-xs text-slate-400">
                            Role {invite.role} · {invite.status} · expires {when(invite.expires_at)}
                          </p>
                        </div>
                        {invite.status === 'pending' ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void cancelInvite(invite)}
                            className={dangerBtnClass()}
                          >
                            Cancel invite
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
                <form onSubmit={sendInvite} className="grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-2">
                  <label className="text-xs text-slate-400">
                    Email
                    <input name="email" type="email" required className={fieldClass()} />
                  </label>
                  <label className="text-xs text-slate-400">
                    Relationship role
                    <select name="role" defaultValue="adult" className={fieldClass()}>
                      <option value="adult">Adult</option>
                      <option value="co_admin">Co-admin</option>
                      <option value="minor">Junior / minor</option>
                    </select>
                  </label>
                  <div className="sm:col-span-2">
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Send invite
                    </button>
                  </div>
                </form>
              </>
            ) : null}

            {section === 'fi' ? (
              <>
                {fiData ? (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="rounded-xl border border-slate-800 px-4 py-3">
                      <p className="text-xs text-slate-400">Monthly expenses</p>
                      <p className="mt-1 text-lg font-semibold text-white">{money(fiData.total_monthly_expenses)}</p>
                    </div>
                    <div className="rounded-xl border border-slate-800 px-4 py-3">
                      <p className="text-xs text-slate-400">Current savings</p>
                      <p className="mt-1 text-lg font-semibold text-emerald-300">{money(fiData.total_current_savings)}</p>
                    </div>
                    <div className="rounded-xl border border-slate-800 px-4 py-3">
                      <p className="text-xs text-slate-400">Monthly savings</p>
                      <p className="mt-1 text-lg font-semibold text-amber-200">{money(fiData.total_monthly_savings)}</p>
                    </div>
                  </div>
                ) : (
                  <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
                    No Family FI snapshot saved yet.
                  </p>
                )}
                <form onSubmit={saveFi} className="grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-2">
                  <label className="text-xs text-slate-400">
                    Total monthly expenses
                    <input
                      name="expenses"
                      type="number"
                      min="0"
                      step="0.01"
                      required
                      defaultValue={String(fiData?.total_monthly_expenses ?? '0')}
                      className={fieldClass()}
                    />
                  </label>
                  <label className="text-xs text-slate-400">
                    Current savings
                    <input
                      name="savings"
                      type="number"
                      min="0"
                      step="0.01"
                      required
                      defaultValue={String(fiData?.total_current_savings ?? '0')}
                      className={fieldClass()}
                    />
                  </label>
                  <label className="text-xs text-slate-400">
                    Monthly savings
                    <input
                      name="monthly_savings"
                      type="number"
                      min="0"
                      step="0.01"
                      required
                      defaultValue={String(fiData?.total_monthly_savings ?? '0')}
                      className={fieldClass()}
                    />
                  </label>
                  <label className="text-xs text-slate-400">
                    Member count
                    <input
                      name="member_count"
                      type="number"
                      min="1"
                      defaultValue={String(fiData?.member_count ?? (members.length || 1))}
                      className={fieldClass()}
                    />
                  </label>
                  <div className="sm:col-span-2 flex flex-wrap gap-2">
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Save FI snapshot
                    </button>
                    {fiData ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void clearFiSnapshot()}
                        className={dangerBtnClass()}
                      >
                        Clear snapshot
                      </button>
                    ) : null}
                  </div>
                </form>
              </>
            ) : null}

            {section === 'affiliate' ? (
              <>
                <div className="rounded-xl border border-slate-800 px-4 py-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Linked households
                  </p>
                  {links.length === 0 ? (
                    <p className="mt-2 text-sm text-slate-400">No linked households yet.</p>
                  ) : (
                    <ul className="mt-2 space-y-2">
                      {links.map((link) => (
                        <li
                          key={String(link.id)}
                          className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-300"
                        >
                          <span>
                            {String(link.name)} · {String(link.member_count || 0)} members
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void unlinkHousehold(Number(link.id), String(link.name))}
                            className={dangerBtnClass()}
                          >
                            Unlink
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                {commissions ? (
                  <div className="rounded-xl border border-slate-800 px-4 py-3">
                    <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                      Family commission coordination
                    </p>
                    {commissions.length === 0 ? (
                      <p className="mt-2 text-sm text-slate-400">
                        No other members with commission activity yet.
                      </p>
                    ) : (
                      <ul className="mt-2 space-y-2">
                        {commissions.map((row) => (
                          <li key={String(row.user_id)} className="text-sm text-slate-300">
                            {String(row.name || row.email)} · frozen{' '}
                            {money(Number(row.member_frozen_cents || 0) / 100)} · owner share{' '}
                            {money(Number(row.owner_earned_cents || 0) / 100)}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : (
                  <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
                    Commission details are visible to the household owner. Linked-household coordination still
                    shows above for all members.
                  </p>
                )}

                <form onSubmit={linkHousehold} className="grid gap-3 border-t border-slate-800 pt-4 sm:grid-cols-2">
                  <label className="text-xs text-slate-400 sm:col-span-2">
                    Link another household by ID
                    <input name="target_household_id" type="number" min="1" required className={fieldClass()} />
                  </label>
                  <div>
                    <button
                      type="submit"
                      disabled={busy}
                      className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      Link household
                    </button>
                  </div>
                  <p className="text-xs text-slate-500 self-center">
                    Or continue affiliate tools in{' '}
                    <Link href="/freedom-engine" className="text-emerald-400 hover:text-emerald-300">
                      Freedom Engine
                    </Link>
                    .
                  </p>
                </form>
              </>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}
