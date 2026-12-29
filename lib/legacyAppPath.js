'use strict';

function requestSearch(req) {
  const raw = String((req && (req.originalUrl || req.url)) || '');
  const index = raw.indexOf('?');
  return index === -1 ? '' : raw.slice(index);
}

function isLegacyFactsAppPath(pathname) {
  const clean = String(pathname || '').split('?')[0].replace(/\/+$/, '').toLowerCase() || '/';
  return clean === '/app' || clean === '/app.html';
}

function isPublicNextExportPath(pathname) {
  const clean = String(pathname || '')
    .split('?')[0]
    .replace(/\.(html|txt)$/i, '')
    .replace(/\/+$/, '') || '/';
  return clean === '/register' || clean === '/login' || clean === '/cohort/join';
}

module.exports = {
  requestSearch,
  isLegacyFactsAppPath,
  isPublicNextExportPath
};
