'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  ShieldCheck,
  FileText,
  Lock,
  ArrowRight,
  Sparkles,
  User,
  AlertTriangle
} from 'lucide-react';
import { SovereignPassportCard } from './SovereignPassportCard';
import { registerBeta, retryAffiliatePlacement } from '@/lib/auth';
import { extractInviteCode, isInviteUrl, normalizeInviteCode, storeInviteCode } from '@/lib/inviteCode';

// SETTING THIS TO 'false' DISABLES THE NDA STEP FOR POST-BETA LAUNCH
const IS_BETA_MODE = true;

type Step = 'code' | 'nda' | 'profile' | 'passport';
type RelationshipTag = 'STANDARD' | 'FAMILY' | 'CLOSE_CONTACT';

const DISCLOSURE_FALLBACK =
  'You were invited by a personal contact / family member of the team. Standard FACTS™ Affiliate Program terms and standard payout schedules apply.';

export const BetaLaunchWizard: React.FC = () => {
  const searchParams = useSearchParams();
  const router = useRouter();
  const [currentStep, setCurrentStep] = useState<Step>('code');

  const [formData, setFormData] = useState({
    referralCode: '',
    fullName: '',
    email: '',
    password: '',
    relationshipTag: 'STANDARD' as RelationshipTag,
    ndaAccepted: false,
    ndaSignature: '',
    primaryPriority: 'Eliminate High-Interest Credit Card Debt'
  });

  const [disclosure, setDisclosure] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [issuedPassport, setIssuedPassport] = useState<{
    founderName: string;
    founderNumber: number;
    sovereignScore: number;
    targetMonthsToIndependence: number;
  } | null>(null);

  const codeInputRef = useRef<HTMLInputElement>(null);
  const [disclosureCode, setDisclosureCode] = useState('');
  const [separateRef, setSeparateRef] = useState('');
  const [placementFailed, setPlacementFailed] = useState(false);
  const [retryingPlacement, setRetryingPlacement] = useState(false);
  const [placementRecovered, setPlacementRecovered] = useState(false);

  const saveSeparateRef = (value: string) => {
    setSeparateRef(value);
    try {
      if (value) sessionStorage.setItem('facts_separate_ref_code', value);
      else sessionStorage.removeItem('facts_separate_ref_code');
    } catch {
      // Keep the referral in memory when browser storage is unavailable.
    }
  };

  const updateInviteCode = (value: string) => {
    setFormData((prev) => ({ ...prev, referralCode: value }));
    storeInviteCode(value);
  };

  useEffect(() => {
    const codeFromUrl = extractInviteCode(searchParams.get('code') || '')
      || extractInviteCode(searchParams.get('ref') || '');
    let storedCode = '';
    try {
      storedCode = sessionStorage.getItem('facts_ref_code') || '';
    } catch {
      // Continue with the URL value when browser storage is unavailable.
    }
    const finalCode = codeFromUrl || extractInviteCode(storedCode);

    storeInviteCode(finalCode);
    setFormData((prev) => ({ ...prev, referralCode: finalCode }));

    const urlRef = normalizeInviteCode(searchParams.get('ref') || '');
    if (searchParams.has('ref') || searchParams.has('code')) {
      saveSeparateRef(urlRef);
    } else {
      try {
        setSeparateRef(normalizeInviteCode(sessionStorage.getItem('facts_separate_ref_code') || ''));
      } catch {
        setSeparateRef('');
      }
    }
  }, [searchParams]);

  const normalizedInviteCode = extractInviteCode(formData.referralCode);

  useEffect(() => {
    const code = normalizedInviteCode;
    setDisclosure(null);
    setDisclosureCode('');
    if (!code || code.startsWith('FIN-REV-')) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/auth/invite-context?code=${encodeURIComponent(code)}`,
          { credentials: 'include' }
        );
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        let text: string | null = null;
        if (res.ok) {
          if (data.showPersonalContactDisclosure) {
            text = data.personalContactDisclosure || data.disclosure || DISCLOSURE_FALLBACK;
          } else if (data.letter === 'material') {
            text = data.disclosure || DISCLOSURE_FALLBACK;
          } else if ((data.cohort === 'FOUNDER' || data.cohort === 'PRIME100') && data.disclosure) {
            text = data.disclosure;
          }
        }
        setDisclosure(text);
        setDisclosureCode(code);
      } catch {
        if (!cancelled) {
          setDisclosure(null);
          setDisclosureCode('');
        }
      }
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [normalizedInviteCode]);

  const applyPastedCode = (input: HTMLInputElement, pasted: string) => {
    if (isInviteUrl(pasted)) {
      updateInviteCode(extractInviteCode(pasted));
      try {
        const text = pasted.trim();
        const url = new URL(/^www\./i.test(text) ? `https://${text}` : text, window.location.origin);
        const ref = normalizeInviteCode(url.searchParams.get('ref') || '');
        if (ref) saveSeparateRef(ref);
      } catch {
        // The extracted invite code is handled above.
      }
      return;
    }
    const current = input.value;
    const start = input.selectionStart ?? current.length;
    const end = input.selectionEnd ?? start;
    const combined = current.slice(0, start) + pasted + current.slice(end);
    updateInviteCode(extractInviteCode(combined));
  };

  const pasteHandlerRef = useRef(applyPastedCode);
  pasteHandlerRef.current = applyPastedCode;

  // Some mobile browsers insert clipboard text without firing a paste event.
  useEffect(() => {
    const input = codeInputRef.current;
    if (!input || currentStep !== 'code') return;
    const onBeforeInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (inputEvent.inputType !== 'insertFromPaste' && inputEvent.inputType !== 'insertFromPasteAsQuotation') return;
      const pasted = inputEvent.data ?? inputEvent.dataTransfer?.getData('text/plain');
      if (pasted == null || !inputEvent.cancelable) return;
      inputEvent.preventDefault();
      pasteHandlerRef.current(input, pasted);
    };
    input.addEventListener('beforeinput', onBeforeInput);
    return () => input.removeEventListener('beforeinput', onBeforeInput);
  }, [currentStep]);

  const [launchEnabled, setLaunchEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/mod_official_launch/status', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled) setLaunchEnabled(data?.enabled === true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleNextFromCode = () => {
    const normalized = extractInviteCode(formData.referralCode);
    updateInviteCode(normalized);
    if (!normalized) return;
    if (normalized.startsWith('FIN-REV-')) {
      window.location.href = '/official-launch?code=' + encodeURIComponent(normalized);
      return;
    }
    if (IS_BETA_MODE) {
      setCurrentStep('nda');
    } else {
      setCurrentStep('profile');
    }
  };

  const handleCompleteOnboarding = async () => {
    setSubmitError(null);
    setSubmitting(true);
    try {
      const result = await registerBeta({
        email: formData.email.trim(),
        password: formData.password,
        inviteCode: extractInviteCode(formData.referralCode),
        ...(separateRef && separateRef !== extractInviteCode(formData.referralCode)
          ? { refCode: separateRef }
          : {}),
        name: formData.fullName.trim(),
        fullName: formData.fullName.trim(),
        relationshipTag: formData.relationshipTag,
        ndaAccepted: formData.ndaAccepted
      });

      if (result.showPersonalContactDisclosure) {
        setDisclosure(result.disclosure || DISCLOSURE_FALLBACK);
        setDisclosureCode(extractInviteCode(formData.referralCode));
      }

      setIssuedPassport({
        founderName: formData.fullName || 'Founding Member',
        founderNumber: 42,
        sovereignScore: 28,
        targetMonthsToIndependence: 36
      });
      setCurrentStep('passport');
      saveSeparateRef('');
      setPlacementFailed(result.affiliatePlacement === 'failed');

      if (!result.requiresNda && result.affiliatePlacement !== 'failed') {
        // Session already established; allow pause on passport then dashboard
        setTimeout(() => router.push('/dashboard'), 2500);
      }
    } catch (err: unknown) {
      const message =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ||
        (err instanceof Error ? err.message : 'Registration failed');
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryPlacement = async () => {
    setRetryingPlacement(true);
    try {
      await retryAffiliatePlacement();
      setPlacementFailed(false);
      setPlacementRecovered(true);
    } catch {
      setPlacementFailed(true);
    } finally {
      setRetryingPlacement(false);
    }
  };

  return (
    <div className="mx-auto max-w-xl p-4 text-slate-100">
      {currentStep !== 'passport' && (
        <div className="mb-8 flex items-center justify-between text-xs font-semibold text-slate-400">
          <span className={currentStep === 'code' ? 'font-bold text-amber-400' : ''}>
            1. Access Code
          </span>
          <div className="mx-2 h-[1px] flex-1 bg-slate-800" />

          {IS_BETA_MODE && (
            <>
              <span className={currentStep === 'nda' ? 'font-bold text-amber-400' : ''}>
                2. Beta NDA
              </span>
              <div className="mx-2 h-[1px] flex-1 bg-slate-800" />
            </>
          )}

          <span className={currentStep === 'profile' ? 'font-bold text-amber-400' : ''}>
            {IS_BETA_MODE ? '3. Account Setup' : '2. Account Setup'}
          </span>
        </div>
      )}

      {disclosure && disclosureCode === normalizedInviteCode ? (
        <div role="note" className="mb-4 flex gap-3 rounded-xl border border-violet-500/40 bg-violet-950/40 p-3 text-xs leading-relaxed text-violet-100">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-violet-300" />
          <p>{disclosure}</p>
        </div>
      ) : null}

      {currentStep === 'code' && (
        <div className="rounded-3xl border border-slate-800 bg-slate-950 p-6 shadow-xl">
          <div className="mb-6 flex items-center gap-3">
            <div className="rounded-xl bg-amber-500/10 p-2.5 text-amber-400">
              <Lock className="h-6 w-6" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-white">Private Access Link</h2>
              <p className="text-xs text-slate-400">Enter or verify your founding invitation code.</p>
            </div>
          </div>

          <div className="mb-6">
            <label htmlFor="beta-invite-code" className="mb-2 block text-xs font-semibold text-slate-300">
              Referral / Invite Code
            </label>
            <input
              ref={codeInputRef}
              id="beta-invite-code"
              name="inviteCode"
              type="text"
              value={formData.referralCode}
              onChange={(e) => {
                const value = e.target.value;
                updateInviteCode(isInviteUrl(value) ? extractInviteCode(value) : value);
              }}
              onPaste={(e) => {
                e.preventDefault();
                applyPastedCode(e.currentTarget, e.clipboardData.getData('text'));
              }}
              placeholder="e.g. P100-XXXX-XXXX"
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              className="w-full rounded-xl border border-slate-800 bg-slate-900 p-3 text-sm text-white focus:border-amber-400 focus:outline-none"
            />
            <p className="mt-2 text-xs text-slate-400">
              Enter a FOUNDER-* or P100-* beta code.
              {launchEnabled && ' Official launch codes (FIN-REV-*) are also active.'}
            </p>
          </div>

          <button
            type="button"
            onClick={handleNextFromCode}
            disabled={!normalizedInviteCode}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-amber-400 py-3.5 text-sm font-bold text-slate-950 transition-colors hover:bg-amber-300 disabled:opacity-50"
          >
            Continue <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      )}

      {currentStep === 'nda' && IS_BETA_MODE && (
        <div className="rounded-3xl border border-amber-500/30 bg-slate-950 p-6 shadow-xl">
          <div className="mb-4 flex items-center justify-between border-b border-slate-800 pb-4">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-400">
              <FileText className="h-4 w-4" />
              <ShieldCheck className="h-4 w-4" /> Beta Participant Agreement
            </div>
            <span className="rounded-full bg-amber-500/10 px-2.5 py-0.5 text-[10px] font-bold text-amber-400">
              Confidential
            </span>
          </div>

          <p className="mb-3 text-xs text-slate-300">
            As an early pioneer, you will receive unreleased access to proprietary dynamic bucket modeling tools and debt resolution algorithms.
          </p>

          <div className="mb-4 max-h-48 overflow-y-auto rounded-xl border border-slate-800 bg-slate-900 p-4 text-xs leading-relaxed text-slate-400">
            <h4 className="mb-2 font-bold text-slate-200">1. Non-Disclosure & Confidentiality</h4>
            <p className="mb-3">
              You agree that all software interfaces, scoring calculations, financial logic models, and feature sets made available during this closed beta test are the intellectual property of T-Dagsis LLC and are strictly confidential.
            </p>
            <h4 className="mb-2 font-bold text-slate-200">2. Feedback & Data Usage</h4>
            <p>
              Feedback provided during this testing window may be used to improve the Sovereign application platform. Confidential user data remains encrypted and sovereign to your account.
            </p>
          </div>

          <div className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                Digital Signature (Full Legal Name)
              </label>
              <input
                type="text"
                value={formData.ndaSignature}
                onChange={(e) => setFormData((prev) => ({ ...prev, ndaSignature: e.target.value }))}
                placeholder="Type full legal name to sign"
                className="w-full rounded-xl border border-slate-800 bg-slate-900 p-3 text-sm text-white focus:border-amber-400 focus:outline-none"
              />
            </div>

            <label className="flex cursor-pointer items-center gap-3">
              <input
                type="checkbox"
                checked={formData.ndaAccepted}
                onChange={(e) => setFormData((prev) => ({ ...prev, ndaAccepted: e.target.checked }))}
                className="h-4 w-4 rounded border-slate-800 bg-slate-900 text-amber-400 focus:ring-amber-400"
              />
              <span className="text-xs text-slate-300">
                I agree to the terms of the Confidential Beta Test Agreement.
              </span>
            </label>
          </div>

          <button
            type="button"
            onClick={() => setCurrentStep('profile')}
            disabled={!formData.ndaAccepted || !formData.ndaSignature}
            className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-amber-400 py-3.5 text-sm font-bold text-slate-950 transition-colors hover:bg-amber-300 disabled:opacity-50"
          >
            Accept & Proceed to Setup <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      )}

      {currentStep === 'profile' && (
        <div className="rounded-3xl border border-slate-800 bg-slate-950 p-6 shadow-xl">
          <div className="mb-6 flex items-center gap-3">
            <div className="rounded-xl bg-amber-500/10 p-2.5 text-amber-400">
              <User className="h-6 w-6" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-white">Create Your Founder Account</h2>
              <p className="text-xs text-slate-400">Establish your profile to calculate your baseline.</p>
            </div>
          </div>

          <div className="space-y-4">
            <div>
              <label className="mb-1.5 block text-xs font-semibold text-slate-300">Full Name</label>
              <input
                type="text"
                value={formData.fullName}
                onChange={(e) => setFormData((prev) => ({ ...prev, fullName: e.target.value }))}
                placeholder="Alexander Vance"
                className="w-full rounded-xl border border-slate-800 bg-slate-900 p-3 text-sm text-white focus:border-amber-400 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-semibold text-slate-300">Email Address</label>
              <input
                type="email"
                value={formData.email}
                onChange={(e) => setFormData((prev) => ({ ...prev, email: e.target.value }))}
                placeholder="vance@domain.com"
                className="w-full rounded-xl border border-slate-800 bg-slate-900 p-3 text-sm text-white focus:border-amber-400 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-semibold text-slate-300">Password</label>
              <input
                type="password"
                value={formData.password}
                onChange={(e) => setFormData((prev) => ({ ...prev, password: e.target.value }))}
                placeholder="At least 8 characters"
                className="w-full rounded-xl border border-slate-800 bg-slate-900 p-3 text-sm text-white focus:border-amber-400 focus:outline-none"
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-300">
                Relationship to Team / Sponsor
              </label>
              <select
                name="relationshipTag"
                value={formData.relationshipTag}
                onChange={(e) =>
                  setFormData((prev) => ({
                    ...prev,
                    relationshipTag: e.target.value as RelationshipTag
                  }))
                }
                className="w-full rounded-xl border border-slate-800 bg-slate-900 px-3 py-2.5 text-sm text-white focus:border-amber-400 focus:outline-none"
              >
                <option value="STANDARD">Standard User</option>
                <option value="FAMILY">Family Member</option>
                <option value="CLOSE_CONTACT">Close Contact / Personal Network</option>
              </select>
              <p className="text-[11px] text-slate-500">
                Family / Close Contact is a disclosure tag only — standard affiliate payout rates always apply.
              </p>
            </div>
          </div>

          {submitError ? (
            <p className="mt-4 text-xs text-red-300">{submitError}</p>
          ) : null}

          <button
            type="button"
            onClick={() => void handleCompleteOnboarding()}
            disabled={
              submitting ||
              !formData.fullName ||
              !formData.email ||
              formData.password.length < 8
            }
            className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-amber-400 py-3.5 text-sm font-bold text-slate-950 transition-colors hover:bg-amber-300 disabled:opacity-50"
          >
            {submitting ? 'Creating account…' : 'Generate Sovereign Passport'}{' '}
            <Sparkles className="h-4 w-4" />
          </button>
        </div>
      )}

      {currentStep === 'passport' && placementFailed && (
        <div role="alert" className="mb-4 rounded-xl border border-amber-500/40 bg-amber-950/40 p-4 text-sm text-amber-100">
          <p>Your account was created, but we couldn't finish setting up your affiliate account.</p>
          <button
            type="button"
            onClick={() => void handleRetryPlacement()}
            disabled={retryingPlacement}
            className="mt-3 rounded-lg bg-amber-400 px-4 py-2 font-semibold text-slate-950 disabled:opacity-60"
          >
            {retryingPlacement ? 'Retrying…' : 'Retry affiliate setup'}
          </button>
        </div>
      )}

      {currentStep === 'passport' && (placementFailed || placementRecovered) && (
        <div className="mb-4 text-sm">
          {placementRecovered && <p role="status" className="mb-3 text-emerald-300">Affiliate setup is complete.</p>}
          <button
            type="button"
            onClick={() => router.push('/dashboard')}
            disabled={retryingPlacement}
            className="rounded-lg border border-slate-600 px-4 py-2 text-slate-100 disabled:opacity-60"
          >
            Continue to dashboard
          </button>
        </div>
      )}

      {currentStep === 'passport' && issuedPassport && (
        <SovereignPassportCard
          founderName={issuedPassport.founderName}
          founderNumber={issuedPassport.founderNumber}
          sovereignScore={issuedPassport.sovereignScore}
          targetMonthsToIndependence={issuedPassport.targetMonthsToIndependence}
        />
      )}
    </div>
  );
};
