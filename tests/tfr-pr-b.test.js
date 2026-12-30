'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

describe('TFR PR B auth handoff, catalog, and freedom labels', () => {
  test('login and signup redirects preserve the query string', () => {
    const auth = read('routes/auth.js');
    expect(auth).toContain("res.redirect('/login.html' + query)");
    expect(auth).toContain("res.redirect('/signup.html' + query)");
    expect(auth).not.toContain("pageRouter.get('/login', (req, res) => res.redirect('/login.html'))");
  });

  test('TFR login and signup leave for the app host with the query preserved', () => {
    const server = read('server.js');
    expect(server).toContain('https://app.factsmoney.com');
    expect(server).toContain("destPath = '/login.html'");
    expect(server).toContain("destPath = '/signup.html'");
    expect(server).toContain("'https://thefinancialrevolution.net'");
    expect(server).toContain("'https://www.thefinancialrevolution.net'");
  });

  test('anonymous dashboard login keeps the requested path, including tab=debts', () => {
    const nda = read('routes/betaNda.js');
    expect(nda).toContain("return res.redirect('/login?next=' + encodeURIComponent(nextPath))");
    const article = read('public/tfr/article.html');
    expect(article).toContain("/dashboard?tab=debts");
  });

  test('signup honors a safe same-app next and still forwards session, code, invite, and ref', () => {
    const signup = read('public/signup.html');
    expect(signup).toContain("urlParams.get('next')");
    expect(signup).toContain("urlParams.get('session')");
    expect(signup).toContain("urlParams.get('code')");
    expect(signup).toContain("urlParams.get('invite')");
    expect(signup).toContain("urlParams.get('ref')");
    expect(signup).toContain('window.location.href = safeNext || data.redirect');
    expect(signup).toContain("value.charAt(0) === '/' && value.indexOf('//') !== 0");
  });

  test('catalog holds shopping, gates benefits, and keeps public tools on the TFR host', () => {
    const catalog = require('../public/tfr/catalog.js');
    const tools = Object.fromEntries(catalog.tools.map((item) => [item.id, item]));
    expect(tools['stolen-wealth'].title).toBe('Interest Bleed Estimator');
    expect(tools['stolen-wealth'].href).toBe('https://www.thefinancialrevolution.net/facts-funnel.html');
    expect(tools['credit-scan'].href).toBe('https://www.thefinancialrevolution.net/credit-analysis.html');
    expect(tools['shopping-calc'].hold).toBe(true);
    expect(tools['shopping-calc'].href).toBe('');
    expect(tools.benefits.href).toBe('https://app.factsmoney.com/login?next=' + encodeURIComponent('/benefits-masterclass.html'));
    const shopping = catalog.modules.find((item) => item.id === 'shopping');
    const credit = catalog.modules.find((item) => item.id === 'forensic-credit');
    expect(shopping.hold).toBe(true);
    expect(shopping.href).toBe('');
    expect(credit.href).toBe('https://www.thefinancialrevolution.net/credit-analysis.html');
    const benefits = catalog.programs.find((item) => item.id === 'benefits-masterclass');
    expect(benefits.cta.href).toContain('/login?next=');
    expect(benefits.cta.href).toContain(encodeURIComponent('/benefits-masterclass.html'));
  });

  test('hold cards are not links, and TFR direct URLs hand off or hold', () => {
    const tools = read('public/tfr/tools.html');
    const modules = read('public/tfr/modules.html');
    expect(tools).toContain("document.createElement(hold ? 'div' : 'a')");
    expect(modules).toContain("document.createElement(hold ? 'div' : 'a')");
    const server = read('server.js');
    expect(server).toContain("/login?next=' + encodeURIComponent('/benefits-masterclass.html')");
    expect(server).toContain("res.redirect(302, '/tools')");
  });

  test('public tool pages use the approved freedom labels and app auth links', () => {
    const funnel = read('public/facts-funnel.html');
    const forensic = read('public/forensic-scan.html');
    const credit = read('public/credit-analysis.html');
    const benefits = read('public/benefits-masterclass.html');
    const tools = read('public/tfr/tools.html');
    expect(funnel).toContain('<title>Interest Bleed Estimator</title>');
    expect(funnel).toContain('>FREEDOM DRAIN</text>');
    expect(funnel).toContain('Current Monthly<br>Freedom Drain');
    expect(funnel).not.toContain('Stolen Wealth Estimator');
    expect(funnel).not.toContain('>STOLEN WEALTH</text>');
    expect(funnel).not.toContain('Wealth Theft');
    expect(forensic).toContain('Forensic Freedom Scan');
    expect(forensic).toContain('https://app.factsmoney.com/signup.html');
    expect(forensic).not.toContain('Forensic Wealth Scan');
    expect(credit).toContain('The Freedom Sync (Bucket 2 Integration)');
    expect(credit).toContain('https://app.factsmoney.com/login?next=%2Fcredit-analysis.html');
    expect(credit).toContain('https://app.factsmoney.com/signup.html?next=%2Fcredit-analysis.html');
    expect(credit).not.toContain('Wealth Sync');
    expect(benefits).toContain('HSA Freedom Projector');
    expect(benefits).not.toContain('HSA Wealth Projector');
    expect(benefits).toContain("/login?next=");
    expect(tools).toContain('Interest Bleed Estimator');
    expect(tools).not.toContain('Stolen Wealth Estimator');
  });
});
