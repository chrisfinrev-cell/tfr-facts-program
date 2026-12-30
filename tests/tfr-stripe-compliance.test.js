'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

describe('TFR Stripe compliance pages and billing copy', () => {
  test('TFR footer names the LLC, support email, and four policy links', () => {
    const nav = read('public/tfr/tfr-nav.js');
    expect(nav).toContain('The Financial Revolution LLC');
    expect(nav).toContain('mailto:support@financial-revolution.app');
    expect(nav).toContain('href="/refund-policy.html">Refund');
    expect(nav).toContain('href="/cancellation.html">Cancellation');
    expect(nav).toContain('href="/privacy-policy.html">Privacy');
    expect(nav).toContain('href="/terms-of-service.html">Terms');
    expect(nav).not.toContain('T-Dagsis');
  });

  test('global footer skips TFR surfaces so the T-Dagsis footer and NDA link are not injected', () => {
    const footer = read('public/js/global-footer.js');
    expect(footer).toContain("path.indexOf('/tfr') === 0");
    expect(footer).toContain('www.thefinancialrevolution.net');
    expect(footer).toContain('if (onTfrSurface) return;');
  });

  test('refund and cancellation pages publish the no-refunds and period-end rule', () => {
    const refund = read('public/refund-policy.html');
    const cancel = read('public/cancellation.html');
    for (const html of [refund, cancel]) {
      expect(html).toContain('All charges are final and non-refundable except where required by law.');
      expect(html).toContain('Canceling a subscription stops future renewals.');
      expect(html).toContain('already-paid billing period');
      expect(html).toContain('The Financial Revolution LLC');
      expect(html).toContain('support@financial-revolution.app');
    }
  });

  test('Terms no longer promise discretionary refunds or a 24-hour cancel cutoff', () => {
    const terms = read('public/terms-of-service.html');
    expect(terms).toContain('The Financial Revolution LLC');
    expect(terms).toContain('All charges are final and non-refundable except where required by law.');
    expect(terms).toContain('Access continues through the end of the already-paid billing period.');
    expect(terms).not.toContain('sole discretion');
    expect(terms).not.toContain('expressly provided herein');
    expect(terms).not.toContain('cancel at least 24 hours before the renewal date');
  });

  test('privacy policy is readable and names the LLC and existing support contact', () => {
    const privacy = read('public/privacy-policy.html');
    expect(privacy).toContain('The Financial Revolution LLC');
    expect(privacy).toContain('support@financial-revolution.app');
    expect(privacy).toContain('We do not sell your personal data');
    expect(privacy).not.toMatch(/â€|Â©|Â·/);
    expect(privacy).not.toContain('engineering privacy notice');
  });

  test('checkout disclosures match the published refund and cancellation rule', () => {
    const source = read('web/components/CheckoutTermsDisclosure.tsx');
    const exported = read('web/out/_next/static/chunks/app/checkout/page-37ce34e959b9452d.js');
    for (const text of [source, exported]) {
      expect(text).toContain('final and non-refundable except where required by law');
      expect(text).toContain('already-paid billing period');
      expect(text).not.toContain('cancel anytime prior to');
      expect(text).not.toContain('before the next 1st of the month');
    }
  });

  test('canonical and share URLs use the www TFR host and an existing credit-scan image', () => {
    const home = read('public/tfr/index.html');
    expect(home).toContain('rel="canonical" href="https://www.thefinancialrevolution.net/"');
    expect(home).toContain('property="og:url" content="https://www.thefinancialrevolution.net/"');
    expect(home).toContain('https://www.thefinancialrevolution.net/tfr-logo.jpg');
    expect(home).not.toContain('https://thefinancialrevolution.net/');
    const credit = read('public/credit-analysis.html');
    expect(credit).toContain('https://app.factsmoney.com/icons/icon-512.png');
    expect(credit).not.toContain('og-image.jpg');
    expect(fs.existsSync(path.join(root, 'public/icons/icon-512.png'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'public/tfr/tfr-logo.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'public/tfr/favicon.ico'))).toBe(true);
  });

  test('Stripe cancel gateway keeps cancel_at_period_end and does not cancel immediately', () => {
    const gateway = read('modules/mod_billing/subscriptionCancellationGateway.js');
    expect(gateway).toContain('cancel_at_period_end: true');
    expect(gateway).not.toMatch(/subscriptions\.cancel\(/);
    expect(gateway).not.toMatch(/subscriptions\.del\(/);
    const server = read('server.js');
    expect(server).toContain("tfr/favicon.ico");
    expect(server).not.toMatch(/favicon\.ico'\) \{\s*res\.status\(204\)/);
  });
});
