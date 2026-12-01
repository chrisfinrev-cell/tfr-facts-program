'use strict';

// Vercel entry. Load Express inside the request so a startup failure
// is returned as text instead of a bare function crash.
let app = null;
let bootError = null;

function loadApp() {
  if (app || bootError) return;
  try {
    app = require('./server');
  } catch (err) {
    bootError = err;
  }
}

module.exports = async function vercelEntry(req, res) {
  loadApp();
  if (bootError || typeof app !== 'function') {
    res.statusCode = 500;
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.end(bootError ? String(bootError.message || bootError) : 'Server did not export an app.');
    return;
  }
  if (app.ready && typeof app.ready.then === 'function') {
    await app.ready;
  }
  return app(req, res);
};
