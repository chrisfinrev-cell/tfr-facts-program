'use client';

type Section = {
  id: string;
  label: string;
  hint: string;
  href: string;
};

const SECTIONS: Section[] = [
  {
    id: 'monthly-audit',
    label: 'Monthly Audit',
    hint: 'Confirm income, bucket every expense, and review 90-day target vs actual before the 7th UTC.',
    href: '/freedom-engine/monthly-audit'
  },
  {
    id: 'affiliate',
    label: 'Affiliate marketing dashboard',
    hint: 'Referral link, commissions, FTC disclosure, and monthly audit status.',
    href: '/affiliate-dashboard.html'
  },
  {
    id: 'consistency',
    label: 'Orphan holding tank & Master Valve',
    hint: 'Waiting-tank feed and company-gift placement queue for downline slots — not the Sovereign Command Center.',
    href: '/affiliate-dashboard.html?focus=holding-tank'
  },
  {
    id: 'aura',
    label: 'Aura Restored',
    hint: 'Loyalty points, streaks, and redemptions at Aura Restored — separate from affiliate commissions.',
    href: '/rewards.html'
  },
  {
    id: 'tree',
    label: 'Downline / tree visualization',
    hint: 'Dedicated 5-level tier tree, downline counts, and organization depth.',
    href: '/affiliate-tree.html'
  },
  {
    id: 'future',
    label: 'Future Generations estate planning',
    hint: 'Estate planning inside FACTS and beyond — entities, equity structure, trusts, and next-gen planning. Not a rewards system.',
    href: '/legacy-lens.html'
  },
  {
    id: 'sovereign',
    label: 'Sovereign Command Center',
    hint: '4×5 progression map, wallets, compliance shields, and oath status.',
    href: '/sovereign-dashboard.html'
  }
];

export default function FreedomEngineHub() {
  return (
    <div className="mt-8 grid gap-2 sm:grid-cols-2">
      {SECTIONS.map((item) => (
        <button
          key={item.id}
          type="button"
          onClick={() => window.location.assign(item.href)}
          className="rounded-xl border border-slate-800 bg-slate-900/40 px-4 py-3 text-left transition hover:border-emerald-500/40 hover:bg-emerald-500/5"
        >
          <p className="text-sm font-semibold text-white">{item.label}</p>
          <p className="mt-1 text-xs text-slate-400">{item.hint}</p>
        </button>
      ))}
    </div>
  );
}
