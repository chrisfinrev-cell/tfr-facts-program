'use strict';

const { sendEmail, emailConfigured } = require('./mailer');
const { letterCopy, normalizeLetter } = require('./disclosureBadges');

/** Default Resend "from" for beta invite mail (domain must be verified in Resend). */
const DEFAULT_BETA_FROM = 'The Financial Revolution <beta@factsmoney.com>';
const BETA_INVITE_SUBJECT = letterCopy('hundred').subject;
const MISSING_KEY_ERROR =
  'Email is not configured. Set RESEND_API_KEY, then send the code again from Beta Invites.';

function appBaseUrl() {
  const fromEnv = process.env.APP_URL || process.env.PUBLIC_APP_URL;
  if (fromEnv) return String(fromEnv).replace(/\/$/, '');
  return 'https://app.factsmoney.com';
}

function signupUrlForCode(code, baseUrl) {
  const base = String(baseUrl || appBaseUrl()).replace(/\/$/, '');
  return `${base}/signup.html?code=${encodeURIComponent(String(code || '').trim())}`;
}

const REVOLUTION_START = 'https://thefinancialrevolution.net/tfr/beta-start.html';

function isFactsUrl(value) {
  try {
    const host = new URL(String(value)).hostname.toLowerCase();
    return host === 'factsmoney.com' || host === 'www.factsmoney.com' || host === 'app.factsmoney.com';
  } catch (err) {
    return false;
  }
}

function revolutionStartUrl(code, factsUrl) {
  const url = new URL(REVOLUTION_START);
  const cleanCode = String(code || '').trim();
  if (cleanCode) url.searchParams.set('code', cleanCode);
  const next = String(factsUrl || '').trim();
  if (next && isFactsUrl(next)) url.searchParams.set('next', next);
  return url.toString();
}

function betaInviteFrom() {
  const fromEnv = process.env.BETA_EMAIL_FROM || process.env.BETA_INVITE_FROM;
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
  return DEFAULT_BETA_FROM;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildBetaInviteEmail({ to, name, code, signupUrl, userName, letter, subject, disclosure }) {
  // Template vars: userName / inviteCode (name + code accepted as aliases from admin routes)
  const userNameRaw = (userName != null && String(userName).trim())
    ? String(userName).trim()
    : (name ? String(name).trim() : '');
  const displayName = userNameRaw || 'Pilot Participant';
  const inviteCode = String(code || '').trim();
  const factsUrl = String(signupUrl || `${appBaseUrl()}/signup.html`).trim();
  const startUrl = revolutionStartUrl(inviteCode, factsUrl);
  const safeDisplayName = escapeHtml(displayName);
  const safeInviteCode = escapeHtml(inviteCode);
  const safeFactsUrl = escapeHtml(factsUrl);
  const safeStartUrl = escapeHtml(startUrl);
  const copy = letterCopy(letter);
  const disclosureText = disclosure != null && String(disclosure).trim()
    ? String(disclosure).trim()
    : copy.disclosure;
  const subjectText = subject != null && String(subject).trim()
    ? String(subject).trim()
    : copy.subject;
  const safeDisclosure = escapeHtml(disclosureText);

  const text = [
    `Hi ${displayName},`,
    '',
    disclosureText,
    '',
    'Start on The Financial Revolution. Read the house first, then open FACTS Money and use your code.',
    '',
    `Begin here: ${startUrl}`,
    '',
    'What to look at on The Financial Revolution:',
    '1. Library — the manifesto, the method, and Day Zero.',
    '2. Programs — Personal, Phase Zero, and Legacy.',
    '3. Modules — the coach, rate radar, vault, and the six buckets.',
    '',
    'Your code:',
    inviteCode,
    '',
    'Next, open FACTS Money:',
    factsUrl,
    '',
    'Next steps on FACTS Money:',
    '1. Create your account and enter the code above.',
    '2. Finish Phase Zero and set your six bucket percentages.',
    '3. Open the ledger and confirm the six buckets are there.',
    '4. Log one sample transaction, then look through debt and the vault.',
    '5. Use Report an issue inside the app if something breaks.',
    '',
    'If you need assistance, reply to this email or contact beta@factsmoney.com.',
    '',
    'Thank you for lending your expertise to this endeavor. Welcome to the inner circle.',
    '',
    'Best regards,',
    'The Financial Architect',
    'The Financial Revolution'
  ].join('\n');

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Welcome to The Financial Revolution</title>
</head>
<body style="margin: 0; padding: 0; background-color: #0d1117; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #e6edf3;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #0d1117; padding: 40px 20px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 600px; background-color: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 32px; box-shadow: 0 4px 12px rgba(0,0,0,0.5);">

          <!-- Header -->
          <tr>
            <td style="padding-bottom: 24px; border-bottom: 1px solid #30363d;">
              <h1 style="margin: 0; font-size: 22px; font-weight: 700; color: #58a6ff; letter-spacing: -0.5px;">THE FINANCIAL REVOLUTION</h1>
              <p style="margin: 4px 0 0 0; font-size: 13px; color: #8b949e; text-transform: uppercase; letter-spacing: 1px;">Financial Allocation Control &amp; Tracking System (FACTS)</p>
            </td>
          </tr>

          <!-- Main Body -->
          <tr>
            <td style="padding-top: 24px; font-size: 15px; line-height: 1.6; color: #c9d1d9;">
              <p style="margin-top: 0;">Hi <strong>${safeDisplayName}</strong>,</p>

              <p style="margin: 0 0 16px 0; padding: 12px 14px; background-color: #1c1917; border: 1px solid #78350f; border-radius: 6px; color: #fbbf24; font-size: 14px;">${safeDisclosure}</p>

              <p>Start on <strong>The Financial Revolution</strong>. Read the house first, then open <strong>FACTS Money</strong> and use your code.</p>

              <p style="margin: 0 0 8px 0;"><a href="${safeStartUrl}" target="_blank" style="display: inline-block; background-color: #c9a227; color: #0d1117; text-decoration: none; padding: 10px 20px; border-radius: 6px; font-weight: 700; font-size: 14px;">Start on The Financial Revolution &rarr;</a></p>
              <p style="margin: 0 0 20px 0; font-size: 13px; color: #8b949e; word-break: break-all;">${safeStartUrl}</p>

              <h3 style="color: #f0f6fc; font-size: 16px; margin-top: 8px; margin-bottom: 12px; border-bottom: 1px solid #21262d; padding-bottom: 8px;">What to look at</h3>
              <ol style="padding-left: 20px; margin: 0 0 24px 0;">
                <li style="margin-bottom: 10px;"><strong>Library:</strong> the manifesto, the method, and Day Zero.</li>
                <li style="margin-bottom: 10px;"><strong>Programs:</strong> Personal, Phase Zero, and Legacy.</li>
                <li style="margin-bottom: 10px;"><strong>Modules:</strong> the coach, rate radar, vault, and the six buckets.</li>
              </ol>

              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #0d1117; border: 1px dashed #30363d; border-radius: 6px; margin: 24px 0;">
                <tr>
                  <td style="padding: 20px;">
                    <p style="margin: 0 0 8px 0; font-size: 12px; font-weight: 600; color: #8b949e; text-transform: uppercase;">Your code for FACTS Money</p>
                    <p style="margin: 0 0 16px 0; font-family: monospace; font-size: 20px; font-weight: 700; color: #3fb950; letter-spacing: 2px;">${safeInviteCode}</p>
                    <a href="${safeFactsUrl}" target="_blank" style="display: inline-block; background-color: #238636; color: #ffffff; text-decoration: none; padding: 10px 20px; border-radius: 6px; font-weight: 600; font-size: 14px;">Continue to FACTS Money &rarr;</a>
                  </td>
                </tr>
              </table>

              <h3 style="color: #f0f6fc; font-size: 16px; margin-top: 28px; margin-bottom: 12px; border-bottom: 1px solid #21262d; padding-bottom: 8px;">Next steps on FACTS Money</h3>
              <ol style="padding-left: 20px; margin: 0 0 24px 0;">
                <li style="margin-bottom: 10px;"><strong>Create your account</strong> and enter the code above.</li>
                <li style="margin-bottom: 10px;"><strong>Finish Phase Zero</strong> and set your six bucket percentages.</li>
                <li style="margin-bottom: 10px;"><strong>Open the ledger</strong> and confirm the six buckets are there.</li>
                <li style="margin-bottom: 10px;"><strong>Log one sample transaction,</strong> then look through debt and the vault.</li>
                <li style="margin-bottom: 10px;"><strong>Report an issue</strong> inside the app if something breaks.</li>
              </ol>

              <hr style="border: 0; border-top: 1px solid #30363d; margin: 28px 0;">

              <!-- Footer Support -->
              <p style="margin: 0 0 16px 0; font-size: 14px; color: #8b949e;">
                If you require assistance or encounter any gate restrictions, reply directly to this communication or contact our private pilot desk at <a href="mailto:beta@factsmoney.com" style="color: #58a6ff; text-decoration: none;">beta@factsmoney.com</a>.
              </p>

              <p style="margin: 0; font-size: 14px; color: #c9d1d9;">
                Thank you for lending your expertise to this endeavor. Welcome to the inner circle.
              </p>

              <p style="margin: 20px 0 0 0; font-size: 14px; color: #f0f6fc;">
                Best regards,<br>
                <strong>The Financial Architect</strong><br>
                <span style="color: #8b949e; font-size: 13px;">The Financial Revolution</span>
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return {
    to,
    from: betaInviteFrom(),
    replyTo: 'beta@factsmoney.com',
    subject: subjectText,
    letter: normalizeLetter(letter),
    text,
    html
  };
}

async function sendBetaInviteEmail(options, deps) {
  if (!emailConfigured()) {
    console.error('[betaInviteEmail] RESEND_API_KEY is not set — invite email not sent');
    return {
      sent: false,
      error: MISSING_KEY_ERROR
    };
  }
  const payload = buildBetaInviteEmail(options || {});
  const result = await sendEmail(payload, deps);
  if (!result.sent) {
    console.error(
      '[betaInviteEmail] send failed to=%s from=%s error=%s',
      payload.to,
      payload.from,
      result.error || 'unknown'
    );
  }
  return result;
}

module.exports = {
  appBaseUrl,
  signupUrlForCode,
  revolutionStartUrl,
  buildBetaInviteEmail,
  sendBetaInviteEmail,
  betaInviteFrom,
  DEFAULT_BETA_FROM,
  BETA_INVITE_SUBJECT,
  MISSING_KEY_ERROR
};
