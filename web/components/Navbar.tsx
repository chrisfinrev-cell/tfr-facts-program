'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Bell, ChevronDown, Menu, X } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';

type DropdownName = 'dashboard' | 'transactions' | 'tools' | 'tier' | 'account' | null;

const DASHBOARD_VIEWS = [
  { href: '/dashboard', label: 'Overview' },
  { href: '/accounts', label: 'Connected Accounts' }
];

const TRANSACTION_VIEWS = [
  { href: '/transactions', label: '+ Add Transaction (Entry Ledger)' },
  { href: '/history', label: 'History Log' },
  { href: '/import', label: '📁 Import Ledger' },
  { href: '/allocations/customize', label: '⚙️ Adjust Allocations' }
];

const TOOLS_VIEWS = [
  { href: '/accounts-manager', label: '💼 Accounts Manager' },
  { href: '/family', label: '👥 Family Ledger' },
  { href: '/education', label: '📚 Education Portal' },
  { href: '/archive', label: '🗄️ Archive' },
  { href: '/freedom-engine', label: '🌿 Freedom Engine' }
];

function levelBadgeFromUser(user: {
  is_admin?: boolean;
  pricing_tier?: string | null;
  subscription_tier?: string | null;
  plan?: string | null;
  gamification_level?: string | null;
  level_label?: string | null;
} | null) {
  if (user?.gamification_level || user?.level_label) {
    return String(user.gamification_level || user.level_label);
  }
  if (user?.is_admin) return 'Command Tier';
  const tier = String(
    user?.pricing_tier || user?.subscription_tier || user?.plan || ''
  ).toLowerCase();
  if (tier.includes('sovereign')) return 'Sovereign';
  if (tier.includes('elite')) return 'Elite Tier';
  if (tier.includes('business')) return 'Business Tier';
  if (tier.includes('fortress')) return 'Fortress Tier';
  return 'Fortress Tier';
}

function isSovereignUser(user: {
  pricing_tier?: string | null;
  subscription_tier?: string | null;
  plan?: string | null;
} | null) {
  const tier = String(
    user?.pricing_tier || user?.subscription_tier || user?.plan || ''
  ).toLowerCase();
  return tier.includes('sovereign');
}

function initialsFromUser(email?: string | null, name?: string | null) {
  const source = (name || email || 'PA').trim();
  if (!source) return 'PA';
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

function menuLinkClass(active: boolean) {
  return active
    ? 'block px-4 py-2 text-sm font-medium text-emerald-400 hover:bg-slate-800'
    : 'block px-4 py-2 text-sm text-slate-300 hover:bg-slate-800 hover:text-white';
}

export default function Navbar() {
  const pathname = usePathname();
  const { user, logout } = useAuth();
  const [activeDropdown, setActiveDropdown] = useState<DropdownName>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const navRef = useRef<HTMLElement | null>(null);

  const initials = useMemo(
    () => initialsFromUser(user?.email, user?.name),
    [user?.email, user?.name]
  );

  const userLevel = useMemo(() => levelBadgeFromUser(user), [user]);
  const sovereign = useMemo(() => isSovereignUser(user), [user]);
  const tierIcon = sovereign ? '⚔️' : '🛡️';
  const tierLabel = sovereign ? 'Sovereign Tier' : userLevel;

  const accountTierLabel = useMemo(() => {
    if (user?.is_admin) return 'Admin Active';
    const tier = String(
      user?.pricing_tier || user?.subscription_tier || user?.plan || ''
    ).toLowerCase();
    if (tier.includes('sovereign') || tier.includes('elite') || tier.includes('business')) {
      return 'Paid Active';
    }
    if (tier === 'paid' || user?.subscription_status === 'active') return 'Paid Active';
    return 'Free / Beta';
  }, [user]);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (!navRef.current?.contains(e.target as Node)) {
        setActiveDropdown(null);
      }
    }
    function onEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setActiveDropdown(null);
        setMobileOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onEsc);
    };
  }, []);

  function toggleDropdown(name: Exclude<DropdownName, null>) {
    setActiveDropdown((prev) => (prev === name ? null : name));
  }

  function closeMenus() {
    setActiveDropdown(null);
    setMobileOpen(false);
  }

  function handleInstallApp() {
    closeMenus();
    const pwa = (window as Window & { FACTS_PWA?: { triggerInstall?: () => void } }).FACTS_PWA;
    if (pwa?.triggerInstall) {
      pwa.triggerInstall();
      return;
    }
    window.location.assign('/freedom-engine');
  }

  const onDashboardHub = pathname === '/dashboard' || pathname === '/accounts';
  const onTransactionsHub =
    pathname === '/transactions' ||
    pathname === '/history' ||
    pathname === '/import' ||
    pathname === '/allocations' ||
    pathname.startsWith('/allocations/');
  const onToolsHub =
    pathname === '/accounts-manager' ||
    pathname === '/family' ||
    pathname === '/education' ||
    pathname === '/archive' ||
    pathname === '/freedom-engine' ||
    pathname.startsWith('/freedom-engine/');

  function hubButtonClass(active: boolean) {
    return active
      ? 'flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-emerald-500/20'
      : 'flex items-center gap-1.5 rounded-xl border border-transparent px-3 py-1.5 text-sm font-medium text-slate-300 transition hover:border-slate-800 hover:bg-slate-900 hover:text-white';
  }

  return (
    <header
      ref={navRef}
      className="sticky top-0 z-40 border-b border-slate-800 bg-slate-950 text-slate-200"
    >
      <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-2 gap-y-2 px-3 py-2 md:gap-x-6 md:px-6 md:py-3">
          <Link
            href="/dashboard"
            className="shrink-0 text-xl font-extrabold tracking-wider text-amber-400 transition hover:opacity-90"
          >
            FACTS
          </Link>

          <nav className="order-last flex w-full flex-wrap items-center gap-2 md:order-2 md:w-auto">
            {/* Dashboard */}
            <div className="relative">
              <button
                type="button"
                onClick={() => toggleDropdown('dashboard')}
                className={hubButtonClass(onDashboardHub)}
                aria-expanded={activeDropdown === 'dashboard'}
                aria-haspopup="menu"
              >
                <span>Dashboard</span>
                <ChevronDown className="h-3.5 w-3.5 text-emerald-400" />
              </button>
              {activeDropdown === 'dashboard' ? (
                <div
                  role="menu"
                  className="absolute left-0 z-50 mt-2 w-48 max-w-[calc(100vw-1.5rem)] rounded-xl border border-slate-800 bg-slate-900 py-2 shadow-2xl"
                >
                  {DASHBOARD_VIEWS.map((item) => (
                    <Link
                      key={item.href}
                      href={item.href}
                      role="menuitem"
                      className={menuLinkClass(pathname === item.href)}
                      onClick={closeMenus}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              ) : null}
            </div>

            {/* Transactions */}
            <div className="relative">
              <button
                type="button"
                onClick={() => toggleDropdown('transactions')}
                className={hubButtonClass(onTransactionsHub)}
                aria-expanded={activeDropdown === 'transactions'}
                aria-haspopup="menu"
              >
                <span>💳 Transactions</span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              </button>
              {activeDropdown === 'transactions' ? (
                <div
                  role="menu"
                  className="absolute left-0 z-50 mt-2 w-64 max-w-[calc(100vw-1.5rem)] rounded-xl border border-slate-800 bg-slate-900 py-2 shadow-2xl"
                >
                  {TRANSACTION_VIEWS.map((item) => (
                    <Link
                      key={item.href}
                      href={item.href}
                      role="menuitem"
                      className={menuLinkClass(pathname === item.href)}
                      onClick={closeMenus}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              ) : null}
            </div>

            {/* Tools */}
            <div className="relative">
              <button
                type="button"
                onClick={() => toggleDropdown('tools')}
                className={hubButtonClass(onToolsHub)}
                aria-expanded={activeDropdown === 'tools'}
                aria-haspopup="menu"
              >
                <span>🛠️ Tools</span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              </button>
              {activeDropdown === 'tools' ? (
                <div
                  role="menu"
                  className="absolute left-0 z-50 mt-2 w-56 max-w-[calc(100vw-1.5rem)] rounded-xl border border-slate-800 bg-slate-900 py-2 shadow-2xl"
                >
                  {TOOLS_VIEWS.map((item) => (
                    <Link
                      key={item.href}
                      href={item.href}
                      role="menuitem"
                      className={menuLinkClass(
                        pathname === item.href || pathname.startsWith(item.href + '/')
                      )}
                      onClick={closeMenus}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              ) : null}
            </div>
          </nav>

          <div className="ml-auto flex items-center gap-1.5 md:order-3 md:gap-3">
          <div className="relative">
            <button
              type="button"
              onClick={() => toggleDropdown('tier')}
              className="flex cursor-pointer items-center gap-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] font-bold text-amber-400 shadow-sm transition hover:bg-amber-500/20 sm:px-3 sm:text-xs"
              aria-expanded={activeDropdown === 'tier'}
              aria-haspopup="dialog"
            >
              <span aria-hidden>{tierIcon}</span>
              <span className="max-w-[4.5rem] truncate sm:max-w-none">{tierLabel}</span>
            </button>

            {activeDropdown === 'tier' ? (
              <div
                role="dialog"
                aria-label="Tier progress"
                className="absolute right-0 z-50 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-slate-800 bg-slate-900 p-4 text-slate-200 shadow-2xl"
              >
                <div className="mb-3 flex items-center justify-between border-b border-slate-800 pb-3">
                  <div className="flex items-center gap-2">
                    <span className="text-base" aria-hidden>
                      {tierIcon}
                    </span>
                    <h4 className="text-sm font-bold text-amber-400">{tierLabel}</h4>
                  </div>
                  <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                    {accountTierLabel === 'Free / Beta' ? 'Beta Status' : 'Active Status'}
                  </span>
                </div>

                <div className="space-y-2 text-xs">
                  <div className="flex justify-between text-slate-400">
                    <span>Ledger Completion:</span>
                    <span className="font-medium text-white">On Schedule (7th)</span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>System Consistency:</span>
                    <span className="font-bold text-amber-400">100%</span>
                  </div>
                </div>

                <div className="mt-4 border-t border-slate-800 pt-3 text-[11px] leading-relaxed text-slate-400">
                  Maintained by logging in active account status and finalizing bucket ledger
                  allocations monthly.
                </div>
              </div>
            ) : null}
          </div>

          <button
            id="facts-report-nav"
            type="button"
            onClick={() => {
              const open = (window as Window & { factsOpenReportIssue?: () => void }).factsOpenReportIssue;
              if (typeof open === 'function') {
                open();
                return;
              }
              const script = document.createElement('script');
              script.src = '/report-issue.js';
              script.onload = () => {
                const loaded = (window as Window & { factsOpenReportIssue?: () => void }).factsOpenReportIssue;
                if (typeof loaded === 'function') loaded();
              };
              document.body.appendChild(script);
            }}
            className="rounded-xl border border-amber-400/40 bg-stone-950 px-2 py-1.5 text-xs font-semibold text-amber-300 transition hover:bg-stone-900 sm:px-3 sm:text-sm"
          >
            <span className="sm:hidden">Report</span>
            <span className="hidden sm:inline">Report issue</span>
          </button>

          <button
            type="button"
            className="relative rounded-xl border border-transparent p-2 text-slate-400 transition hover:border-slate-800 hover:bg-slate-900 hover:text-white"
            aria-label="Notifications"
          >
            <Bell className="h-4 w-4" />
            <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-amber-400" />
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => toggleDropdown('account')}
              className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900 px-2 py-1.5 text-sm font-medium transition hover:bg-slate-800 sm:px-3"
              aria-expanded={activeDropdown === 'account'}
              aria-haspopup="menu"
            >
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-emerald-600 text-[10px] font-bold text-white">
                {initials}
              </span>
              <span className="hidden sm:inline">Personal Account</span>
              <ChevronDown className="hidden h-3.5 w-3.5 text-slate-400 sm:block" />
            </button>

            {activeDropdown === 'account' ? (
              <div
                role="menu"
                className="absolute right-0 z-50 mt-2 w-56 max-w-[calc(100vw-1.5rem)] rounded-xl border border-slate-800 bg-slate-900 py-2 shadow-2xl"
              >
                <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2 text-xs text-slate-400">
                  <span>Account Tier:</span>
                  <span className="font-bold text-emerald-400">{accountTierLabel}</span>
                </div>
                {user?.email ? (
                  <p className="truncate border-b border-slate-800 px-4 py-1.5 text-[11px] text-slate-500">
                    {user.email}
                  </p>
                ) : null}
                <Link
                  href="/settings"
                  role="menuitem"
                  className="block px-4 py-2 text-sm text-slate-300 hover:bg-slate-800 hover:text-white"
                  onClick={closeMenus}
                >
                  ⚙️ Profile & Settings
                </Link>
                <Link
                  href="/upgrade"
                  role="menuitem"
                  className="block px-4 py-2 text-sm font-semibold text-emerald-400 hover:bg-slate-800"
                  onClick={closeMenus}
                >
                  🚀 Upgrade Plan
                </Link>
                <a
                  href="/presentation-user-guide.html"
                  role="menuitem"
                  className="block px-4 py-2 text-sm text-slate-300 hover:bg-slate-800 hover:text-white"
                  onClick={closeMenus}
                >
                  👁️ Present Mode
                </a>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full px-4 py-2 text-left text-sm text-slate-300 hover:bg-slate-800 hover:text-white"
                  onClick={handleInstallApp}
                >
                  📱 Install App
                </button>
                <div className="mt-1 border-t border-slate-800 pt-1">
                  <button
                    type="button"
                    role="menuitem"
                    className="w-full px-4 py-2 text-left text-sm font-medium text-rose-400 hover:bg-slate-800"
                    onClick={() => {
                      closeMenus();
                      logout.mutate();
                    }}
                  >
                    Log Out
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <button
            type="button"
            className="rounded-lg p-2 text-slate-300 hover:bg-slate-800 md:hidden"
            aria-label={mobileOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((v) => !v)}
          >
            {mobileOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {mobileOpen ? (
        <div className="space-y-1 border-t border-slate-800 bg-slate-950 px-4 py-3 md:hidden">
          <button
            type="button"
            className="block w-full rounded-lg px-3 py-2 text-left text-sm font-semibold text-amber-300 hover:bg-slate-800"
            onClick={() => {
              closeMenus();
              const open = (window as Window & { factsOpenReportIssue?: () => void }).factsOpenReportIssue;
              if (typeof open === 'function') open();
            }}
          >
            Report issue
          </button>
          <p className="px-3 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            Dashboard
          </p>
          {DASHBOARD_VIEWS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="block rounded-lg px-3 py-2 text-sm text-slate-200 hover:bg-slate-800"
              onClick={closeMenus}
            >
              {item.label}
            </Link>
          ))}
          <p className="px-3 pt-2 text-[11px] font-semibold uppercase tracking-wider text-emerald-500/80">
            Transactions
          </p>
          {TRANSACTION_VIEWS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="block rounded-lg px-3 py-2 text-sm text-slate-300 hover:bg-slate-800"
              onClick={closeMenus}
            >
              {item.label}
            </Link>
          ))}
          <p className="px-3 pt-2 text-[11px] font-semibold uppercase tracking-wider text-amber-500/80">
            Tools
          </p>
          {TOOLS_VIEWS.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="block rounded-lg px-3 py-2 text-sm text-slate-300 hover:bg-slate-800"
              onClick={closeMenus}
            >
              {item.label}
            </Link>
          ))}
        </div>
      ) : null}
    </header>
  );
}
