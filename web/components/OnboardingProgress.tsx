'use client';

type Step = 'nda' | 'welcome' | 'allocations';

const STEPS: { id: Step; label: string }[] = [
  { id: 'nda', label: 'NDA' },
  { id: 'welcome', label: 'Welcome' },
  { id: 'allocations', label: 'Allocations' }
];

const ORDER: Record<Step, number> = {
  nda: 0,
  welcome: 1,
  allocations: 2
};

/**
 * Post-NDA only. Never mount on /nda — hard gate shows zero product chrome.
 */
export function OnboardingProgress({ current }: { current: 'welcome' | 'allocations' }) {
  const currentIdx = ORDER[current];

  return (
    <div className="border-b border-slate-800 bg-slate-950/95 px-4 py-3">
      <div className="mx-auto flex max-w-2xl items-center justify-between gap-2">
        {STEPS.map((step, idx) => {
          const done = idx < currentIdx;
          const active = idx === currentIdx;
          // NDA is always complete once this component is shown
          const ndaDone = step.id === 'nda';
          const complete = ndaDone || done;
          return (
            <div key={step.id} className="flex flex-1 items-center gap-2">
              <div
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                  complete
                    ? 'bg-emerald-500 text-white'
                    : active
                      ? 'bg-amber-500 text-slate-950'
                      : 'bg-slate-800 text-slate-500'
                }`}
              >
                {complete ? '✓' : idx + 1}
              </div>
              <span
                className={`hidden text-xs font-semibold sm:inline ${
                  active ? 'text-white' : complete ? 'text-emerald-400' : 'text-slate-500'
                }`}
              >
                {step.label}
              </span>
              {idx < STEPS.length - 1 ? (
                <div
                  className={`ml-auto hidden h-px flex-1 sm:block ${
                    complete ? 'bg-emerald-500/50' : 'bg-slate-800'
                  }`}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      <p className="mx-auto mt-2 max-w-2xl text-center text-[11px] text-slate-500">
        Step {currentIdx + 1} of 3 — finish setup to unlock your dashboard
      </p>
    </div>
  );
}
