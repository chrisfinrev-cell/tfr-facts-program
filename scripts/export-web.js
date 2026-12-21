'use strict';

// Build the Next.js app into web/out so production Express can serve the new
// dashboard. Middleware and the PDF route are dev-server only; static export
// cannot include them. NdaGate already covers the same redirects in the browser.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const webDir = path.join(__dirname, '..', 'web');
const holdDir = path.join(webDir, '.export-hold');
const parked = [
  ['middleware.ts', 'middleware.ts'],
  ['app/api', 'api'],
  // /cohort/join reads searchParams and cannot be statically exported.
  // Production already serves the rest of web/out without that page.
  ['app/cohort', 'cohort']
];

function moveAside(fromRel, toRel) {
  const from = path.join(webDir, fromRel);
  const to = path.join(holdDir, toRel);
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(from, to);
}

function restore() {
  for (const [fromRel, toRel] of parked) {
    const parkedPath = path.join(holdDir, toRel);
    const original = path.join(webDir, fromRel);
    if (!fs.existsSync(parkedPath)) continue;
    if (fs.existsSync(original)) fs.rmSync(original, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(original), { recursive: true });
    fs.renameSync(parkedPath, original);
  }
  if (fs.existsSync(holdDir)) fs.rmSync(holdDir, { recursive: true, force: true });
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: webDir,
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, STATIC_EXPORT: '1' }
  });
  if (result.status) {
    process.exitCode = result.status;
    return false;
  }
  return true;
}

if (!fs.existsSync(path.join(webDir, 'node_modules', 'next'))) {
  if (!run('npm', ['install'])) {
    restore();
    process.exit(process.exitCode || 1);
  }
}

let built = false;
try {
  const nextCache = path.join(webDir, '.next');
  if (fs.existsSync(nextCache)) fs.rmSync(nextCache, { recursive: true, force: true });
  const leftover = path.join(webDir, 'app', 'api.skip-export');
  if (fs.existsSync(leftover)) fs.rmSync(leftover, { recursive: true, force: true });
  for (const [fromRel, toRel] of parked) moveAside(fromRel, toRel);
  built = run('npm', ['run', 'build']);
} finally {
  restore();
}

if (!built) process.exit(process.exitCode || 1);

const dashboard = path.join(webDir, 'out', 'dashboard.html');
if (!fs.existsSync(dashboard)) {
  console.error('[export-web] web/out/dashboard.html was not created');
  process.exit(1);
}

// The legacy Vercel builder does not run `npm run build`, so web/out is
// committed and copied into the serverless function with includeFiles.
console.log('[export-web] Next dashboard exported to web/out');
