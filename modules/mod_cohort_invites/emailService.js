'use strict';

const crypto = require('crypto');
const { buildCohortPacket } = require('./packets');

const RESEND_API_URL = 'https://api.resend.com/emails';
const FROM_ADDRESS = process.env.RESEND_FROM_EMAIL || 'FACTS Money <noreply@factsmoney.com>';
const REPLY_TO_ADDRESS = process.env.COHORT_SIGNED_COPY_EMAIL || 'admin@thefinancialrevolution.net';
const APP_BASE_URL = process.env.APP_BASE_URL || 'https://www.factsmoney.com';

async function sendResendEmail(params) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey || !String(apiKey).trim()) {
    return { sent: false, error: 'RESEND_API_KEY is not configured' };
  }
  const res = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${String(apiKey).trim()}`,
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
    console.error('[cohort-email] Resend rejected email');
    return { sent: false, error: `Resend failed (${res.status})` };
  }
  const data = await res.json().catch(() => ({}));
  return { sent: true, id: data.id };
}

async function dispatchCohortInviteEmail(params) {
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
  return sendResendEmail({
    to: [params.recipientEmail],
    subject: packet.subjectLine,
    text: body,
    idempotencyKey: key
  });
}

async function dispatchSignedAgreementCopies(params) {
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
  const owner = await sendResendEmail({
    to: [ownerEmail],
    subject: `[Signed ${params.cohortType}] ${params.fullLegalName} (${params.code})`,
    text: signedReceiptBody,
    idempotencyKey: ownerKey
  });
  const signer = await sendResendEmail({
    to: [params.signerEmail],
    subject: `Your Signed FACTS Money ${params.cohortType} Agreement (${params.code})`,
    text: signedReceiptBody,
    idempotencyKey: signerKey
  });
  return {
    adminSent: Boolean(owner && owner.sent),
    signerSent: Boolean(signer && signer.sent),
    ownerKey,
    signerKey
  };
}

async function sendInvitePacket({ invite, toEmail, toName }) {
  const result = await dispatchCohortInviteEmail({
    inviteId: invite.id,
    code: invite.code,
    cohortType: invite.cohort || invite.cohort_type,
    recipientEmail: toEmail,
    recipientName: toName
  });
  return {
    sent: Boolean(result && result.sent),
    dev: !(process.env.RESEND_API_KEY && String(process.env.RESEND_API_KEY).trim()),
    error: result && result.error
  };
}

async function sendSignedCopies(copy) {
  return dispatchSignedAgreementCopies({
    signedId: copy.id,
    code: copy.code,
    cohortType: copy.cohort,
    fullLegalName: copy.signer_name,
    signerEmail: copy.signer_email,
    signatureText: copy.typed_signature,
    signedAtIso: (() => {
      if (!copy.signed_at) return new Date().toISOString();
      if (copy.signed_at instanceof Date && !Number.isNaN(copy.signed_at.getTime())) {
        return copy.signed_at.toISOString();
      }
      let normalized = String(copy.signed_at).trim().replace(' ', 'T');
      normalized = normalized.replace(/([+-]\d{2})$/, '$1:00');
      if (!/(Z|[+-]\d{2}:\d{2})$/i.test(normalized)) normalized += 'Z';
      const parsed = new Date(normalized);
      return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
    })(),
    agreementVersion: copy.terms_version,
    agreementText: copy.agreement_text
  });
}

module.exports = {
  FROM: FROM_ADDRESS,
  REPLY_TO: REPLY_TO_ADDRESS,
  ADMIN_COPY: REPLY_TO_ADDRESS,
  sendResendEmail,
  dispatchCohortInviteEmail,
  dispatchSignedAgreementCopies,
  sendInvitePacket,
  sendSignedCopies
};
