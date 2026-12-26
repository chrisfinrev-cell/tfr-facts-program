'use client';

import React, { useEffect, useState } from 'react';

export type CohortType = 'FOUNDER' | 'PRIME100';

export interface InvitePacketResponse {
  code: string;
  cohortType: CohortType;
  cohortTitle: string;
  status: 'PENDING' | 'CLAIMED' | 'SIGNED' | 'EXPIRED' | 'REVOKED';
  expiresAt: string | null;
  signedAt: string | null;
  filledSeats: number;
  seatCap: number;
  remainingSeats: number;
  welcomeLetterPlain: string;
  agreementTextPlain: string;
  agreementVersion: string;
}

export interface SignResponse {
  ok: boolean;
  signedId: number;
  cohortType: CohortType;
  signedAt: string;
  copySentToAdmin: string;
  copySentToSigner: string;
}

interface CohortInviteGateProps {
  initialCode?: string;
  userId?: number | null;
  onGatePassed?: (result: SignResponse) => void;
}

export default function CohortInviteGate({
  initialCode = '',
  userId = null,
  onGatePassed,
}: CohortInviteGateProps) {
  const [inviteCodeInput, setInviteCodeInput] = useState(initialCode.toUpperCase());
  const [packet, setPacket] = useState<InvitePacketResponse | null>(null);
  const [loadingPacket, setLoadingPacket] = useState(false);
  const [packetError, setPacketError] = useState<string | null>(null);
  const [fullLegalName, setFullLegalName] = useState('');
  const [signerEmail, setSignerEmail] = useState('');
  const [signatureText, setSignatureText] = useState('');
  const [matrixOrWalletRef, setMatrixOrWalletRef] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [acceptedAuditForfeiture, setAcceptedAuditForfeiture] = useState(false);
  const [acceptedTeamRetention, setAcceptedTeamRetention] = useState(false);
  const [acceptedAutomodeFeeCarveout, setAcceptedAutomodeFeeCarveout] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [signedReceipt, setSignedReceipt] = useState<SignResponse | null>(null);

  const allBoxesChecked =
    acceptedTerms &&
    acceptedAuditForfeiture &&
    acceptedTeamRetention &&
    acceptedAutomodeFeeCarveout;

  const canSubmit =
    Boolean(packet) &&
    packet?.status !== 'SIGNED' &&
    packet?.status !== 'REVOKED' &&
    Boolean(fullLegalName.trim()) &&
    Boolean(signerEmail.trim()) &&
    Boolean(signatureText.trim()) &&
    allBoxesChecked &&
    !submitting;

  async function loadInvitePacket(rawCode: string) {
    const normalized = rawCode.trim().toUpperCase();
    if (!normalized) {
      setPacketError('Please enter a FOUNDER or PRIME100 invite code.');
      setPacket(null);
      return;
    }
    setLoadingPacket(true);
    setPacketError(null);
    setSubmitError(null);
    setSignedReceipt(null);
    try {
      const res = await fetch(`/api/invites/${encodeURIComponent(normalized)}`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const data = await res.json();
      if (!res.ok) {
        setPacket(null);
        setPacketError(data?.error || 'Could not load invite code.');
        return;
      }
      setPacket(data as InvitePacketResponse);
    } catch {
      setPacket(null);
      setPacketError('Network error while checking your invite code.');
    } finally {
      setLoadingPacket(false);
    }
  }

  useEffect(() => {
    if (initialCode.trim()) {
      void loadInvitePacket(initialCode);
    }
  }, [initialCode]);

  useEffect(() => {
    let cancelled = false;
    async function prefillFromSession() {
      try {
        const res = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        const account = data && data.user ? data.user : null;
        if (!account || cancelled) return;
        if (account.email && !signerEmail) setSignerEmail(String(account.email));
        if ((account.name || account.display_name) && !fullLegalName) {
          setFullLegalName(String(account.name || account.display_name));
        }
      } catch {
        /* guest signing is allowed */
      }
    }
    void prefillFromSession();
    return () => {
      cancelled = true;
    };
  }, []);

  function handleCodeSubmit(e: React.FormEvent) {
    e.preventDefault();
    void loadInvitePacket(inviteCodeInput);
  }

  async function handleSignSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!packet || !canSubmit) {
      setSubmitError(
        'Please complete your name, email, typed signature, and all four required rule checkboxes.'
      );
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(`/api/invites/${encodeURIComponent(packet.code)}/sign`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullLegalName: fullLegalName.trim(),
          signerEmail: signerEmail.trim(),
          signatureText: signatureText.trim(),
          matrixOrWalletRef: matrixOrWalletRef.trim() || undefined,
          acceptedTerms,
          acceptedAuditForfeiture,
          acceptedTeamRetention,
          acceptedAutomodeFeeCarveout,
          userId,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSubmitError(data?.error || 'Unable to complete signing.');
        return;
      }
      const result = data as SignResponse;
      setSignedReceipt(result);
      setPacket((prev) =>
        prev
          ? {
              ...prev,
              status: 'SIGNED',
              signedAt: result.signedAt,
              filledSeats: prev.filledSeats + 1,
              remainingSeats: Math.max(0, prev.remainingSeats - 1),
            }
          : prev
      );
      onGatePassed?.(result);
    } catch {
      setSubmitError('Network error while submitting your signed agreement.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <div className="space-y-1">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
          FACTS Money Cohort Onboarding Gate
        </p>
        <h1 className="text-2xl font-bold text-slate-900">
          Redeem Invite Code &amp; Sign Cohort Agreement
        </h1>
        <p className="text-sm text-slate-600">
          Founders are a select group of 10 seats, and The Prime 100 is an additional group of
          100 seats for a total of 110 cohort positions. Signing your welcome letter and
          agreement is required to pass this gate.
        </p>
      </div>

      <form onSubmit={handleCodeSubmit} className="flex flex-col gap-3 sm:flex-row">
        <label htmlFor="cohort-invite-code" className="sr-only">
          Invite Code
        </label>
        <input
          id="cohort-invite-code"
          type="text"
          value={inviteCodeInput}
          onChange={(e) => setInviteCodeInput(e.target.value.toUpperCase())}
          placeholder="Enter FOUNDER or PRIME100 code (e.g., FND-XXXXXX or P100-XXXXXX)"
          className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-sm uppercase text-slate-900 focus:border-slate-900 focus:outline-none"
        />
        <button
          type="submit"
          disabled={loadingPacket}
          className="rounded-lg bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loadingPacket ? 'Checking...' : 'Load Invite'}
        </button>
      </form>

      {packetError && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          {packetError}
        </div>
      )}

      {packet && (
        <div className="space-y-5">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
            <p className="font-semibold text-slate-900">{packet.cohortTitle}</p>
            <p className="mt-1">
              Code <span className="font-mono font-semibold">{packet.code}</span> · Status{' '}
              <span className="font-semibold">{packet.status}</span>
            </p>
            <p className="mt-1">
              Seats filled {packet.filledSeats} of {packet.seatCap} · {packet.remainingSeats}{' '}
              remaining · Agreement {packet.agreementVersion}
            </p>
            {packet.expiresAt && (
              <p className="mt-1 text-slate-500">
                Expires {new Date(packet.expiresAt).toUTCString()}
              </p>
            )}
          </div>

          <section className="space-y-2">
            <h2 className="text-lg font-semibold text-slate-900">Welcome Letter</h2>
            <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-4 font-serif text-sm leading-relaxed text-slate-800">
              {packet.welcomeLetterPlain}
            </pre>
          </section>

          <section className="space-y-2">
            <h2 className="text-lg font-semibold text-slate-900">Cohort Agreement</h2>
            <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-4 font-serif text-sm leading-relaxed text-slate-800">
              {packet.agreementTextPlain}
            </pre>
          </section>

          {signedReceipt ? (
            <div
              role="status"
              className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
            >
              <p className="font-semibold">Agreement signed.</p>
              <p className="mt-1">
                Signed at {new Date(signedReceipt.signedAt).toUTCString()}. Copies were sent to
                the admin and to {signedReceipt.copySentToSigner}.
              </p>
              <p className="mt-2">
                You can finish onboarding and unlock your referral link. Your Real Rate of Pay
                still follows the 1st–7th UTC monthly window.
              </p>
            </div>
          ) : (
            <form onSubmit={handleSignSubmit} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block text-sm text-slate-700">
                  Full legal name
                  <input
                    type="text"
                    value={fullLegalName}
                    onChange={(e) => setFullLegalName(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 focus:border-slate-900 focus:outline-none"
                    autoComplete="name"
                    required
                  />
                </label>
                <label className="block text-sm text-slate-700">
                  Email for your signed copy
                  <input
                    type="email"
                    value={signerEmail}
                    onChange={(e) => setSignerEmail(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 focus:border-slate-900 focus:outline-none"
                    autoComplete="email"
                    required
                  />
                </label>
              </div>

              <label className="block text-sm text-slate-700">
                Typed signature (type your full legal name again)
                <input
                  type="text"
                  value={signatureText}
                  onChange={(e) => setSignatureText(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 focus:border-slate-900 focus:outline-none"
                  required
                />
              </label>

              <label className="block text-sm text-slate-700">
                Matrix or wallet reference (optional)
                <input
                  type="text"
                  value={matrixOrWalletRef}
                  onChange={(e) => setMatrixOrWalletRef(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-slate-900 focus:border-slate-900 focus:outline-none"
                />
              </label>

              <fieldset className="space-y-3 rounded-lg border border-slate-200 p-4">
                <legend className="px-1 text-sm font-semibold text-slate-900">
                  Required rule acknowledgments
                </legend>
                <label className="flex items-start gap-3 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={acceptedTerms}
                    onChange={(e) => setAcceptedTerms(e.target.checked)}
                    className="mt-1"
                  />
                  <span>
                    I accept the Conditional Lifetime waiver rules and the 1st–7th UTC window for
                    Your Real Rate of Pay.
                  </span>
                </label>
                <label className="flex items-start gap-3 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={acceptedAuditForfeiture}
                    onChange={(e) => setAcceptedAuditForfeiture(e.target.checked)}
                    className="mt-1"
                  />
                  <span>
                    I accept that missing the 1st–7th UTC window forfeits that month’s payout
                    (50/50 roll-up and Nitro Boost split; Founders also forfeit that month’s 0.5%
                    slice) and logs 1 permanent lifetime strike.
                  </span>
                </label>
                <label className="flex items-start gap-3 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={acceptedTeamRetention}
                    onChange={(e) => setAcceptedTeamRetention(e.target.checked)}
                    className="mt-1"
                  />
                  <span>
                    I understand nobody ever loses the referral team they built, even if a monthly
                    payout is forfeited or 3 strikes occur.
                  </span>
                </label>
                <label className="flex items-start gap-3 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={acceptedAutomodeFeeCarveout}
                    onChange={(e) => setAcceptedAutomodeFeeCarveout(e.target.checked)}
                    className="mt-1"
                  />
                  <span>
                    I understand the optional $10.00/month Auto Mode utility fee bills separately
                    if turned on and is excluded from affiliate commissions.
                  </span>
                </label>
              </fieldset>

              {submitError && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
                >
                  {submitError}
                </div>
              )}

              <button
                type="submit"
                disabled={!canSubmit}
                className="w-full rounded-lg bg-amber-500 px-5 py-3 text-sm font-bold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submitting ? 'Signing...' : 'Sign agreement and unlock this seat'}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
