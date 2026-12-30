'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const sites = require('../modules/mod_sites');

const root = path.join(__dirname, '..');
const BOOK_PATHS = [
  '/companion',
  '/audit',
  '/buckets',
  '/payoff',
  '/runway',
  '/companion.html',
  '/tfr/companion',
  '/tfr/audit',
  '/tfr/buckets',
  '/tfr/payoff',
  '/tfr/runway',
  '/tfr/companion.html'
];

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function staticHtml(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const p = req.path;
  if (p.startsWith('/api/')) return next();
  if (p.includes('.') && !p.endsWith('.html')) return next();
  const staticDir = path.join(root, 'public');
  let filePath = path.join(staticDir, p);
  if (!filePath.endsWith('.html')) {
    filePath = filePath.endsWith('/') ? filePath + 'index.html' : filePath + '.html';
  }
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(staticDir + path.sep) && resolved !== staticDir) return next();
  if (!fs.existsSync(resolved)) return next();
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(fs.readFileSync(resolved, 'utf8'));
}

function buildApp() {
  const app = express();
  app.use(staticHtml);
  sites.mountRoot(app);
  return app;
}

function isHome(html) {
  return html.indexOf('Learn the protocol here') !== -1;
}

describe('TFR PR C unbuilt book routes', () => {
  const app = buildApp();

  test('404 page is branded and does not load the homepage gate', () => {
    const page = read('public/tfr/404.html');
    expect(page).toContain('Page not found — The Financial Revolution');
    expect(page).toContain('/tfr/tfr.css');
    expect(page).toContain('/tfr/tfr-nav.js');
    expect(page).not.toContain('tfr-host-gate.js');
    expect(page.toLowerCase()).not.toContain('wealth');
    expect(page).not.toMatch(/\bAI\b/);
  });

  test('client host gate leaves the five book paths in place', () => {
    const gate = read('public/tfr-host-gate.js');
    expect(gate).toContain('companion|audit|buckets|payoff|runway');
  });

  test.each(BOOK_PATHS)('TFR host %s returns 404 instead of the homepage', async (bookPath) => {
    const res = await request(app)
      .get(bookPath)
      .set('Host', 'www.thefinancialrevolution.net')
      .set('Accept', 'text/html');
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain('Page not found');
    expect(isHome(res.text)).toBe(false);
  });

  test.each(['/tfr/companion', '/tfr/audit', '/tfr/buckets', '/tfr/payoff', '/tfr/runway'])(
    'FACTS host %s returns a branded 404',
    async (bookPath) => {
      const res = await request(app)
        .get(bookPath)
        .set('Host', 'www.factsmoney.com')
        .set('Accept', 'text/html');
      expect(res.status).toBe(404);
      expect(res.headers.location).toBeUndefined();
      expect(res.text).toContain('Page not found — The Financial Revolution');
      expect(isHome(res.text)).toBe(false);
    }
  );

  test('built TFR pages still load on the TFR host', async () => {
    const host = 'www.thefinancialrevolution.net';
    const home = await request(app).get('/tfr/').set('Host', host).set('Accept', 'text/html');
    const tools = await request(app).get('/tfr/tools.html').set('Host', host).set('Accept', 'text/html');
    const catalog = await request(app).get('/tools').set('Host', host).set('Accept', 'text/html');
    const library = await request(app).get('/library').set('Host', host).set('Accept', 'text/html');
    const login = await request(app).get('/login.html').set('Host', host).set('Accept', 'text/html');
    const signup = await request(app).get('/signup.html').set('Host', host).set('Accept', 'text/html');
    expect(home.status).toBe(200);
    expect(isHome(home.text)).toBe(true);
    expect(tools.status).toBe(200);
    expect(tools.text).toContain('Tools — The Financial Revolution');
    expect(catalog.status).toBe(200);
    expect(catalog.text).toContain('Tools — The Financial Revolution');
    expect(library.status).toBe(200);
    expect(library.text).toContain('Education Library — The Financial Revolution');
    expect(login.status).toBe(200);
    expect(signup.status).toBe(200);
  });

  test('built TFR pages still load on the FACTS host under /tfr/', async () => {
    const host = 'www.factsmoney.com';
    const home = await request(app).get('/tfr/').set('Host', host).set('Accept', 'text/html');
    const tools = await request(app).get('/tfr/tools.html').set('Host', host).set('Accept', 'text/html');
    expect(home.status).toBe(200);
    expect(isHome(home.text)).toBe(true);
    expect(tools.status).toBe(200);
    expect(tools.text).toContain('Tools — The Financial Revolution');
  });
});
