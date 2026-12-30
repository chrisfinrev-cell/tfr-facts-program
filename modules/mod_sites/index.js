/**
 * Dual public sites
 * thefinancialrevolution.net — education library, programs, modules, tools
 * factsmoney.com — FACTS allocation engine
 *
 * Routes mount at /api/mod_sites
 * Host gate mounts at root via mountRoot(app) in module-loader
 */

'use strict';

const path = require('path');
const express = require('express');
const { asyncRoute } = require('../../module-error-boundary');
const catalog = require('../../public/tfr/catalog.js');

const TFR_ROOT = path.join(__dirname, '../../public/tfr');

const DEFAULT_TFR_HOSTS = [
  'thefinancialrevolution.net',
  'www.thefinancialrevolution.net',
  'tfr.localhost'
];

function tfrHosts() {
  const extra = (process.env.TFR_HOSTS || '')
    .split(',')
    .map(function (h) { return h.trim().toLowerCase(); })
    .filter(Boolean);
  return DEFAULT_TFR_HOSTS.concat(extra);
}

function hostnameOf(req) {
  const raw = (req.hostname || req.headers.host || '').toString().toLowerCase();
  return raw.split(':')[0];
}

function isTfrHost(req) {
  return tfrHosts().indexOf(hostnameOf(req)) !== -1;
}

/** Public tools + shared assets that still live in /public (not /public/tfr). */
const SHARED_PREFIXES = [
  '/api/',
  '/facts-funnel',
  '/credit-analysis',
  '/shopping-calculator',
  '/benefits-masterclass',
  '/legal-disclaimer.js',
  '/educational-disclaimer.js',
  '/compliance-disclaimer.js',
  '/analytics-tracker.js',
  '/tfr-host-gate.js',
  '/og-image',
  '/icons/',
  '/manifest',
  '/privacy-policy',
  '/terms-of-service',
  '/refund-policy',
  '/cancellation'
];

function isSharedPath(p) {
  return SHARED_PREFIXES.some(function (prefix) {
    return p === prefix || p.indexOf(prefix) === 0;
  });
}

const tfrStatic = express.static(TFR_ROOT, {
  index: 'index.html',
  extensions: ['html'],
  fallthrough: true
});

function libraryIds() {
  return (catalog.library || []).map(function (item) { return item.id; });
}

function isArticlePath(req) {
  const p = req.path || '';
  if (p === '/tfr/article' || p === '/tfr/article.html') return true;
  if (!isTfrHost(req)) return false;
  return p === '/article' || p === '/article.html';
}

function sendArticleMiss(req, res) {
  const libraryHref = isTfrHost(req) ? '/library.html' : '/tfr/library.html';
  res.status(404).type('html').send(
    '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
    '<title>Article not found — The Financial Revolution</title></head>' +
    '<body style="margin:0;background:#07080d;color:#e5e7eb;font-family:system-ui,sans-serif;">' +
    '<main style="max-width:40rem;margin:3rem auto;padding:0 1.25rem;">' +
    '<h1>Article not found</h1>' +
    '<p>No library article matches that address.</p>' +
    '<p><a href="' + libraryHref + '" style="color:#c9a227;">Back to library</a></p>' +
    '</main></body></html>'
  );
}

function articleMissMiddleware(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (!isArticlePath(req)) return next();
  const id = String((req.query && req.query.id) || '').trim();
  if (id && libraryIds().indexOf(id) !== -1) return next();
  return sendArticleMiss(req, res);
}

/** Unbuilt book companion URLs from docs/WEB_COMPANION_SPEC.md. */
const BOOK_ROUTE_NAMES = {
  companion: true,
  audit: true,
  buckets: true,
  payoff: true,
  runway: true
};

function bookRouteName(pathname) {
  let p = String(pathname || '').split('?')[0];
  if (p.length > 1 && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);
  if (p.slice(-5) === '.html') p = p.slice(0, -5);
  if (p.indexOf('/tfr/') === 0) p = p.slice(4);
  const name = p.replace(/^\//, '');
  if (!name || name.indexOf('/') !== -1) return null;
  return BOOK_ROUTE_NAMES[name] ? name : null;
}

function sendBookRouteMiss(req, res) {
  res.status(404);
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(TFR_ROOT, '404.html'));
}

function bookRouteMissMiddleware(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (!bookRouteName(req.path)) return next();
  return sendBookRouteMiss(req, res);
}

function mountRoot(app) {
  app.use(articleMissMiddleware);
  app.use(bookRouteMissMiddleware);
  app.use(function tfrHostGate(req, res, next) {
    if (!isTfrHost(req)) return next();
    const p = req.path || '/';
    if (isSharedPath(p)) return next();
    if (bookRouteName(p)) return sendBookRouteMiss(req, res);

    // Pretty paths → files in public/tfr
    if (p === '/' || p === '/index.html') {
      return res.sendFile(path.join(TFR_ROOT, 'index.html'));
    }

    tfrStatic(req, res, function () {
      // Unmatched TFR-host HTML navigations land on the TFR home
      if (req.method === 'GET' && (req.accepts('html') === 'html')) {
        return res.sendFile(path.join(TFR_ROOT, 'index.html'));
      }
      next();
    });
  });
}

const routes = express.Router();

routes.get('/health', asyncRoute(async function (req, res) {
  res.json({
    status: 'ok',
    version: '1.0.0',
    sites: {
      tfr: 'thefinancialrevolution.net',
      facts: 'factsmoney.com'
    }
  });
}));

routes.get('/identity', asyncRoute(async function (req, res) {
  const tfr = isTfrHost(req);
  res.json({
    site: tfr ? 'tfr' : 'facts',
    name: tfr ? 'The Financial Revolution' : 'FACTS',
    domain: tfr ? 'thefinancialrevolution.net' : 'factsmoney.com',
    host: hostnameOf(req)
  });
}));

routes.get('/catalog', asyncRoute(async function (req, res) {
  const type = String(req.query.type || '').toLowerCase();
  if (type && catalog[type]) {
    return res.json({ ok: true, type: type, items: catalog[type] });
  }
  let curriculum = catalog.curriculum || null;
  try {
    curriculum = require('../../public/tfr/curriculum-data.js');
  } catch (e) {
    // optional — static curriculum.html still loads curriculum-data.js in the browser
  }
  res.json({
    ok: true,
    brand: catalog.brand,
    library: catalog.library,
    programs: catalog.programs,
    modules: catalog.modules,
    tools: catalog.tools,
    curriculum: curriculum || catalog.curriculum || null
  });
}));

module.exports = {
  articleMissMiddleware: articleMissMiddleware,
  bookRouteMissMiddleware: bookRouteMissMiddleware,
  bookRouteName: bookRouteName,
  metadata: {
    name: 'Public Sites',
    version: '1.0.0',
    requiredCoreVersion: '1.0.0',
    defaultEnabled: true
  },
  routes: routes,
  mountRoot: mountRoot,
  healthCheck: async function () {
    return {
      module: 'mod_sites',
      status: 'ok',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      tfrRoot: TFR_ROOT
    };
  }
};
