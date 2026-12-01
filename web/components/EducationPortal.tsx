'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';

type SectionId =
  | 'curriculum'
  | 'buckets'
  | 'phaseZero'
  | 'masterclass'
  | 'progress'
  | 'guides';

type Section = {
  id: SectionId;
  label: string;
  hint: string;
};

type VaultItem = {
  id: string;
  title: string;
  type?: string;
  icon?: string;
  desc?: string;
  tier?: string;
  read_time?: string;
  locked?: boolean;
  accessible?: boolean;
  tags?: string[];
};

type TrainingItem = {
  id: string;
  title: string;
  module_type?: string;
  icon?: string;
  desc?: string;
  tier?: string;
  duration?: string;
  locked?: boolean;
  accessible?: boolean;
};

type EducationItem = {
  id: number;
  category?: string;
  title: string;
  description?: string;
  content_type?: string;
  external_url?: string | null;
  embed_url?: string | null;
};

type PhaseZeroStatus = {
  declaration_accepted_at?: string | null;
  phase_zero_completed_at?: string | null;
  audit_status?: string | null;
  audit_day_count?: number | null;
  allocation_set_at?: string | boolean | null;
};

type CatalogItem = {
  id: string;
  title: string;
  summary: string;
  href: string;
};

const SECTIONS: Section[] = [
  {
    id: 'curriculum',
    label: '📚 Core FACTS curriculum',
    hint: 'FACTS Money track — ledger discipline, tiers, and monthly audits.'
  },
  {
    id: 'buckets',
    label: '🎯 Bucket methodology lessons',
    hint: 'Six-bucket architecture, allocation splits, and training modules.'
  },
  {
    id: 'phaseZero',
    label: '🧠 Phase Zero / audit training',
    hint: 'Day Zero baseline, declaration, allocation setup, and audit cadence.'
  },
  {
    id: 'masterclass',
    label: '🎬 Masterclass modules',
    hint: 'Benefits masterclass plus vault masterclasses unlocked for your tier.'
  },
  {
    id: 'progress',
    label: '✅ Progress checkpoints',
    hint: 'Phase Zero status plus curriculum and training checkpoints to work next.'
  },
  {
    id: 'guides',
    label: '📝 Reference guides & playbooks',
    hint: 'Knowledge Vault guides, playbooks, and published education articles.'
  }
];

const CURRICULUM_MODULES: CatalogItem[] = [
  {
    id: 'fm-m1',
    title: 'Module 1 — Cash-Flow Visibility & Ledger Discipline',
    summary: 'Single-column ledger, monthly close cadence, separate history from allocation.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m1#fm-m1'
  },
  {
    id: 'fm-m2',
    title: 'Module 2 — Six-Bucket Allocation Architecture',
    summary: 'Map the six buckets, calibrate percentages, and keep sweep boundaries clean.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m2#fm-m2'
  },
  {
    id: 'fm-m3',
    title: 'Module 3 — Tier Progression & Consistency',
    summary: 'Consistency over perfection, variable income rules, milestone readiness.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m3#fm-m3'
  },
  {
    id: 'fm-m4',
    title: 'Module 4 — Audits & Execution Reviews',
    summary: 'Receipt and subscription audits, rate comparisons, printable monthly audit.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m4#fm-m4'
  }
];

const BUCKET_LESSONS: CatalogItem[] = [
  {
    id: 'fm-2-1',
    title: 'Mapping the Six Buckets',
    summary: 'Necessities, Velocity, Reserve, Lifestyle, Growth, Legacy — one purpose each.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m2&lesson=fm-2-1#fm-2-1'
  },
  {
    id: 'fm-2-2',
    title: 'Calibrating Percentages to Real Cash Flow',
    summary: 'Build a 100% take-home baseline split you can actually run.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m2&lesson=fm-2-2#fm-2-2'
  },
  {
    id: 'fm-2-3',
    title: 'Account Sweeps & Boundary Discipline',
    summary: 'Keep bucket money from drifting back into everyday checking.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m2&lesson=fm-2-3#fm-2-3'
  }
];

const PROGRESS_CHECKPOINTS: CatalogItem[] = [
  {
    id: 'cp-curriculum-m1',
    title: 'Finish Curriculum Module 1 checklist',
    summary: '14-day ledger log and first monthly close dry run.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m1#fm-m1'
  },
  {
    id: 'cp-curriculum-m2',
    title: 'Finish Curriculum Module 2 knowledge check',
    summary: 'Prove you can name each bucket purpose and defend your split.',
    href: '/tfr/curriculum.html?track=facts-money&module=fm-m2#fm-m2'
  },
  {
    id: 'cp-training',
    title: 'Open TFR Training modules',
    summary: 'Manifesto, protocol overview, and allocation methodology for your tier.',
    href: '/training'
  }
];

function errorText(err: unknown, fallback: string) {
  const data = (err as { response?: { data?: { error?: string; message?: string } } })?.response?.data;
  return data?.error || data?.message || fallback;
}

function pillClass(locked?: boolean) {
  return locked
    ? 'rounded-full border border-amber-500/30 px-2 py-0.5 text-[10px] uppercase tracking-wide text-amber-200'
    : 'rounded-full border border-emerald-500/30 px-2 py-0.5 text-[10px] uppercase tracking-wide text-emerald-300';
}

/** Hard navigation so Express legacy pages are not trapped by SPA routing. */
function openLegacy(href: string) {
  window.location.assign(href);
}

export default function EducationPortal() {
  const [section, setSection] = useState<SectionId>('curriculum');
  const [vault, setVault] = useState<VaultItem[]>([]);
  const [training, setTraining] = useState<TrainingItem[]>([]);
  const [articles, setArticles] = useState<EducationItem[]>([]);
  const [phaseZero, setPhaseZero] = useState<PhaseZeroStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadTokenRef = useRef(0);

  const active = useMemo(() => SECTIONS.find((item) => item.id === section)!, [section]);

  const bucketTraining = useMemo(
    () =>
      training.filter((item) => {
        const hay = `${item.id} ${item.title} ${item.module_type || ''} ${item.desc || ''}`.toLowerCase();
        return /allocation|bucket|5bucket|methodology/.test(hay);
      }),
    [training]
  );

  const progressCheckpoints = useMemo(() => {
    const pzDone = Boolean(phaseZero?.phase_zero_completed_at);
    const phaseZeroItem: CatalogItem = pzDone
      ? {
          id: 'cp-phase-zero',
          title: 'Phase Zero complete',
          summary: 'Review your completion screen and audit status — no need to restart the flow.',
          href: '/phase-zero'
        }
      : {
          id: 'cp-phase-zero',
          title: 'Complete Phase Zero',
          summary:
            'Declaration, allocation setup, and audit start before deeper training unlocks feel real.',
          href: '/phase-zero'
        };
    return [phaseZeroItem, ...PROGRESS_CHECKPOINTS];
  }, [phaseZero?.phase_zero_completed_at]);

  const masterclassVault = useMemo(
    () => vault.filter((item) => (item.type || '').toLowerCase() === 'masterclass'),
    [vault]
  );

  const guideVault = useMemo(
    () =>
      vault.filter((item) => {
        const type = (item.type || '').toLowerCase();
        const tags = (item.tags || []).join(' ').toLowerCase();
        return type === 'guide' || type === 'strategy' || type === 'exclusive' || /playbook|guide/.test(tags);
      }),
    [vault]
  );

  const loadAll = useCallback(async () => {
    const token = ++loadTokenRef.current;
    setLoading(true);
    setError(null);
    try {
      const [vaultRes, trainingRes, educationRes, phaseRes] = await Promise.allSettled([
        api.get<{ content?: VaultItem[] }>('/api/knowledge-vault/content'),
        api.get<{ content?: TrainingItem[]; modules?: TrainingItem[] }>('/api/training/content'),
        api.get<{ items?: EducationItem[] }>('/api/education/content'),
        api.get<PhaseZeroStatus>('/api/phase-zero/status')
      ]);

      if (token !== loadTokenRef.current) return;

      if (vaultRes.status === 'fulfilled') setVault(vaultRes.value.data.content || []);
      else setVault([]);

      if (trainingRes.status === 'fulfilled') {
        const data = trainingRes.value.data;
        setTraining(data.content || data.modules || []);
      } else setTraining([]);

      if (educationRes.status === 'fulfilled') setArticles(educationRes.value.data.items || []);
      else setArticles([]);

      if (phaseRes.status === 'fulfilled') setPhaseZero(phaseRes.value.data);
      else setPhaseZero(null);

      const failures = [vaultRes, trainingRes, educationRes, phaseRes].filter((r) => r.status === 'rejected');
      if (failures.length === 4) {
        setError('Could not load education content. Refresh and try again.');
      }
    } catch (err) {
      if (token !== loadTokenRef.current) return;
      setError(errorText(err, 'Could not load education content.'));
    } finally {
      if (token === loadTokenRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  return (
    <div className="mt-6 space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="tablist" aria-label="Education Portal cards">
        {SECTIONS.map((item) => {
          const selected = item.id === section;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => {
                setError(null);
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

        {error ? (
          <p className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
            {error}
          </p>
        ) : null}

        {loading ? (
          <p className="mt-4 rounded-xl border border-slate-800 px-4 py-6 text-sm text-slate-400">Loading…</p>
        ) : (
          <div className="mt-4 space-y-4">
            {section === 'curriculum' ? (
              <>
                <button
                  type="button"
                  onClick={() => openLegacy('/tfr/curriculum.html?track=facts-money')}
                  className="inline-flex rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500"
                >
                  Open full FACTS Money curriculum
                </button>
                <ul className="space-y-2">
                  {CURRICULUM_MODULES.map((mod) => (
                    <li key={mod.id}>
                      <button
                        type="button"
                        onClick={() => openLegacy(mod.href)}
                        className="w-full rounded-xl border border-slate-800 px-4 py-3 text-left transition hover:border-emerald-500/40"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <p className="text-sm font-medium text-white">{mod.title}</p>
                            <p className="mt-1 text-xs text-slate-400">{mod.summary}</p>
                          </div>
                          <span className="text-xs font-semibold text-emerald-400">Open →</span>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  onClick={() => openLegacy('/tfr/curriculum.html?track=financial-revolution')}
                  className="text-sm text-slate-400 hover:text-white"
                >
                  Or open The Financial Revolution track →
                </button>
              </>
            ) : null}

            {section === 'buckets' ? (
              <>
                <ul className="space-y-2">
                  {BUCKET_LESSONS.map((lesson) => (
                    <li key={lesson.id}>
                      <button
                        type="button"
                        onClick={() => openLegacy(lesson.href)}
                        className="w-full rounded-xl border border-slate-800 px-4 py-3 text-left transition hover:border-emerald-500/40"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <p className="text-sm font-medium text-white">{lesson.title}</p>
                            <p className="mt-1 text-xs text-slate-400">{lesson.summary}</p>
                          </div>
                          <span className="text-xs font-semibold text-emerald-400">Lesson →</span>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="rounded-xl border border-slate-800 px-4 py-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Matching training modules
                  </p>
                  {bucketTraining.length === 0 ? (
                    <p className="mt-2 text-sm text-slate-400">No allocation training modules returned for your tier yet.</p>
                  ) : (
                    <ul className="mt-2 space-y-2">
                      {bucketTraining.map((item) => (
                        <li key={item.id} className="flex items-start justify-between gap-3 text-sm">
                          <div>
                            <p className="text-slate-200">
                              {item.icon || '📊'} {item.title}
                            </p>
                            <p className="text-xs text-slate-500">{item.desc}</p>
                          </div>
                          <span className={pillClass(item.locked)}>{item.locked ? 'Locked' : item.duration || 'Open'}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <button
                    type="button"
                    onClick={() => openLegacy('/training')}
                    className="mt-3 text-xs font-semibold text-emerald-400 hover:text-emerald-300"
                  >
                    Open Training →
                  </button>
                </div>
              </>
            ) : null}

            {section === 'phaseZero' ? (
              <>
                <p className="text-xs text-slate-500">
                  Incomplete steps are buttons — tap one to jump back into Phase Zero and finish it.
                </p>
                <div className="grid gap-3 sm:grid-cols-3">
                  {phaseZero?.declaration_accepted_at ? (
                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-4 py-3">
                      <p className="text-xs text-slate-400">Declaration</p>
                      <p className="mt-1 text-sm font-semibold text-emerald-300">Accepted</p>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openLegacy('/phase-zero')}
                      className="rounded-xl border border-rose-500/30 bg-rose-500/5 px-4 py-3 text-left transition hover:border-rose-400/50"
                    >
                      <p className="text-xs text-slate-400">Declaration</p>
                      <p className="mt-1 text-sm font-semibold text-white">Not accepted · Continue →</p>
                    </button>
                  )}
                  {phaseZero?.allocation_set_at ? (
                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-4 py-3">
                      <p className="text-xs text-slate-400">Allocation setup</p>
                      <p className="mt-1 text-sm font-semibold text-emerald-300">Set</p>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openLegacy('/phase-zero')}
                      className="rounded-xl border border-rose-500/30 bg-rose-500/5 px-4 py-3 text-left transition hover:border-rose-400/50"
                    >
                      <p className="text-xs text-slate-400">Allocation setup</p>
                      <p className="mt-1 text-sm font-semibold text-white">Pending · Continue →</p>
                    </button>
                  )}
                  {phaseZero?.phase_zero_completed_at ? (
                    <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 px-4 py-3">
                      <p className="text-xs text-slate-400">Phase Zero</p>
                      <p className="mt-1 text-sm font-semibold text-emerald-300">Completed</p>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openLegacy('/phase-zero')}
                      className="rounded-xl border border-rose-500/30 bg-rose-500/5 px-4 py-3 text-left transition hover:border-rose-400/50"
                    >
                      <p className="text-xs text-slate-400">Phase Zero</p>
                      <p className="mt-1 text-sm font-semibold text-white">
                        {phaseZero?.audit_status
                          ? `Audit: ${phaseZero.audit_status}${phaseZero.audit_day_count != null ? ` · day ${phaseZero.audit_day_count}` : ''} · Continue →`
                          : 'Not completed · Continue →'}
                      </p>
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => openLegacy('/phase-zero')}
                    className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500"
                  >
                    {phaseZero?.phase_zero_completed_at ? 'Review Phase Zero' : 'Continue Phase Zero'}
                  </button>
                  <button
                    type="button"
                    onClick={() => openLegacy('/tfr/article.html?id=day-zero')}
                    className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-200 hover:border-slate-500"
                  >
                    Day Zero guide
                  </button>
                  <button
                    type="button"
                    onClick={() => openLegacy('/tfr/article.html?id=four-phases')}
                    className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-200 hover:border-slate-500"
                  >
                    Four Phases guide
                  </button>
                </div>
              </>
            ) : null}

            {section === 'masterclass' ? (
              <>
                <button
                  type="button"
                  onClick={() => openLegacy('/benefits-masterclass.html')}
                  className="inline-flex rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500"
                >
                  Open Benefits Masterclass
                </button>
                {masterclassVault.length === 0 ? (
                  <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
                    No vault masterclasses available for your current tier yet.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {masterclassVault.map((item) => (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => openLegacy('/knowledge-vault')}
                          className="w-full rounded-xl border border-slate-800 px-4 py-3 text-left transition hover:border-emerald-500/40"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium text-white">
                                {item.icon || '🎬'} {item.title}
                              </p>
                              <p className="mt-1 text-xs text-slate-400">{item.desc}</p>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className={pillClass(item.locked)}>
                                {item.locked ? `Locked · ${item.tier}` : item.read_time || item.tier || 'Open'}
                              </span>
                              <span className="text-xs font-semibold text-emerald-400">Vault →</span>
                            </div>
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}

            {section === 'progress' ? (
              <>
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-4 py-3 text-sm text-emerald-100">
                  Phase Zero:{' '}
                  {phaseZero?.phase_zero_completed_at
                    ? 'complete'
                    : phaseZero?.declaration_accepted_at
                      ? 'in progress'
                      : 'not started'}
                  {phaseZero?.audit_day_count != null ? ` · audit day ${phaseZero.audit_day_count}` : ''}
                </div>
                <ul className="space-y-2">
                  {progressCheckpoints.map((item) => {
                    const pzDone =
                      item.id === 'cp-phase-zero' && Boolean(phaseZero?.phase_zero_completed_at);
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => openLegacy(item.href)}
                          className="w-full rounded-xl border border-slate-800 px-4 py-3 text-left transition hover:border-emerald-500/40"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium text-white">{item.title}</p>
                              <p className="mt-1 text-xs text-slate-400">{item.summary}</p>
                            </div>
                            <span className="text-xs font-semibold text-emerald-400">
                              {pzDone ? 'Review →' : 'Open →'}
                            </span>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : null}

            {section === 'guides' ? (
              <>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => openLegacy('/knowledge-vault')}
                    className="rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500"
                  >
                    Open Knowledge Vault
                  </button>
                  <button
                    type="button"
                    onClick={() => openLegacy('/tfr/library.html')}
                    className="rounded-xl border border-slate-700 px-4 py-2.5 text-sm font-semibold text-slate-200 hover:border-slate-500"
                  >
                    Public library
                  </button>
                </div>
                {guideVault.length === 0 && articles.length === 0 ? (
                  <p className="rounded-xl border border-slate-800 px-4 py-4 text-sm text-slate-400">
                    No guides loaded yet.
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {guideVault.slice(0, 10).map((item) => (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => openLegacy('/knowledge-vault')}
                          className="w-full rounded-xl border border-slate-800 px-4 py-3 text-left transition hover:border-emerald-500/40"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div>
                              <p className="text-sm font-medium text-white">
                                {item.icon || '📝'} {item.title}
                              </p>
                              <p className="mt-1 text-xs text-slate-400">{item.desc}</p>
                            </div>
                            <span className={pillClass(item.locked)}>
                              {item.locked ? `Locked · ${item.tier}` : item.read_time || item.type || 'Guide'}
                            </span>
                          </div>
                        </button>
                      </li>
                    ))}
                    {articles.slice(0, 8).map((item) => {
                      const dest = item.external_url || item.embed_url || '/knowledge-vault';
                      return (
                        <li key={`edu-${item.id}`}>
                          <button
                            type="button"
                            onClick={() => openLegacy(dest)}
                            className="w-full rounded-xl border border-slate-800 px-4 py-3 text-left transition hover:border-emerald-500/40"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div>
                                <p className="text-sm font-medium text-white">{item.title}</p>
                                <p className="mt-1 text-xs text-slate-400">
                                  {item.category ? `${item.category} · ` : ''}
                                  {item.description || item.content_type || 'Education article'}
                                </p>
                              </div>
                              <span className="text-xs font-semibold text-emerald-400">Open →</span>
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}
