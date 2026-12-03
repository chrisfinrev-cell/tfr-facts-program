import crypto from 'crypto';
import { buildCohortPacket, CohortType } from '../lib/cohortPackets';

const RESEND_API_URL = 'https://api.resend.com/emails';
const FROM_ADDRESS = process.env.RESEND_FROM_EMAIL || 'FACTS Money <noreply@factsmoney.com>';
const REPLY_TO_ADDRESS = process.env.COHORT_SIGNED_COPY_EMAIL || 'admin@thefinancialrevolution.net';
const APP_BASE_URL = process.env.APP_BASE_URL || 'https://www.factsmoney.com';

async function sendResendEmail(params: {
  to: string[];
  subject: string;
  text: string;
  idempotencyKey: string;
}) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not configured');
  }
  const res = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': params.idempotencyKey
    },
    body: JSON.stringify({
      from: FROM_ADDRESS,
      reply_to: REPLY_TO_ADDRESS,
      to: params.to,
      subject: params.subject,
      text: params.text
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend failed (${res.status}): ${errText}`);
  }
  return res.json();
}

export async function dispatchCohortInviteEmail(params: {
  inviteId: number;
  code: string;
  cohortType: CohortType;
  recipientEmail: string;
  recipientName?: string | null;
}) {
  const onboardingUrl = `${APP_BASE_URL}/cohort/join?code=${encodeURIComponent(params.code)}`;
  const packet = buildCohortPacket({
    cohortType: params.cohortType,
    inviteCode: params.code,
    recipientName: params.recipientName,
    onboardingUrl
  });
  const body = [
    packet.welcomeLetterPlain,
    '',
    '------------------------------------------------------------',
    'AGREEMENT SUMMARY FOR YOUR RECORDS',
    '------------------------------------------------------------',
    packet.agreementTextPlain
  ].join('\n');
  const key = crypto
    .createHash('sha256')
    .update(`invite:${params.inviteId}:${params.code}:${params.recipientEmail}`)
    .digest('hex');
  await sendResendEmail({
    to: [params.recipientEmail],
    subject: packet.subjectLine,
    text: body,
    idempotencyKey: key
  });
}

export async function dispatchSignedAgreementCopies(params: {
  signedId: number;
  code: string;
  cohortType: CohortType;
  fullLegalName: string;
  signerEmail: string;
  signatureText: string;
  signedAtIso: string;
  agreementVersion: string;
  agreementText: string;
}) {
  const ownerEmail = process.env.COHORT_SIGNED_COPY_EMAIL || 'admin@thefinancialrevolution.net';
  const signedReceiptBody = [
    'SIGNED COHORT AGREEMENT RECORD',
    `Cohort: ${params.cohortType}`,
    `Invite Code: ${params.code}`,
    `Agreement Version: ${params.agreementVersion}`,
    `Participant Legal Name: ${params.fullLegalName}`,
    `Participant Email: ${params.signerEmail}`,
    `Typed Signature: ${params.signatureText}`,
    `Signed At (UTC): ${params.signedAtIso}`,
    '',
    '------------------------------------------------------------',
    'SIGNED AGREEMENT TEXT',
    '------------------------------------------------------------',
    params.agreementText
  ].join('\n');
  const ownerKey = crypto
    .createHash('sha256')
    .update(`signed-owner:${params.signedId}:${ownerEmail}`)
    .digest('hex');
  const signerKey = crypto
    .createHash('sha256')
    .update(`signed-signer:${params.signedId}:${params.signerEmail}`)
    .digest('hex');
  await sendResendEmail({
    to: [ownerEmail],
    subject: `[Signed ${params.cohortType}] ${params.fullLegalName} (${params.code})`,
    text: signedReceiptBody,
    idempotencyKey: ownerKey
  });
  await sendResendEmail({
    to: [params.signerEmail],
    subject: `Your Signed FACTS Money ${params.cohortType} Agreement (${params.code})`,
    text: signedReceiptBody,
    idempotencyKey: signerKey
  });
}
