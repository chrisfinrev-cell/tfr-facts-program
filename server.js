// Proprietary – Financial Revolution – All Rights Reserved
/**
 * FACTS Finance Server
 *
 * Required environment variables:
 * - NODE_ENV: development | test | staging | production
 * - FACTS_DATABASE_URL (preferred) or DATABASE_URL: FACTS Money Neon
 * - FINANCIAL_REVOLUTION_DATABASE_URL: optional TFR-only Neon (never share FACTS ledger)
 * - APP_SURFACE: facts_money (default) | financial_revolution
 * - SESSION_SECRET: Secret for session encryption (>= 32 chars)
 * - TWILIO_*: Verify OTP credentials
 * - PLAID_CLIENT_ID / PLAID_SECRET / PLAID_ENV (sandbox|production) for bank link
 * Recommended in production:
 * - CORS_ORIGIN: comma-separated allowlist of frontend origins
 * - JWT_SECRET: Bearer token signing (>= 64 chars) when JWT routes are used
 * - PORT: host-assigned listen port
 * - PLAID_WEBHOOK_URL: public HTTPS webhook for TRANSACTIONS sync
 * See .env.production.example
 */

// Load local .env + seamless DB URL aliases (legacy DATABASE_URL keeps working).
require('./config/loadEnv')();

const { validateAuthEnvironment, validateBetaEnvironment, validateProductionSecurity } = require('./config/envCheck');
validateAuthEnvironment();
validateBetaEnvironment();
validateProductionSecurity();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const crypto = require('crypto');
const OpenAI = require('openai');
const { sendEmail, emailConfigured } = require('./lib/mailer');
const { getOpenAI } = require('./lib/aiClient');
const { uploadFile } = require('./lib/fileStorage');
const {
  DEFAULT_TIMEOUT_MINUTES,
  normalizeTimeoutPreference,
  storedTimeoutMinutes
} = require('./lib/inactivityTimeoutPreference');
const nodeFetch = require('node-fetch'); // r2-proxy: use node-fetch v2, not native fetch
const FormData = require('form-data');   // r2-proxy: use form-data for correct multipart boundaries

// Next.js web app (web/) — Express stays on PORT (default 3000); Next dev listens on 3001.
const NEXT_DEV_URL = process.env.NEXT_DEV_URL || 'http://localhost:3001';
const NEXT_PAGE_PATHS = [
  '/dashboard',
  '/settings',
  '/allocations',
  '/history',
  '/transactions',
  '/accounts',
  '/welcome',
  '/initialization',
  '/nda',
  '/import',
  '/accounts-manager',
  '/family',
  '/education',
  '/archive',
  '/upgrade',
  '/freedom-engine',
  '/checkout',
  '/register'
];

// ─── Module Architecture ─────────────────────────────────────────────
const ModuleLoader = require('./module-loader');
const createCoreAPI = require('./core-api-contract');
let createPreviewRouter;
try {
  ({ createPreviewRouter } = require('./preview-environment'));
} catch (err) {
  console.log('[Info] Preview environment module omitted in production');
}
const { moduleErrorHandler } = require('./module-error-boundary');

// ─── Phase Zero Deadline & Lockout ───────────────────────────────────
const pzDeadlineModule = require('./modules/mod_pz_deadline');

// ─── Twilio Verify (SMS OTP) ────────────────────────────────────────
const { isConfigured: twilioConfigured, sendVerification, checkVerification } = require('./services/twilio');

const app = express();
const port = process.env.PORT || 3000;
const isProduction = String(process.env.NODE_ENV || '').toLowerCase() === 'production';

// Stop a stuck database or middleware call from leaving the browser tab spinning.
app.use(function requestTimeoutGuard(req, res, next) {
  if (req.path === '/api/plaid/sync') return next();
  // Next.js first-compile / HMR through the page proxy can exceed 10s.
  if (!isProduction) {
    const p = req.path || '';
    if (
      p.startsWith('/_next')
      || p === '/dashboard' || p.startsWith('/dashboard/')
      || p === '/settings' || p.startsWith('/settings/')
      || p === '/allocations' || p.startsWith('/allocations/')
      || p === '/history' || p.startsWith('/history/')
      || p === '/transactions' || p.startsWith('/transactions/')
      || p === '/accounts' || p.startsWith('/accounts/')
      || p === '/welcome' || p.startsWith('/welcome/')
      || p === '/initialization' || p.startsWith('/initialization/')
      || p === '/nda' || p.startsWith('/nda/')
      || p === '/import' || p.startsWith('/import/')
      || p === '/accounts-manager' || p.startsWith('/accounts-manager/')
      || p === '/family' || p.startsWith('/family/')
      || p === '/education' || p.startsWith('/education/')
      || p === '/archive' || p.startsWith('/archive/')
      || p === '/upgrade' || p.startsWith('/upgrade/')
      || p === '/freedom-engine' || p.startsWith('/freedom-engine/')
    ) {
      return next();
    }
  }
  if (req.path === '/favicon.ico') {
    res.status(204).end();
    return;
  }
  const timer = setTimeout(function () {
    console.error('[TIMEOUT] Request timed out: ' + req.method + ' ' + req.originalUrl);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (req.path.indexOf('/api/') === 0) {
      res.status(504).json({
        success: false,
        error: 'Gateway Timeout: The server took too long to respond.'
      });
      return;
    }
    res.status(504).type('html').send(
      '<!DOCTYPE html><html><head><meta charset="utf-8"><title>FACTS</title></head>' +
      '<body style="font-family:sans-serif;background:#0a0f1a;color:#f8fafc;padding:40px">' +
      '<p>This page took too long to load.</p>' +
      '<p><a href="/app" style="color:#38bdf8">Try again</a></p>' +
      '</body></html>'
    );
  }, require('./modules/mod_cron/auth').isExtendedCronRequest(req) ? 290000 : 10000);
  function clearTimer() { clearTimeout(timer); }
  res.on('finish', clearTimer);
  res.on('close', clearTimer);
  next();
});

const { SAFE_MODE, safeModeMiddleware } = require('./lib/safeMode');
app.use(safeModeMiddleware);

if (!process.env.DATABASE_URL) {
  // WARN instead of crash — allows static files to be served while DB env is restored
  console.error('WARNING: DATABASE_URL not set — database features will fail. Static files still served.');
}

const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
  connectionTimeoutMillis: 8000,
  max: 10
}) : null;

/**
 * @route   GET /health
 * @desc    Production health check endpoint verifying server uptime and database connectivity
 * @access  Public
 */
app.get('/health', async (req, res) => {
  try {
    // Ping the PostgreSQL database pool to ensure active connectivity
    if (!pool) {
      throw new Error('DATABASE_URL not configured');
    }
    await pool.query('SELECT 1');
    return res.status(200).json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      database: 'connected'
    });
  } catch (error) {
    console.error('[HEALTH CHECK FAILED]', error);
    return res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      error: 'Database connection failed'
    });
  }
});

// Self-heal auth columns on boot so login never 500s on schema drift.
(async () => {
  if (!pool) return;
  try {
    const { ensureAuthSchema } = require('./lib/ensureAuthSchema');
    await ensureAuthSchema(pool);
    console.log('[boot] auth schema ensured');
    const bootPass = process.env.ADMIN_BOOTSTRAP_PASSWORD || process.env.BOOTSTRAP_PASSWORD;
    if (bootPass) {
      try {
        // Inline minimal upsert for creator host so first login works after deploy.
        const bcrypt = require('bcrypt');
        const hash = await bcrypt.hash(String(bootPass), 12);
        const hosts = [
          ['chris.finrev@gmail.com', 'Chris FinRev', true],
          ['admin@factsmoney.com', 'FACTS Admin', false],
          ['wtrchrisparks@gmail.com', 'Chris Parks', false],
          ['ecci2760@gmail.com', 'ECCI Admin', false],
          ['admin@thefinancialrevolution.net', 'TFR Admin', false]
        ];
        for (const [email, name, isCreator] of hosts) {
          const existing = await pool.query('SELECT id, password_hash FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
          if (existing.rows[0]) {
            // Keep a password the person already set. Replacing it on every
            // boot made login and password reset look broken.
            if (existing.rows[0].password_hash) {
              await pool.query(
                `UPDATE users SET is_admin = TRUE, is_creator = $2, name = COALESCE(NULLIF(name, ''), $3), updated_at = NOW() WHERE id = $1`,
                [existing.rows[0].id, isCreator, name]
              );
            } else {
              await pool.query(
                `UPDATE users SET password_hash = $2, is_admin = TRUE, is_creator = $3, name = COALESCE(NULLIF(name, ''), $4), updated_at = NOW() WHERE id = $1`,
                [existing.rows[0].id, hash, isCreator, name]
              );
            }
          } else {
            await pool.query(
              `INSERT INTO users (email, name, password_hash, is_admin, is_creator, is_beta_tester, relationship_tag, is_affiliate_disabled, monthly_invites_remaining)
               VALUES ($1, $2, $3, TRUE, $4, TRUE, 'STANDARD', FALSE, 5)`,
              [email, name, hash, isCreator]
            );
          }
        }
        const { promoteFounderAdmin } = require('./lib/promoteFounderAdmin');
        await promoteFounderAdmin(pool);
        console.log('[boot] admin bootstrap complete');
      } catch (bootErr) {
        console.error('[boot] admin bootstrap failed:', bootErr.message);
      }
    }
  } catch (err) {
    console.error('[boot] ensureAuthSchema failed:', err.message);
  }
})();

// ─── Safe Pool Accessor (auto-reconnect for cron callbacks) ─────────────────
// All scheduled callbacks must use getPool() instead of direct `pool` reference.
// This guards against the race condition where pool is null at startup
// or becomes null after a connection drop.
function getPool() {
  if (pool) return pool;
  if (!process.env.DATABASE_URL) return null;
  // Lazy reconnect on first use after null state
  try {
    const reconnectPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
    });
    // Merge back into module-level pool reference for subsequent calls
    // (shorthand: just return the fresh pool; caller gets a valid pool on retry)
    return reconnectPool;
  } catch (err) {
    console.error('[Pool] Failed to reconnect:', err.message);
    return null;
  }
}

// ─── VAPID / Push Notifications ──────────────────────────
let webPush = null;
let vapidKeys = null;
try {
  webPush = require('web-push');
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || `mailto:${process.env.CREATOR_EMAIL || 'facts@financial-revolution.app'}`;

  if (pub && priv) {
    vapidKeys = { publicKey: pub, privateKey: priv };
    webPush.setVapidDetails(subject, pub, priv);
    console.log('[PWA] VAPID keys loaded from environment');
  } else {
    vapidKeys = webPush.generateVAPIDKeys();
    webPush.setVapidDetails(subject, vapidKeys.publicKey, vapidKeys.privateKey);
    console.log('[PWA] VAPID keys not set in env — ephemeral keys generated (subscriptions reset on redeploy)');
    console.log(`[PWA] To persist: set VAPID_PUBLIC_KEY=${vapidKeys.publicKey}`);
    console.log(`[PWA]             set VAPID_PRIVATE_KEY=${vapidKeys.privateKey}`);
  }
} catch (err) {
  console.warn('[PWA] web-push not available, push notifications disabled:', err.message);
}

// ─── Middleware ──────────────────────────────────────────
app.set('trust proxy', 1);

// ─── Security Headers (Helmet) ───────────────────────────
// HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, CSP, etc.
// Dev note: Next.js webpack needs 'unsafe-eval' + localhost:3001 connect/ws when
// Express proxies /dashboard (and /_next) to the Next dev server.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: [
        "'self'",
        "'unsafe-inline'",
        ...(isProduction ? [] : ["'unsafe-eval'"]),
        'https://js.stripe.com',
        'https://cdn.tailwindcss.com',
        'https://cdnjs.cloudflare.com',
        'https://cdn.jsdelivr.net',
        'https://cdn.plaid.com',
        'https://fonts.googleapis.com'
      ],
      styleSrc: [
        "'self'",
        "'unsafe-inline'",
        'https://fonts.googleapis.com',
        'https://cdnjs.cloudflare.com'
      ],
      fontSrc: [
        "'self'",
        'https://fonts.gstatic.com',
        'https://cdnjs.cloudflare.com',
        'data:'
      ],
      imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
      connectSrc: [
        "'self'",
        ...(isProduction
          ? []
          : [
              'http://localhost:3001',
              'ws://localhost:3001',
              'http://127.0.0.1:3001',
              'ws://127.0.0.1:3001'
            ]),
        'https://api.stripe.com',
        'https://api.openai.com',
        'https://api.coinbase.com',
        'https://sandbox.plaid.com',
        'https://production.plaid.com',
        'https://cdn.plaid.com'
      ],
      frameSrc: [
        'https://js.stripe.com',
        'https://hooks.stripe.com',
        'https://cdn.plaid.com'
      ],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"]
    }
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  hsts: isProduction
    ? { maxAge: 31536000, includeSubDomains: true, preload: true }
    : false
}));
// Helmet no longer ships Permissions-Policy; keep the prior lock-down header.
app.use(function permissionsPolicyHeader(_req, res, next) {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  next();
});

// ─── Strict CORS (credentialed) ──────────────────────────
const defaultCorsOrigins = [
  'https://financialrevolution.net',
  'https://www.financialrevolution.net',
  'https://app.factsmoney.com',
  'https://www.factsmoney.com',
  'https://factsmoney.com'
];
const allowedOrigins = String(process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
const corsAllowlist = allowedOrigins.length ? allowedOrigins : defaultCorsOrigins;

app.use(cors({
  origin(origin, callback) {
    // Same-origin / non-browser clients send no Origin header
    if (!origin) return callback(null, true);
    if (corsAllowlist.includes(origin)) return callback(null, true);
    if (!isProduction && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true
}));
// Convert CORS rejections into JSON 403 instead of unhandled errors
app.use(function corsErrorHandler(err, req, res, next) {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Not allowed by CORS' });
  }
  return next(err);
});

// ─── In-Memory Rate Limiter for /api/* ──────────────────
// 100 requests per minute per IP — sliding window
(function () {
  var WINDOW_MS = 60 * 1000;
  var MAX_REQUESTS = 100;
  var store = new Map();

  setInterval(function () {
    var now = Date.now();
    store.forEach(function (entry, ip) {
      if (now - entry.windowStart > WINDOW_MS * 2) store.delete(ip);
    });
  }, 5 * 60 * 1000);

  app.use('/api/', function rateLimiter(req, res, next) {
    // Bypass Stripe webhook (signature verified separately)
    if (req.path === '/stripe-webhook') return next();

    var ip =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      (req.socket && req.socket.remoteAddress) ||
      'unknown';

    var now = Date.now();
    var entry = store.get(ip);

    if (!entry || now - entry.windowStart > WINDOW_MS) {
      store.set(ip, { windowStart: now, count: 1 });
      return next();
    }

    entry.count += 1;
    if (entry.count > MAX_REQUESTS) {
      res.setHeader('Retry-After', '60');
      return res.status(429).json({
        error: 'Too many requests. Please wait before retrying.',
        retryAfter: 60
      });
    }
    return next();
  });
}());

// Stripe webhook router applies express.raw() itself — MUST mount BEFORE express.json()
// so signature verification receives an unmodified Buffer body.
const stripeWebhookRouter = require('./routes/stripeWebhook');
app.use(stripeWebhookRouter);

app.use(express.json({ limit: '5mb' }));
// billingEliteUpgradeRouter mounts after session (below) — needs JSON + auth.

// Session management — PostgreSQL-backed when DB available, memory fallback otherwise
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const { useSecureCookies } = require('./lib/cookieSecure');
const sessionOpts = {
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    httpOnly: true,
    secure: useSecureCookies(),
    sameSite: 'lax'
  }
};
if (pool) {
  sessionOpts.store = new pgSession({ pool, tableName: 'session', createTableIfMissing: true });
}
// Scripts, styles, and images must not wait on the session store. A stuck
// session lookup keeps the browser tab spinning after the page is visible.
const earlyStatic = express.static(path.join(__dirname, 'public'), { fallthrough: true, index: false });
app.use(function assetsBeforeSession(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path.startsWith('/api/')) return next();
  if (!/\.(?:js|css|png|jpe?g|gif|svg|webp|ico|woff2?|map|txt|webmanifest)$/i.test(req.path)) return next();
  return earlyStatic(req, res, next);
});
app.use(session(sessionOpts));
const { isPrivateRequest, applyPrivateCache } = require('./lib/privateCache');
app.use(function privateCacheHeaders(req, res, next) {
  if (isPrivateRequest(req.path)) applyPrivateCache(res);
  next();
});

const {
  router: authRouter,
  pageRouter: authPageRouter,
  requireAuth: authRequireAuth,
  optionalAuth: authOptionalAuth,
  bindAuthRuntime
} = require('./routes/auth');
const {
  router: phaseZeroRouter,
  emailRouter: phaseZeroEmailRouter,
  smsRouter: phaseZeroSmsRouter,
  pageRouter: phaseZeroPageRouter,
  applyPhaseZeroGates,
  bindPhaseZeroRuntime,
  pzAwardXp,
  pzAwardWalletPoints,
  pzLogReward
} = require('./routes/phaseZero');
app.use(authPageRouter);
app.use(phaseZeroPageRouter);
app.use('/api/auth', authRouter);
app.use('/api/phase-zero', phaseZeroRouter);
app.use('/api/email-verify', phaseZeroEmailRouter);
app.use('/api/sms-verify', phaseZeroSmsRouter);
const {
  router: transactionsRouter,
  incomeRouter,
  bindTransactionsRuntime
} = require('./routes/transactions');
const {
  router: allocationsRouter,
  categoriesRouter: allocationsCategoriesRouter
} = require('./routes/allocations');
const { router: billsRouter } = require('./routes/bills');
app.use('/api/transactions', transactionsRouter);
app.use('/api/income', incomeRouter);
app.use('/api/allocations', allocationsRouter);
app.use('/api/categories', allocationsCategoriesRouter);
app.use('/api/bills', billsRouter);
const { router: subcategoriesRouter } = require('./routes/subcategories');
app.use('/api/subcategories', subcategoriesRouter);
const {
  router: debtRouter,
  bindDebtRuntime
} = require('./routes/debt');
const {
  router: loansRouter,
  creditCardsRouter
} = require('./routes/loans');
app.use('/api/debts', debtRouter);
app.use('/api/loans', loansRouter);
app.use('/api/credit-cards', creditCardsRouter);
const { router: giftCardsRouter } = require('./routes/giftCards');
const {
  router: vaultRouter,
  bankAccountsRouter,
  accountsRouter: vaultAccountsRouter,
  bindVaultRuntime
} = require('./routes/vault');
const {
  brokerageAccountsRouter,
  brokerageHoldingsRouter,
  stockQuotesRouter,
  allAccountsRouter,
  cryptoRouter,
  brokerageTrackerRouter,
  bindInvestmentsRuntime
} = require('./routes/investments');
app.use('/api/gift-cards', giftCardsRouter);
app.use('/api/bank-accounts', bankAccountsRouter);
app.use('/api/accounts', vaultAccountsRouter);
app.use('/api/brokerage-accounts', brokerageAccountsRouter);
app.use('/api/brokerage-holdings', brokerageHoldingsRouter);
app.use('/api/stock-quotes', stockQuotesRouter);
app.use('/api/all-accounts', allAccountsRouter);
app.use('/api/crypto', cryptoRouter);
app.use('/api/brokerage', brokerageTrackerRouter);
const { router: businessRouter } = require('./routes/business');
const {
  householdsRouter,
  familyInviteRouter,
  goalsRouter,
  sharedBudgetExpensesRouter,
  bindFamilyRuntime
} = require('./routes/family');
const {
  tfrRouter,
  engagementRouter,
  rewardsRouter,
  futureGenerationsRouter,
  pageRouter: gamificationPageRouter,
  bindGamificationRuntime,
  tryAutoCompleteChallenge
} = require('./routes/gamification');
app.use('/api/business-pro', businessRouter);
// Linked Personal Elite Checkout + Customer Portal (after express.json + session; webhook is before json)
const billingEliteUpgradeRouter = require('./routes/billingEliteUpgrade');
const billingPortalRouter = require('./routes/billingPortal');
app.use('/api/billing', billingEliteUpgradeRouter);
app.use('/api/billing', billingPortalRouter);
// GET /api/workspaces (owner list + bucket configs) — full path on router
const workspacesListRouter = require('./routes/workspaces');
app.use(workspacesListRouter);
app.use('/api/households', householdsRouter);
app.use('/api/family-invite', familyInviteRouter);
app.use('/api/goals', goalsRouter);
app.use('/api/shared-budget-expenses', sharedBudgetExpensesRouter);
app.use('/api/tfr', tfrRouter);
app.use('/api/engagement', engagementRouter);
app.use('/api/rewards', rewardsRouter);
app.use('/api/freedom-engine', futureGenerationsRouter);
app.use('/api/future-generations', futureGenerationsRouter); // legacy alias
app.use(gamificationPageRouter);
app.set('db', pool);
const { router: betaNdaRouter, enforceNda } = require('./routes/betaNda');
app.use(betaNdaRouter);
const {
  router: adminRouter,
  pageRouter: adminPageRouter,
  vaultRouter: adminVaultRouter,
  bindAdminRuntime
} = require('./routes/admin');
const { isAllowlistedAdminEmail, userCanOpenAdmin, userIsAdminAccount, loginRedirectFor, isFounderAdminEmail, loadAdminFlags } = require('./config/adminAccess');
const { isAdminIncomeBlockedUser, loadIncomeBlockFlags, userBlockedFromIncomePrograms, INCOME_BLOCK_ERROR } = require('./config/adminIncomePolicy');
const adminDashboardRouter = require('./routes/adminDashboard');
app.use('/admin', adminPageRouter);
app.use('/api/admin/dashboard', adminDashboardRouter);
app.use('/api/admin', adminRouter);
app.use('/api/vault/admin', adminVaultRouter);
app.use('/api/vault', vaultRouter);
app.get('/admin.html', (req, res) => res.redirect(302, '/admin'));
const betaFeedbackRouter = require('./routes/betaFeedback');
app.use('/api/feedback', betaFeedbackRouter); // POST /api/feedback
app.use('/api/beta', betaFeedbackRouter);     // POST /api/beta/feedback (legacy)

// The new FACTS app is the Next.js export in web/out. Production used to send
// /dashboard to the legacy /app shell, which is the old dashboard.
const NEXT_OUT_DIR = path.join(__dirname, 'web', 'out');

function nextExportHtml(urlPath) {
  const clean = String(urlPath || '/').split('?')[0].replace(/\/$/, '') || '/';
  const candidates = clean === '/'
    ? [path.join(NEXT_OUT_DIR, 'index.html')]
    : [path.join(NEXT_OUT_DIR, clean + '.html'), path.join(NEXT_OUT_DIR, clean, 'index.html')];
  const root = path.resolve(NEXT_OUT_DIR);
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (resolved.startsWith(root + path.sep) && fs.existsSync(resolved)) return resolved;
  }
  return null;
}

function isNextAppPath(urlPath) {
  const clean = String(urlPath || '').split('?')[0].replace(/\/$/, '') || '/';
  return NEXT_PAGE_PATHS.some((prefix) => clean === prefix || clean.startsWith(prefix + '/'));
}

function sendNextHtml(res, file, pathname) {
  const { injectInactivityGuard } = require('./lib/inactivityPageGuard');
  const html = injectInactivityGuard(fs.readFileSync(file, 'utf8'), pathname || '');
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(html);
}

if (isProduction) {
  app.use('/_next', (req, res, next) => {
    const assetRoot = path.join(NEXT_OUT_DIR, '_next');
    if (!fs.existsSync(assetRoot)) return next();
    return express.static(assetRoot, { fallthrough: true, maxAge: '1h' })(req, res, next);
  });

  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!fs.existsSync(NEXT_OUT_DIR)) return next();
    const pathname = req.path || '/';

    if (pathname === '/app' || pathname === '/app.html') {
      if (nextExportHtml('/dashboard')) return res.redirect(302, '/dashboard');
      return next();
    }

    const barePath = pathname.replace(/\.[^.]+$/, '');
    if (pathname.includes('.') && isNextAppPath(barePath)) {
      const asset = path.resolve(NEXT_OUT_DIR, pathname.replace(/^\/+/, ''));
      const root = path.resolve(NEXT_OUT_DIR);
      if (asset.startsWith(root + path.sep) && fs.existsSync(asset) && fs.statSync(asset).isFile()) {
        return res.sendFile(asset);
      }
    }

    if (!isNextAppPath(pathname)) return next();
    const file = nextExportHtml(pathname);
    if (!file) return next();
    if (pathname === '/register') return sendNextHtml(res, file, pathname);
    return enforceNda(req, res, () => sendNextHtml(res, file, pathname));
  });
}

// Legacy NDA HTML — production only, when the Next export is not present.
// In dev, /nda is proxied to Next (React gate).
if (isProduction) {
  app.get('/nda', (req, res) => {
    const exported = nextExportHtml('/nda');
    if (exported) return sendNextHtml(res, exported, '/nda');
    res.sendFile(path.join(__dirname, 'public', 'nda.html'));
  });
}

// Apply NDA Enforcement to the protected dashboard (legacy /app).
// In non-production, page views for /dashboard (and related Next routes) are
// proxied to the Next.js dev server below — /api/* stays on Express.
if (isProduction) {
  app.get('/dashboard', enforceNda, (req, res) => {
    const exported = nextExportHtml('/dashboard');
    if (exported) return sendNextHtml(res, exported, '/dashboard');
    res.redirect('/app');
  });
} else {
  // Use pathFilter (not Express mount paths) so /dashboard is forwarded intact —
  // app.use('/dashboard', …) would strip the prefix and break the Next App Router.
  const { createProxyMiddleware } = require('http-proxy-middleware');
  app.use(createProxyMiddleware({
    target: NEXT_DEV_URL,
    changeOrigin: true,
    ws: true,
    pathFilter: (pathname) =>
      NEXT_PAGE_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'))
      || pathname.startsWith('/_next'),
    // Drop Express CORP/COOP that can interfere with Next HMR when proxied.
    onProxyRes(proxyRes) {
      delete proxyRes.headers['cross-origin-opener-policy'];
      delete proxyRes.headers['cross-origin-resource-policy'];
      delete proxyRes.headers['cross-origin-embedder-policy'];
    }
  }));
  console.log(`[Next] Dev page proxy → ${NEXT_DEV_URL} for ${NEXT_PAGE_PATHS.join(', ')} + /_next`);
}

// Auth middleware — attaches req.user if session exists
const {
  requireAuthSessionOrJwt,
  optionalAuthSessionOrJwt,
  resolveRequestUserId
} = require('./lib/resolveRequestUser');

// Session cookie OR Bearer JWT — avoid re-prompting signed-in users mid-program.
function requireAuth(req, res, next) {
  return requireAuthSessionOrJwt(req, res, next);
}

// Optional auth — attaches req.userId if available but doesn't block
function optionalAuth(req, res, next) {
  return optionalAuthSessionOrJwt(req, res, next);
}

// Phase Zero deadline lockout, navigation gate, and audit write lockout
applyPhaseZeroGates(app, pool);

// Link previews do not run JavaScript. On the TFR domain, "/" must be the
// education site so the shared card uses The Financial Revolution logo,
// not the FACTS lockup on the engine homepage.
app.use(function tfrEducationHost(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  if (host !== 'thefinancialrevolution.net' && host !== 'www.thefinancialrevolution.net') return next();
  if (req.path === '/' || req.path === '/index.html') {
    return res.redirect(302, '/tfr/');
  }
  next();
});

// ─── Report Issue Injection Middleware ─────────────────────────────────────────
// Intercepts HTML GET requests before express.static, reads the file, injects
// the Report Issue script tag before </body>, then sends the modified HTML.
// Non-HTML assets fall through to express.static unchanged.
(function () {
  // /app and /app.html MUST be skipped — the /app route handler (requireAuth)
  // injects window.__SERVER_AUTHENTICATED and inline visibility styles.
  // If this middleware intercepts /app first, it serves raw app.html without
  // auth injection and the user sees the marketing page instead of the dashboard.
  const REPORT_SKIP_PATHS = new Set(['/admin.html', '/login.html', '/signup.html', '/forgot-password.html', '/reset-password.html', '/phase-zero.html', '/lockout.html', '/offline.html', '/coming-soon.html', '/report-issue.js', '/app', '/app.html']);
  const REPORT_INJECT = '\n<script src="/report-issue.js" defer></script>';
  const STATIC_DIR = path.join(__dirname, 'public');

  app.use(function reportIssueInjector(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const p = req.path;
    if (p.startsWith('/api/')) return next();
    // Never steal Next.js page paths (extensionless → public/*.html would win).
    if (!isProduction && NEXT_PAGE_PATHS.some((np) => p === np || p.startsWith(np + '/'))) {
      return next();
    }
    // Only intercept .html paths (or extensionless that resolve to HTML)
    if (p.includes('.') && !p.endsWith('.html')) return next();
    if (REPORT_SKIP_PATHS.has(p) || REPORT_SKIP_PATHS.has(p + '.html')) return next();

    // Try to resolve the HTML file
    let filePath = path.join(STATIC_DIR, p);
    if (!filePath.endsWith('.html')) filePath = filePath.endsWith('/') ? filePath + 'index.html' : filePath + '.html';

    // Security: ensure file is within STATIC_DIR
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(STATIC_DIR + path.sep) && resolved !== STATIC_DIR) return next();

    if (!fs.existsSync(resolved)) return next();

    try {
      let html = fs.readFileSync(resolved, 'utf8');
      if (html.includes('</body>')) {
        html = html.replace(/<\/body>/i, REPORT_INJECT + '\n</body>');
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (isPrivateRequest(p)) {
        applyPrivateCache(res);
        if (!html.includes('facts-logout.js')) {
          html = html.replace(/<\/body>/i, '\n<script src="/js/facts-logout.js"></script>\n</body>');
        }
      } else if (p === '/' || p === '/index.html') {
        res.setHeader('Cache-Control', 'no-store');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
      res.send(html);
    } catch (e) {
      next(); // fall through to static serving on error
    }
  });
}());

// Redirect /app.html → /app so all app access goes through requireAuth + auth injection.
// MUST be before express.static — otherwise static middleware serves the raw file first.
app.get('/app.html', (req, res) => res.redirect(301, '/app'));


// ═══════════════════════════════════════════════════════════
// ─── FACTSMONEY.COM COMING SOON ───────────────────────────
// ═══════════════════════════════════════════════════════════

// Serve factsmoney.com full marketing landing page
app.get('/factsmoney', function (req, res) {
  res.sendFile(path.join(__dirname, 'public', 'factsmoney.html'));
});

// Redirect legacy /coming-soon to the full landing page
app.get('/coming-soon', function (req, res) {
  res.redirect(301, '/factsmoney');
});

// Forensic Credit Scan — public acquisition page (no auth required)
app.get('/credit-analysis', function (req, res) {
  res.sendFile(path.join(__dirname, 'public', 'credit-analysis.html'));
});

// Onboarding Funnel — referral-to-Phase-Zero pipeline (no auth required)
// Logged-in users: redirect to app (Forensic Scan is accessible from there)
app.get('/facts-funnel', function (req, res) {
  if (req.session && req.session.userId) return res.redirect('/app');
  res.sendFile(path.join(__dirname, 'public', 'facts-funnel.html'));
});

// Bleed Calculator — standalone module (same funnel, own URL)
app.get('/bleed-calculator', function (req, res) {
  if (req.session && req.session.userId) return res.redirect('/app');
  res.sendFile(path.join(__dirname, 'public', 'facts-funnel.html'));
});

// Stolen Calculator — same funnel, Tools tab alias
app.get('/stolen-calculator', function (req, res) {
  if (req.session && req.session.userId) return res.redirect('/app');
  res.sendFile(path.join(__dirname, 'public', 'facts-funnel.html'));
});

// Forensic Scan — 5 YES/NO questions (step 2 of onboarding funnel)
app.get('/forensic-scan', function (req, res) {
  if (req.session && req.session.userId) return res.redirect('/app');
  res.sendFile(path.join(__dirname, 'public', 'forensic-scan.html'));
});

// Vault Signup — step 3 (after forensic scan)
app.get('/vault-signup', function (req, res) {
  if (req.session && req.session.userId) return res.redirect('/app');
  res.sendFile(path.join(__dirname, 'public', 'signup.html'));
});

// Main landing — clean marketing page; calculator is at /bleed-calculator
app.get('/', function (req, res) {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Legacy marketing page preserved at /factsmoney
app.get('/factsmoney', function (req, res) {
  res.sendFile(path.join(__dirname, 'public', 'factsmoney.html'));
});

// API: Contact form — forwards to chris.finrev@gmail.com via Resend
app.post('/api/contact', async function (req, res) {
  try {
    var body    = req.body || {};
    var name    = (body.name    || '').toString().trim().slice(0, 200);
    var email   = (body.email   || '').toString().trim().toLowerCase().slice(0, 320);
    var message = (body.message || '').toString().trim().slice(0, 5000);

    if (!name || !email || !message) {
      return res.status(400).json({ ok: false, error: 'Name, email, and message are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ ok: false, error: 'A valid email address is required.' });
    }

    if (!emailConfigured()) {
      console.error('[Contact] RESEND_API_KEY not set');
      return res.status(500).json({ ok: false, error: 'Email service not configured.' });
    }

    var emailBody = 'New contact form submission from factsmoney.com\n\n'
      + 'Name: ' + name + '\n'
      + 'Email: ' + email + '\n\n'
      + 'Message:\n' + message;

    var emailHtml = '<h2 style="font-family:sans-serif;color:#1a1a2e;">FACTS Contact Form</h2>'
      + '<p style="font-family:sans-serif;font-size:14px;color:#555;">'
      + '<strong>From:</strong> ' + name + ' &lt;' + email + '&gt;</p>'
      + '<p style="font-family:sans-serif;font-size:14px;color:#555;margin-top:16px;">'
      + '<strong>Message:</strong></p>'
      + '<p style="font-family:sans-serif;font-size:15px;color:#333;background:#f5f5f5;padding:16px;border-radius:4px;">'
      + message.replace(/\n/g, '<br />') + '</p>'
      + '<hr style="margin:24px 0;border:none;border-top:1px solid #eee;" />'
      + '<p style="font-family:sans-serif;font-size:12px;color:#aaa;">Sent via factsmoney.com contact form</p>';

    var emailResult = await sendEmail({
      to: 'chris.finrev@gmail.com',
      subject: 'FACTS Contact: ' + name,
      text: emailBody,
      html: emailHtml,
      replyTo: email
    });

    if (!emailResult.sent) {
      console.error('[Contact] Email send error:', emailResult.error);
      return res.status(500).json({ ok: false, error: 'Failed to send message. Please try again.' });
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error('[Contact] Error:', err.message);
    return res.status(500).json({ ok: false, error: 'Server error — please try again.' });
  }
});

let launchWaitlistNameReady = null;
function ensureLaunchWaitlistNameColumn() {
  if (!launchWaitlistNameReady) {
    launchWaitlistNameReady = pool.query(
      'ALTER TABLE launch_waitlist ADD COLUMN IF NOT EXISTS name VARCHAR(200)'
    ).catch(function (err) {
      launchWaitlistNameReady = null;
      throw err;
    });
  }
  return launchWaitlistNameReady;
}

// API: Launch waitlist email capture
app.post('/api/launch-waitlist', async function (req, res) {
  try {
    var body            = req.body || {};
    var email           = (body.email || '').toString().trim().toLowerCase();
    var name            = (body.name || '').toString().trim().slice(0, 200) || null;
    var ref_code        = body.ref_code ? body.ref_code.toString().trim().slice(0, 100) : null;
    var sovereign_score = Number.isFinite(Number(body.sovereign_score)) ? Math.round(Number(body.sovereign_score)) : null;
    var monthly_income  = Number.isFinite(Number(body.monthly_income))  ? Number(body.monthly_income)  : null;
    var liquid_reserves = Number.isFinite(Number(body.liquid_reserves)) ? Number(body.liquid_reserves) : null;
    var fixed_expenses  = Number.isFinite(Number(body.fixed_expenses))  ? Number(body.fixed_expenses)  : null;
    var total_debt      = Number.isFinite(Number(body.total_debt))      ? Number(body.total_debt)      : null;
    var source          = (body.source || 'factsmoney_coming_soon').toString().trim().slice(0, 80);
    if (!/^[a-z0-9_]+$/i.test(source)) source = 'factsmoney_coming_soon';

    // Basic email validation
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ ok: false, error: 'A valid email is required.' });
    }

    await ensureLaunchWaitlistNameColumn();
    await pool.query(
      `INSERT INTO launch_waitlist
         (email, name, ref_code, sovereign_score, monthly_income, liquid_reserves, fixed_expenses, total_debt, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (LOWER(email)) DO UPDATE SET
         name            = COALESCE(EXCLUDED.name, launch_waitlist.name),
         ref_code        = COALESCE(EXCLUDED.ref_code, launch_waitlist.ref_code),
         sovereign_score = COALESCE(EXCLUDED.sovereign_score, launch_waitlist.sovereign_score),
         monthly_income  = COALESCE(EXCLUDED.monthly_income, launch_waitlist.monthly_income),
         liquid_reserves = COALESCE(EXCLUDED.liquid_reserves, launch_waitlist.liquid_reserves),
         fixed_expenses  = COALESCE(EXCLUDED.fixed_expenses, launch_waitlist.fixed_expenses),
         total_debt      = COALESCE(EXCLUDED.total_debt, launch_waitlist.total_debt),
         source          = COALESCE(EXCLUDED.source, launch_waitlist.source)`,
      [email, name, ref_code, sovereign_score, monthly_income, liquid_reserves, fixed_expenses, total_debt, source]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('[LaunchWaitlist] Error:', err.message);
    return res.status(500).json({ ok: false, error: 'Server error — please try again.' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── AUTH ROUTES ──────────────────────────────────────────
// ═══════════════════════════════════════════════════════════

const PASSWORD_MIN_LENGTH = 10;
const BCRYPT_ROUNDS = 12;

function validatePassword(password) {
  const errors = [];
  if (!password || password.length < PASSWORD_MIN_LENGTH) {
    errors.push(`Password must be at least ${PASSWORD_MIN_LENGTH} characters`);
  }
  if (!/[a-zA-Z]/.test(password)) {
    errors.push('Password must contain at least 1 letter');
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least 1 number');
  }
  return { valid: errors.length === 0, errors };
}

// Seed default allocations for a new user
async function seedUserAllocations(client, userId) {
  const categories = await client.query('SELECT id, default_percentage FROM categories ORDER BY sort_order');
  for (const cat of categories.rows) {
    await client.query(
      `INSERT INTO user_allocations (user_id, category_id, percentage) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, category_id) DO NOTHING`,
      [userId, cat.id, cat.default_percentage]
    );
  }
}

// ═══════════════════════════════════════════════════════════
// ─── SINGLE SOURCE OF TRUTH: PRO ACCESS ─────────────────
// ═══════════════════════════════════════════════════════════
// ALL Pro access checks MUST use these functions.
// DO NOT inline Pro logic anywhere else in this file.
// Previous bugs: #86587, #87049, #109046, #141889, #154484

const CREATOR_EMAIL = (process.env.CREATOR_EMAIL || 'owner@example.com').toLowerCase();

// ─── TWO-TIER ALLOWLIST ──────────────────────────────────────────────────────
// Tier 1: Admin — chris.finrev@gmail.com only. Full admin panel, all controls.
// Tier 2: Owner — ecci2760@gmail.com, ecci2760f@gmail.com, dianes3cps@gmail.com.
//          Sovereign feature access for free. NO admin panel. NO affiliate eligibility.
//
// ADMIN_EMAILS env var: canonical source for admin-tier accounts.
// OWNER_EMAILS env var: canonical source for owner-tier accounts.

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'chris.finrev@gmail.com')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);

const OWNER_EMAILS = (process.env.OWNER_EMAILS || process.env.FUTURE_GEN_EMAILS || 'ecci2760@gmail.com,ecci2760f@gmail.com,dianes3cps@gmail.com')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);

// Legacy alias — callers that still reference FUTURE_GEN_EMAILS get OWNER_EMAILS
const FUTURE_GEN_EMAILS = OWNER_EMAILS;

function isAdminEmail(email) {
  return !!(email && ADMIN_EMAILS.includes(email.toLowerCase()));
}

function isPrivilegedAdminEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return false;
  return normalized === CREATOR_EMAIL || isAdminEmail(normalized) || isFounderAdminEmail(normalized);
}

function requestIsAdmin(req) {
  const bodyEmail = req && req.body && req.body.adminEmail;
  const session = req && req.session;
  const sessionEmail = session && (session.email || (session.user && session.user.email));
  return isPrivilegedAdminEmail(bodyEmail) || isPrivilegedAdminEmail(sessionEmail);
}

function isOwnerEmail(email) {
  return !!(email && OWNER_EMAILS.includes(email.toLowerCase()));
}

// Legacy alias — same check, kept for backward compatibility
function isFutureGenEmail(email) {
  return isOwnerEmail(email);
}

// NDA/Beta agreement is required for ALL pre-launch accounts (except creator).
// Launch date for NDA purposes: June 30, 2026 (when public beta ends).
const NDA_LAUNCH_DATE = process.env.NDA_LAUNCH_DATE
  ? new Date(process.env.NDA_LAUNCH_DATE)
  : new Date('2026-06-30T23:59:00');
const NDA_VERSION = 'v1';

// Launch date used for promo-code grace period logic.
// After this date, promo users who've been signed up >= 30 days enter a 14-day
// grace period before their Pro access is revoked.
const PROMO_LAUNCH_DATE = process.env.LAUNCH_DATE
  ? new Date(process.env.LAUNCH_DATE)
  : new Date('2026-06-30T23:59:59Z');

// Generate a unique referral code for a user.
// Format: FACTS-XXXXXX (6 random alphanumeric chars, uppercase)
async function generateUniqueReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1 to avoid confusion
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = 'FACTS-';
    for (let i = 0; i < 6; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    const existing = await pool.query('SELECT id FROM users WHERE referral_code = $1', [code]);
    if (existing.rows.length === 0) return code;
  }
  throw new Error('Failed to generate unique referral code after 20 attempts');
}

/**
 * Check if a user has Pro access.
 * Accepts either a userId (number) or a user object with {id, email, is_creator, promo_code_used, plan, paid_until}.
 * Checks: is_creator flag, email === CREATOR_EMAIL, promo code, active subscription.
 * Auto-heals: if email matches CREATOR_EMAIL but is_creator flag is false, fixes the flag.
 */
async function hasProAccess(userOrId) {
  let user;
  if (typeof userOrId === 'object' && userOrId !== null) {
    user = userOrId;
  } else {
    const result = await pool.query(
      'SELECT id, email, plan, paid_until, is_creator, promo_code_used, promo_grace_expired, trial_expires_at FROM users WHERE id = $1',
      [userOrId]
    );
    if (result.rows.length === 0) return false;
    user = result.rows[0];
  }

  let honorAdminOverride = false;
  if (user.id) {
    try {
      honorAdminOverride = await hasAdminPricingOverride(pool, user.id);
    } catch (_) { /* non-fatal */ }
  }

  if (!honorAdminOverride) {
    // 1. Creator flag set in DB
    if (user.is_creator) return true;

    // 1b. Owner email — full sovereign access, no admin rights
    if (isOwnerEmail(user.email)) return true;
  }

  // 2. Email matches CREATOR_EMAIL (belt-and-suspenders: survives flag loss)
  if (!honorAdminOverride && user.email && user.email.toLowerCase() === CREATOR_EMAIL) {
    // Auto-heal: fix the missing is_creator flag in background
    if (user.id) {
      pool.query('UPDATE users SET is_creator = true WHERE id = $1 AND is_creator = false', [user.id])
        .catch(err => console.error('Auto-heal is_creator flag failed:', err.message));
    }
    return true;
  }

  // 3. Redeemed a promo code — BUT only if the post-launch grace period hasn't expired.
  //    promo_grace_expired is set to TRUE by the daily promo-grace-manager job after
  //    the 14-day countdown runs out. Until then (or if it was never triggered) it is
  //    FALSE/null, meaning the promo still grants Pro.
  if (user.promo_code_used && !user.promo_grace_expired) return true;

  // 4. Active paid subscription
  if (user.plan === 'paid' && user.paid_until && new Date(user.paid_until) > new Date()) return true;

  // 5. Active 21-day free trial (Habitual Handshake)
  if (user.trial_expires_at && new Date(user.trial_expires_at) > new Date()) return true;

  // 6. family Pro — user is an active member of a NON-INCUBATOR family whose owner has Pro.
  //    Owner pays; all active members inherit their Pro access automatically.
  //    NOTE: Incubator sub-accounts are excluded here — they get educational (Levels 1-3) only.
  //    Use hasIncubatorSubAccess() to check educational-tier access for sub-accounts.
  if (user.id) {
    try {
      const householdRes = await pool.query(`
        SELECT 1
        FROM household_members hm
        JOIN households h ON h.id = hm.household_id
        JOIN users owner ON owner.id = h.owner_id
        WHERE hm.user_id = $1
          AND hm.status = 'active'
          AND hm.broke_away_at IS NULL
          AND h.is_incubator = false
          AND owner.id != $1
          AND owner.plan = 'paid'
          AND owner.paid_until > NOW()
        LIMIT 1
      `, [user.id]);
      if (householdRes.rows.length > 0) return true;
    } catch (e) {
      // Non-fatal: if family lookup fails, fall through to free
    }
  }

  // 7. Waived Founders and Prime 100 members retain free Pro access
  //    while they have fewer than three lifetime reconciliation strikes.
  if (user.id && !honorAdminOverride) {
    try {
      if (await require('./lib/affiliateCommissionWaiver').isWaivedUser(pool, user.id)) return true;
    } catch (e) {
      console.warn('[ProAccess] Waiver check failed:', e.code || e.message);
    }
  }

  return false;
}

/**
 * Check if a user is an active Family Incubator sub-account.
 * Sub-accounts get educational access (Levels 1–3) only — NOT full Pro.
 * Returns true if:
 *   - User is an active, non-broken-away sub-account of an incubator family
 *   - The head of family has an active Pro subscription
 *
 * Returns false once the sub-account breaks away (they then need their own Pro sub).
 */
async function hasIncubatorSubAccess(userId) {
  try {
    const res = await pool.query(`
      SELECT 1
      FROM household_members hm
      JOIN households h ON h.id = hm.household_id
      JOIN users head ON head.id = h.owner_id
      WHERE hm.user_id = $1
        AND hm.status = 'active'
        AND hm.is_sub_account = true
        AND hm.broke_away_at IS NULL
        AND h.is_incubator = true
        AND head.plan = 'paid'
        AND head.paid_until > NOW()
        AND head.id != $1
      LIMIT 1
    `, [userId]);
    return res.rows.length > 0;
  } catch (e) {
    return false;
  }
}

/**
 * ── PRODUCT TIER HELPERS ──────────────────────────────────────────────────────
 *
 * Maps the 5-tier product structure to the existing pricing_tier column.
 *
 * Tier hierarchy (ascending):
 *   free → pro → business → elite → sovereign
 */

const { hasAdminPricingOverride } = require('./lib/adminTierOverride');
const { normalizePricingTier } = require('./lib/pricingTierCatalog');

async function productTierUsesStoredPricingTier(userId, userRow) {
  if (!userId) return false;
  try {
    return await hasAdminPricingOverride(pool, userId);
  } catch (_) {
    return false;
  }
}

/**
 * Return the simplified product tier for a user.
 * Returns: 'free' | 'pro' | 'business' | 'elite' | 'sovereign'
 */
async function getUserProductTier(userId) {
  try {
    const res = await pool.query(
      'SELECT id, pricing_tier, plan, paid_until, is_creator, email FROM users WHERE id = $1',
      [userId]
    );
    if (res.rows.length === 0) return 'free';
    const u = res.rows[0];
    const honorStored = await productTierUsesStoredPricingTier(userId, u);
    if (!honorStored) {
      if (u.is_creator) return 'sovereign'; // Creator gets full access
      if (isOwnerEmail(u.email)) return 'sovereign'; // Owner gets full access, no admin rights
    }
    const pt = normalizePricingTier(u.pricing_tier || 'none');
    if (pt === 'sovereign_executive') return 'sovereign';
    if (pt === 'tfr_elite') return 'elite';
    if (pt === 'business_core' || pt === 'business_bundle') return 'business';
    if (pt === 'tfr_pro' || pt === 'individual_pro') return 'pro';
    if (!honorStored && await require('./lib/affiliateCommissionWaiver').isWaivedUser(pool, userId)) return 'pro';
    return 'free';
  } catch (e) {
    return 'free';
  }
}

/**
 * Check if user has Business tier or higher (Levels 7-9).
 * Returns true for: business_core, business_bundle, tfr_elite, sovereign_executive, is_creator
 */
async function hasBusinessAccess(userId) {
  try {
    const res = await pool.query(
      'SELECT id, pricing_tier, plan, paid_until, is_creator, email FROM users WHERE id = $1',
      [userId]
    );
    if (res.rows.length === 0) return false;
    const u = res.rows[0];
    const honorStored = await productTierUsesStoredPricingTier(userId, u);
    if (!honorStored) {
      if (u.is_creator) return true;
      if (isOwnerEmail(u.email)) return true;
    }
    const pt = normalizePricingTier(u.pricing_tier || 'none');
    if (!['business_core','business_bundle','tfr_elite','sovereign_executive'].includes(pt)) return false;
    // Must have active subscription
    if (u.plan === 'paid' && u.paid_until && new Date(u.paid_until) > new Date()) return true;
    return false;
  } catch (e) { return false; }
}

/**
 * Check if user has Elite Pro tier or higher (Levels 10-12).
 * Returns true for: tfr_elite, sovereign_executive, is_creator
 */
async function hasEliteAccess(userId) {
  try {
    const res = await pool.query(
      'SELECT id, pricing_tier, plan, paid_until, is_creator, email FROM users WHERE id = $1',
      [userId]
    );
    if (res.rows.length === 0) return false;
    const u = res.rows[0];
    const honorStored = await productTierUsesStoredPricingTier(userId, u);
    if (!honorStored) {
      if (u.is_creator) return true;
      if (isOwnerEmail(u.email)) return true;
    }
    const pt = normalizePricingTier(u.pricing_tier || 'none');
    if (!['tfr_elite','sovereign_executive'].includes(pt)) return false;
    if (u.plan === 'paid' && u.paid_until && new Date(u.paid_until) > new Date()) return true;
    return false;
  } catch (e) { return false; }
}

/**
 * Check if user has Sovereign Executive tier.
 * Returns true for: sovereign_executive, is_creator
 */
async function hasSovereignAccess(userId) {
  try {
    const res = await pool.query(
      'SELECT id, pricing_tier, plan, paid_until, is_creator, email FROM users WHERE id = $1',
      [userId]
    );
    if (res.rows.length === 0) return false;
    const u = res.rows[0];
    const honorStored = await productTierUsesStoredPricingTier(userId, u);
    if (!honorStored) {
      if (u.is_creator) return true;
      if (isOwnerEmail(u.email)) return true;
    }
    const pt = normalizePricingTier(u.pricing_tier || 'none');
    if (pt !== 'sovereign_executive') return false;
    // Sovereign is a lifetime purchase — no paid_until check needed (but keep plan check)
    // It may be set as plan='paid' with a far-future paid_until, or handled separately.
    // We trust pricing_tier = sovereign_executive as authoritative.
    return true;
  } catch (e) { return false; }
}

/**
 * Check if a user's credit gate has been satisfied for Pro upgrade.
 * Returns: { required: bool, satisfied: bool, status: string }
 */
async function checkCreditGate(userId) {
  try {
    const res = await pool.query(
      'SELECT credit_gate_status, email FROM users WHERE id = $1',
      [userId]
    );
    if (res.rows.length === 0) return { required: false, satisfied: false, status: 'unknown' };
    // Creator and owner emails are exempt from credit gate
    if (isOwnerEmail(res.rows[0].email) || (res.rows[0].email || '').toLowerCase() === CREATOR_EMAIL) {
      return { required: false, satisfied: true, status: 'not_required' };
    }
    const status = res.rows[0].credit_gate_status || 'pending';
    const satisfied = ['uploaded', 'waived'].includes(status);
    return { required: status !== 'not_required', satisfied, status };
  } catch (e) {
    return { required: false, satisfied: true, status: 'error' };
  }
}

// ── END PRODUCT TIER HELPERS ──────────────────────────────────────────────────

/**
 * Check if a user is the creator.
 * Accepts either a userId (number) or a user object.
 */
async function isCreator(userOrId) {
  let user;
  if (typeof userOrId === 'object' && userOrId !== null) {
    user = userOrId;
  } else {
    const result = await pool.query(
      'SELECT id, email, is_creator FROM users WHERE id = $1',
      [userOrId]
    );
    if (result.rows.length === 0) return false;
    user = result.rows[0];
  }
  if (user.is_creator) return true;
  const email = user.email && String(user.email).toLowerCase();
  if (!email) return false;
  if (email === CREATOR_EMAIL) return true;
  if (isFounderAdminEmail(email)) return true;
  return isAdminEmail(email);
}

/**
 * Build standard Pro status fields for API responses.
 * Call hasProAccess() first, then pass the result here.
 */
function buildProResponse(user, hasPro) {
  if (!user) {
    return { plan: hasPro ? 'paid' : 'free', paid_until: null, is_creator: false, has_pro: !!hasPro };
  }
  return {
    plan: hasPro ? 'paid' : 'free',
    paid_until: user.paid_until || null,
    is_creator: user.is_creator || (user.email && user.email.toLowerCase() === CREATOR_EMAIL) || false,
    has_pro: hasPro
  };
}

/**
 * Calculate the promo code grace period status for a user.
 *
 * Returns: { active: bool, expired: bool, daysRemaining: number|null }
 *
 * active=true  → countdown is live, show banner
 * expired=true → grace ended, Pro revoked (promo_grace_expired already set in DB)
 * daysRemaining → days left (0 = last day, null = not started yet)
 *
 * This is purely a display helper; actual Pro-gate enforcement is done by
 * hasProAccess() checking promo_grace_expired.
 */
function calculatePromoGraceStatus(user) {
  // Only applies to promo code users who are not creators
  if (!user.promo_code_used || user.is_creator) {
    return { active: false, expired: false, daysRemaining: null };
  }

  // Already has an active paid subscription → no banner needed
  if (user.plan === 'paid' && user.paid_until && new Date(user.paid_until) > new Date()) {
    return { active: false, expired: false, daysRemaining: null };
  }

  // Cron already flipped the expired flag → downgraded
  if (user.promo_grace_expired) {
    return { active: false, expired: true, daysRemaining: 0 };
  }

  const now = new Date();

  // Before launch: no grace period yet
  if (now < PROMO_LAUNCH_DATE) {
    return { active: false, expired: false, daysRemaining: null };
  }

  // Calculate theoretical grace start:  MAX(PROMO_LAUNCH_DATE, created_at + 30 days)
  const createdAt = user.created_at ? new Date(user.created_at) : null;
  if (!createdAt) {
    return { active: false, expired: false, daysRemaining: null };
  }

  const thirtyDaysLater = new Date(createdAt.getTime() + 30 * 24 * 60 * 60 * 1000);
  const graceStart = thirtyDaysLater > PROMO_LAUNCH_DATE ? thirtyDaysLater : PROMO_LAUNCH_DATE;

  // Grace hasn't started yet (user hasn't hit 30 days post-launch)
  if (now < graceStart) {
    return { active: false, expired: false, daysRemaining: null };
  }

  // Use DB-stamped start if available (set by cron), else use calculated start
  const effectiveStart = user.promo_grace_started_at
    ? new Date(user.promo_grace_started_at)
    : graceStart;

  const msElapsed = now - effectiveStart;
  const daysElapsed = msElapsed / (1000 * 60 * 60 * 24);
  const daysRemaining = Math.max(0, Math.ceil(14 - daysElapsed));

  if (daysRemaining === 0 && daysElapsed >= 14) {
    // Grace ended but cron hasn't run yet — treat as expired for display
    return { active: false, expired: true, daysRemaining: 0 };
  }

  return { active: true, expired: false, daysRemaining };
}

/**
 * Calculate the 21-day free trial status for a user.
 * Returns: { active: bool, expired: bool, daysRemaining: number|null, planType: string|null }
 *
 * active=true  → trial is live, show countdown banner
 * expired=true → trial ended, user is on Free
 * daysRemaining → days left (1 = last day, null = no trial)
 * planType → 'individual' or 'family'
 */
function calculateTrialStatus(user) {
  // No trial started
  if (!user.trial_used) return { active: false, expired: false, daysRemaining: null, planType: null };

  // Creator accounts have permanent Pro — no trial banner
  if (user.is_creator) return { active: false, expired: false, daysRemaining: null, planType: null };
  if (user.email && user.email.toLowerCase() === CREATOR_EMAIL) {
    return { active: false, expired: false, daysRemaining: null, planType: null };
  }

  // Active paid subscription — no trial banner needed (they're already Pro)
  if (user.plan === 'paid' && user.paid_until && new Date(user.paid_until) > new Date()) {
    return { active: false, expired: false, daysRemaining: null, planType: null };
  }

  if (!user.trial_expires_at) return { active: false, expired: false, daysRemaining: null, planType: null };

  const now = new Date();
  const expiresAt = new Date(user.trial_expires_at);

  if (now >= expiresAt) {
    return { active: false, expired: true, daysRemaining: 0, planType: user.trial_plan_type || 'individual' };
  }

  const msRemaining = expiresAt - now;
  const daysRemaining = Math.max(1, Math.ceil(msRemaining / (1000 * 60 * 60 * 24)));

  return { active: true, expired: false, daysRemaining, planType: user.trial_plan_type || 'individual' };
}



// POST /api/disclaimer/tool-acknowledge
// Logs when a user acknowledges the pre-tool disclaimer on financial tool pages
app.post('/api/disclaimer/tool-acknowledge', async (req, res) => {
  try {
    const userId = req.session?.userId || null;
    const { page, acknowledged_at } = req.body;

    await pool.query(
      `INSERT INTO disclaimer_acceptances (user_id, acceptance_type, page, ip_address, user_agent, accepted_at)
       VALUES ($1, 'tool_acknowledge', $2, $3, $4, COALESCE($5::timestamptz, NOW()))`,
      [
        userId,
        (page || '').substring(0, 255),
        req.ip || req.connection?.remoteAddress || null,
        (req.headers['user-agent'] || '').substring(0, 500),
        acknowledged_at || null
      ]
    );

    res.json({ success: true });
  } catch (err) {
    // Non-fatal — don't break the user experience
    console.error('[Disclaimer] tool-acknowledge error:', err.message);
    res.json({ success: true });
  }
});

// Auth API helpers + routes live in routes/auth.js (mounted at /api/auth)

// ─── 21-Day Free Trial Endpoints ─────────────────────────────────────────────

// POST /api/trial/activate — Start the 21-day free Pro trial (once per user)
// No credit card required. Full Pro access for 21 days.
// plan_type: 'individual' (default) | 'family'
app.post('/api/trial/activate', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { plan_type = 'individual' } = req.body;

    if (!['individual', 'family'].includes(plan_type)) {
      return res.status(400).json({ success: false, message: 'Invalid plan_type. Use "individual" or "family".' });
    }

    // Fetch user to check eligibility
    const userResult = await pool.query(
      'SELECT id, email, is_creator, plan, paid_until, trial_used, trial_expires_at FROM users WHERE id = $1',
      [userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const user = userResult.rows[0];

    // Creator/admin accounts already have permanent Pro — no trial needed
    if (user.is_creator || (user.email && user.email.toLowerCase() === CREATOR_EMAIL)) {
      return res.status(400).json({ success: false, message: 'Your account already has permanent Pro access.' });
    }

    // Already on a paid subscription — no trial needed
    if (user.plan === 'paid' && user.paid_until && new Date(user.paid_until) > new Date()) {
      return res.status(400).json({ success: false, message: 'You already have an active Pro subscription.' });
    }

    // Trial already used — prevent re-trials
    if (user.trial_used) {
      // Check if trial is still active (already running)
      if (user.trial_expires_at && new Date(user.trial_expires_at) > new Date()) {
        const msRemaining = new Date(user.trial_expires_at) - new Date();
        const daysRemaining = Math.max(1, Math.ceil(msRemaining / (1000 * 60 * 60 * 24)));
        return res.status(400).json({
          success: false,
          message: `Your trial is already active! You have ${daysRemaining} day${daysRemaining === 1 ? '' : 's'} remaining.`,
          trial_active: true,
          trial_days_remaining: daysRemaining
        });
      }
      // Trial was already used and expired
      return res.status(400).json({
        success: false,
        message: 'Your free trial has already been used. Upgrade to continue.',
        trial_expired: true
      });
    }

    // Activate trial: 21 days from now
    const trialStartedAt = new Date();
    const trialExpiresAt = new Date(trialStartedAt.getTime() + 21 * 24 * 60 * 60 * 1000);

    await pool.query(
      `UPDATE users
       SET trial_started_at = $1,
           trial_expires_at  = $2,
           trial_used        = true,
           trial_plan_type   = $3,
           updated_at        = NOW()
       WHERE id = $4`,
      [trialStartedAt.toISOString(), trialExpiresAt.toISOString(), plan_type, userId]
    );

    console.log(`[Trial] Activated ${plan_type} trial for user ${userId} — expires ${trialExpiresAt.toISOString()}`);

    res.json({
      success: true,
      message: 'Your 21-day free Pro trial has started! Enjoy full access.',
      trial_active: true,
      trial_days_remaining: 21,
      trial_expires_at: trialExpiresAt.toISOString(),
      trial_plan_type: plan_type
    });

  } catch (err) {
    console.error('[Trial] Error activating trial:', err.message);
    res.status(500).json({ success: false, message: 'Failed to activate trial. Please try again.' });
  }
});

// GET /api/trial/status — Check current user's trial status
app.get('/api/trial/status', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, plan, paid_until, is_creator, email, trial_used, trial_started_at, trial_expires_at, trial_plan_type FROM users WHERE id = $1',
      [req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    const user = result.rows[0];
    const trialStatus = calculateTrialStatus(user);

    res.json({
      success: true,
      trial_used: user.trial_used || false,
      trial_active: trialStatus.active,
      trial_expired: trialStatus.expired,
      trial_days_remaining: trialStatus.daysRemaining,
      trial_plan_type: trialStatus.planType,
      trial_expires_at: user.trial_expires_at || null
    });
  } catch (err) {
    console.error('[Trial] Error fetching trial status:', err.message);
    res.status(500).json({ success: false, message: 'Failed to fetch trial status.' });
  }
});

// [Phase5] business-pro → routes/business.js


























































































































































































































































































































































































































// ─────────────────────────────────────────────────────────────────────────────



// ═══════════════════════════════════════════════════════════
// ─── CATEGORIES (per-user allocations) ───────────────────
// ═══════════════════════════════════════════════════════════

// Six FACTS buckets. Used when the categories table is empty and as slug aliases
// so one-time / permanent saves still resolve on older schemas.
// [Phase2] allocations → routes/allocations.js










































































































































































































































































































































































































































































































// ─── SUBCATEGORIES → routes/subcategories.js (mounted above) ───

// ─── TRANSACTIONS (per-user) ──────────────────────────────
// [Phase2] transactions+bills → routes/transactions.js + routes/bills.js









































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































// [Phase3] debt → routes/debt.js






















































































































































































































































































































































































































































































































































// [Phase4] gift-cards → routes/giftCards.js


















































































































































































































































































// [Phase3] loans + credit-cards → routes/loans.js























































































































































// ═══════════════════════════════════════════════════════════
// ─── CREDIT SCORES ─────────────────────────────────────────
// ═══════════════════════════════════════════════════════════

// Get all credit score entries for user
app.get('/api/credit-scores', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT *, score_date::text AS score_date FROM credit_scores WHERE user_id = $1 ORDER BY score_date DESC, created_at DESC',
      [req.userId]
    );
    res.json({ credit_scores: result.rows });
  } catch (err) {
    console.error('GET /api/credit-scores error:', err.message);
    res.status(500).json({ error: 'Failed to fetch credit scores' });
  }
});

// Get latest score per bureau for user (summary endpoint)
app.get('/api/credit-scores/latest-by-bureau', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT ON (bureau) *, score_date::text AS score_date
       FROM credit_scores
       WHERE user_id = $1 AND bureau IN ('transunion', 'equifax', 'experian')
       ORDER BY bureau, score_date DESC, created_at DESC`,
      [req.userId]
    );
    const byBureau = {};
    for (const row of result.rows) {
      byBureau[row.bureau] = row;
    }
    res.json({ bureaus: byBureau });
  } catch (err) {
    console.error('GET /api/credit-scores/latest-by-bureau error:', err.message);
    res.status(500).json({ error: 'Failed to fetch bureau scores' });
  }
});

// Add a credit score entry
app.post('/api/credit-scores', requireAuth, async (req, res) => {
  try {
    const { score, score_date, source, notes, bureau } = req.body;
    if (!score || isNaN(score) || score < 300 || score > 850) {
      return res.status(400).json({ error: 'Score must be between 300 and 850' });
    }
    const validBureaus = ['transunion', 'equifax', 'experian'];
    const bureauVal = bureau && validBureaus.includes(bureau) ? bureau : null;
    const dateVal = score_date || new Date().toISOString().slice(0, 10);
    const sourceVal = source || (bureauVal || 'manual');
    const result = await pool.query(
      `INSERT INTO credit_scores (user_id, score, score_date, source, notes, bureau)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *, score_date::text AS score_date`,
      [req.userId, parseInt(score), dateVal, sourceVal, notes || null, bureauVal]
    );
    res.json({ credit_score: result.rows[0] });
  } catch (err) {
    console.error('POST /api/credit-scores error:', err.message);
    res.status(500).json({ error: 'Failed to add credit score' });
  }
});

// Delete a credit score entry
app.delete('/api/credit-scores/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM credit_scores WHERE id = $1 AND user_id = $2 RETURNING *',
      [parseInt(req.params.id), req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ deleted: result.rows[0] });
  } catch (err) {
    console.error('DELETE /api/credit-scores/:id error:', err.message);
    res.status(500).json({ error: 'Failed to delete credit score' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── BROKERAGE ACCOUNTS ───────────────────────────────────
// ═══════════════════════════════════════════════════════════

// Get all brokerage accounts
// [Phase4] brokerage-accounts/quotes/all-accounts → routes/investments.js (+ accounts/all → vault)





















































































































































































































































































































































// ═══════════════════════════════════════════════════════════
// ─── BANK ACCOUNT SOURCE TRACKING ────────────────────────
// ═══════════════════════════════════════════════════════════

// [Phase4] bank-accounts → routes/vault.js















































































































































































































































































































































































































































































































































// ═══════════════════════════════════════════════════════════
// ─── FINANCIAL FREEDOM CALCULATOR (PRO FEATURE) ───────────
// ═══════════════════════════════════════════════════════════

// Get FI Calculator data for user
app.get('/api/fi-calculator', requireAuth, async (req, res) => {
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Financial Freedom Calculator is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const userId = req.userId;
    const result = await pool.query(`
      SELECT *
      FROM financial_freedom
      WHERE user_id = $1
    `, [userId]);

    // If no data exists, return null (user hasn't set up calculator yet)
    if (result.rows.length === 0) {
      return res.json({ data: null });
    }

    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('GET /api/fi-calculator error:', err.message);
    res.status(500).json({ error: 'Failed to fetch FI Calculator data' });
  }
});

// Save/Update FI Calculator data
app.post('/api/fi-calculator', requireAuth, async (req, res) => {
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Financial Freedom Calculator is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const userId = req.userId;
    const {
      current_age,
      target_freedom_age,
      monthly_expenses,
      current_savings,
      monthly_savings_rate,
      expected_return_rate = 7.0,
      inflation_rate = 3.0
    } = req.body;

    // Validation
    if (current_age == null || target_freedom_age == null || monthly_expenses == null ||
        current_savings == null || monthly_savings_rate == null) {
      return res.status(400).json({
        error: 'Missing required fields: current_age, target_freedom_age, monthly_expenses, current_savings, monthly_savings_rate'
      });
    }

    if (current_age < 0 || target_freedom_age < 0 || monthly_expenses < 0 ||
        current_savings < 0 || monthly_savings_rate < 0) {
      return res.status(400).json({
        error: 'All values must be non-negative'
      });
    }

    if (target_freedom_age <= current_age) {
      return res.status(400).json({
        error: 'Target freedom age must be greater than current age'
      });
    }

    // Upsert (insert or update if exists)
    const result = await pool.query(`
      INSERT INTO financial_freedom (
        user_id, current_age, target_freedom_age, monthly_expenses,
        current_savings, monthly_savings_rate, expected_return_rate, inflation_rate
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (user_id)
      DO UPDATE SET
        current_age = EXCLUDED.current_age,
        target_freedom_age = EXCLUDED.target_freedom_age,
        monthly_expenses = EXCLUDED.monthly_expenses,
        current_savings = EXCLUDED.current_savings,
        monthly_savings_rate = EXCLUDED.monthly_savings_rate,
        expected_return_rate = EXCLUDED.expected_return_rate,
        inflation_rate = EXCLUDED.inflation_rate,
        updated_at = NOW()
      RETURNING *
    `, [userId, current_age, target_freedom_age, monthly_expenses, current_savings,
        monthly_savings_rate, expected_return_rate, inflation_rate]);

    res.json({ data: result.rows[0] });
  } catch (err) {
    console.error('POST /api/fi-calculator error:', err.message);
    res.status(500).json({ error: 'Failed to save FI Calculator data' });
  }
});

// Calculate FI projections (free users can calculate their FI number; Pro gates detailed roadmap in UI)
app.post('/api/fi-calculator/calculate', requireAuth, async (req, res) => {
  try {
    const {
      current_age,
      target_freedom_age,
      monthly_expenses,
      current_savings,
      monthly_savings_rate,
      expected_return_rate = 7.0,
      inflation_rate = 3.0
    } = req.body;

    // Validation
    if (current_age == null || target_freedom_age == null || monthly_expenses == null ||
        current_savings == null || monthly_savings_rate == null) {
      return res.status(400).json({
        error: 'Missing required fields'
      });
    }

    // Calculate FI metrics
    const calculations = calculateFIProjections({
      currentAge: parseFloat(current_age),
      targetFreedomAge: parseFloat(target_freedom_age),
      monthlyExpenses: parseFloat(monthly_expenses),
      currentSavings: parseFloat(current_savings),
      monthlySavingsRate: parseFloat(monthly_savings_rate),
      expectedReturnRate: parseFloat(expected_return_rate) / 100,
      inflationRate: parseFloat(inflation_rate) / 100
    });

    res.json(calculations);
  } catch (err) {
    console.error('POST /api/fi-calculator/calculate error:', err.message);
    res.status(500).json({ error: 'Failed to calculate FI projections' });
  }
});

/**
 * Calculate Financial Freedom projections
 * @param {Object} params - FI calculation parameters
 * @returns {Object} - FI metrics and projections
 */
function calculateFIProjections(params) {
  const {
    currentAge,
    targetFreedomAge,
    monthlyExpenses,
    currentSavings,
    monthlySavingsRate,
    expectedReturnRate,
    inflationRate
  } = params;

  // FI Number = Annual expenses × 25 (4% rule)
  const annualExpenses = monthlyExpenses * 12;
  const fiNumber = annualExpenses * 25;

  // Current progress
  const currentProgress = currentSavings / fiNumber;
  const currentProgressPercent = Math.min(currentProgress * 100, 100);

  // Calculate months until FI based on compound growth
  const monthlyReturnRate = expectedReturnRate / 12;
  const realReturnRate = (1 + monthlyReturnRate) / (1 + inflationRate / 12) - 1;

  let savings = currentSavings;
  let month = 0;
  const projectionSchedule = [];
  const MAX_MONTHS = 600; // 50 years max

  // Generate monthly projections
  while (savings < fiNumber && month < MAX_MONTHS) {
    month++;

    // Apply real return (adjusted for inflation)
    savings = savings * (1 + realReturnRate);

    // Add monthly contribution
    savings += monthlySavingsRate;

    // Record every 12 months for the chart
    if (month % 12 === 0 || savings >= fiNumber) {
      const age = currentAge + (month / 12);
      projectionSchedule.push({
        month: month,
        age: Math.round(age * 10) / 10,
        year: Math.floor(month / 12),
        savings: Math.round(savings * 100) / 100,
        fiNumber: Math.round(fiNumber * 100) / 100,
        progress: Math.min((savings / fiNumber) * 100, 100)
      });
    }

    // Exit if we've reached FI
    if (savings >= fiNumber) {
      break;
    }
  }

  // Calculate FI date
  const monthsUntilFI = month < MAX_MONTHS ? month : null;
  const yearsUntilFI = monthsUntilFI ? monthsUntilFI / 12 : null;
  const fiAge = yearsUntilFI ? currentAge + yearsUntilFI : null;
  const daysUntilFI = monthsUntilFI ? Math.ceil(monthsUntilFI * 30.44) : null;

  // Will they reach FI by target age?
  const willReachByTarget = fiAge && fiAge <= targetFreedomAge;

  return {
    fiNumber: Math.round(fiNumber * 100) / 100,
    currentSavings: Math.round(currentSavings * 100) / 100,
    currentProgress: Math.round(currentProgressPercent * 100) / 100,
    monthsUntilFI: monthsUntilFI,
    yearsUntilFI: yearsUntilFI ? Math.round(yearsUntilFI * 10) / 10 : null,
    daysUntilFI: daysUntilFI,
    projectedFIAge: fiAge ? Math.round(fiAge * 10) / 10 : null,
    willReachByTarget: willReachByTarget,
    projectionSchedule: projectionSchedule,
    status: monthsUntilFI === null ? 'unreachable' : (willReachByTarget ? 'on_track' : 'behind')
  };
}

// [Phase5] family FI calc → routes/family.js
























































































































































































































































// ─── DASHBOARD STATS (per-user) ────────────────────────────
const { sanitizeNumber, loadTransactionColumns, moneyExpression } = require('./lib/transaction-columns');

app.get('/api/dashboard', requireAuth, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query("SET statement_timeout = '8000'");
    const userId = req.userId;
    const txnCols = await loadTransactionColumns(client);
    const money = moneyExpression(txnCols, '');

    const totals = await client.query(`
      SELECT
        COALESCE(SUM(CASE WHEN type = 'income' THEN ${money} ELSE 0 END), 0) as total_income,
        COALESCE(SUM(CASE WHEN type = 'expense' THEN ${money} ELSE 0 END), 0) as total_expenses
      FROM transactions
      WHERE user_id = $1
    `, [userId]);

    const totalIncome = sanitizeNumber(totals.rows[0] && totals.rows[0].total_income);
    const totalExpenses = sanitizeNumber(totals.rows[0] && totals.rows[0].total_expenses);
    const netBalance = totalIncome - totalExpenses;
    var savedIncome = totalIncome;
    var savedExpenses = totalExpenses;
    var savedNet = netBalance;

    const categoryStats = await client.query(`
      WITH expense_by_category AS (
        -- Non-split expenses (direct category_id)
        SELECT category_id, SUM(amount) as spent
        FROM transactions
        WHERE user_id = $1 AND type = 'expense' AND (is_split = FALSE OR is_split IS NULL)
        GROUP BY category_id
        UNION ALL
        -- Split expenses (via transaction_allocations with stored amount)
        SELECT ta.category_id, SUM(ta.amount) as spent
        FROM transaction_allocations ta
        JOIN transactions t ON t.id = ta.transaction_id
        WHERE t.user_id = $1 AND t.type = 'expense' AND t.is_split = TRUE
        GROUP BY ta.category_id
      ),
      income_alloc_by_cat AS (
        -- Actual dollars set aside per category from income allocation snapshots
        SELECT ta.category_id, SUM(t.amount * ta.percentage / 100.0) as set_aside
        FROM transaction_allocations ta
        JOIN transactions t ON t.id = ta.transaction_id
        WHERE t.user_id = $1 AND t.type = 'income'
        GROUP BY ta.category_id
      ),
      unallocated_income_total AS (
        -- Income transactions without allocation snapshots (legacy)
        SELECT COALESCE(SUM(t.amount), 0) as total
        FROM transactions t
        WHERE t.user_id = $1 AND t.type = 'income'
          AND NOT EXISTS (
            SELECT 1 FROM transaction_allocations ta WHERE ta.transaction_id = t.id
          )
      )
      SELECT
        c.id, c.name, c.slug, c.color, c.icon,
        COALESCE(ua.percentage, ac.percentage) as target_percentage,
        COALESCE(SUM(ebc.spent), 0) as spent,
        COALESCE(iac.set_aside, 0)
          + ((SELECT total FROM unallocated_income_total) * COALESCE(ua.percentage, ac.percentage) / 100.0)
          as actual_set_aside
      FROM categories c
      JOIN allocation_config ac ON ac.category_id = c.id
      LEFT JOIN user_allocations ua ON ua.category_id = c.id AND ua.user_id = $1
      LEFT JOIN expense_by_category ebc ON ebc.category_id = c.id
      LEFT JOIN income_alloc_by_cat iac ON iac.category_id = c.id
      GROUP BY c.id, c.name, c.slug, c.color, c.icon, ua.percentage, ac.percentage, iac.set_aside
      ORDER BY c.sort_order
    `, [userId]);

    const subcategoryStats = await client.query(`
      SELECT
        t.category_id,
        t.subcategory,
        SUM(t.amount) as spent,
        COUNT(t.id) as transaction_count
      FROM transactions t
      WHERE t.user_id = $1 AND t.type = 'expense' AND t.subcategory IS NOT NULL AND t.subcategory != ''
        AND (t.is_split = FALSE OR t.is_split IS NULL)
      GROUP BY t.category_id, t.subcategory
      ORDER BY t.category_id, spent DESC
    `, [userId]);

    const categories = categoryStats.rows.map(cat => {
      const allocated = (sanitizeNumber(cat.target_percentage) / 100) * totalIncome;
      const actualSetAside = sanitizeNumber(cat.actual_set_aside);
      const spent = sanitizeNumber(cat.spent);

      const catSubcategories = subcategoryStats.rows
        .filter(s => s.category_id === cat.id)
        .map(s => ({
          name: s.subcategory,
          spent: sanitizeNumber(s.spent).toFixed(2),
          transaction_count: parseInt(s.transaction_count),
          percentage: spent > 0 ? ((sanitizeNumber(s.spent) / spent) * 100).toFixed(1) : '0.0'
        }));

      return {
        ...cat,
        allocated: allocated.toFixed(2),
        actual_set_aside: actualSetAside.toFixed(2),
        spent: spent.toFixed(2),
        remaining: (actualSetAside - spent).toFixed(2),
        usage_percent: actualSetAside > 0 ? Math.min(100, (spent / actualSetAside * 100)).toFixed(1) : '0.0',
        subcategories: catSubcategories
      };
    });

    const recent = await client.query(`
      SELECT t.*, c.name as category_name, c.slug as category_slug,
             c.color as category_color, c.icon as category_icon,
             COALESCE(ba.name, bra.name) as bank_account_name
      FROM transactions t
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN bank_accounts ba ON ba.id = t.bank_account_id
      LEFT JOIN brokerage_accounts bra ON bra.id = t.brokerage_account_id
      WHERE t.user_id = $1
      ORDER BY t.transaction_date DESC, t.created_at DESC
      LIMIT 10
    `, [userId]);

    // Attach allocation snapshots for income transactions and split expenses in recent list
    const recentAllocIds = recent.rows.filter(t => t.type === 'income' || t.is_split).map(t => t.id);
    let recentAllocMap = {};
    if (recentAllocIds.length > 0) {
      const recentAllocResult = await client.query(`
        SELECT ta.transaction_id, ta.percentage, ta.amount,
               c.name as category_name, c.slug as category_slug, c.color as category_color
        FROM transaction_allocations ta
        JOIN categories c ON c.id = ta.category_id
        WHERE ta.transaction_id = ANY($1)
        ORDER BY ta.transaction_id, c.sort_order
      `, [recentAllocIds]);
      for (const row of recentAllocResult.rows) {
        if (!recentAllocMap[row.transaction_id]) recentAllocMap[row.transaction_id] = [];
        recentAllocMap[row.transaction_id].push({
          category_name: row.category_name,
          category_slug: row.category_slug,
          category_color: row.category_color,
          percentage: parseFloat(row.percentage),
          amount: row.amount ? parseFloat(row.amount) : null
        });
      }
    }
    const recentWithAllocs = recent.rows.map(t => ({
      ...t,
      // Normalize transaction_date to YYYY-MM-DD string (pg returns Date objects for DATE columns)
      transaction_date: t.transaction_date
        ? (t.transaction_date instanceof Date
            ? t.transaction_date.toISOString().split('T')[0]
            : String(t.transaction_date).split('T')[0])
        : null,
      allocations: (t.type === 'income' || t.is_split) ? (recentAllocMap[t.id] || []) : undefined
    }));

    return res.status(200).json({
      success: true,
      total_income: totalIncome.toFixed(2),
      total_expenses: totalExpenses.toFixed(2),
      net_balance: netBalance.toFixed(2),
      categories,
      recent_transactions: recentWithAllocs
    });
  } catch (error) {
    console.error("Dashboard Fetch Error:", error);
    if (!res.headersSent && typeof savedIncome === 'number') {
      return res.status(200).json({
        success: true,
        total_income: savedIncome.toFixed(2),
        total_expenses: savedExpenses.toFixed(2),
        net_balance: savedNet.toFixed(2),
        categories: [],
        recent_transactions: []
      });
    }
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        error: "Internal Server Error",
        total_income: "0.00",
        total_expenses: "0.00",
        net_balance: "0.00",
        categories: [],
        recent_transactions: []
      });
    }
  } finally {
    if (client) {
      try { await client.query("RESET statement_timeout"); } catch (resetErr) {
        console.error("Dashboard Fetch Error:", resetErr);
      }
      try { client.release(); } catch (releaseErr) {
        console.error("Dashboard Fetch Error:", releaseErr);
      }
    }
  }
});

// [Phase5] family core/incubator → routes/family.js

























































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































































// POST /api/user/date-of-birth
// Set user's date of birth (required for affiliate age gate)
app.post('/api/user/date-of-birth', requireAuth, async (req, res) => {
  try {
    const { date_of_birth } = req.body;
    if (!date_of_birth) return res.status(400).json({ error: 'date_of_birth is required (YYYY-MM-DD)' });

    const dob = new Date(date_of_birth);
    if (isNaN(dob.getTime())) return res.status(400).json({ error: 'Invalid date format. Use YYYY-MM-DD' });
    if (dob > new Date()) return res.status(400).json({ error: 'Date of birth cannot be in the future' });

    // Don't allow DOB that would make person >120 years old
    const minDate = new Date();
    minDate.setFullYear(minDate.getFullYear() - 120);
    if (dob < minDate) return res.status(400).json({ error: 'Invalid date of birth' });

    await pool.query(
      'UPDATE users SET date_of_birth = $1 WHERE id = $2',
      [date_of_birth, req.userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/user/date-of-birth error:', err.message);
    res.status(500).json({ error: 'Failed to save date of birth' });
  }
});

// GET /api/user/affiliate-age-status
// Check if current user is 18+ and affiliate-eligible
app.get('/api/user/affiliate-age-status', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT date_of_birth, affiliate_curriculum_completed, affiliate_usage_milestones_completed
       FROM users WHERE id = $1`,
      [req.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const user = result.rows[0];
    let is18 = false;
    let daysUntil18 = null;

    if (user.date_of_birth) {
      const dob = new Date(user.date_of_birth);
      const eighteenth = new Date(dob);
      eighteenth.setFullYear(eighteenth.getFullYear() + 18);
      const now = new Date();
      is18 = now >= eighteenth;
      if (!is18) {
        daysUntil18 = Math.ceil((eighteenth - now) / (1000 * 60 * 60 * 24));
      }
    }

    const curriculumComplete = user.affiliate_curriculum_completed || false;
    const milestonesComplete = user.affiliate_usage_milestones_completed || false;
    const affiliateEligible = is18 && curriculumComplete && milestonesComplete;

    res.json({
      success: true,
      has_dob: !!user.date_of_birth,
      is_18_or_older: is18,
      days_until_18: daysUntil18,
      curriculum_completed: curriculumComplete,
      milestones_completed: milestonesComplete,
      affiliate_eligible: affiliateEligible,
      unlock_requirements: {
        age_met: is18,
        curriculum_met: curriculumComplete,
        milestones_met: milestonesComplete
      }
    });
  } catch (err) {
    console.error('GET /api/user/affiliate-age-status error:', err.message);
    res.status(500).json({ error: 'Failed to check age status' });
  }
});

// POST /api/user/complete-curriculum
// Mark financial literacy curriculum as completed (admin or auto-trigger)
app.post('/api/user/complete-curriculum', requireAuth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE users SET affiliate_curriculum_completed = true WHERE id = $1',
      [req.userId]
    );
    // Check if this triggers affiliate unlock
    checkAndGrantAffiliateAccess(req.userId).catch(() => {});
    res.json({ success: true, message: 'Curriculum marked as complete' });
  } catch (err) {
    console.error('POST /api/user/complete-curriculum error:', err.message);
    res.status(500).json({ error: 'Failed to update curriculum status' });
  }
});

// POST /api/user/complete-milestones
// Mark product usage milestones as completed
app.post('/api/user/complete-milestones', requireAuth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE users SET affiliate_usage_milestones_completed = true WHERE id = $1',
      [req.userId]
    );
    checkAndGrantAffiliateAccess(req.userId).catch(() => {});
    res.json({ success: true, message: 'Milestones marked as complete' });
  } catch (err) {
    console.error('POST /api/user/complete-milestones error:', err.message);
    res.status(500).json({ error: 'Failed to update milestones status' });
  }
});

// Helper: check if user has met all requirements to unlock affiliate status
// Called automatically when user turns 18, completes curriculum, or completes milestones
async function checkAndGrantAffiliateAccess(userId) {
  try {
    const userResult = await pool.query(
      `SELECT id, email, name, date_of_birth,
              affiliate_curriculum_completed, affiliate_usage_milestones_completed,
              affiliate_unlock_notified_at
       FROM users WHERE id = $1`,
      [userId]
    );
    if (userResult.rows.length === 0) return;
    const user = userResult.rows[0];

    // Age check
    if (!user.date_of_birth) return;
    const dob = new Date(user.date_of_birth);
    const eighteenth = new Date(dob);
    eighteenth.setFullYear(eighteenth.getFullYear() + 18);
    if (new Date() < eighteenth) return; // Not yet 18

    // All requirements must be met
    if (!user.affiliate_curriculum_completed || !user.affiliate_usage_milestones_completed) return;

    // Already has an active affiliate record?
    const existingAffiliate = await pool.query(
      'SELECT id FROM affiliates WHERE user_id = $1 AND status = \'active\'',
      [userId]
    );
    if (existingAffiliate.rows.length > 0) return; // Already active

    // Grant affiliate access — generate referral code and create record
    const referralCode = await generateUniqueReferralCode();
    await pool.query(
      `INSERT INTO affiliates (user_id, email, referral_code, status, is_minor, age_verified_at)
       VALUES ($1, $2, $3, 'active', false, NOW())
       ON CONFLICT (user_id) DO UPDATE SET status = 'active', is_minor = false, age_verified_at = NOW()`,
      [userId, user.email, referralCode]
    );

    // Mark user as having been notified (avoid duplicate notifications)
    await pool.query(
      'UPDATE users SET affiliate_unlock_notified_at = NOW() WHERE id = $1',
      [userId]
    );

    console.log(`[AffiliateUnlock] User ${userId} unlocked affiliate access — code: ${referralCode}`);
  } catch (err) {
    console.error('[AffiliateUnlock] checkAndGrantAffiliateAccess error:', err.message);
  }
}

// GET /api/affiliate/family-frozen
// Family member views their own frozen commission balance
app.get('/api/affiliate/family-frozen', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         a.id AS affiliate_id,
         a.referral_code,
         a.family_household_id,
         h.name AS household_name,
         -- Total frozen (can't withdraw yet)
         COALESCE(frozen.total_frozen, 0) AS frozen_balance_cents,
         -- Total unfrozen (available to withdraw)
         COALESCE(unfrozen.total_unfrozen, 0) AS unfrozen_balance_cents,
         -- Recent frozen commissions detail
         recent.commissions AS recent_frozen
       FROM affiliates a
       LEFT JOIN households h ON h.id = a.family_household_id
       LEFT JOIN (
         SELECT affiliate_id, SUM(amount_cents) AS total_frozen
         FROM commissions
         WHERE family_split_type = 'member_frozen' AND frozen_until_pro = true AND unfrozen_at IS NULL
           AND status != 'forfeited'
         GROUP BY affiliate_id
       ) frozen ON frozen.affiliate_id = a.id
       LEFT JOIN (
         SELECT affiliate_id, SUM(amount_cents) AS total_unfrozen
         FROM commissions
         WHERE family_split_type = 'member_frozen' AND unfrozen_at IS NOT NULL
         GROUP BY affiliate_id
       ) unfrozen ON unfrozen.affiliate_id = a.id
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object(
           'id', c.id,
           'amount_cents', c.amount_cents,
           'earned_at', c.earned_at,
           'unfrozen_at', c.unfrozen_at,
           'status', c.status
         ) ORDER BY c.earned_at DESC) AS commissions
         FROM commissions c
         WHERE c.affiliate_id = a.id AND c.family_split_type = 'member_frozen'
         LIMIT 10
       ) recent ON true
       WHERE a.user_id = $1
       LIMIT 1`,
      [req.userId]
    );

    if (result.rows.length === 0) {
      return res.json({
        success: true,
        is_family_member: false,
        frozen_balance_cents: 0,
        unfrozen_balance_cents: 0,
        recent_frozen: []
      });
    }

    const row = result.rows[0];
    res.json({
      success: true,
      is_family_member: !!row.family_household_id,
      household_name: row.household_name,
      affiliate_id: row.affiliate_id,
      referral_code: row.referral_code,
      frozen_balance_cents: parseInt(row.frozen_balance_cents) || 0,
      unfrozen_balance_cents: parseInt(row.unfrozen_balance_cents) || 0,
      recent_frozen: row.recent_frozen || []
    });
  } catch (err) {
    console.error('GET /api/affiliate/family-frozen error:', err.message);
    res.status(500).json({ error: 'Failed to fetch frozen balance' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// Get offboarding status for current user — used to show welcome screen after departure
app.get('/api/user/offboarding-status', requireAuth, async (req, res) => {
  try {
    // Find the most recent un-acknowledged offboarding record
    const result = await pool.query(
      `SELECT id, household_id, household_name, removal_type, offboarded_at,
              grace_expires_at, data_exported_at, welcome_shown_at
       FROM household_offboarding_records
       WHERE user_id = $1
         AND reintegrated_at IS NULL
         AND grace_expires_at > NOW()
       ORDER BY offboarded_at DESC
       LIMIT 1`,
      [req.userId]
    );

    if (result.rows.length === 0) {
      return res.json({ offboarded: false });
    }

    const record = result.rows[0];
    res.json({
      offboarded: true,
      record_id: record.id,
      household_name: record.household_name,
      removal_type: record.removal_type,
      offboarded_at: record.offboarded_at,
      grace_expires_at: record.grace_expires_at,
      data_exported: !!record.data_exported_at,
      welcome_shown: !!record.welcome_shown_at
    });
  } catch (err) {
    console.error('GET /api/user/offboarding-status error:', err.message);
    res.status(500).json({ error: 'Failed to get offboarding status' });
  }
});

// Mark welcome screen as shown
app.post('/api/user/offboarding/:record_id/welcome-shown', requireAuth, async (req, res) => {
  try {
    const { record_id } = req.params;
    await pool.query(
      'UPDATE household_offboarding_records SET welcome_shown_at = NOW() WHERE id = $1 AND user_id = $2',
      [record_id, req.userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('POST offboarding welcome-shown error:', err.message);
    res.status(500).json({ error: 'Failed to update record' });
  }
});

// Export personal data as CSV (available to all users — data fairness)
app.get('/api/user/personal-data-export', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    // Fetch all personal data
    const [
      transactionsResult,
      debtsResult,
      billsResult,
      creditCardsResult,
      bankAccountsResult,
      giftCardsResult
    ] = await Promise.all([
      pool.query(
        `SELECT t.transaction_date, t.description, t.amount, t.type,
                c.name as category, sc.name as subcategory,
                t.notes, t.txn_tag, t.created_at
         FROM transactions t
         LEFT JOIN categories c ON c.id = t.category_id
         LEFT JOIN subcategories sc ON sc.id = t.subcategory_id
         WHERE t.user_id = $1
         ORDER BY t.transaction_date DESC`,
        [userId]
      ),
      pool.query(
        `SELECT name, balance, interest_rate, minimum_payment, account_type,
                created_at
         FROM debts WHERE user_id = $1 ORDER BY created_at`,
        [userId]
      ),
      pool.query(
        `SELECT name, amount, due_day, frequency, is_active, created_at
         FROM recurring_bills WHERE user_id = $1 ORDER BY created_at`,
        [userId]
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT name, balance, credit_limit, apr, due_date, created_at
         FROM credit_cards WHERE user_id = $1 ORDER BY created_at`,
        [userId]
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT institution_name, account_name, account_type, balance, created_at
         FROM bank_accounts WHERE user_id = $1 ORDER BY created_at`,
        [userId]
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT store_name, card_name, balance, created_at
         FROM gift_cards WHERE user_id = $1 ORDER BY created_at`,
        [userId]
      ).catch(() => ({ rows: [] }))
    ]);

    // Build CSV content
    const sections = [];

    const toCsv = (rows, headers) => {
      if (!rows.length) return '';
      const escape = (v) => {
        if (v === null || v === undefined) return '';
        const s = String(v);
        if (s.includes(',') || s.includes('"') || s.includes('\n')) {
          return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
      };
      const header = headers.join(',');
      const lines = rows.map(r => headers.map(h => escape(r[h])).join(','));
      return [header, ...lines].join('\n');
    };

    sections.push('=== TRANSACTIONS ===');
    sections.push(toCsv(transactionsResult.rows, [
      'transaction_date', 'description', 'amount', 'type', 'category', 'subcategory', 'notes', 'txn_tag', 'created_at'
    ]));

    if (debtsResult.rows.length) {
      sections.push('\n=== DEBTS ===');
      sections.push(toCsv(debtsResult.rows, ['name', 'balance', 'interest_rate', 'minimum_payment', 'account_type', 'created_at']));
    }

    if (billsResult.rows.length) {
      sections.push('\n=== RECURRING BILLS ===');
      sections.push(toCsv(billsResult.rows, ['name', 'amount', 'due_day', 'frequency', 'is_active', 'created_at']));
    }

    if (creditCardsResult.rows.length) {
      sections.push('\n=== CREDIT CARDS ===');
      sections.push(toCsv(creditCardsResult.rows, ['name', 'balance', 'credit_limit', 'apr', 'due_date', 'created_at']));
    }

    if (bankAccountsResult.rows.length) {
      sections.push('\n=== BANK ACCOUNTS ===');
      sections.push(toCsv(bankAccountsResult.rows, ['institution_name', 'account_name', 'account_type', 'balance', 'created_at']));
    }

    if (giftCardsResult.rows.length) {
      sections.push('\n=== GIFT CARDS ===');
      sections.push(toCsv(giftCardsResult.rows, ['store_name', 'card_name', 'balance', 'created_at']));
    }

    // Mark export in offboarding record if applicable
    await pool.query(
      `UPDATE household_offboarding_records SET data_exported_at = NOW()
       WHERE user_id = $1 AND reintegrated_at IS NULL AND data_exported_at IS NULL`,
      [userId]
    );

    const filename = `facts-finance-export-${new Date().toISOString().split('T')[0]}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(sections.join('\n'));
  } catch (err) {
    console.error('GET /api/user/personal-data-export error:', err.message);
    res.status(500).json({ error: 'Failed to export data' });
  }
});

// [Phase5] family dashboards → routes/family.js





































































































































































































































































































































































































































































































































































































// ═══════════════════════════════════════════════════════════
// ─── family PERMISSIONS ──────────────────────────────
// ═══════════════════════════════════════════════════════════

// Get user's permission settings (what they've shared with others)
app.get('/api/permissions/mine', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        hp.*,
        u.email as viewer_email,
        u.name as viewer_name,
        c.name as category_name,
        c.slug as category_slug
      FROM household_permissions hp
      INNER JOIN users u ON hp.viewer_user_id = u.id
      LEFT JOIN categories c ON hp.category_id = c.id
      WHERE hp.owner_user_id = $1
      ORDER BY hp.household_id, hp.viewer_user_id, c.sort_order
    `, [req.userId]);

    res.json({ permissions: result.rows });
  } catch (err) {
    console.error('GET /api/permissions/mine error:', err.message);
    res.status(500).json({ error: 'Failed to fetch permissions' });
  }
});

// Get permissions granted to user (what others have shared with them)
app.get('/api/permissions/granted', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        hp.*,
        u.email as owner_email,
        u.name as owner_name,
        c.name as category_name,
        c.slug as category_slug
      FROM household_permissions hp
      INNER JOIN users u ON hp.owner_user_id = u.id
      LEFT JOIN categories c ON hp.category_id = c.id
      WHERE hp.viewer_user_id = $1
      ORDER BY hp.household_id, hp.owner_user_id, c.sort_order
    `, [req.userId]);

    res.json({ permissions: result.rows });
  } catch (err) {
    console.error('GET /api/permissions/granted error:', err.message);
    res.status(500).json({ error: 'Failed to fetch granted permissions' });
  }
});

// Grant or update permission
app.post('/api/permissions/grant', requireAuth, async (req, res) => {
  try {
    const {
      household_id,
      viewer_user_id,
      category_id,
      can_view = true,
      can_edit = false,
      share_summary_only = false
    } = req.body;

    if (!household_id || !viewer_user_id) {
      return res.status(400).json({ error: 'household_id and viewer_user_id are required' });
    }

    // Verify both users are members of the family
    const memberCheck = await pool.query(`
      SELECT COUNT(*) as count
      FROM household_members
      WHERE household_id = $1 AND user_id IN ($2, $3)
    `, [household_id, req.userId, viewer_user_id]);

    if (parseInt(memberCheck.rows[0].count) !== 2) {
      return res.status(403).json({ error: 'Both users must be members of the family' });
    }

    // Cannot grant permissions to yourself
    if (req.userId === parseInt(viewer_user_id)) {
      return res.status(400).json({ error: 'Cannot grant permissions to yourself' });
    }

    // Upsert permission
    const result = await pool.query(`
      INSERT INTO household_permissions
      (household_id, owner_user_id, viewer_user_id, category_id, can_view, can_edit, share_summary_only)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (household_id, owner_user_id, viewer_user_id, category_id)
      DO UPDATE SET
        can_view = EXCLUDED.can_view,
        can_edit = EXCLUDED.can_edit,
        share_summary_only = EXCLUDED.share_summary_only,
        updated_at = NOW()
      RETURNING *
    `, [household_id, req.userId, viewer_user_id, category_id, can_view, can_edit, share_summary_only]);

    res.json({ success: true, permission: result.rows[0] });
  } catch (err) {
    console.error('POST /api/permissions/grant error:', err.message);
    res.status(500).json({ error: 'Failed to grant permission' });
  }
});

// Grant permissions to ALL family members for a category (convenience)
app.post('/api/permissions/grant-all', requireAuth, async (req, res) => {
  try {
    const {
      household_id,
      category_id,
      can_view = true,
      can_edit = false,
      share_summary_only = false
    } = req.body;

    if (!household_id) {
      return res.status(400).json({ error: 'household_id is required' });
    }

    // Verify user is a member of the family
    const memberCheck = await pool.query(
      'SELECT 1 FROM household_members WHERE household_id = $1 AND user_id = $2',
      [household_id, req.userId]
    );
    if (memberCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Not a member of this family' });
    }

    // Get all other members of the family
    const members = await pool.query(
      'SELECT user_id FROM household_members WHERE household_id = $1 AND user_id != $2',
      [household_id, req.userId]
    );

    // Grant permissions to all members
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      for (const member of members.rows) {
        await client.query(`
          INSERT INTO household_permissions
          (household_id, owner_user_id, viewer_user_id, category_id, can_view, can_edit, share_summary_only)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (household_id, owner_user_id, viewer_user_id, category_id)
          DO UPDATE SET
            can_view = EXCLUDED.can_view,
            can_edit = EXCLUDED.can_edit,
            share_summary_only = EXCLUDED.share_summary_only,
            updated_at = NOW()
        `, [household_id, req.userId, member.user_id, category_id, can_view, can_edit, share_summary_only]);
      }

      await client.query('COMMIT');
      res.json({ success: true, count: members.rows.length });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('POST /api/permissions/grant-all error:', err.message);
    res.status(500).json({ error: 'Failed to grant permissions to all' });
  }
});

// Revoke permission
app.delete('/api/permissions/revoke', requireAuth, async (req, res) => {
  try {
    const { household_id, viewer_user_id, category_id } = req.body;

    if (!household_id || !viewer_user_id) {
      return res.status(400).json({ error: 'household_id and viewer_user_id are required' });
    }

    const result = await pool.query(`
      DELETE FROM household_permissions
      WHERE household_id = $1
        AND owner_user_id = $2
        AND viewer_user_id = $3
        AND (category_id = $4 OR ($4::INTEGER IS NULL AND category_id IS NULL))
      RETURNING *
    `, [household_id, req.userId, viewer_user_id, category_id]);

    res.json({ success: true, revoked: result.rows.length });
  } catch (err) {
    console.error('DELETE /api/permissions/revoke error:', err.message);
    res.status(500).json({ error: 'Failed to revoke permission' });
  }
});

// [Phase5] family sharing → routes/family.js

























































































































































































// ═══════════════════════════════════════════════════════════
// ─── TRANSACTION TAGGING (Mine / Theirs / Ours) ──────────
// ═══════════════════════════════════════════════════════════

// [Phase2] transaction tag → routes/transactions.js




























// [Phase5] family goals/budgets → routes/family.js














































































































































































































































































































































































































































































































































































































































































// ═══════════════════════════════════════════════════════════
// ─── SUBSCRIPTIONS ──────────────────────────────────────
// ═══════════════════════════════════════════════════════════
// ─── STRIPE PAYMENT LINKS ─────────────────────────────────────────────────────
// Individual Pro — $14.99/mo or $149/yr (single user, all levels, no family features)
const STRIPE_INDIVIDUAL_MONTHLY_LINK = process.env.STRIPE_INDIVIDUAL_MONTHLY_LINK || null;
const STRIPE_INDIVIDUAL_ANNUAL_LINK  = process.env.STRIPE_INDIVIDUAL_ANNUAL_LINK  || null;

// 6-Tier Stripe Links (set via env vars after creating Stripe products)
const STRIPE_TFR_PRO_MONTHLY_LINK         = process.env.STRIPE_TFR_PRO_MONTHLY_LINK || null;
const STRIPE_TFR_PRO_ANNUAL_LINK          = process.env.STRIPE_TFR_PRO_ANNUAL_LINK || null;
const STRIPE_BUSINESS_CORE_MONTHLY_LINK   = process.env.STRIPE_BUSINESS_CORE_MONTHLY_LINK || null;
const STRIPE_BUSINESS_BUNDLE_MONTHLY_LINK = process.env.STRIPE_BUSINESS_BUNDLE_MONTHLY_LINK || null;
const STRIPE_BUSINESS_BUNDLE_ANNUAL_LINK  = process.env.STRIPE_BUSINESS_BUNDLE_ANNUAL_LINK || null;
const STRIPE_TFR_ELITE_MONTHLY_LINK       = process.env.STRIPE_TFR_ELITE_MONTHLY_LINK || null;
const STRIPE_TFR_ELITE_ANNUAL_LINK        = process.env.STRIPE_TFR_ELITE_ANNUAL_LINK || null;
const STRIPE_SOVEREIGN_LINK               = process.env.STRIPE_SOVEREIGN_LINK || null;

// ─── PRICING CONSTANTS ────────────────────────────────────────────────────────
// Individual Pro — $14.99/mo | $149.90/yr
const INDIVIDUAL_MONTHLY_CENTS = 1499;     // $14.99/month
const INDIVIDUAL_ANNUAL_CENTS  = 14990;    // $149.90/year (~$12.49/mo, 2 months free)

// 6-Tier Pricing — tier names map to pricing_tier field in users table
const TFR_PRO_MONTHLY_CENTS          = 2599;     // $25.99/month  — Family Pro    (Levels 3-6, Most Popular)
const TFR_PRO_ANNUAL_CENTS           = 25990;    // $259.90/year  — Family Pro Annual (~$21.66/mo, 2 months free)
const BUSINESS_CORE_MONTHLY_CENTS    = 9700;     // $97/month     — Business Core (legacy, kept for backward compat)
const BUSINESS_BUNDLE_MONTHLY_CENTS  = 29700;    // $297/month    — Business      (Levels 7-11, Best Value)
const BUSINESS_BUNDLE_ANNUAL_CENTS   = 297000;   // $2,970/year   — Business Annual ($247.50/mo, 2 months free)
const TFR_ELITE_MONTHLY_CENTS        = 19700;    // $197/month    — Elite         (Levels 7-11, HELOC Engine)
const TFR_ELITE_ANNUAL_CENTS         = 150000;   // $1,500/year   — Elite Annual  ($125/mo, 36% off)
const SOVEREIGN_EXEC_CENTS           = 1999700;  // $19,997 one-time — Sovereign Executive (Level 12, lifetime)

// Map plan identifier → pricing_tier string (single source of truth)
const PLAN_TO_PRICING_TIER = {
  'pro':                  'individual_pro',       // legacy 'pro' plan now maps to individual_pro
  'household_pro':        'tfr_pro',              // legacy 'household_pro' now maps to tfr_pro (Family Pro)
  'individual_pro':       'individual_pro',
  'tfr_pro':              'tfr_pro',
  'business_core':        'business_core',
  'business_bundle':      'business_bundle',
  'tfr_elite':            'tfr_elite',
  'sovereign_executive':  'sovereign_executive',
};

// Map plan identifier → amount_cents (monthly, for new tiers)
const NEW_TIER_AMOUNT_CENTS = {
  'individual_pro':      INDIVIDUAL_MONTHLY_CENTS,
  'tfr_pro':             TFR_PRO_MONTHLY_CENTS,
  'business_core':       BUSINESS_CORE_MONTHLY_CENTS,
  'business_bundle':     BUSINESS_BUNDLE_MONTHLY_CENTS,
  'tfr_elite':           TFR_ELITE_MONTHLY_CENTS,
  'sovereign_executive': SOVEREIGN_EXEC_CENTS,
};

// Map plan identifier → annual amount_cents
const ANNUAL_TIER_AMOUNT_CENTS = {
  'individual_pro':  INDIVIDUAL_ANNUAL_CENTS,
  'tfr_pro':         TFR_PRO_ANNUAL_CENTS,
  'business_bundle': BUSINESS_BUNDLE_ANNUAL_CENTS,
  'tfr_elite':       TFR_ELITE_ANNUAL_CENTS,
};

// Map plan identifier → Stripe payment link (annual variant)
const ANNUAL_TIER_STRIPE_LINKS = {
  'individual_pro':  () => STRIPE_INDIVIDUAL_ANNUAL_LINK,
  'tfr_pro':         () => STRIPE_TFR_PRO_ANNUAL_LINK,
  'business_bundle': () => STRIPE_BUSINESS_BUNDLE_ANNUAL_LINK,
  'tfr_elite':       () => STRIPE_TFR_ELITE_ANNUAL_LINK,
};

// Map plan identifier → Stripe payment link (monthly)
const NEW_TIER_STRIPE_LINKS = {
  'individual_pro':      () => STRIPE_INDIVIDUAL_MONTHLY_LINK,
  'tfr_pro':             () => STRIPE_TFR_PRO_MONTHLY_LINK,
  'business_core':       () => STRIPE_BUSINESS_CORE_MONTHLY_LINK,
  'business_bundle':     () => STRIPE_BUSINESS_BUNDLE_MONTHLY_LINK,
  'tfr_elite':           () => STRIPE_TFR_ELITE_MONTHLY_LINK,
  'sovereign_executive': () => STRIPE_SOVEREIGN_LINK,
};

// All valid plan identifiers
const VALID_PLANS = ['individual_pro', 'tfr_pro', 'business_core', 'business_bundle', 'tfr_elite', 'sovereign_executive'];

// Check available referral balance for an email
app.get('/api/balance/check', requireAuth, async (req, res) => {
  try {
    const { email, plan_type } = req.query;

    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Valid email required' });
    }

    // Determine pricing based on plan and plan_type
    const { plan: planParam } = req.query;
    const isAnnual = plan_type === 'annual';
    let planAmount;
    if (NEW_TIER_AMOUNT_CENTS.hasOwnProperty(planParam)) {
      const supportsAnnualCheck = isAnnual && ANNUAL_TIER_AMOUNT_CENTS.hasOwnProperty(planParam);
      planAmount = supportsAnnualCheck ? ANNUAL_TIER_AMOUNT_CENTS[planParam] : NEW_TIER_AMOUNT_CENTS[planParam];
    } else {
      // Default to Individual Pro pricing for unknown plans
      planAmount = isAnnual ? INDIVIDUAL_ANNUAL_CENTS : INDIVIDUAL_MONTHLY_CENTS;
    }

    // Check if user has an affiliate account
    const affiliateResult = await pool.query(
      'SELECT approved_balance_cents, pending_balance_cents FROM affiliates WHERE LOWER(email) = LOWER($1)',
      [email.toLowerCase()]
    );

    if (affiliateResult.rows.length === 0) {
      return res.json({
        has_balance: false,
        approved_balance_cents: 0,
        pending_balance_cents: 0,
        can_pay_full: false
      });
    }

    const affiliate = affiliateResult.rows[0];
    const approvedBalance = parseInt(affiliate.approved_balance_cents) || 0;
    const pendingBalance = parseInt(affiliate.pending_balance_cents) || 0;

    res.json({
      has_balance: approvedBalance > 0,
      approved_balance_cents: approvedBalance,
      pending_balance_cents: pendingBalance,
      can_pay_full: approvedBalance >= planAmount
    });
  } catch (err) {
    console.error('GET /api/balance/check error:', err.message);
    res.status(500).json({ error: 'Failed to check balance' });
  }
});

app.post('/api/subscriptions/create', async (req, res) => {
  try {
    const { email, plan, plan_type, referral_code, balance_to_apply } = req.body;

    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Valid email required' });
    }

    if (!VALID_PLANS.includes(plan)) {
      return res.status(400).json({ error: 'Invalid plan' });
    }

    // Determine pricing based on plan and plan_type
    const isAnnual = plan_type === 'annual';
    const isIndividualPro = plan === 'individual_pro';
    const isNewTier = NEW_TIER_AMOUNT_CENTS.hasOwnProperty(plan);

    // ── Credit Gate Check ─────────────────────────────────────────────────────
    // Personal paid tiers (individual_pro, tfr_pro, tfr_elite) require credit report.
    // Business tiers (business_core, business_bundle) are exempt.
    const CREDIT_GATE_REQUIRED_PLANS = ['individual_pro', 'tfr_pro', 'tfr_elite'];
    if (CREDIT_GATE_REQUIRED_PLANS.includes(plan) && req.session && req.session.userId) {
      const cgCheck = await checkCreditGate(req.session.userId);
      if (cgCheck.required && !cgCheck.satisfied) {
        return res.status(402).json({
          error: 'Credit report upload required. Please upload your credit report in the Document Vault before activating this plan.',
          code: 'CREDIT_GATE_REQUIRED',
          upload_url: '/document-vault.html'
        });
      }
    }

    // Business tiers are exempt from credit gate — set not_required if user is logged in
    const CREDIT_GATE_EXEMPT_PLANS = ['business_core', 'business_bundle'];
    if (CREDIT_GATE_EXEMPT_PLANS.includes(plan) && req.session && req.session.userId) {
      pool.query(
        "UPDATE users SET credit_gate_status = 'not_required' WHERE id = $1 AND (credit_gate_status IS NULL OR credit_gate_status = 'pending')",
        [req.session.userId]
      ).catch(err => console.error('[CreditGate] Exempt update failed:', err.message));
    }

    let planAmount;
    let stripeLink;

    // sovereign_executive is always one-time, no annual option
    const isSovereign = plan === 'sovereign_executive';
    // Annual billing supported for: individual_pro, tfr_pro, business_bundle, tfr_elite
    const supportsAnnual = !isSovereign && ANNUAL_TIER_AMOUNT_CENTS.hasOwnProperty(plan);
    const billingIsAnnual = isAnnual && supportsAnnual;

    if (isNewTier) {
      planAmount = billingIsAnnual ? ANNUAL_TIER_AMOUNT_CENTS[plan] : NEW_TIER_AMOUNT_CENTS[plan];
      stripeLink = billingIsAnnual
        ? (ANNUAL_TIER_STRIPE_LINKS[plan] ? ANNUAL_TIER_STRIPE_LINKS[plan]() : null)
        : NEW_TIER_STRIPE_LINKS[plan]();
      if (!stripeLink) {
        return res.status(503).json({ error: `Payment link for ${plan} (${billingIsAnnual ? 'annual' : 'monthly'}) is not yet configured. Please contact support.` });
      }
    } else {
      return res.status(400).json({ error: 'Invalid plan' });
    }

    const balanceToApply = parseInt(balance_to_apply) || 0;
    const stripeAmount = Math.max(0, planAmount - balanceToApply);
    const paymentMethod = balanceToApply === 0 ? 'stripe' :
                         (stripeAmount === 0 ? 'balance' : 'mixed');

    // If using balance, verify it's available
    let affiliateId = null;
    if (balanceToApply > 0) {
      const affiliateResult = await pool.query(
        'SELECT id, approved_balance_cents FROM affiliates WHERE LOWER(email) = LOWER($1)',
        [email.toLowerCase()]
      );

      if (affiliateResult.rows.length === 0 || affiliateResult.rows[0].approved_balance_cents < balanceToApply) {
        return res.status(400).json({ error: 'Insufficient balance' });
      }

      affiliateId = affiliateResult.rows[0].id;
    }

    // sovereign_executive is one_time; new tiers are monthly; legacy supports annual
    const normalizedPlanType = plan === 'sovereign_executive' ? 'one_time'
                             : plan_type === 'annual' ? 'annual' : 'monthly';

    if (!(await require('./lib/affiliateCommissionSource').tableExists(pool, 'subscriptions'))) {
      return await require('./lib/affiliateProductionPayments').createCheckout(pool, req, res, {
        email, plan, referral_code, balanceToApply, billingIsAnnual, stripeLink, planAmount
      });
    }

    // Create subscription record
    const result = await pool.query(
      `INSERT INTO subscriptions (email, plan, plan_type, amount_cents, status, stripe_payment_link,
                                   balance_applied_cents, stripe_amount_cents, payment_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        email.toLowerCase(),
        plan,
        normalizedPlanType,
        planAmount,
        paymentMethod === 'balance' ? 'completed' : 'pending', // If full balance, mark completed immediately
        stripeLink,
        balanceToApply,
        stripeAmount,
        paymentMethod
      ]
    );

    const subscriptionId = result.rows[0].id;

    // Track referral if provided
    if (referral_code) {
      await trackReferral(email, referral_code, subscriptionId);
    }

    // If full balance payment, deduct balance and activate subscription immediately
    if (paymentMethod === 'balance') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Get current balance
        const balanceResult = await client.query(
          'SELECT approved_balance_cents FROM affiliates WHERE id = $1',
          [affiliateId]
        );
        const currentBalance = balanceResult.rows[0].approved_balance_cents;
        const newBalance = currentBalance - balanceToApply;

        // Deduct balance from affiliate
        await client.query(
          'UPDATE affiliates SET approved_balance_cents = $1, updated_at = NOW() WHERE id = $2',
          [newBalance, affiliateId]
        );

        // Record balance transaction
        await client.query(
          `INSERT INTO balance_transactions (affiliate_id, subscription_id, type, amount_cents,
                                             description, balance_before_cents, balance_after_cents)
           VALUES ($1, $2, 'payment', $3, $4, $5, $6)`,
          [
            affiliateId,
            subscriptionId,
            balanceToApply,
            `Pro subscription payment (full balance)`,
            currentBalance,
            newBalance
          ]
        );

        // Activate subscription
        const expiresAt = new Date();
        if (isAnnual) {
          expiresAt.setFullYear(expiresAt.getFullYear() + 1); // Annual: +1 year
        } else {
          expiresAt.setMonth(expiresAt.getMonth() + 1); // Monthly: +1 month
        }

        await client.query(
          `UPDATE subscriptions
           SET status = 'completed', started_at = NOW(), expires_at = $1, updated_at = NOW()
           WHERE id = $2`,
          [expiresAt, subscriptionId]
        );

        await client.query(
          `INSERT INTO users (email, plan, paid_until, created_at)
           VALUES ($1, 'paid', $2, NOW())
           ON CONFLICT (LOWER(email))
           DO UPDATE SET plan = 'paid', paid_until = $2, updated_at = NOW()`,
          [email.toLowerCase(), expiresAt]
        );

        // Update subscription plan type and pricing_tier on user record
        const activatePricingTier = PLAN_TO_PRICING_TIER[plan] || 'individual_pro';
        await client.query(
          `UPDATE users SET subscription_plan_type = $1, pricing_tier = $2 WHERE LOWER(email) = LOWER($3)`,
          [normalizedPlanType, activatePricingTier, email]
        );

        // ── family Pro: mark owner tier + link family ──────────────────
        if (isHouseholdPro) {
          await client.query(
            `UPDATE users SET subscription_tier = 'family' WHERE LOWER(email) = LOWER($1)`,
            [email]
          );
          // Link subscription to family (if one exists)
          const balOwnerUser = await client.query(
            'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]
          );
          if (balOwnerUser.rows.length > 0) {
            const balOwnerId = balOwnerUser.rows[0].id;
            const balHousehold = await client.query(
              'SELECT id FROM households WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 1',
              [balOwnerId]
            );
            if (balHousehold.rows.length > 0) {
              await client.query(
                'UPDATE subscriptions SET household_id = $1 WHERE id = $2',
                [balHousehold.rows[0].id, subscriptionId]
              );
            }
          }
        }

        await client.query('COMMIT');

        // Process commissions asynchronously
        processCommission(subscriptionId, false).catch(err => {
          console.error('Commission processing error:', err.message);
        });

        // ── Orphan/Ghost lifecycle hooks (balance payment path) ───────────
        pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email])
          .then(r => {
            const uid = r.rows.length > 0 ? r.rows[0].id : null;
            if (uid) {
              convertGhostToGold(uid).catch(() => {});
              processOrphanUpgrade(uid).catch(() => {});
            }
          }).catch(() => {});

        return res.json({
          subscription_id: subscriptionId,
          payment_complete: true,
          balance_used: balanceToApply,
          stripe_amount: 0,
          message: 'Subscription activated! Paid with referral balance.'
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    // If partial or no balance, return Stripe payment URL
    const paymentUrl = new URL(stripeLink);
    paymentUrl.searchParams.set('prefilled_email', email);
    paymentUrl.searchParams.set('client_reference_id', `sub_${subscriptionId}`);

    res.json({
      subscription_id: subscriptionId,
      payment_url: paymentUrl.toString(),
      balance_used: balanceToApply,
      stripe_amount: stripeAmount,
      message: balanceToApply > 0
        ? `Balance applied: $${(balanceToApply / 100).toFixed(2)}. Remaining: $${(stripeAmount / 100).toFixed(2)} via Stripe.`
        : 'Proceed to Stripe checkout.'
    });
  } catch (err) {
    console.error('POST /api/subscriptions/create error:', err.message);
    res.status(500).json({ error: 'Failed to create subscription' });
  }
});

app.post('/api/subscriptions/verify', async (req, res) => {
  try {
    const { subscription_id } = req.body;

    if (!subscription_id) {
      return res.status(400).json({ error: 'subscription_id required' });
    }

    if (!(await require('./lib/affiliateCommissionSource').tableExists(pool, 'subscriptions'))) {
      return await require('./lib/affiliateProductionPayments').verifyCheckout(pool, subscription_id, res);
    }

    const subResult = await pool.query(
      'SELECT * FROM subscriptions WHERE id = $1',
      [parseInt(subscription_id)]
    );

    if (subResult.rows.length === 0) {
      return res.status(404).json({ error: 'Subscription not found' });
    }

    const subscription = subResult.rows[0];

    if (subscription.status === 'completed') {
      return res.json({ verified: true, status: 'completed' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Determine billing period
      const isSovereignVerify = subscription.plan === 'sovereign_executive' || subscription.plan_type === 'one_time';
      const isAnnual = !isSovereignVerify && (
        subscription.plan_type === 'annual' ||
        subscription.amount_cents === INDIVIDUAL_ANNUAL_CENTS
      );

      const expiresAt = new Date();
      if (isSovereignVerify) {
        expiresAt.setFullYear(expiresAt.getFullYear() + 100); // Lifetime
      } else if (isAnnual) {
        expiresAt.setFullYear(expiresAt.getFullYear() + 1); // Annual: +1 year
      } else {
        expiresAt.setMonth(expiresAt.getMonth() + 1); // Monthly: +1 month
      }

      // If this subscription used balance (mixed payment), deduct it now
      if (subscription.payment_method === 'mixed' && subscription.balance_applied_cents > 0) {
        const affiliateResult = await client.query(
          'SELECT id, approved_balance_cents FROM affiliates WHERE LOWER(email) = LOWER($1)',
          [subscription.email.toLowerCase()]
        );

        if (affiliateResult.rows.length > 0) {
          const affiliate = affiliateResult.rows[0];
          const currentBalance = affiliate.approved_balance_cents;
          const balanceToApply = subscription.balance_applied_cents;
          const newBalance = Math.max(0, currentBalance - balanceToApply);

          // Deduct balance
          await client.query(
            'UPDATE affiliates SET approved_balance_cents = $1, updated_at = NOW() WHERE id = $2',
            [newBalance, affiliate.id]
          );

          // Record transaction
          await client.query(
            `INSERT INTO balance_transactions (affiliate_id, subscription_id, type, amount_cents,
                                               description, balance_before_cents, balance_after_cents)
             VALUES ($1, $2, 'payment', $3, $4, $5, $6)`,
            [
              affiliate.id,
              subscription_id,
              balanceToApply,
              `Pro subscription payment (balance portion of mixed payment)`,
              currentBalance,
              newBalance
            ]
          );
        }
      }

      await client.query(
        `UPDATE subscriptions
         SET status = 'completed', started_at = NOW(), expires_at = $1, updated_at = NOW()
         WHERE id = $2`,
        [expiresAt, subscription_id]
      );

      await client.query(
        `INSERT INTO users (email, plan, paid_until, created_at)
         VALUES ($1, 'paid', $2, NOW())
         ON CONFLICT (LOWER(email))
         DO UPDATE SET plan = 'paid', paid_until = $2, updated_at = NOW()`,
        [subscription.email.toLowerCase(), expiresAt]
      );

      // Update subscription plan type and pricing_tier on user record
      const verifyPlanType = subscription.plan_type || (isAnnual ? 'annual' : 'monthly');
      const verifyPricingTier = PLAN_TO_PRICING_TIER[subscription.plan] || 'individual_pro';
      await client.query(
        `UPDATE users SET subscription_plan_type = $1, pricing_tier = $2 WHERE LOWER(email) = LOWER($3)`,
        [verifyPlanType, verifyPricingTier, subscription.email]
      );

      // ── family Pro: mark owner tier + grant Pro to all active members ──
      if (subscription.plan === 'household_pro') {
        // Mark owner as family tier
        await client.query(
          `UPDATE users SET subscription_tier = 'family' WHERE LOWER(email) = LOWER($1)`,
          [subscription.email]
        );

        // Find the family owned by this user and grant Pro to all active members
        const ownerUser = await client.query(
          'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [subscription.email]
        );
        if (ownerUser.rows.length > 0) {
          const ownerId = ownerUser.rows[0].id;
          // Update subscription record with household_id (link the two)
          const ownerHousehold = await client.query(
            'SELECT id FROM households WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 1',
            [ownerId]
          );
          if (ownerHousehold.rows.length > 0) {
            const householdId = ownerHousehold.rows[0].id;
            await client.query(
              'UPDATE subscriptions SET household_id = $1 WHERE id = $2',
              [householdId, subscription_id]
            );
          }
        }
      }

      await client.query('COMMIT');

      // Resolve the user ID from subscription email for orphan/ghost hooks
      const subUserResult = await pool.query(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [subscription.email]
      );
      const subUserId = subUserResult.rows.length > 0 ? subUserResult.rows[0].id : null;

      processCommission(parseInt(subscription_id), false).catch(err => {
        console.error('Commission processing error:', err.message);
      });

      // ── Orphan/Ghost lifecycle hooks ──────────────────────────────────────
      // Run async, non-blocking, non-fatal
      if (subUserId) {
        // Ghost → Gold: if this user was a ghost slot, activate them
        convertGhostToGold(subUserId).catch(() => {});
        // Orphan placement: if this user was in the holding tank, run placement
        processOrphanUpgrade(subUserId).catch(() => {});
      }

      res.json({ verified: true, status: 'completed' });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('POST /api/subscriptions/verify error:', err.message);
    res.status(500).json({ error: 'Failed to verify subscription' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── STRIPE WEBHOOK ─────────────────────────────────────
// ═══════════════════════════════════════════════════════════
// Handles automatic subscription renewals, cancellations, and payment failures.
// Requires STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET env vars.
// Register this URL in the Stripe Dashboard: https://app.factsmoney.com/api/stripe-webhook
// Events to enable: checkout.session.completed, invoice.payment_succeeded,
//                   customer.subscription.deleted, invoice.payment_failed

// Accounts that must never be affected by webhook events (all owner emails)
const STRIPE_EXEMPT_EMAILS = ['dianes3cps@gmail.com', 'ecci2760@gmail.com', 'ecci2760f@gmail.com'];

/**
 * Legacy Pro/subscription Stripe event processing.
 * Signature verify + Linked Personal Elite run in routes/stripeWebhook.js
 * (mounted before express.json). This handler receives the already-verified event.
 */
async function handleLegacyStripeWebhook(event, req, res) {
  try {
    const commissionSource = require('./lib/affiliateCommissionSource');
    if (!(await commissionSource.tableExists(pool, 'subscriptions'))) {
      const payments = require('./lib/affiliateProductionPayments');
      const handled = await payments.handleWebhook(event, {
        pool,
        processCommission,
        exemptEmails: STRIPE_EXEMPT_EMAILS,
        afterCheckout: async (userId, plan, stripeSubscriptionId) => {
          // Finish activation before the serverless webhook returns.
          await convertGhostToGold(userId);
          processOrphanUpgrade(userId).catch(() => {});
          unfreezeCommissionsAfterProUpgrade(userId).catch(() => {});
          checkAndGrantAffiliateAccess(userId).catch(() => {});
          try {
            const {
              provisionBusinessWithLinkedIndividual,
              activatePersonalEliteForUser
            } = require('./lib/workspaceProvisioner');
            if (plan === 'business_bundle' || plan === 'business_core') {
              provisionBusinessWithLinkedIndividual(userId, 'Business Workspace', stripeSubscriptionId || null)
                .catch((err) => console.warn('[Stripe Webhook] business workspace provision:', err.message));
            } else if (plan === 'tfr_elite') {
              activatePersonalEliteForUser(userId, stripeSubscriptionId || null)
                .catch((err) => console.warn('[Stripe Webhook] personal elite activate:', err.message));
            }
          } catch (err) {
            console.warn('[Stripe Webhook] workspace provision skipped:', err.message);
          }
        }
      });
      if (handled) return res.json({ received: true });

      if (event.type === 'customer.subscription.deleted' || event.type === 'invoice.payment_failed') {
        const object = event.data.object;
        if (commissionSource.isExcludedPayment(object)) return res.json({ received: true });
        const lines = object.lines && object.lines.data;
        if (lines && lines.length && lines.every((line) => commissionSource.lineExcluded(line))) {
          return res.json({ received: true });
        }
      }
    }

    switch (event.type) {

      // ── checkout.session.completed ──────────────────────────────────────────
      // Fires when a customer pays via a Stripe payment link.
      // We use client_reference_id=sub_{subscriptionId} to link back to our DB.
      // Auto-verifies the subscription (replaces manual /api/subscriptions/verify call).
      case 'checkout.session.completed': {
        const session = event.data.object;
        const clientRef = session.client_reference_id; // "sub_123"
        const stripeCustomerId = session.customer;
        const stripeSubscriptionId = session.subscription;

        if (!clientRef || !clientRef.startsWith('sub_')) {
          console.log('[Stripe Webhook] checkout.session.completed: no valid client_reference_id, skipping');
          break;
        }

        const subscriptionId = parseInt(clientRef.replace('sub_', ''), 10);
        if (isNaN(subscriptionId)) {
          console.warn('[Stripe Webhook] checkout.session.completed: unparseable client_reference_id:', clientRef);
          break;
        }

        const subResult = await pool.query('SELECT * FROM subscriptions WHERE id = $1', [subscriptionId]);
        if (subResult.rows.length === 0) {
          console.warn('[Stripe Webhook] checkout.session.completed: subscription not found:', subscriptionId);
          break;
        }
        const sub = subResult.rows[0];

        if (STRIPE_EXEMPT_EMAILS.includes(sub.email.toLowerCase())) {
          console.log('[Stripe Webhook] Skipping exempt account:', sub.email);
          break;
        }

        // If already completed, just store Stripe IDs (idempotent)
        if (sub.status === 'completed') {
          console.log('[Stripe Webhook] checkout.session.completed: subscription already completed, updating Stripe IDs:', subscriptionId);
          if (stripeSubscriptionId) {
            await pool.query(
              `UPDATE users SET stripe_subscription_id = $1, subscription_status = 'active', updated_at = NOW()
               WHERE LOWER(email) = LOWER($2)`,
              [stripeSubscriptionId, sub.email]
            );
          }
          if (stripeCustomerId || stripeSubscriptionId) {
            await pool.query(
              `UPDATE subscriptions
               SET stripe_customer_id = COALESCE($1, stripe_customer_id),
                   stripe_subscription_id = COALESCE($2, stripe_subscription_id),
                   updated_at = NOW()
               WHERE id = $3`,
              [stripeCustomerId, stripeSubscriptionId, subscriptionId]
            );
          }
          break;
        }

        // Determine billing period
        // sovereign_executive is a one-time payment — access for 100 years
        const isSovereign = sub.plan === 'sovereign_executive';
        const isAnnual = !isSovereign && (
          sub.plan_type === 'annual' ||
          sub.amount_cents === INDIVIDUAL_ANNUAL_CENTS
        );
        const expiresAt = new Date();
        if (isSovereign) {
          expiresAt.setFullYear(expiresAt.getFullYear() + 100); // Lifetime access
        } else if (isAnnual) {
          expiresAt.setFullYear(expiresAt.getFullYear() + 1);
        } else {
          expiresAt.setMonth(expiresAt.getMonth() + 1);
        }

        const whClient = await pool.connect();
        try {
          await whClient.query('BEGIN');

          // If mixed payment, deduct balance portion
          if (sub.payment_method === 'mixed' && sub.balance_applied_cents > 0) {
            const affResult = await whClient.query(
              'SELECT id, approved_balance_cents FROM affiliates WHERE LOWER(email) = LOWER($1)',
              [sub.email.toLowerCase()]
            );
            if (affResult.rows.length > 0) {
              const aff = affResult.rows[0];
              const newBal = Math.max(0, aff.approved_balance_cents - sub.balance_applied_cents);
              await whClient.query(
                'UPDATE affiliates SET approved_balance_cents = $1, updated_at = NOW() WHERE id = $2',
                [newBal, aff.id]
              );
              await whClient.query(
                `INSERT INTO balance_transactions
                 (affiliate_id, subscription_id, type, amount_cents, description, balance_before_cents, balance_after_cents)
                 VALUES ($1, $2, 'payment', $3, $4, $5, $6)`,
                [aff.id, subscriptionId, sub.balance_applied_cents,
                 'Pro subscription payment (webhook auto-verify, balance portion)',
                 aff.approved_balance_cents, newBal]
              );
            }
          }

          // Mark subscription completed, store Stripe IDs
          await whClient.query(
            `UPDATE subscriptions
             SET status = 'completed', started_at = NOW(), expires_at = $1,
                 stripe_customer_id = COALESCE($2, stripe_customer_id),
                 stripe_subscription_id = COALESCE($3, stripe_subscription_id),
                 updated_at = NOW()
             WHERE id = $4`,
            [expiresAt, stripeCustomerId, stripeSubscriptionId, subscriptionId]
          );

          // Activate Pro on user record
          await whClient.query(
            `INSERT INTO users (email, plan, paid_until, stripe_subscription_id, subscription_status, created_at)
             VALUES ($1, 'paid', $2, $3, 'active', NOW())
             ON CONFLICT (LOWER(email))
             DO UPDATE SET plan = 'paid', paid_until = $2,
                           stripe_subscription_id = COALESCE($3, users.stripe_subscription_id),
                           subscription_status = 'active', updated_at = NOW()`,
            [sub.email.toLowerCase(), expiresAt, stripeSubscriptionId]
          );

          // Update subscription plan type and pricing_tier on user record
          const whPlanType = sub.plan_type || (isAnnual ? 'annual' : 'monthly');
          const whPricingTier = PLAN_TO_PRICING_TIER[sub.plan] || 'individual_pro';
          await whClient.query(
            `UPDATE users SET subscription_plan_type = $1, pricing_tier = $2 WHERE LOWER(email) = LOWER($3)`,
            [whPlanType, whPricingTier, sub.email]
          );

          // family Pro: mark tier + link family
          if (sub.plan === 'household_pro') {
            await whClient.query(
              `UPDATE users SET subscription_tier = 'family' WHERE LOWER(email) = LOWER($1)`,
              [sub.email]
            );
            const whOwner = await whClient.query(
              'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [sub.email]
            );
            if (whOwner.rows.length > 0) {
              const whHousehold = await whClient.query(
                'SELECT id FROM households WHERE owner_id = $1 ORDER BY created_at DESC LIMIT 1',
                [whOwner.rows[0].id]
              );
              if (whHousehold.rows.length > 0) {
                await whClient.query(
                  'UPDATE subscriptions SET household_id = $1 WHERE id = $2',
                  [whHousehold.rows[0].id, subscriptionId]
                );
              }
            }
          }

          await whClient.query('COMMIT');
        } catch (err) {
          await whClient.query('ROLLBACK');
          throw err;
        } finally {
          whClient.release();
        }

        // Async lifecycle hooks
        const whUserRes = await pool.query(
          'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [sub.email]
        );
        const whUserId = whUserRes.rows.length > 0 ? whUserRes.rows[0].id : null;
        processCommission(subscriptionId, false).catch(err =>
          console.error('[Stripe Webhook] Commission error:', err.message));
        if (whUserId) {
          convertGhostToGold(whUserId).catch(() => {});
          processOrphanUpgrade(whUserId).catch(() => {});
          // If this user was a family plan member, unfreeze their frozen commissions on Pro upgrade
          if (sub.plan !== 'household_pro') {
            unfreezeCommissionsAfterProUpgrade(whUserId).catch(() => {});
          }
          // Check Junior affiliate unlock (18th birthday + curriculum + milestones)
          checkAndGrantAffiliateAccess(whUserId).catch(() => {});

          // Business → provision BUSINESS + sponsored PERSONAL INDIVIDUAL workspaces
          // Elite standalone → unlock personal Elite seat
          try {
            const {
              provisionBusinessWithLinkedIndividual,
              activatePersonalEliteForUser
            } = require('./lib/workspaceProvisioner');
            const pricing = PLAN_TO_PRICING_TIER[sub.plan] || '';
            if (pricing === 'business_bundle' || pricing === 'business_core' || sub.plan === 'business_bundle') {
              provisionBusinessWithLinkedIndividual(
                whUserId,
                'Business Workspace',
                stripeSubscriptionId || null
              ).catch((err) => console.warn('[Stripe Webhook] business workspace provision:', err.message));
            } else if (pricing === 'tfr_elite' || sub.plan === 'tfr_elite') {
              activatePersonalEliteForUser(whUserId, stripeSubscriptionId || null)
                .catch((err) => console.warn('[Stripe Webhook] personal elite activate:', err.message));
            }
          } catch (wsErr) {
            console.warn('[Stripe Webhook] workspace provision skipped:', wsErr.message);
          }
        }

        console.log(`[Stripe Webhook] checkout.session.completed: activated sub #${subscriptionId} for ${sub.email}, expires ${expiresAt.toISOString()}`);
        break;
      }

      // ── invoice.payment_succeeded ────────────────────────────────────────────
      // Fires on every successful renewal payment.
      // Extends paid_until by 1 month or 1 year based on the subscription plan.
      case 'invoice.payment_succeeded': {
        const invoice = event.data.object;

        // First payment is handled by checkout.session.completed — skip here
        if (invoice.billing_reason === 'subscription_create') {
          console.log('[Stripe Webhook] invoice.payment_succeeded: billing_reason=subscription_create, handled by checkout.session.completed, skipping');
          break;
        }

        const stripeSubId = invoice.subscription;
        if (!stripeSubId) {
          console.log('[Stripe Webhook] invoice.payment_succeeded: no subscription ID, skipping');
          break;
        }

        // Look up user by stripe_subscription_id
        const renewUserRes = await pool.query(
          `SELECT id, email, plan, paid_until, subscription_plan_type
           FROM users WHERE stripe_subscription_id = $1`,
          [stripeSubId]
        );

        if (renewUserRes.rows.length === 0) {
          console.warn('[Stripe Webhook] invoice.payment_succeeded: no user found for stripe_subscription_id:', stripeSubId);
          break;
        }
        const renewUser = renewUserRes.rows[0];

        if (STRIPE_EXEMPT_EMAILS.includes(renewUser.email.toLowerCase())) {
          console.log('[Stripe Webhook] Skipping exempt account:', renewUser.email);
          break;
        }

        // Get plan_type from most recent completed subscription record
        const planTypeRes = await pool.query(
          `SELECT plan_type, plan FROM subscriptions
           WHERE LOWER(email) = LOWER($1) AND status = 'completed'
           ORDER BY created_at DESC LIMIT 1`,
          [renewUser.email]
        );
        const planType = planTypeRes.rows.length > 0
          ? planTypeRes.rows[0].plan_type
          : (renewUser.subscription_plan_type || 'monthly');
        const subPlan = planTypeRes.rows.length > 0 ? planTypeRes.rows[0].plan : 'pro';
        const isAnnualRenewal = planType === 'annual';

        // Extend from current paid_until (or now if already expired)
        const currentPaidUntil = renewUser.paid_until ? new Date(renewUser.paid_until) : new Date();
        const baseDate = currentPaidUntil > new Date() ? currentPaidUntil : new Date();
        const newPaidUntil = new Date(baseDate);
        if (isAnnualRenewal) {
          newPaidUntil.setFullYear(newPaidUntil.getFullYear() + 1);
        } else {
          newPaidUntil.setMonth(newPaidUntil.getMonth() + 1);
        }

        await pool.query(
          `UPDATE users
           SET plan = 'paid', paid_until = $1, subscription_status = 'active', updated_at = NOW()
           WHERE id = $2`,
          [newPaidUntil, renewUser.id]
        );

        // Update the subscription record's expires_at (most recent completed subscription for this user)
        await pool.query(
          `UPDATE subscriptions
           SET expires_at = $1, updated_at = NOW()
           WHERE id = (
             SELECT id FROM subscriptions
             WHERE LOWER(email) = LOWER($2) AND status = 'completed'
               AND (stripe_subscription_id = $3 OR stripe_subscription_id IS NULL)
             ORDER BY created_at DESC
             LIMIT 1
           )`,
          [newPaidUntil, renewUser.email, stripeSubId]
        );

        // family Pro note: member access inherits from owner's paid_until via hasProAccess()
        // No additional action needed — the owner's paid_until extension covers all members.

        console.log(`[Stripe Webhook] invoice.payment_succeeded: extended Pro for ${renewUser.email} until ${newPaidUntil.toISOString()} (${planType})`);
        break;
      }

      // ── customer.subscription.deleted ────────────────────────────────────────
      // Fires when a subscription is cancelled (immediately or at period end).
      // We mark the subscription cancelled but leave paid_until intact —
      // access expires naturally when paid_until is reached.
      case 'customer.subscription.deleted': {
        const deletedSub = event.data.object;
        const delStripeSubId = deletedSub.id;

        const delUserRes = await pool.query(
          'SELECT id, email, paid_until FROM users WHERE stripe_subscription_id = $1',
          [delStripeSubId]
        );

        if (delUserRes.rows.length === 0) {
          console.warn('[Stripe Webhook] customer.subscription.deleted: no user found for:', delStripeSubId);
          break;
        }
        const delUser = delUserRes.rows[0];

        if (STRIPE_EXEMPT_EMAILS.includes(delUser.email.toLowerCase())) break;

        // Mark subscription cancelled; access expires when paid_until is reached
        await pool.query(
          `UPDATE users SET subscription_status = 'cancelled', updated_at = NOW() WHERE id = $1`,
          [delUser.id]
        );
        if (await commissionSource.tableExists(pool, 'subscriptions')) {
          await pool.query(
            `UPDATE subscriptions SET status = 'cancelled', updated_at = NOW()
             WHERE stripe_subscription_id = $1`,
            [delStripeSubId]
          );
        } else if (await commissionSource.tableExists(pool, 'stripe_subscriptions')) {
          await pool.query(
            `UPDATE stripe_subscriptions SET status = 'cancelled' WHERE stripe_subscription_id = $1`,
            [delStripeSubId]
          );
        }

        // Business cancel → linked personal FREE unless standalone Elite paid
        try {
          const uTier = await pool.query(
            `SELECT pricing_tier, cohort_authorized_tier FROM users WHERE id = $1`,
            [delUser.id]
          );
          const pt = (uTier.rows[0] && uTier.rows[0].pricing_tier) || '';
          const auth = (uTier.rows[0] && uTier.rows[0].cohort_authorized_tier) || '';
          if (
            pt === 'business_bundle' ||
            pt === 'business_core' ||
            String(auth).toUpperCase() === 'BUSINESS'
          ) {
            const { handleBusinessCancellationForUser } = require('./lib/workspaceProvisioner');
            await handleBusinessCancellationForUser(delUser.id);
          }
        } catch (bizCancelErr) {
          console.warn('[Stripe Webhook] business workspace cancel:', bizCancelErr.message);
        }

        console.log(`[Stripe Webhook] customer.subscription.deleted: marked cancelled for ${delUser.email}, access expires ${delUser.paid_until || 'immediately'}`);
        break;
      }

      // ── invoice.payment_failed ───────────────────────────────────────────────
      // Fires when a renewal payment fails.
      // We flag the account as past_due. Stripe will retry automatically.
      // Access continues until paid_until expires naturally.
      case 'invoice.payment_failed': {
        const failedInvoice = event.data.object;
        const failStripeSubId = failedInvoice.subscription;
        if (!failStripeSubId) break;

        const failUserRes = await pool.query(
          'SELECT id, email, paid_until FROM users WHERE stripe_subscription_id = $1',
          [failStripeSubId]
        );

        if (failUserRes.rows.length === 0) {
          console.warn('[Stripe Webhook] invoice.payment_failed: no user found for:', failStripeSubId);
          break;
        }
        const failUser = failUserRes.rows[0];

        if (STRIPE_EXEMPT_EMAILS.includes(failUser.email.toLowerCase())) break;

        // Flag as past_due — access still continues until paid_until expires
        await pool.query(
          `UPDATE users SET subscription_status = 'past_due', updated_at = NOW() WHERE id = $1`,
          [failUser.id]
        );

        console.log(`[Stripe Webhook] invoice.payment_failed: flagged past_due for ${failUser.email} (access until ${failUser.paid_until || 'expired'})`);
        break;
      }

      default:
        console.log('[Stripe Webhook] Unhandled event type:', event.type);
    }
  } catch (err) {
    console.error('[Stripe Webhook] Error processing event', event.type, ':', err.message, err.stack);
    try {
      if (event.id && !(await require('./lib/affiliateCommissionSource').tableExists(pool, 'subscriptions'))) {
        await pool.query('DELETE FROM processed_stripe_events WHERE event_id = $1', [event.id]);
      }
    } catch (retryErr) {
      console.error('[Stripe Webhook] Could not release failed event for retry:', retryErr.message);
    }
    return res.status(500).json({ error: 'Internal webhook processing error' });
  }

  res.json({ received: true });
}

stripeWebhookRouter.setLegacyStripeWebhookHandler(handleLegacyStripeWebhook);

app.get('/api/subscriptions/status', async (req, res) => {
  try {
    const { email } = req.query;

    if (!email) {
      return res.status(400).json({ error: 'email query parameter required' });
    }

    const userResult = await pool.query(
      `SELECT id, email, plan, paid_until, is_creator, promo_code_used, promo_grace_expired,
              subscription_plan_type
       FROM users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );

    if (userResult.rows.length === 0) {
      return res.json({ plan: 'free', paid: false });
    }

    const user = userResult.rows[0];
    // Use centralized Pro access check (single source of truth)
    const hasPro = await hasProAccess(user);

    res.json({
      plan: hasPro ? 'paid' : 'free',
      paid: hasPro,
      paid_until: user.paid_until,
      is_creator: user.is_creator || (user.email && user.email.toLowerCase() === CREATOR_EMAIL) || false,
      has_promo: !!user.promo_code_used,
      subscription_plan_type: user.subscription_plan_type || 'monthly'
    });
  } catch (err) {
    console.error('GET /api/subscriptions/status error:', err.message);
    res.status(500).json({ error: 'Failed to get subscription status' });
  }
});

// Pricing info — returns current tier pricing
app.get('/api/pricing/info', async (req, res) => {
  try {
    res.json({
      // Individual Pro pricing (supports monthly + annual)
      monthly_cents: INDIVIDUAL_MONTHLY_CENTS,
      annual_cents: INDIVIDUAL_ANNUAL_CENTS,
      annual_savings_pct: Math.round((1 - (INDIVIDUAL_ANNUAL_CENTS / 12) / INDIVIDUAL_MONTHLY_CENTS) * 100),
      // ── All tiers ────────────────────────────────────────────────────────
      new_tiers: [
        {
          id: 'individual_pro',
          name: 'Individual Pro',
          levels: 'Levels 3–6 — Single User',
          monthly_cents: INDIVIDUAL_MONTHLY_CENTS,
          annual_cents: INDIVIDUAL_ANNUAL_CENTS,
          billing: 'monthly_or_annual',
          stripe_link_monthly_available: !!STRIPE_INDIVIDUAL_MONTHLY_LINK,
          stripe_link_annual_available: !!STRIPE_INDIVIDUAL_ANNUAL_LINK,
        },
        {
          id: 'tfr_pro',
          name: 'Family Pro',
          levels: 'Levels 3–6',
          monthly_cents: TFR_PRO_MONTHLY_CENTS,
          billing: 'monthly',
          stripe_link_available: !!STRIPE_TFR_PRO_MONTHLY_LINK,
        },
        {
          id: 'business_core',
          name: 'Business Core',
          levels: 'Levels 7–9',
          monthly_cents: BUSINESS_CORE_MONTHLY_CENTS,
          billing: 'monthly',
          stripe_link_available: !!STRIPE_BUSINESS_CORE_MONTHLY_LINK,
        },
        {
          id: 'business_bundle',
          name: 'Full Business Bundle',
          levels: 'Levels 7–9 + All Add-Ons',
          monthly_cents: BUSINESS_BUNDLE_MONTHLY_CENTS,
          billing: 'monthly',
          stripe_link_available: !!STRIPE_BUSINESS_BUNDLE_MONTHLY_LINK,
        },
        {
          id: 'tfr_elite',
          name: 'Elite Pro',
          levels: 'Levels 10–12',
          monthly_cents: TFR_ELITE_MONTHLY_CENTS,
          billing: 'monthly',
          stripe_link_available: !!STRIPE_TFR_ELITE_MONTHLY_LINK,
        },
        {
          id: 'sovereign_executive',
          name: 'Sovereign Executive',
          levels: 'Level 12',
          monthly_cents: null,
          one_time_cents: SOVEREIGN_EXEC_CENTS,
          billing: 'one_time',
          stripe_link_available: !!STRIPE_SOVEREIGN_LINK,
        },
      ]
    });
  } catch (err) {
    console.error('GET /api/pricing/info error:', err.message);
    res.status(500).json({ error: 'Failed to get pricing info' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── AFFILIATE SYSTEM ────────────────────────────────────
// ═══════════════════════════════════════════════════════════
// Old 50%/10% model removed — all commission rates are in FG_INITIAL_RATES / FG_RECURRING_RATES below
const PAYOUT_MINIMUM_CENTS = 5000;

// Freedom Engine 5-Tier Commission Rates (integer % for DB storage).
// Split math source of truth: lib/commissionWaterfall.js (0.16/0.08/0.04/0.02/0.01).
// Flat rate: same for initial AND all renewals. 31% field pool; unassigned → Company.
// Users are capped at 16% per referral event (Tier 1 only — no Full Capture).
const {
  processCommission: calculateCommissionWaterfall,
  TOTAL_POOL_RATE: FG_POOL_RATE_DECIMAL
} = require('./lib/commissionWaterfall');
const FG_INITIAL_RATES = [16, 8, 4, 2, 1]; // Tiers 1-5 (= STANDARD_COMMISSION_RATES)
const FG_RECURRING_RATES = [16, 8, 4, 2, 1]; // Tiers 1-5 (same as initial)
const FG_POOL_PCT = Math.round(FG_POOL_RATE_DECIMAL * 100); // 31
const FG_USER_CAP_PCT = 16; // Max any single non-company affiliate may earn on one event

// Legacy Placement Startup Rates — Month 1 ONLY (20-5-3-2-1 = 31% total)
// Enroller (who recruited) = 20%, Placement Parent = 5%,
// Tree L3 = 3%, Tree L4 = 2%, Tree L5 = 1%
const FG_LEGACY_ENROLLER_RATE = 20;       // Enroller gets this on Month 1
const FG_LEGACY_PLACEMENT_RATES = [5, 3, 2, 1]; // Placement Parent + 3 tree levels above them

function generateReferralCode(email) {
  const username = email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '');
  const random = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `${username.substring(0, 8).toUpperCase()}${random}`;
}

// ─── MLM TREE PLACEMENT HELPERS ─────────────────────────────────────────────

// Count all Level-1 (first-line, directly under company) affiliates.
// During seed phase: first 100 codeless joiners get Level 1.
async function getFirstLineAffiliateCount() {
  const result = await pool.query(
    "SELECT COUNT(*) FROM affiliates WHERE affiliate_level = 1"
  );
  return parseInt(result.rows[0].count, 10);
}

// Breadth-first placement: find the best parent node for a codeless post-seed signup.
// Algorithm: find the affiliate at the shallowest level with the fewest direct children.
// Tie-break: shallowest level first, then oldest (created_at ASC).
// This naturally fills Level 2 across all Level-1 nodes before going to Level 3, etc.
async function bfsAffiliatePlacement() {
  const result = await pool.query(`
    SELECT a1.id, a1.affiliate_level, a1.user_id,
           COUNT(a2.id) AS child_count
    FROM affiliates a1
    LEFT JOIN affiliates a2 ON a2.parent_affiliate_id = a1.id
    WHERE a1.affiliate_level < 5
      AND a1.status = 'active'
    GROUP BY a1.id, a1.affiliate_level, a1.user_id, a1.created_at
    ORDER BY COUNT(a2.id) ASC, a1.affiliate_level ASC, a1.created_at ASC
    LIMIT 1
  `);

  if (result.rows.length === 0) {
    // Fallback: place at Level 1 (shouldn't happen post-seed)
    return { parentAffiliateId: null, affiliateLevel: 1, placementMethod: 'bfs', parentUserId: null };
  }

  const parent = result.rows[0];
  return {
    parentAffiliateId: parent.id,
    affiliateLevel: parent.affiliate_level + 1,
    placementMethod: 'bfs',
    parentUserId: parent.user_id
  };
}

// Get the front-line child count for an affiliate (direct recruits, non-revoked, non-ghost)
async function getAffiliateFrontLineWidth(affiliateId) {
  const result = await pool.query(
    `SELECT COUNT(*) AS count FROM affiliates
     WHERE parent_affiliate_id = $1 AND status != 'revoked'`,
    [affiliateId]
  );
  return parseInt(result.rows[0].count);
}

// Get the next leg position for an affiliate's front line (1-indexed)
async function getNextLegPosition(affiliateId) {
  const result = await pool.query(
    `SELECT COALESCE(MAX(leg_position), 0) + 1 AS next_pos
     FROM affiliates
     WHERE parent_affiliate_id = $1 AND status != 'revoked'`,
    [affiliateId]
  );
  return parseInt(result.rows[0].next_pos);
}

// Find the weakest leg (fewest total descendants) for Legacy Placement overflow.
// "Weakest" = the direct child with the smallest subtree size (closest to needing
// a Level-5 anchor). Ties broken by oldest creation date.
async function findWeakestLeg(affiliateId) {
  const result = await pool.query(`
    WITH direct_children AS (
      SELECT id, user_id, affiliate_level, created_at
      FROM affiliates
      WHERE parent_affiliate_id = $1
        AND status != 'revoked'
        AND is_ghost_slot = false
    ),
    subtree_counts AS (
      SELECT dc.id, dc.user_id, dc.affiliate_level, dc.created_at,
             (
               SELECT COUNT(*)
               FROM affiliates desc_a
               WHERE desc_a.parent_affiliate_id = dc.id
                 AND desc_a.status != 'revoked'
             ) AS direct_child_count
      FROM direct_children dc
    )
    SELECT id, user_id, affiliate_level, direct_child_count
    FROM subtree_counts
    ORDER BY direct_child_count ASC, created_at ASC
    LIMIT 1
  `, [affiliateId]);

  return result.rows.length > 0 ? result.rows[0] : null;
}

// Determine where a joining user should be placed in the affiliate tree.
// 4x5 Gated Progression rules:
//   1. Referral code (referred_by_user_id set):
//      a. Referrer has capacity in current phase (< current_phase * 4 legs) → place directly
//      b. Referrer at phase capacity → Legacy Placement: drop to weakest leg
//   2. Seed phase (< 100 Level-1 affiliates) → Level 1 (corporate/seed)
//   3. Post-seed → BFS auto-placement under corporate node
async function determineAffiliatePlacement(userId) {
  const userResult = await pool.query(
    'SELECT id, referred_by_user_id FROM users WHERE id = $1', [userId]
  );
  if (userResult.rows.length === 0) {
    return { parentAffiliateId: null, affiliateLevel: 1, placementMethod: 'seed', parentUserId: null, isLegacyPlacement: false, enrollerId: null };
  }

  const referredByUserId = userResult.rows[0].referred_by_user_id;

  // ── Case 1: User was referred via a referral code ─────────────────────────
  if (referredByUserId) {
    const parentAff = await pool.query(
      `SELECT id, affiliate_level, current_phase FROM affiliates
       WHERE user_id = $1 AND status != 'revoked'`,
      [referredByUserId]
    );

    if (parentAff.rows.length > 0) {
      const p = parentAff.rows[0];
      const currentPhase = p.current_phase || 1;
      const maxWidth = currentPhase * 4; // 4x5: 4 legs per phase, max 20 total

      const currentWidth = await getAffiliateFrontLineWidth(p.id);

      if (currentWidth < maxWidth) {
        // ── Direct placement: referrer has capacity in current phase ──────
        const nextPos = await getNextLegPosition(p.id);
        return {
          parentAffiliateId: p.id,
          affiliateLevel: (p.affiliate_level || 1) + 1,
          placementMethod: 'code',
          parentUserId: referredByUserId,
          isLegacyPlacement: false,
          enrollerId: null,
          legPosition: nextPos
        };
      } else {
        // ── Legacy Placement: referrer at phase capacity ──────────────────
        // Drop recruit into the referrer's weakest leg (fewest descendants).
        // Enroller earns 20% Month 1 (vs standard 16%).
        console.log(`[Placement] ${referredByUserId} at phase capacity (${currentWidth}/${maxWidth}) → Legacy Placement for user ${userId}`);
        const weakestLeg = await findWeakestLeg(p.id);

        if (weakestLeg) {
          const nextPos = await getNextLegPosition(weakestLeg.id);
          return {
            parentAffiliateId: weakestLeg.id,
            affiliateLevel: (weakestLeg.affiliate_level || 1) + 1,
            placementMethod: 'legacy_drop',
            parentUserId: weakestLeg.user_id,
            isLegacyPlacement: true,
            enrollerId: p.id, // original recruiter (earns 20% Month 1)
            legPosition: nextPos
          };
        }

        // Fallback: place directly despite capacity (edge case, no legs exist yet)
        const nextPosFallback = await getNextLegPosition(p.id);
        return {
          parentAffiliateId: p.id,
          affiliateLevel: (p.affiliate_level || 1) + 1,
          placementMethod: 'code',
          parentUserId: referredByUserId,
          isLegacyPlacement: false,
          enrollerId: null,
          legPosition: nextPosFallback
        };
      }
    }

    // Referrer exists but isn't an affiliate yet — place under them at level 2
    return {
      parentAffiliateId: null,
      affiliateLevel: 2,
      placementMethod: 'code',
      parentUserId: referredByUserId,
      isLegacyPlacement: false,
      enrollerId: null,
      legPosition: 1
    };
  }

  // ── Case 2: No referral code — check seed phase ───────────────────────────
  // Corporate/seed placements have unlimited width (Master Node has no phase cap).
  const firstLineCount = await getFirstLineAffiliateCount();
  if (firstLineCount < 100) {
    return { parentAffiliateId: null, affiliateLevel: 1, placementMethod: 'seed', parentUserId: null, isLegacyPlacement: false, enrollerId: null };
  }

  // ── Case 3: Post-seed — BFS placement ────────────────────────────────────
  // BFS under the corporate node has no width cap (infinite Master Node width).
  const bfsResult = await bfsAffiliatePlacement();
  return { ...bfsResult, isLegacyPlacement: false, enrollerId: null };
}

// ═══════════════════════════════════════════════════════════
// ─── ORPHAN PLACEMENT SYSTEM ─────────────────────────────
// ═══════════════════════════════════════════════════════════

// ── MERIT GATE — Company Gift Slot Mapping ────────────────────────────────────
//
// Under the 3:1 Merit Gate system, each affiliate receives a maximum of 3 company
// gifts, placed at slots 1, 5, and 9.  Slots 2-4, 6-8 are user-recruited.
//
// NO AUTO-FILL: Company gift slots are awarded only through merit-based queue
// placement via the Master Valve sliding-scale algorithm.  There is no timed
// auto-fill safety net.  The 14-day silent Slot 1 auto-fill (runSilentAutoFill)
// has been permanently disabled.  Orphans without an eligible merit-queue
// recipient remain in the pool until a qualifying affiliate earns placement.
//
//   Slot 1 : 1st company gift  (merit queue — no auto-fill)
//   Slot 5 : 2nd company gift  (gate: active_personals >= 3 required)
//   Slot 9 : 3rd company gift  (final — no gate beyond personals from Slot 5)
//   > Slot 9 : no more company gifts (returns null)
//
// Width limit: 20 total slots per affiliate (preserved from 4x5 system).
function getOrphanSlotForPhase(phase) {
  // Maps phase → first available company gift slot for that phase.
  // Only phases 1-3 have company gifts under the 3:1 Merit Gate.
  if (phase === 1) return 1;
  if (phase === 2) return 5;
  if (phase === 3) return 9;
  // Phases 4-5 no longer yield company gifts
  return null;
}

// Returns the next company gift slot after the current one.
// After 3 gifts (slot 9) → null (eligibility ends).
function getNextCompanyGiftSlot(currentSlot) {
  if (currentSlot === 1) return 5;
  if (currentSlot === 5) return 9;
  return null; // slot 9 was the 3rd and final gift
}

// ── MASTER VALVE — Sliding-Scale Orphan Distribution ─────────────────────────
//
// The cycle length is cached in orphan_placement_config.current_cycle_length and
// updated weekly by the recalculateMasterValve() job in affiliate-jobs.js.
//
// Tiers (based on active legs from Company Master Node):
//   Startup  (1-20  legs): cycle=5  → 4 field + 1 corp per cycle
//   Growth   (21-50 legs): cycle=3  → 2 field + 1 corp per cycle
//   Sovereign (51+  legs): cycle=50 → 49 field + 1 corp per cycle
//
// Returns the cycle length for the current valve tier.
// Reads from DB cache; falls back to 5 (startup) if table/row not yet seeded.
async function getMasterValveCycleLength(client) {
  const result = await client.query(
    'SELECT current_cycle_length FROM orphan_placement_config WHERE id = 1'
  );
  if (result.rows.length === 0) return 5; // Startup fallback
  return result.rows[0].current_cycle_length || 5;
}

// Count active direct legs from the Company Master Node.
// "Legs" = direct active children of the master node in the affiliate tree.
async function getActiveLegCountFromMaster(client) {
  const result = await client.query(`
    SELECT COUNT(*) AS leg_count
    FROM affiliates a
    JOIN affiliates master ON master.is_master_node = true
    WHERE a.parent_affiliate_id = master.id
      AND a.status = 'active'
      AND a.is_ghost_slot = false
  `);
  return parseInt(result.rows[0]?.leg_count || 0);
}

// Determine if the next orphan goes to Field or Corp.
// Uses orphan_sequence_number to track position in the ratio cycle.
// Increments the counter. Must be called inside a transaction with FOR UPDATE.
async function determineOrphanDestination(client) {
  const configResult = await client.query(
    'SELECT orphan_sequence_number, current_cycle_length, current_valve_tier FROM orphan_placement_config WHERE id = 1 FOR UPDATE'
  );
  if (configResult.rows.length === 0) return { destination: 'field', valveTier: 'startup', activelegs: 0 };
  const config = configResult.rows[0];
  const seqNum = config.orphan_sequence_number;

  // Use cached cycle length from Master Valve (updated weekly)
  const cycleLength = config.current_cycle_length || 5;
  const valveTier = config.current_valve_tier || 'startup';
  const positionInCycle = seqNum % cycleLength;
  // Last slot in the cycle = Corp
  const destination = (positionInCycle === cycleLength - 1) ? 'corp' : 'field';

  // Advance counter
  await client.query(
    'UPDATE orphan_placement_config SET orphan_sequence_number = orphan_sequence_number + 1, updated_at = NOW() WHERE id = 1'
  );
  return { destination, valveTier };
}

// Find the longest-waiting eligible affiliate for orphan placement.
// Merit Gate eligibility rules:
//   ✅ Active, non-ghost, orphan_placement_eligible, FACTS certified
//   ✅ Has an open orphan slot queued (next_orphan_slot IS NOT NULL)
//   ✅ Has received fewer than 3 company gifts (company_gifts_received < 3)
//   ✅ Slot 5 gate: if requesting Slot 5, must have personal_recruit_count >= 3
async function findNextEligibleAffiliateForOrphan(client) {
  const result = await client.query(`
    SELECT a.id, a.user_id, a.next_orphan_slot, a.orphan_waiting_since,
           a.affiliate_level, a.company_gifts_received, a.personal_recruit_count
    FROM affiliates a
    JOIN users u ON u.id = a.user_id
    WHERE a.status = 'active'
      AND a.is_ghost_slot = false
      AND a.orphan_placement_eligible = true
      AND (u.is_facts_certified = true OR a.is_facts_certified = true)
      AND a.next_orphan_slot IS NOT NULL
      AND a.orphan_waiting_since IS NOT NULL
      AND a.company_gifts_received < 3
      AND (
        a.next_orphan_slot != 5
        OR a.personal_recruit_count >= 3
        -- Slot 5 Merit Gate: must have ≥3 active personals before receiving 2nd gift
      )
    ORDER BY a.orphan_waiting_since ASC
    LIMIT 1
  `);
  return result.rows.length > 0 ? result.rows[0] : null;
}

// Full orphan placement flow — called when a holding-tank user upgrades to Pro.
// Determines Field vs Corp via Master Valve sliding scale, then applies Merit Gate.
async function processOrphanUpgrade(userId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Only process if user is in the pool in waiting_upgrade state
    const orphanResult = await client.query(
      `SELECT * FROM orphan_pool WHERE user_id = $1 AND status = 'waiting_upgrade'`,
      [userId]
    );
    if (orphanResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return;
    }

    // Preserve referrals and the company/orphan split recorded at registration.
    const assignments = await client.query("SELECT to_regclass('orphan_assignment_events') IS NOT NULL AS present");
    if (assignments.rows[0].present) {
      const assigned = await client.query(
        'SELECT destination FROM orphan_assignment_events WHERE new_user_id = $1',
        [userId]
      );
      if (assigned.rows[0] && assigned.rows[0].destination !== 'orphan_pool') {
        await client.query('ROLLBACK');
        return;
      }
      if (assigned.rows[0] && assigned.rows[0].destination === 'orphan_pool') {
        await require('./modules/mod_affiliate/orphan-router').upgradePooledOrphan(client, userId);
        await client.query('COMMIT');
        return;
      }
    }

    // Mark as upgraded (ready to place)
    await client.query(
      `UPDATE orphan_pool SET status = 'ready_to_place', upgraded_at = NOW() WHERE user_id = $1`,
      [userId]
    );

    // Determine destination via Master Valve sliding scale
    const { destination, valveTier } = await determineOrphanDestination(client);

    // Count current active legs for audit trail
    const activeLegCount = await getActiveLegCountFromMaster(client);

    if (destination === 'field') {
      const eligibleAffiliate = await findNextEligibleAffiliateForOrphan(client);

      if (eligibleAffiliate) {
        const slotNum = eligibleAffiliate.next_orphan_slot;

        // Get the orphan user's email
        const orphanUser = await client.query(
          'SELECT email, referred_by_user_id FROM users WHERE id = $1', [userId]
        );
        if (orphanUser.rows.length === 0) { await client.query('ROLLBACK'); return; }
        const orphanEmail = orphanUser.rows[0].email;

        // Check if orphan is already in affiliates (ghost slot from a previous referral — edge case)
        const existingAff = await client.query(
          'SELECT id FROM affiliates WHERE user_id = $1', [userId]
        );
        if (existingAff.rows.length === 0) {
          // Place orphan in the affiliate's tree (no level cap — 4x5 supports deep chains)
          const orphanLevel = (eligibleAffiliate.affiliate_level || 1) + 1;
          const orphanNextPos = await getNextLegPosition(eligibleAffiliate.id);
          await client.query(
            `INSERT INTO affiliates
               (user_id, email, referral_code, status, parent_affiliate_id, affiliate_level,
                placement_method, is_ghost_slot, leg_position, good_standing_started_at, created_at)
             VALUES ($1, $2, NULL, 'active', $3, $4, 'orphan', false, $5, NOW(), NOW())`,
            [userId, orphanEmail, eligibleAffiliate.id, orphanLevel, orphanNextPos]
          );
          // Link user's referred_by_user_id to the receiving affiliate's user
          await client.query(
            `UPDATE users SET referred_by_user_id = $1 WHERE id = $2 AND referred_by_user_id IS NULL`,
            [eligibleAffiliate.user_id, userId]
          );
        }

        // Mark orphan as placed
        await client.query(
          `UPDATE orphan_pool
           SET status = 'placed', placement_affiliate_id = $1, placement_slot = $2, placed_at = NOW()
           WHERE user_id = $3`,
          [eligibleAffiliate.id, slotNum, userId]
        );

        // ── Merit Gate: Advance orphan slot to next company gift position ──────
        // Company gift slots: 1 → 5 → 9 → null (max 3 gifts)
        const nextSlot = getNextCompanyGiftSlot(slotNum);

        await client.query(
          `UPDATE affiliates
           SET orphans_received        = orphans_received + 1,
               company_gifts_received  = company_gifts_received + 1,
               orphan_waiting_since    = CASE WHEN $1 IS NOT NULL THEN NOW() ELSE NULL END,
               next_orphan_slot        = $1,
               updated_at              = NOW()
           WHERE id = $2`,
          [nextSlot, eligibleAffiliate.id]
        );

        // ── Audit Log ─────────────────────────────────────────────────────────
        await client.query(
          `INSERT INTO assignment_log
             (orphan_user_id, assigned_affiliate_id, slot_number, destination,
              valve_tier, active_legs_at_time, is_auto_fill, merit_gate_passed)
           VALUES ($1, $2, $3, 'field', $4, $5, false, true)`,
          [userId, eligibleAffiliate.id, slotNum, valveTier, activeLegCount]
        );

        console.log(`[Orphan] Field placement: user ${userId} → affiliate ${eligibleAffiliate.id} slot ${slotNum} [${valveTier}]`);
      } else {
        // No eligible affiliates → fallback to Corp (all field slots blocked by Merit Gate)
        await client.query(
          `UPDATE orphan_pool SET status = 'corp_placed', placed_at = NOW() WHERE user_id = $1`, [userId]
        );
        await client.query(
          `UPDATE orphan_placement_config SET corp_front_line_width = corp_front_line_width + 1, updated_at = NOW() WHERE id = 1`
        );
        await client.query(
          `INSERT INTO assignment_log
             (orphan_user_id, assigned_affiliate_id, slot_number, destination,
              valve_tier, active_legs_at_time, is_auto_fill, merit_gate_passed)
           VALUES ($1, NULL, NULL, 'corp_fallback', $2, $3, false, false)`,
          [userId, valveTier, activeLegCount]
        );
        console.log(`[Orphan] No eligible affiliates (Merit Gate) — corp fallback for user ${userId} [${valveTier}]`);
      }
    } else {
      // Corp placement by Master Valve scaling split
      await client.query(
        `UPDATE orphan_pool SET status = 'corp_placed', placed_at = NOW() WHERE user_id = $1`, [userId]
      );
      await client.query(
        `UPDATE orphan_placement_config SET corp_front_line_width = corp_front_line_width + 1, updated_at = NOW() WHERE id = 1`
      );
      await client.query(
        `INSERT INTO assignment_log
           (orphan_user_id, assigned_affiliate_id, slot_number, destination,
            valve_tier, active_legs_at_time, is_auto_fill, merit_gate_passed)
         VALUES ($1, NULL, NULL, 'corp', $2, $3, false, true)`,
        [userId, valveTier, activeLegCount]
      );
      console.log(`[Orphan] Corp placement (Master Valve ${valveTier}): user ${userId}`);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[Orphan] processOrphanUpgrade error:', err.message);
  } finally {
    client.release();
  }
}

// ─── GHOST SLOT CREATION ─────────────────────────────────────────────────────
// Called at signup when a free user signs up via a referral link.
// Creates a ghost affiliate record — they hold a tree position but earn $0 commission.
async function createGhostSlotForReferral(userId, referrerId) {
  try {
    // Don't double-create
    const existing = await pool.query('SELECT id FROM affiliates WHERE user_id = $1', [userId]);
    if (existing.rows.length > 0) return;
    const inPool = await pool.query('SELECT id FROM orphan_pool WHERE user_id = $1', [userId]);
    if (inPool.rows.length > 0) return;

    // Find referrer's affiliate record
    const referrerAff = await pool.query(
      `SELECT id, affiliate_level FROM affiliates WHERE user_id = $1 AND status IS DISTINCT FROM 'revoked'`,
      [referrerId]
    );
    if (referrerAff.rows.length === 0) {
      // The shared registration router creates the referrer's affiliate profile.
      await require('./modules/mod_affiliate/orphan-router').routeOrphanUser(pool, { newUserId: userId });
      return;
    }

    const referrerAffiliate = referrerAff.rows[0];
    const ghostLevel = (referrerAffiliate.affiliate_level || 1) + 1;

    const userResult = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
    if (userResult.rows.length === 0) return;

    const nextLegPos = await getNextLegPosition(referrerAffiliate.id);

    // Insert ghost slot record
    await pool.query(
      `INSERT INTO affiliates
         (user_id, email, referral_code, status, parent_affiliate_id, affiliate_level,
          placement_method, is_ghost_slot, leg_position, created_at)
       VALUES ($1, $2, NULL, 'active', $3, $4, 'ghost', true, $5, NOW())
       ON CONFLICT DO NOTHING`,
      [userId, userResult.rows[0].email, referrerAffiliate.id, ghostLevel, nextLegPos]
    );

    // Increment referrer's personal_recruit_count (they personally referred this person)
    // Ghost slots DO count as personal recruits — they just don't earn commission until upgraded.
    await pool.query(
      `UPDATE affiliates SET personal_recruit_count = personal_recruit_count + 1 WHERE id = $1`,
      [referrerAffiliate.id]
    );

    console.log(`[Ghost] Created ghost slot for user ${userId} under affiliate ${referrerAffiliate.id}`);
  } catch (err) {
    console.error('[Ghost] createGhostSlotForReferral error:', err.message);
    // Non-fatal
  }
}

// ─── GHOST → GOLD CONVERSION ─────────────────────────────────────────────────
// Called when a ghost slot user upgrades to Pro.
// Removes ghost status, activates the slot, triggers commission chain.
async function convertGhostToGold(userId) {
  try {
    const ghostResult = await pool.query(
      `SELECT id FROM affiliates WHERE user_id = $1 AND is_ghost_slot = true`,
      [userId]
    );
    if (ghostResult.rows.length === 0) return false;

    await pool.query(
      `UPDATE affiliates
       SET is_ghost_slot = false,
           ghost_upgraded_at = NOW(),
           good_standing_started_at = NOW(),
           status = 'active',
           updated_at = NOW()
       WHERE id = $1`,
      [ghostResult.rows[0].id]
    );
    console.log(`[Ghost→Gold] User ${userId} converted — commission chain now active`);
    return true;
  } catch (err) {
    console.error('[Ghost→Gold] convertGhostToGold error:', err.message);
    return false;
  }
}

// ── 4x5 DEPTH GATE CHECKER ────────────────────────────────────────────────────
//
// For a given affiliate ID and one of their direct children (legs), check if
// that leg's subtree has an active non-ghost member at exactly N hops depth.
// Uses a recursive CTE to walk the parent_affiliate_id chain.
//
// Returns { isDeepEnough: bool, maxDepth: number }
async function checkLegDepth(affiliateId, legId, targetDepth = 5) {
  const result = await pool.query(`
    WITH RECURSIVE leg_tree AS (
      SELECT id, parent_affiliate_id, status, is_ghost_slot, 1 AS depth
      FROM affiliates
      WHERE id = $1

      UNION ALL

      SELECT a.id, a.parent_affiliate_id, a.status, a.is_ghost_slot, lt.depth + 1
      FROM affiliates a
      JOIN leg_tree lt ON a.parent_affiliate_id = lt.id
      WHERE lt.depth < $2
        AND a.status != 'revoked'
    )
    SELECT
      MAX(depth) AS max_depth,
      BOOL_OR(depth = $2 AND status != 'revoked' AND is_ghost_slot = false) AS reached_target
    FROM leg_tree
  `, [legId, targetDepth]);

  if (!result.rows.length) return { isDeepEnough: false, maxDepth: 0 };
  const row = result.rows[0];
  return {
    isDeepEnough: row.reached_target === true,
    maxDepth: parseInt(row.max_depth) || 0
  };
}

// ── CHECK AND UPDATE DEPTH GATES ─────────────────────────────────────────────
//
// Runs daily (via affiliate-jobs.js). For every active affiliate:
//   1. Get the 4 legs in their CURRENT phase
//   2. Check if all 4 legs have an active member at 5 hops below the affiliate
//   3. Update phase_N_depth_gate_met accordingly
//   4. Re-lock if a previously-met gate no longer qualifies (member left/deactivated)
//   5. Advance current_phase if gate is met AND personal_recruit_count >= phase * 3
//
async function checkAndUpdateDepthGates(pool) {
  console.log('Running: Check and update 4x5 phase depth gates...');

  try {
    // Fetch all active, non-ghost affiliates who are building a phase tree
    const affiliatesResult = await pool.query(`
      SELECT a.id, a.email, a.current_phase, a.personal_recruit_count,
             a.phase_1_depth_gate_met, a.phase_2_depth_gate_met,
             a.phase_3_depth_gate_met, a.phase_4_depth_gate_met, a.phase_5_depth_gate_met
      FROM affiliates a
      WHERE a.status = 'active'
        AND a.is_ghost_slot = false
      ORDER BY a.id ASC
    `);

    let phaseAdvances = 0;
    let gatesUpdated = 0;
    let relocks = 0;

    for (const aff of affiliatesResult.rows) {
      const phase = aff.current_phase || 1;

      // Get this affiliate's direct children (legs), ordered by creation / leg_position
      const legsResult = await pool.query(`
        SELECT id, leg_position
        FROM affiliates
        WHERE parent_affiliate_id = $1
          AND status != 'revoked'
        ORDER BY COALESCE(leg_position, id) ASC
        LIMIT 20
      `, [aff.id]);

      const allLegs = legsResult.rows;

      // The 4 legs that belong to the current phase
      // Phase 1 = legs at positions 1-4, Phase 2 = 5-8, Phase 3 = 9-12, etc.
      const phaseStartIdx = (phase - 1) * 4;
      const phaseEndIdx = phase * 4;
      const phaseLegs = allLegs.slice(phaseStartIdx, phaseEndIdx);

      const fieldName = `phase_${phase}_depth_gate_met`;
      const currentGateMet = aff[fieldName] === true;

      // Gate cannot be met if the phase doesn't have all 4 legs yet
      if (phaseLegs.length < 4) {
        if (currentGateMet) {
          // Was met — re-lock
          await pool.query(
            `UPDATE affiliates SET ${fieldName} = false, updated_at = NOW() WHERE id = $1`,
            [aff.id]
          );
          relocks++;
          console.log(`[DepthGate] Phase ${phase} RE-LOCKED for ${aff.email} (only ${phaseLegs.length}/4 legs)`);
        }
        continue;
      }

      // Check if all 4 legs in this phase have an active member at depth 5
      let allLegsDeep = true;
      for (const leg of phaseLegs) {
        const { isDeepEnough } = await checkLegDepth(aff.id, leg.id, 5);
        if (!isDeepEnough) {
          allLegsDeep = false;
          break;
        }
      }

      // Update gate status if it changed
      if (allLegsDeep !== currentGateMet) {
        await pool.query(
          `UPDATE affiliates SET ${fieldName} = $1, updated_at = NOW() WHERE id = $2`,
          [allLegsDeep, aff.id]
        );
        gatesUpdated++;

        if (!allLegsDeep && currentGateMet) {
          relocks++;
          console.log(`[DepthGate] Phase ${phase} RE-LOCKED for ${aff.email} (leg dropped below 5 deep)`);
        } else if (allLegsDeep && !currentGateMet) {
          console.log(`[DepthGate] Phase ${phase} GATE MET for ${aff.email} ✅`);
        }
      }

      // ── Phase advancement check ───────────────────────────────────────────
      // Criteria: gate met + personal_recruit_count >= phase * 3
      // Only advance if currently ON this phase (not already past it)
      const personalsRequired = phase * 3;
      const personalsActual = aff.personal_recruit_count || 0;

      if (allLegsDeep && personalsActual >= personalsRequired && phase < 5) {
        const advanceResult = await pool.query(
          `UPDATE affiliates
           SET current_phase = current_phase + 1, updated_at = NOW()
           WHERE id = $1 AND current_phase = $2
           RETURNING current_phase`,
          [aff.id, phase]
        );

        if (advanceResult.rowCount > 0) {
          phaseAdvances++;
          console.log(`[DepthGate] 🎉 ${aff.email} ADVANCED to Phase ${phase + 1}! (${personalsActual} personals, gate met)`);
        }
      } else if (allLegsDeep && personalsActual < personalsRequired && phase < 5) {
        console.log(`[DepthGate] ${aff.email}: gate met but needs ${personalsRequired - personalsActual} more personals for Phase ${phase + 1}`);
      }
    }

    console.log(
      `[DepthGate] Complete. Affiliates checked: ${affiliatesResult.rows.length}, ` +
      `Gates updated: ${gatesUpdated}, Phase advances: ${phaseAdvances}, Re-locks: ${relocks}`
    );
  } catch (err) {
    console.error('checkAndUpdateDepthGates error:', err.message);
  }
}

// ─── ADD TO ORPHAN POOL ───────────────────────────────────────────────────────
// Called at signup for users with no referral code — they go to the Holding Tank.
async function addToOrphanPool(userId) {
  try {
    await pool.query(
      `INSERT INTO orphan_pool (user_id, status, created_at)
       VALUES ($1, 'waiting_upgrade', NOW())
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
    console.log(`[OrphanPool] User ${userId} added to Holding Tank`);
  } catch (err) {
    console.error('[OrphanPool] addToOrphanPool error:', err.message);
    // Non-fatal
  }
}

app.post('/api/affiliate/join', async (req, res) => {
  try {
    const { email, accept_terms } = req.body;
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Valid email required' });
    }
    if (!accept_terms) {
      return res.status(400).json({ error: 'You must accept the affiliate terms and FTC disclosure to join' });
    }

    const normalizedEmail = email.toLowerCase();
    const userResult = await pool.query(
      `SELECT id, plan, paid_until, is_creator, is_admin, income_programs_blocked, promo_code_used,
              email, name, display_name, referral_code, affiliate_code, affiliate_tier, is_affiliate_disabled
         FROM users WHERE LOWER(email) = $1`,
      [normalizedEmail]
    );

    if (userResult.rows.length === 0) {
      return res.status(400).json({ error: 'User not found' });
    }

    const user = userResult.rows[0];
    const hasPro = await hasProAccess(user.id);

    if (!hasPro) {
      return res.status(403).json({ error: 'Only active paid subscribers can join The Freedom Engine.' });
    }

    // Admin and owner (ex-Future Gen allowlist) accounts are permanently blocked from affiliate enrollment.
    // Owner emails (OWNER_EMAILS) get free sovereign access but earn no commissions or referral payouts.
    if (isAdminIncomeBlockedUser(user)) {
      return res.status(403).json({ error: INCOME_BLOCK_ERROR, code: 'ADMIN_INCOME_BLOCKED' });
    }

    const {
      findAffiliateByUserId,
      ensureLeanAffiliate,
      getTableColumns
    } = require('./lib/affiliateWorkspace');

    const existingAffiliate = await findAffiliateByUserId(pool, user.id);
    if (existingAffiliate) {
      return res.json({ message: 'Already an affiliate', affiliate: existingAffiliate });
    }

    const userCols = await getTableColumns(pool, 'users');
    let referralCode = user.referral_code || null;
    if (!referralCode) {
      let attempts = 0;
      while (attempts < 10) {
        referralCode = generateReferralCode(email);
        const codeCheck = userCols.has('referral_code')
          ? await pool.query('SELECT id FROM users WHERE referral_code = $1', [referralCode])
          : { rows: [] };
        if (codeCheck.rows.length === 0) break;
        attempts++;
      }
      if (userCols.has('referral_code') && referralCode) {
        await pool.query(`UPDATE users SET referral_code = $1 WHERE id = $2`, [
          referralCode,
          user.id
        ]);
      }
    }

    // Prefer lean ensure when fat affiliate columns are absent
    const affCols = await getTableColumns(pool, 'affiliates');
    const leanOnly = [
      'email', 'referral_code', 'parent_affiliate_id', 'affiliate_level', 'placement_method',
      'enrollment_type', 'enroller_id', 'is_legacy_placement', 'leg_position', 'enrolled_at',
      'beta_invites_remaining', 'personal_recruit_count'
    ].some((column) => !affCols.has(column));
    if (leanOnly) {
      const lean = await ensureLeanAffiliate(pool, {
        id: user.id,
        email: user.email,
        name: user.name,
        display_name: user.display_name,
        referral_code: referralCode,
        affiliate_code: user.affiliate_code,
        affiliate_tier: user.affiliate_tier,
        is_affiliate_disabled: user.is_affiliate_disabled,
        _forceEnsure: true
      });
      if (!lean) {
        return res.status(500).json({ error: 'Failed to create affiliate record' });
      }
      return res.json({
        message: 'Welcome to The Freedom Engine!',
        affiliate: { ...lean, email: normalizedEmail, referral_code: referralCode }
      });
    }

    // If user already has an active Pro subscription, start the good standing clock immediately.
    const proCheck = await hasProAccess(user);

    // Determine placement: seed / BFS / code / legacy_drop (4x5 rules)
    const placement = await determineAffiliatePlacement(user.id);

    const enrollmentType = placement.isLegacyPlacement ? 'legacy' : 'standard';
    const enrollerId = placement.enrollerId || null;

    const result = await pool.query(
      `INSERT INTO affiliates (user_id, email, referral_code, status, good_standing_started_at,
                               parent_affiliate_id, affiliate_level, placement_method,
                               enrollment_type, enroller_id, is_legacy_placement, leg_position, enrolled_at)
       VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $8, $9, $10, $11, NOW()) RETURNING *`,
      [user.id, normalizedEmail, referralCode, proCheck ? new Date() : null,
       placement.parentAffiliateId, placement.affiliateLevel, placement.placementMethod,
       enrollmentType, enrollerId, placement.isLegacyPlacement || false, placement.legPosition || null]
    );

    const newAffiliate = result.rows[0];

    // ── Beta Phase Invite Taper: set beta_invites_remaining based on tier ────
    // Tier = affiliate_level (Tier 0 = master node = unlimited, Tier 1-5+ = 5-1)
    // This is set immediately so the affiliate has their invite quota from day 1.
    const inviteLevel = placement.affiliateLevel || 1;
    const betaInvitesRemaining = (inviteLevel <= 0)
      ? null  // Tier 0 / master node = unlimited
      : Math.max(1, 6 - inviteLevel);  // Level 1→5, Level 2→4, …, Level 5+→1
    await pool.query(
      `UPDATE affiliates
       SET beta_invites_remaining = $1, updated_at = NOW()
       WHERE id = $2 AND beta_invites_remaining IS NULL`,
      [betaInvitesRemaining, newAffiliate.id]
    );
    newAffiliate.beta_invites_remaining = betaInvitesRemaining;

    // Sync users.referred_by_user_id (ensures commission chain works for renewals)
    if (placement.parentUserId) {
      await pool.query(
        `UPDATE users SET referred_by_user_id = $1 WHERE id = $2 AND referred_by_user_id IS NULL`,
        [placement.parentUserId, user.id]
      );
    }

    // Increment personal_recruit_count on the ENROLLER (not the placement parent for legacy):
    // - Standard: increment parent's personal_recruit_count
    // - Legacy: increment the enroller's personal_recruit_count (they personally recruited this person)
    // Orphans do NOT count toward personal recruit totals.
    if (placement.parentAffiliateId && !placement.isLegacyPlacement) {
      await pool.query(
        `UPDATE affiliates SET personal_recruit_count = personal_recruit_count + 1, updated_at = NOW()
         WHERE id = $1`,
        [placement.parentAffiliateId]
      );
    } else if (placement.isLegacyPlacement && enrollerId) {
      await pool.query(
        `UPDATE affiliates SET personal_recruit_count = personal_recruit_count + 1, updated_at = NOW()
         WHERE id = $1`,
        [enrollerId]
      );
    }

    res.json({ message: 'Welcome to the affiliate program!', affiliate: newAffiliate, placement_type: enrollmentType });
  } catch (err) {
    console.error('POST /api/affiliate/join error:', err.message);
    res.status(500).json({ error: 'Failed to join The Freedom Engine' });
  }
});

app.get('/api/affiliate/dashboard', async (req, res) => {
  try {
    const { email } = req.query;
    if (!email) {
      return res.status(400).json({ error: 'email query parameter required' });
    }

    const {
      buildAffiliateDashboardPayload
    } = require('./lib/affiliateWorkspace');
    const built = await buildAffiliateDashboardPayload(
      pool,
      email,
      process.env.APP_URL || 'https://app.factsmoney.com'
    );
    if (!built.ok) {
      return res.status(built.status || 404).json({ error: built.error || 'Not an affiliate' });
    }
    res.json(built.payload);
  } catch (err) {
    console.error('GET /api/affiliate/dashboard error:', err.message);
    res.status(500).json({ error: 'Failed to fetch affiliate dashboard' });
  }
});

app.post('/api/affiliate/request-payout', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'email required' });

    const {
      resolveAffiliateWorkspace,
      getTableColumns,
      buildAffiliateDashboardPayload
    } = require('./lib/affiliateWorkspace');
    const { tableExists } = require('./lib/transaction-columns');

    const resolved = await resolveAffiliateWorkspace(pool, email, { ensure: false });
    if (!resolved.ok) {
      return res.status(resolved.status || 404).json({ error: resolved.error || 'Not an affiliate' });
    }

    const { user, affiliate } = resolved;
    if (user.id && (await userBlockedFromIncomePrograms(pool, user.id))) {
      return res.status(403).json({ error: INCOME_BLOCK_ERROR, code: 'ADMIN_INCOME_BLOCKED' });
    }
    if (affiliate.status && affiliate.status !== 'active') {
      return res.status(403).json({ error: 'Affiliate account is not active' });
    }

    const dash = await buildAffiliateDashboardPayload(
      pool,
      email,
      process.env.APP_URL || 'https://app.factsmoney.com'
    );
    const approvedBalanceCents = dash.ok
      ? Number(dash.payload.affiliate.approved_balance_cents) || 0
      : Number(affiliate.approved_balance_cents) || 0;

    if (approvedBalanceCents < PAYOUT_MINIMUM_CENTS) {
      return res.status(400).json({
        error: `Minimum payout is $50. Your approved balance: $${(approvedBalanceCents / 100).toFixed(2)}`
      });
    }

    if (!(await tableExists(pool, 'payouts'))) {
      return res.status(503).json({
        error: 'Payout requests are not available yet on this environment. Contact support to process your balance.'
      });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const payoutResult = await client.query(
        `INSERT INTO payouts (affiliate_id, amount_cents, status) VALUES ($1, $2, 'requested') RETURNING *`,
        [affiliate.id, approvedBalanceCents]
      );
      const cols = await getTableColumns(pool, 'affiliates');
      if (cols.has('approved_balance_cents')) {
        await client.query(
          `UPDATE affiliates SET approved_balance_cents = 0${cols.has('updated_at') ? ', updated_at = NOW()' : ''} WHERE id = $1`,
          [affiliate.id]
        );
      }
      if (await tableExists(pool, 'commissions')) {
        await client.query(
          `UPDATE commissions SET status = 'paid', updated_at = NOW()
            WHERE affiliate_id = $1 AND status = 'approved'`,
          [affiliate.id]
        );
      } else if (await tableExists(pool, 'affiliate_commissions')) {
        await client.query(
          `UPDATE affiliate_commissions
              SET payout_status = 'paid', updated_at = NOW()
            WHERE affiliate_id = $1
              AND LOWER(COALESCE(payout_status, '')) IN ('approved', 'payable', 'ready')`,
          [affiliate.id]
        );
      }
      await client.query('COMMIT');
      res.json({ message: 'Payout requested successfully', payout: payoutResult.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('POST /api/affiliate/request-payout error:', err.message);
    res.status(500).json({ error: 'Failed to request payout' });
  }
});

// Affiliate tier tree — returns the affiliate's 5-level downline for dashboard visualization
app.get('/api/affiliate/tier-tree', async (req, res) => {
  try {
    const { email } = req.query;
    if (!email) return res.status(400).json({ error: 'email required' });

    const { resolveAffiliateWorkspace, getTableColumns } = require('./lib/affiliateWorkspace');
    const resolved = await resolveAffiliateWorkspace(pool, email, { ensure: true });
    if (!resolved.ok) {
      return res.status(resolved.status || 404).json({ error: resolved.error || 'Not an affiliate' });
    }

    const rootUserId = resolved.user.id;
    const userCols = await getTableColumns(pool, 'users');
    const childLinkCol = userCols.has('referrer_id')
      ? 'referrer_id'
      : userCols.has('referred_by_user_id')
        ? 'referred_by_user_id'
        : null;

    const affCols = await getTableColumns(pool, 'affiliates');
    const affSelectParts = [];
    if (affCols.has('status')) affSelectParts.push('a.status AS affiliate_status');
    else affSelectParts.push(`'active'::text AS affiliate_status`);
    if (affCols.has('referral_code')) affSelectParts.push('a.referral_code AS aff_referral_code');
    else affSelectParts.push('NULL::text AS aff_referral_code');
    if (affCols.has('pending_balance_cents')) affSelectParts.push('a.pending_balance_cents');
    else affSelectParts.push('0::int AS pending_balance_cents');
    if (affCols.has('approved_balance_cents')) affSelectParts.push('a.approved_balance_cents');
    else affSelectParts.push('0::int AS approved_balance_cents');
    if (affCols.has('affiliate_level')) affSelectParts.push('a.affiliate_level');
    else affSelectParts.push('NULL::int AS affiliate_level');
    if (affCols.has('placement_method')) affSelectParts.push('a.placement_method');
    else affSelectParts.push('NULL::text AS placement_method');
    if (affCols.has('is_ghost_slot')) affSelectParts.push('a.is_ghost_slot');
    else affSelectParts.push('FALSE AS is_ghost_slot');
    if (affCols.has('ghost_upgraded_at')) affSelectParts.push('a.ghost_upgraded_at');
    else affSelectParts.push('NULL::timestamptz AS ghost_upgraded_at');

    // Recursive BFS — walk up to 5 levels deep
    async function getChildren(userId, depth) {
      if (depth > 5) return [];
      if (!childLinkCol) return [];
      const kids = await pool.query(
        `SELECT u.id, u.name, u.email, u.plan, u.paid_until,
                u.referral_code AS user_referral_code,
                u.affiliate_code AS user_affiliate_code,
                ${affSelectParts.join(',\n                ')}
         FROM users u
         LEFT JOIN affiliates a ON a.user_id = u.id
         WHERE u.${childLinkCol} = $1
         ORDER BY u.created_at ASC`,
        [userId]
      );
      const nodes = [];
      for (const k of kids.rows) {
        const isPro = k.plan === 'paid' && k.paid_until && new Date(k.paid_until) > new Date();
        const isGhost = k.is_ghost_slot === true;
        nodes.push({
          id: k.id,
          name: k.name || (k.email ? k.email.split('@')[0] : 'Member'),
          email: k.email,
          is_pro: isPro,
          affiliate_status: k.affiliate_status || null,
          referral_code: k.aff_referral_code || k.user_referral_code || k.user_affiliate_code || null,
          pending_balance_cents: k.pending_balance_cents || 0,
          approved_balance_cents: k.approved_balance_cents || 0,
          affiliate_level: k.affiliate_level || depth,
          placement_method: k.placement_method || null,
          is_ghost_slot: isGhost,
          ghost_upgraded_at: k.ghost_upgraded_at || null,
          slot_status: isGhost ? 'ghost' : 'gold',
          depth,
          children: await getChildren(k.id, depth + 1)
        });
      }
      return nodes;
    }

    const tree = await getChildren(rootUserId, 1);

    // Count total members across all levels
    function countAll(nodes) { return nodes.reduce((acc, n) => acc + 1 + countAll(n.children), 0); }
    const totalMembers = countAll(tree);

    res.json({ tree, totalMembers });
  } catch (err) {
    console.error('GET /api/affiliate/tier-tree error:', err.message);
    res.status(500).json({ error: 'Failed to load tier tree' });
  }
});

// ─── ORPHAN & PHASE ENDPOINTS ────────────────────────────────────────────────

// Returns holding tank count (shown on affiliate dashboard as "X Free Users Waiting")
app.get('/api/affiliate/orphan-tank-count', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT COUNT(*) AS count FROM orphan_pool WHERE status = 'waiting_upgrade'`
    );
    const placed = await pool.query(
      `SELECT COUNT(*) AS count FROM orphan_pool WHERE status IN ('placed', 'corp_placed')`
    );
    res.json({
      waiting_count: parseInt(result.rows[0].count),
      placed_count: parseInt(placed.rows[0].count)
    });
  } catch (err) {
    console.error('GET /api/affiliate/orphan-tank-count error:', err.message);
    res.status(500).json({ error: 'Failed to fetch orphan tank count' });
  }
});

// Returns orphan pool status for a specific user (to show them their placement status)
app.get('/api/affiliate/orphan-pool-status', async (req, res) => {
  try {
    const { email } = req.query;
    if (!email) return res.status(400).json({ error: 'email required' });

    const userResult = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]
    );
    if (userResult.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const userId = userResult.rows[0].id;
    const poolResult = await pool.query(
      `SELECT op.*, a.email AS placement_affiliate_email
       FROM orphan_pool op
       LEFT JOIN affiliates a ON a.id = op.placement_affiliate_id
       WHERE op.user_id = $1`,
      [userId]
    );

    if (poolResult.rows.length === 0) {
      return res.json({ in_pool: false });
    }

    const entry = poolResult.rows[0];
    res.json({
      in_pool: true,
      status: entry.status,
      created_at: entry.created_at,
      upgraded_at: entry.upgraded_at,
      placed_at: entry.placed_at,
      placement_slot: entry.placement_slot,
      placement_affiliate_email: entry.placement_affiliate_email || null
    });
  } catch (err) {
    console.error('GET /api/affiliate/orphan-pool-status error:', err.message);
    res.status(500).json({ error: 'Failed to fetch orphan pool status' });
  }
});

// Returns phase progression status for an affiliate (4x5 gated system)
// Includes per-leg depth thermometer data for the dashboard UI.
app.get('/api/affiliate/phase-status', async (req, res) => {
  try {
    const { email } = req.query;
    if (!email) return res.status(400).json({ error: 'email required' });

    const affResult = await pool.query(
      `SELECT a.*, u.is_facts_certified
       FROM affiliates a
       JOIN users u ON u.id = a.user_id
       WHERE LOWER(a.email) = LOWER($1)`,
      [email]
    );
    if (affResult.rows.length === 0) return res.status(404).json({ error: 'Not an affiliate' });

    const aff = affResult.rows[0];
    const currentPhase = aff.current_phase || 1;

    // Get all direct children (legs), ordered by leg_position
    const legsResult = await pool.query(`
      SELECT id, email, is_ghost_slot, status, leg_position,
             COALESCE(leg_position, ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC)) AS effective_pos
      FROM affiliates
      WHERE parent_affiliate_id = $1
        AND status != 'revoked'
      ORDER BY COALESCE(leg_position, id) ASC
      LIMIT 20
    `, [aff.id]);

    const allLegs = legsResult.rows;
    const frontLineWidth = allLegs.length;

    // For the current phase, compute per-leg depth (thermometer 0-5)
    // Only compute for current phase legs (expensive recursive query)
    const phaseStartIdx = (currentPhase - 1) * 4;
    const phaseEndIdx = currentPhase * 4;
    const currentPhaseLegs = allLegs.slice(phaseStartIdx, phaseEndIdx);

    const legDepths = [];
    for (const leg of currentPhaseLegs) {
      const { maxDepth } = await checkLegDepth(aff.id, leg.id, 5);
      legDepths.push({
        leg_id: leg.id,
        leg_position: leg.effective_pos,
        is_ghost: leg.is_ghost_slot,
        max_depth: maxDepth,
        reached_5: maxDepth >= 5
      });
    }

    // Phase rules: 3 personals per phase + all 4 legs 5-deep to unlock next phase
    const phases = [1,2,3,4,5].map(phase => {
      const slotsStart = (phase - 1) * 4 + 1;
      const slotsEnd = phase * 4;
      const isCurrentPhase = currentPhase === phase;
      const isUnlocked = currentPhase > phase;
      const isLocked = currentPhase < phase;

      // Gate status from DB (set by daily checkAndUpdateDepthGates job)
      const depthGateMet = aff[`phase_${phase}_depth_gate_met`] === true;
      const orphanSlot = getOrphanSlotForPhase(phase);

      // Legs in this phase
      const phaseLegsForPhase = allLegs.slice((phase - 1) * 4, phase * 4);
      const legsFilledCount = phaseLegsForPhase.length;

      return {
        phase,
        leg_range: `${slotsStart}-${slotsEnd}`,
        status: isUnlocked ? 'unlocked' : (isCurrentPhase ? 'active' : 'locked'),
        depth_gate_met: depthGateMet,
        orphan_slot: orphanSlot,
        personals_required: phase * 3,
        legs_filled: legsFilledCount,
        legs_needed: Math.max(0, 4 - legsFilledCount),
        // Current phase gets live depth data; others get snapshot from DB
        leg_depths: isCurrentPhase ? legDepths : []
      };
    });

    // Tank count for the "X waiting" indicator
    const tankCount = await pool.query(
      `SELECT COUNT(*) AS count FROM orphan_pool WHERE status = 'waiting_upgrade'`
    );

    // Personals needed for next phase unlock
    const personalsForNextPhase = currentPhase < 5 ? (currentPhase * 3) : null;
    const personalsStillNeeded = personalsForNextPhase
      ? Math.max(0, personalsForNextPhase - (aff.personal_recruit_count || 0))
      : 0;

    res.json({
      affiliate_id: aff.id,
      current_phase: currentPhase,
      front_line_width: frontLineWidth,
      max_width: currentPhase * 4,
      personal_recruit_count: aff.personal_recruit_count || 0,
      personals_needed_for_next_phase: personalsStillNeeded,
      is_facts_certified: aff.is_facts_certified || false,
      orphan_placement_eligible: aff.orphan_placement_eligible || false,
      orphan_waiting_since: aff.orphan_waiting_since,
      orphans_received: aff.orphans_received,
      next_orphan_slot: aff.next_orphan_slot,
      phases,
      holding_tank_count: parseInt(tankCount.rows[0].count),
      // Live leg depths for current phase thermometer
      current_phase_leg_depths: legDepths
    });
  } catch (err) {
    console.error('GET /api/affiliate/phase-status error:', err.message);
    res.status(500).json({ error: 'Failed to fetch phase status' });
  }
});

// Enter orphan queue — affiliate opts in to receive orphan placements
// Called when they complete Phase 1 certification and want to be eligible
app.post('/api/affiliate/enter-orphan-queue', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'email required' });

    const affResult = await pool.query(
      `SELECT a.id, a.status, a.orphan_placement_eligible, a.next_orphan_slot, a.current_phase, u.is_facts_certified
       FROM affiliates a JOIN users u ON u.id = a.user_id
       WHERE LOWER(a.email) = LOWER($1)`,
      [email]
    );
    if (affResult.rows.length === 0) return res.status(404).json({ error: 'Not an affiliate' });

    const aff = affResult.rows[0];
    if (aff.status !== 'active') return res.status(403).json({ error: 'Affiliate must be active' });
    if (!aff.orphan_placement_eligible) {
      return res.status(403).json({
        error: 'Orphan placement eligibility requires: active status, FACTS certification, and current heartbeat compliance'
      });
    }
    if (aff.next_orphan_slot) {
      return res.json({ message: 'Already in orphan queue', next_orphan_slot: aff.next_orphan_slot });
    }

    // Set them up for the next orphan slot based on current phase (max 3 gifts: 1, 5, 9)
    const nextSlot = getOrphanSlotForPhase(aff.current_phase);
    if (!nextSlot) {
      return res.status(400).json({
        error: 'You have received the maximum 3 company gifts. No further orphan slots available.'
      });
    }

    // Set slot1_gift_waiting_since when entering for the first time (Slot 1).
    // This drives the silent 14-day auto-fill safety net (backend only).
    const isFirstSlot = (nextSlot === 1);
    await pool.query(
      `UPDATE affiliates
       SET next_orphan_slot        = $1,
           orphan_waiting_since    = NOW(),
           slot1_gift_waiting_since = CASE WHEN $2 THEN NOW() ELSE slot1_gift_waiting_since END,
           updated_at              = NOW()
       WHERE id = $3`,
      [nextSlot, isFirstSlot, aff.id]
    );

    res.json({ message: 'Entered orphan queue', next_orphan_slot: nextSlot, waiting_since: new Date() });
  } catch (err) {
    console.error('POST /api/affiliate/enter-orphan-queue error:', err.message);
    res.status(500).json({ error: 'Failed to enter orphan queue' });
  }
});

// Admin: manually trigger orphan placement for all ready-to-place pool entries


// Admin: manually trigger 4x5 depth gate check (for testing + operational control)


// Stripe Connect: initiate onboarding for affiliate payouts
app.post('/api/affiliate/stripe-connect/onboard', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'email required' });

    const normalizedEmail = email.toLowerCase();
    const affResult = await pool.query(
      'SELECT * FROM affiliates WHERE LOWER(email) = $1',
      [normalizedEmail]
    );
    if (affResult.rows.length === 0) return res.status(404).json({ error: 'Not an affiliate' });

    const affiliate = affResult.rows[0];
    if (affiliate.user_id && (await userBlockedFromIncomePrograms(pool, affiliate.user_id))) {
      return res.status(403).json({ error: INCOME_BLOCK_ERROR, code: 'ADMIN_INCOME_BLOCKED' });
    }

    // If already onboarded, return existing status
    if (affiliate.stripe_connect_onboarding_completed) {
      return res.json({ status: 'completed', message: 'Stripe Connect already set up' });
    }

    const stripeClient = getStripe();
    if (!stripeClient) {
      return res.status(503).json({ error: 'Stripe Connect not configured. Contact support to set up bank payouts.' });
    }

    // Create or reuse Stripe Connect account
    let stripeAccountId = affiliate.stripe_connect_account_id;
    if (!stripeAccountId) {
      const account = await stripeClient.accounts.create({
        type: 'express',
        email: normalizedEmail,
        capabilities: { transfers: { requested: true } },
        business_type: 'individual',
        settings: { payouts: { schedule: { interval: 'manual' } } }
      });
      stripeAccountId = account.id;
      await pool.query(
        `UPDATE affiliates SET stripe_connect_account_id = $1, updated_at = NOW() WHERE id = $2`,
        [stripeAccountId, affiliate.id]
      );
    }

    // Create onboarding link
    const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
    const accountLink = await stripeClient.accountLinks.create({
      account: stripeAccountId,
      refresh_url: `${appUrl}/affiliate-dashboard.html?connect=retry`,
      return_url: `${appUrl}/affiliate-dashboard.html?connect=success`,
      type: 'account_onboarding'
    });

    res.json({ url: accountLink.url, status: 'pending' });
  } catch (err) {
    console.error('POST /api/affiliate/stripe-connect/onboard error:', err.message);
    res.status(500).json({ error: 'Failed to initiate Stripe Connect onboarding' });
  }
});

// Stripe Connect: webhook or callback to mark onboarding complete
app.post('/api/affiliate/stripe-connect/complete', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'email required' });

    const normalizedEmail = email.toLowerCase();
    const affResult = await pool.query('SELECT * FROM affiliates WHERE LOWER(email) = $1', [normalizedEmail]);
    if (affResult.rows.length === 0) return res.status(404).json({ error: 'Not an affiliate' });

    const affiliate = affResult.rows[0];
    if (!affiliate.stripe_connect_account_id) {
      return res.status(400).json({ error: 'No Stripe Connect account found' });
    }

    // Verify the account is actually enabled for payouts
    const stripeClient2 = getStripe();
    if (!stripeClient2) return res.status(503).json({ error: 'Stripe not configured' });
    const account = await stripeClient2.accounts.retrieve(affiliate.stripe_connect_account_id);
    const isReady = account.payouts_enabled;

    if (isReady) {
      await pool.query(
        `UPDATE affiliates SET stripe_connect_onboarding_completed = true, updated_at = NOW() WHERE id = $1`,
        [affiliate.id]
      );
    }

    res.json({ ready: isReady, charges_enabled: account.charges_enabled, payouts_enabled: account.payouts_enabled });
  } catch (err) {
    console.error('POST /api/affiliate/stripe-connect/complete error:', err.message);
    res.status(500).json({ error: 'Failed to verify Stripe Connect status' });
  }
});

// ─── Heartbeat Compliance API ──────────────────────────────────────────────────

/**
 * GET /api/affiliate/heartbeat/status
 * Returns current month's monthly-audit completion status for the authenticated user.
 * Schema-tolerant: live affiliates may lack heartbeat/compliance columns; affiliate_heartbeats may be absent.
 */
app.get('/api/affiliate/heartbeat/status', optionalAuth, async (req, res) => {
  try {
    const userId = await resolveRequestUserId(pool, req, { allowEmail: true });
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.userId = userId;

    const { getCurrentMonthYear, getMonthLabel, getDaysLeftInWindow } = require('./jobs/heartbeat-compliance');
    const { tableExists } = require('./lib/transaction-columns');
    const monthYear = getCurrentMonthYear();
    const monthLabel = getMonthLabel(monthYear);
    const daysLeft = getDaysLeftInWindow();
    const today = new Date();
    const dayOfMonth = today.getUTCDate();
    const withinWindow = dayOfMonth >= 1 && dayOfMonth <= 7;

    const affColRes = await pool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'affiliates'`
    );
    const affCols = new Set(affColRes.rows.map((r) => r.column_name));

    const selectParts = ['a.id'];
    const optionalAffCols = [
      'status',
      'affiliate_monthly_status',
      'commissions_on_compliance_hold',
      'orphan_placement_eligible',
      'compliance_hold_month',
      'last_heartbeat_date',
      'heartbeat_status',
      'consecutive_missed_heartbeats',
      'last_audit_status'
    ];
    for (const col of optionalAffCols) {
      if (affCols.has(col)) selectParts.push(`a.${col}`);
    }

    const hasCommissionsEscrow =
      (await tableExists(pool, 'commissions')) &&
      (
        await pool.query(
          `SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'commissions'
              AND column_name = 'escrow_amount_cents' LIMIT 1`
        )
      ).rows.length > 0;

    if (hasCommissionsEscrow) {
      selectParts.push(`COALESCE((
        SELECT SUM(c.escrow_amount_cents)
        FROM commissions c
        WHERE c.affiliate_id = a.id AND c.escrow_amount_cents > 0 AND c.status = 'pending'
      ), 0) AS total_escrow_cents`);
    } else {
      selectParts.push('0::bigint AS total_escrow_cents');
    }

    const affResult = await pool.query(
      `SELECT ${selectParts.join(', ')} FROM affiliates a WHERE a.user_id = $1`,
      [req.userId]
    );

    if (!affResult.rows.length) {
      return res.status(404).json({ error: 'Not an affiliate' });
    }

    const aff = affResult.rows[0];

    let completed = false;
    let heartbeat = null;
    if (await tableExists(pool, 'affiliate_heartbeats')) {
      const hbColRes = await pool.query(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'affiliate_heartbeats'`
      );
      const hbCols = new Set(hbColRes.rows.map((r) => r.column_name));
      const hbSelect = ['id', 'completed_at']
        .concat(
          ['signature_name', 'signature_confirmed', 'allocation_audit_reviewed', 'transaction_ledger_reviewed']
            .filter((c) => hbCols.has(c))
        )
        .join(', ');
      const confirmedClause = hbCols.has('signature_confirmed')
        ? 'AND signature_confirmed = true'
        : 'AND completed_at IS NOT NULL';
      const heartbeatResult = await pool.query(
        `SELECT ${hbSelect}
           FROM affiliate_heartbeats
          WHERE user_id = $1 AND month_year = $2 ${confirmedClause}`,
        [req.userId, monthYear]
      );
      completed = heartbeatResult.rows.length > 0;
      heartbeat = completed ? heartbeatResult.rows[0] : null;
    }

    const heartbeatStatus = aff.heartbeat_status || aff.last_audit_status || 'active';
    const commissionsOnHold = aff.commissions_on_compliance_hold === true;

    res.json({
      monthYear,
      monthLabel,
      daysLeft,
      withinWindow,
      completed,
      completedAt: heartbeat?.completed_at || null,
      signerName: heartbeat?.signature_name || null,
      affiliateMonthlyStatus: aff.affiliate_monthly_status || null,
      commissionsOnHold,
      orphanEligible: aff.orphan_placement_eligible !== false,
      complianceHoldMonth: aff.compliance_hold_month || null,
      lastHeartbeatDate: aff.last_heartbeat_date || null,
      heartbeatStatus,
      consecutiveMissedHeartbeats: parseInt(aff.consecutive_missed_heartbeats, 10) || 0,
      escrowCents: parseInt(aff.total_escrow_cents, 10) || 0,
      escrowDollars: ((parseInt(aff.total_escrow_cents, 10) || 0) / 100).toFixed(2),
      canReleaseLate: (heartbeatStatus === 'pending' || commissionsOnHold) && !completed
    });
  } catch (err) {
    console.error('GET /api/affiliate/heartbeat/status error:', err.message);
    res.status(500).json({ error: 'Failed to get monthly audit status' });
  }
});

/**
 * POST /api/affiliate/heartbeat/complete
 * Delegates to mod_affiliate monthly-audit handler (schema-aware uncategorized gate).
 * Body: {
 *   auditMonth?: 'YYYY-MM',
 *   incomeConfirmed / incomeAccurate: true,
 *   allocationVarianceRecognized / allocationAlignmentAcknowledged?: true,
 *   forfeitWarningAcknowledged: true
 * }
 */
{
  const { createCompleteMonthlyAuditHandler } = require('./lib/completeMonthlyAudit');
  const { persistAffiliateHeartbeatAfterAudit } = require('./modules/mod_affiliate/monthly-audit');
  app.post(
    '/api/affiliate/heartbeat/complete',
    requireAuth,
    createCompleteMonthlyAuditHandler(pool, () => new Date(), {
      afterComplete: (ctx) => persistAffiliateHeartbeatAfterAudit(pool, ctx)
    })
  );
}

/**
 * GET /api/affiliate/heartbeat/previous-month-data
 * Monthly allocation-audit payload:
 * income totals, bucket alignment, uncategorized expenses, completion gates.
 */
app.get('/api/affiliate/heartbeat/previous-month-data', optionalAuth, async (req, res) => {
  try {
    const userId = await resolveRequestUserId(pool, req, { allowEmail: true });
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.userId = userId;
    const now = new Date();
    // Previous calendar month (collection_month = YYYY-MM)
    const firstOfLastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const lastOfLastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 23, 59, 59));
    const collectionMonth = `${firstOfLastMonth.getUTCFullYear()}-${String(firstOfLastMonth.getUTCMonth() + 1).padStart(2, '0')}`;

    const monthLabel = firstOfLastMonth.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const periodStart = firstOfLastMonth.toISOString().split('T')[0];
    const periodEnd = lastOfLastMonth.toISOString().split('T')[0];

    const {
      loadTransactionColumns,
      moneyExpression,
      sanitizeNumber
    } = require('./lib/transaction-columns');
    const txnCols = await loadTransactionColumns(pool);
    const moneyT = moneyExpression(txnCols, 't');
    const collectionMonthExpr = `TO_CHAR(COALESCE(t.transaction_date, (t.occurred_at AT TIME ZONE 'UTC')::date), 'YYYY-MM')`;
    const txnDateExpr = `COALESCE(t.transaction_date, (t.occurred_at AT TIME ZONE 'UTC')::date)`;

    // Fetch allocation summary (legacy shape)
    const allocResult = await pool.query(`
      SELECT
        t.type,
        SUM(${moneyT}) AS total_amount,
        COUNT(*) AS count
      FROM transactions t
      WHERE t.user_id = $1::int
        AND ${collectionMonthExpr} = $2::text
      GROUP BY t.type
      ORDER BY t.type
    `, [req.userId, collectionMonth]);

    const totalsResult = await pool.query(
      `
      SELECT
        COALESCE(SUM(CASE WHEN COALESCE(LOWER(TRIM(t.type)), '') = 'income' THEN ${moneyT} ELSE 0 END), 0)::float AS income_total,
        COALESCE(SUM(CASE WHEN COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense' THEN ${moneyT} ELSE 0 END), 0)::float AS expense_total,
        COUNT(*) FILTER (WHERE COALESCE(LOWER(TRIM(t.type)), '') = 'income')::int AS income_count,
        COUNT(*) FILTER (WHERE COALESCE(LOWER(TRIM(t.type)), 'expense') = 'expense')::int AS expense_count
      FROM transactions t
      WHERE t.user_id = $1::int
        AND ${collectionMonthExpr} = $2::text
      `,
      [req.userId, collectionMonth]
    );

    const incomeTotal = sanitizeNumber(totalsResult.rows[0]?.income_total);
    const expenseTotal = sanitizeNumber(totalsResult.rows[0]?.expense_total);

    // Uncategorized expenses — shared schema-aware query (mod_affiliate/monthly-audit)
    const { listUncategorizedExpenses } = require('./modules/mod_affiliate/monthly-audit');
    const uncategorizedMapped = await listUncategorizedExpenses(pool, req.userId, collectionMonth);

    // Bucket alignment vs default/user matrix (prompt 90-point review when out of tolerance)
    const {
      queryBucketAllocationAlignment
    } = require('./lib/bucketAllocationAlignment');
    const alignment = await queryBucketAllocationAlignment(pool, {
      userId: req.userId,
      collectionMonth,
      tolerancePct: 2.0
    });
    const bucketAlignment = (alignment.bucketsLegacy || []).map((b) => ({
      id: b.slug,
      name: b.name,
      slug: b.slug,
      bucketCode: b.bucketCode,
      targetPercentage: b.targetPercentage,
      actualSpendPercentage: b.actualSpendPercentage,
      spent: b.spent,
      spentCents: b.spentCents,
      variancePoints: b.variancePoints,
      misaligned: b.misaligned,
      isCustomTarget: b.isCustomTarget
    }));
    const misalignedBuckets = bucketAlignment.filter((b) => b.misaligned);
    const prompt90PointAdjustmentReview = alignment.prompt90PointAdjustmentReview === true;

    // Fetch transaction ledger (last 50 for display)
    const txnResult = await pool.query(`
      SELECT
        t.id,
        ${txnDateExpr} AS date,
        t.description,
        ${moneyT} AS amount,
        t.amount_cents,
        t.type,
        t.category_id
      FROM transactions t
      WHERE t.user_id = $1::int
        AND ${collectionMonthExpr} = $2::text
      ORDER BY ${txnDateExpr} DESC, t.id DESC
      LIMIT 50
    `, [req.userId, collectionMonth]);

    const uncategorizedExpenses = uncategorizedMapped.map((row) => ({
      id: row.id,
      occurred_at_utc: row.occurredAtUtc,
      date: row.date,
      merchant_name: row.merchantName || row.description,
      description: row.description,
      amount_cents: row.amountCents,
      amount: sanitizeNumber(row.amount),
      collection_month: row.collectionMonth,
      category_id: row.categoryId,
      is_split: row.isSplit,
      type: row.type
    }));
    const allExpensesBucketed = uncategorizedExpenses.length === 0;

    res.json({
      monthLabel,
      collectionMonth,
      periodStart,
      periodEnd,
      allocationSummary: allocResult.rows,
      transactions: txnResult.rows,
      incomeTotal,
      expenseTotal,
      incomeCount: Number(totalsResult.rows[0]?.income_count || 0),
      expenseCount: Number(totalsResult.rows[0]?.expense_count || 0),
      uncategorizedExpenses,
      uncategorizedCount: uncategorizedExpenses.length,
      allExpensesBucketed,
      bucketAlignment,
      misalignedBuckets,
      allocationsAligned: alignment.hasAllocationVariance !== true,
      requiresAlignmentAcknowledgement: prompt90PointAdjustmentReview,
      prompt90PointAdjustmentReview,
      has90DaysConsistentData: alignment.has90DaysConsistentData === true,
      hasAllocationVariance: alignment.hasAllocationVariance === true,
      completedConsistentMonths: alignment.completedConsistentMonths || 0,
      daysConsistentOnTargets: alignment.daysConsistentOnTargets || 0,
      outOfAlignmentBuckets: alignment.outOfAlignmentBuckets || [],
      tolerancePct: alignment.tolerancePct,
      varianceTolerance: alignment.tolerancePct,
      assignBucketsUrl: `/app?tab=transactions&filter=uncategorized&from=${periodStart}&to=${periodEnd}`,
      completionGates: {
        incomeAccurate: false,
        allExpensesBucketed,
        allocationAlignmentAcknowledgedOrAligned: !prompt90PointAdjustmentReview, // 90-day + variance
        forfeitWarningAcknowledged: false
      }
    });
  } catch (err) {
    console.error('GET /api/affiliate/heartbeat/previous-month-data error:', err.message);
    res.status(500).json({ error: 'Failed to load review data' });
  }
});

// Lazily initialize Stripe SDK (only if STRIPE_SECRET_KEY is set)
function getStripe() {
  if (!getStripe._instance && process.env.STRIPE_SECRET_KEY) {
    try { getStripe._instance = require('stripe')(process.env.STRIPE_SECRET_KEY); } catch (e) { /* stripe not installed */ }
  }
  return getStripe._instance || null;
}

// Admin: Get all affiliates with full account details


// Admin: Pause or reactivate an affiliate


// Admin: Adjust affiliate balance (manual correction)


// Admin: Create a Legacy Placement
//
// A Legacy Placement is when a leader (Enroller) who has hit max width recruits
// someone new and "drops" them under a teammate (Placement Parent) deeper in the
// tree rather than directly under themselves.
//
// Required body:
//   recruit_user_id    : ID of the user being enrolled via legacy placement
//   enroller_user_id   : ID of the leader who recruited them (earns 20% Month 1)
//   placement_parent_id: ID of the affiliate under whom the recruit will be placed
//                        (earns 5% Month 1; recruit's parent_affiliate_id)
//
// Commission structure applied automatically:
//   Month 1: Enroller=20%, Placement Parent=5%, L3=3%, L4=2%, L5=1%
//   Month 2+: Standard 16-8-4-2-1 based on tree position


// Admin: Affiliate seed-phase status — X/100 first-line slots filled


// Admin: Get founding members (earliest Pro subscribers, sorted by join date)


// Admin: Tag a user as a founding member (manual designation)


async function trackReferral(email, referralCode, subscriptionId) {
  try {
    if (!referralCode) return;
    const commissionSource = require('./lib/affiliateCommissionSource');
    const referralSchema = await pool.query(`
      SELECT to_regclass('referrals') IS NOT NULL AS referrals,
             EXISTS (
               SELECT 1 FROM pg_attribute
                WHERE attrelid = to_regclass('affiliates')
                  AND attname = 'referral_code' AND NOT attisdropped
             ) AS affiliate_code
    `);
    if (!referralSchema.rows[0].referrals || !referralSchema.rows[0].affiliate_code) {
      await commissionSource.trackProductionReferral(pool, email, referralCode);
      return;
    }
    const affiliateResult = await pool.query(
      `SELECT * FROM affiliates WHERE referral_code = $1
        ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, id ASC`,
      [referralCode]
    );
    if (affiliateResult.rows.length === 0) return;
    const tracked = affiliateResult.rows[0];
    if (tracked.status !== 'active'
        && !(await require('./lib/affiliateCommissionWaiver').canWaivedAffiliateEarn(pool, tracked.user_id, tracked))) return;

    const affiliate = affiliateResult.rows[0];

    // Set referred_by_user_id on the referred user (builds the commission tree)
    await pool.query(
      `UPDATE users SET referred_by_user_id = $1, updated_at = NOW()
       WHERE LOWER(email) = LOWER($2) AND referred_by_user_id IS NULL`,
      [affiliate.user_id, email]
    );

    await pool.query(
      `INSERT INTO referrals (affiliate_id, referred_email, subscription_id, referral_code, status)
       VALUES ($1, $2, $3, $4, 'pending')`,
      [affiliate.id, email.toLowerCase(), subscriptionId, referralCode]
    );

    // If the referred user is already an affiliate, sync their parent_affiliate_id
    // (handles case where they joined the program before subscribing via a referral link)
    const referredUser = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]
    );
    if (referredUser.rows.length > 0) {
      const referredUserId = referredUser.rows[0].id;
      const newLevel = Math.min((affiliate.affiliate_level || 1) + 1, 5);
      await pool.query(
        `UPDATE affiliates
         SET parent_affiliate_id = $1,
             affiliate_level     = $2,
             placement_method    = 'code',
             updated_at          = NOW()
         WHERE user_id = $3
           AND (parent_affiliate_id IS NULL OR placement_method != 'code')`,
        [affiliate.id, newLevel, referredUserId]
      );
    }
  } catch (err) {
    console.error('trackReferral error:', err.message);
  }
}

// ─── Commission Helper: insert one commission record ────────────────────────
// Deduplication-safe: silently skips if an identical record exists.
// Returns true if inserted, false if duplicate.
// ── Unfreeze family-frozen commissions when a member upgrades to individual Pro ──
async function unfreezeCommissionsAfterProUpgrade(userId) {
  try {
    // Find affiliate for this user
    const affResult = await pool.query(
      'SELECT id, family_household_id FROM affiliates WHERE user_id = $1 LIMIT 1',
      [userId]
    );
    if (affResult.rows.length === 0) return;
    const aff = affResult.rows[0];
    if (!aff.family_household_id) return; // Not a family member, nothing to unfreeze

    // Unfreeze all frozen commissions
    const unfreezeResult = await pool.query(
      `UPDATE commissions
       SET frozen_until_pro = false, unfrozen_at = NOW(), updated_at = NOW()
       WHERE affiliate_id = $1 AND family_split_type = 'member_frozen'
         AND frozen_until_pro = true AND unfrozen_at IS NULL
         AND status != 'forfeited'
       RETURNING amount_cents`,
      [aff.id]
    );

    const totalUnfrozenCents = unfreezeResult.rows.reduce((sum, r) => sum + r.amount_cents, 0);

    if (totalUnfrozenCents > 0) {
      // Add to pending balance
      await pool.query(
        `UPDATE affiliates SET pending_balance_cents = pending_balance_cents + $1,
         family_household_id = NULL, updated_at = NOW() WHERE id = $2`,
        [totalUnfrozenCents, aff.id]
      );
      console.log(`[FamilyPlan] Unfroze ${totalUnfrozenCents}¢ for affiliate ${aff.id} (user ${userId}) on Pro upgrade`);
    }
  } catch (err) {
    console.error('[FamilyPlan] unfreezeCommissionsAfterProUpgrade error:', err.message);
  }
}

async function insertCommissionRecord(client, {
  affiliateId, referralId, subscriptionId, commissionType, amountCents, percentage, level, sourceUserId
}) {
  if (amountCents <= 0) return false;

  const existing = await client.query(
    'SELECT id FROM commissions WHERE subscription_id = $1 AND affiliate_id = $2 AND type = $3 AND level = $4 AND (family_split_type IS NULL OR family_split_type = \'full\')',
    [subscriptionId, affiliateId, commissionType, level]
  );
  if (existing.rows.length > 0) return false;

  // ── Family Plan 50/50 Split ───────────────────────────────────────────────
  // If the affiliate is currently a member of a family family,
  // split the commission: 50% to billing owner, 50% frozen for the member
  const affResult = await client.query(
    'SELECT to_jsonb(a)->\'family_household_id\' AS family_household_id FROM affiliates a WHERE a.id = $1',
    [affiliateId]
  );
  const familyHouseholdId = affResult.rows[0]?.family_household_id || null;

  if (familyHouseholdId) {
    // Find the family owner's affiliate
    const ownerResult = await client.query(
      `SELECT a.id AS owner_affiliate_id
       FROM affiliates a
       JOIN households h ON h.owner_id = a.user_id
       WHERE h.id = $1 AND a.status IN ('active','at_risk')
       LIMIT 1`,
      [familyHouseholdId]
    );
    const ownerAffiliateId = ownerResult.rows[0]?.owner_affiliate_id || null;

    const ownerHalf = Math.floor(amountCents / 2);
    const memberHalf = amountCents - ownerHalf; // Handle odd cents

    // 1. Owner's 50% — goes to owner's affiliate balance (normal pending)
    if (ownerAffiliateId && ownerHalf > 0) {
      const ownerExisting = await client.query(
        `SELECT id FROM commissions WHERE subscription_id = $1 AND affiliate_id = $2 AND type = $3 AND level = $4 AND family_split_type = 'owner_share'`,
        [subscriptionId, ownerAffiliateId, commissionType, level]
      );
      if (ownerExisting.rows.length === 0) {
        await client.query(
          `INSERT INTO commissions
             (affiliate_id, referral_id, subscription_id, type, amount_cents, percentage, level, source_user_id,
              status, earned_at, family_split_type, family_household_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', NOW(), 'owner_share', $9)`,
          [ownerAffiliateId, referralId, subscriptionId, commissionType,
           ownerHalf, percentage / 2, level, sourceUserId, familyHouseholdId]
        );
        await client.query(
          `UPDATE affiliates SET pending_balance_cents = pending_balance_cents + $1, updated_at = NOW() WHERE id = $2`,
          [ownerHalf, ownerAffiliateId]
        );
      }
    }

    // 2. Member's 50% — frozen until they upgrade to individual Pro
    if (memberHalf > 0) {
      const memberExisting = await client.query(
        `SELECT id FROM commissions WHERE subscription_id = $1 AND affiliate_id = $2 AND type = $3 AND level = $4 AND family_split_type = 'member_frozen'`,
        [subscriptionId, affiliateId, commissionType, level]
      );
      if (memberExisting.rows.length === 0) {
        await client.query(
          `INSERT INTO commissions
             (affiliate_id, referral_id, subscription_id, type, amount_cents, percentage, level, source_user_id,
              status, earned_at, family_split_type, family_household_id, frozen_until_pro)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', NOW(), 'member_frozen', $9, true)`,
          [affiliateId, referralId, subscriptionId, commissionType,
           memberHalf, percentage / 2, level, sourceUserId, familyHouseholdId]
        );
        // Note: frozen commissions do NOT add to pending_balance_cents until unfrozen
        // They appear in dashboard but can't be withdrawn
      }
    }

    console.log(`[Commission] Family split for affiliate ${affiliateId} (family ${familyHouseholdId}): owner gets ${ownerHalf}¢, member frozen ${memberHalf}¢`);
    return true;
  }
  // ── End Family Plan 50/50 Split ───────────────────────────────────────────

  // Standard (non-family) commission
  await client.query(
    `INSERT INTO commissions
       (affiliate_id, referral_id, subscription_id, type, amount_cents, percentage, level, source_user_id, status, earned_at, family_split_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', NOW(), 'full')`,
    [affiliateId, referralId, subscriptionId, commissionType, amountCents, percentage, level, sourceUserId]
  );
  await client.query(
    `UPDATE affiliates SET pending_balance_cents = pending_balance_cents + $1, updated_at = NOW() WHERE id = $2`,
    [amountCents, affiliateId]
  );
  return true;
}

// ─── Legacy Startup Commission (Month 1 only) ───────────────────────────────
// Structure: Enroller=20%, Placement Parent=5%, L3=3%, L4=2%, L5=1%
// Unclaimed levels: Sovereign Vacuum — retained by company (Master Node).
async function processLegacyStartupCommission(client, recruitAffiliate, subscriptionId, referralId, sourceUser, subscription) {
  const commissionType = 'initial';

  // Step 1: Pay Enroller 20%
  if (recruitAffiliate.enroller_id) {
    const enrollerResult = await client.query(
      `SELECT * FROM affiliates WHERE id = $1`,
      [recruitAffiliate.enroller_id]
    );
    const enroller = enrollerResult.rows[0];
    const enrollerWaived = enroller && (enroller.status !== 'active' || enroller.is_ghost_slot)
      ? await require('./lib/affiliateCommissionWaiver').canWaivedAffiliateEarn(client, enroller.user_id, enroller)
      : false;
    if (enroller && ((enroller.status === 'active' && !enroller.is_ghost_slot) || enrollerWaived)) {
      const amount = Math.floor((subscription.amount_cents * FG_LEGACY_ENROLLER_RATE) / 100);
      const inserted = await insertCommissionRecord(client, {
        affiliateId: enrollerResult.rows[0].id,
        referralId,
        subscriptionId,
        commissionType,
        amountCents: amount,
        percentage: FG_LEGACY_ENROLLER_RATE,
        level: 1,
        sourceUserId: sourceUser.id
      });
      if (inserted) {
        console.log(`[LegacyCommission] Enroller (id:${enrollerResult.rows[0].id}) receives 20% ($${(amount / 100).toFixed(2)})`);
      }
    } else {
      // Enroller is ghost/inactive — Sovereign Vacuum: company retains 20%
      console.log(`[LegacyCommission] Enroller slot empty/ghost — Sovereign Vacuum absorbs 20%`);
    }
  }

  // Step 2: Pay Placement Parent 5%, then walk up placement tree for 3%, 2%, 1%
  // Placement parent = parent_affiliate_id on the recruit's affiliate record
  let currentAffiliateId = recruitAffiliate.parent_affiliate_id;
  const placementRates = FG_LEGACY_PLACEMENT_RATES; // [5, 3, 2, 1]
  let levelOffset = 2; // Starts at position 2 (enroller was 1)

  for (let i = 0; i < placementRates.length && currentAffiliateId; i++) {
    const nodeResult = await client.query(
      `SELECT * FROM affiliates WHERE id = $1`,
      [currentAffiliateId]
    );
    if (nodeResult.rows.length === 0) break;
    const node = nodeResult.rows[0];

    const nodeWaived = (node.is_ghost_slot || node.status !== 'active')
      ? await require('./lib/affiliateCommissionWaiver').canWaivedAffiliateEarn(client, node.user_id, node)
      : false;
    if ((node.is_ghost_slot || node.status !== 'active') && !nodeWaived) {
      // Ghost or inactive: Sovereign Vacuum — skip (but still walk up for next level)
      console.log(`[LegacyCommission] Level ${levelOffset} slot (id:${node.id}) ghost/inactive — Sovereign Vacuum absorbs ${placementRates[i]}%`);
    } else {
      const amount = Math.floor((subscription.amount_cents * placementRates[i]) / 100);
      const inserted = await insertCommissionRecord(client, {
        affiliateId: node.id,
        referralId,
        subscriptionId,
        commissionType,
        amountCents: amount,
        percentage: placementRates[i],
        level: levelOffset,
        sourceUserId: sourceUser.id
      });
      if (inserted) {
        const label = i === 0 ? 'Placement Parent' : `Tree L${levelOffset}`;
        console.log(`[LegacyCommission] ${label} (id:${node.id}) receives ${placementRates[i]}% ($${(amount / 100).toFixed(2)})`);
      }
    }

    currentAffiliateId = node.parent_affiliate_id;
    levelOffset++;
  }
}

// ─── Company Master Node helpers (31% waterfall backstop) ───────────────────
async function resolveCompanyRoot(client) {
  const envId = parseInt(process.env.COMPANY_ROOT_ID, 10);
  if (Number.isInteger(envId) && envId > 0) {
    const byEnv = await client.query(
      `SELECT id, user_id, is_master_node FROM affiliates WHERE id = $1 LIMIT 1`,
      [envId]
    );
    if (byEnv.rows[0]) {
      return {
        affiliateId: byEnv.rows[0].id,
        userId: byEnv.rows[0].user_id || null
      };
    }
  }

  const master = await client.query(
    `SELECT id, user_id FROM affiliates WHERE is_master_node = true ORDER BY id ASC LIMIT 1`
  );
  if (master.rows[0]) {
    return {
      affiliateId: master.rows[0].id,
      userId: master.rows[0].user_id || null
    };
  }

  return { affiliateId: null, userId: null };
}

function isAffiliateQualifiedForPayout(userRow, affiliateRow) {
  if (!affiliateRow) return false;
  if (affiliateRow.is_ghost_slot) return false;
  if (affiliateRow.status !== 'active') return false;
  if (affiliateRow.is_master_node) return false; // company handled as backstop, not as a user tier
  if (affiliateRow.heartbeat_status === 'forfeited') return false;
  if (userRow && isAdminIncomeBlockedUser(userRow)) return false;
  return true;
}

async function canEarnCommission(client, userRow, affiliateRow) {
  if (userRow && userRow.id != null && affiliateRow) {
    const waiver = await require('./lib/affiliateCommissionWaiver').loadCommissionWaiver(
      client,
      (await client.query('SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1', [userRow.id])).rows[0]?.data
    );
    if (waiver.beta && waiver.revoked) {
      const paid = await client.query(
        `SELECT 1 FROM users u
          WHERE u.id = $1 AND (to_jsonb(u)->>'paid_until')::timestamptz > NOW()`,
        [userRow.id]
      );
      if (!paid.rows.length) return false;
    }
  }
  if (isAffiliateQualifiedForPayout(userRow, affiliateRow)) return true;
  if (!userRow || !affiliateRow) return false;
  return require('./lib/affiliateCommissionWaiver').canWaivedAffiliateEarn(client, userRow.id, affiliateRow);
}

function companyRootNode(company) {
  const id = company.affiliateId != null
    ? String(company.affiliateId)
    : (company.userId != null ? String(company.userId) : 'company');
  return {
    userId: id,
    isCompany: true,
    isActiveAndQualified: true,
    affiliateId: company.affiliateId
  };
}

/** Build [directReferrer … companyRoot] from referred_by_user_id chain. */
async function buildReferralUplineChain(client, startUserId, company, productionSource = false) {
  const chain = [];
  const seenUsers = new Set();
  const affiliateByUserId = new Map();
  let currentUserId = startUserId;
  let hops = 0;

  while (currentUserId && hops < 30) {
    hops++;
    if (seenUsers.has(currentUserId)) break;
    seenUsers.add(currentUserId);

    if (company.userId != null && currentUserId === company.userId) {
      chain.push(companyRootNode(company));
      return { chain, affiliateByUserId };
    }

    const ancestorResult = await client.query(
      `SELECT u.id, u.email,
              (to_jsonb(u)->>'is_admin')::boolean AS is_admin,
              (to_jsonb(u)->>'is_creator')::boolean AS is_creator,
              (to_jsonb(u)->>'income_programs_blocked')::boolean AS income_programs_blocked,
              to_jsonb(u)->'referred_by_user_id' AS referred_by_user_id
       FROM users u WHERE u.id = $1`,
      [currentUserId]
    );
    if (ancestorResult.rows.length === 0) break;
    const ancestor = ancestorResult.rows[0];
    if (productionSource) {
      const full = await client.query('SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1', [currentUserId]);
      ancestor.referred_by_user_id = (
        await require('./lib/affiliateCommissionSource').referrerForUser(client, full.rows[0].data)
      ).userId;
    }

    if (productionSource && !isAdminIncomeBlockedUser(ancestor)) {
      const existingAffiliate = await client.query('SELECT 1 FROM affiliates WHERE user_id = $1 LIMIT 1', [ancestor.id]);
      if (!existingAffiliate.rows.length) {
        await require('./modules/mod_affiliate/orphan-router').affiliateForReferrer(client, ancestor.id);
      }
    }

    const affiliateResult = await client.query(
      `SELECT a.id,
              (to_jsonb(a)->>'is_ghost_slot')::boolean AS is_ghost_slot,
              a.status,
              to_jsonb(a)->>'heartbeat_status' AS heartbeat_status,
              (to_jsonb(a)->>'is_master_node')::boolean AS is_master_node
       FROM affiliates a WHERE a.user_id = $1
       ORDER BY CASE WHEN a.status = 'active' THEN 0 ELSE 1 END, a.id ASC
       LIMIT 1`,
      [ancestor.id]
    );
    const affiliateRecord = affiliateResult.rows[0] || null;
    if (affiliateRecord) affiliateByUserId.set(String(ancestor.id), affiliateRecord.id);

    chain.push({
      userId: String(ancestor.id),
      isCompany: false,
      isActiveAndQualified: await canEarnCommission(client, ancestor, affiliateRecord),
      affiliateId: affiliateRecord ? affiliateRecord.id : null
    });

    currentUserId = ancestor.referred_by_user_id;
  }

  if (!chain.some((n) => n.isCompany)) {
    chain.push(companyRootNode(company));
  }
  return { chain, affiliateByUserId };
}

/** Build upline from legacy placement parent_affiliate_id chain. */
async function buildPlacementUplineChain(client, startAffiliateId, company) {
  const chain = [];
  const affiliateByUserId = new Map();
  const seen = new Set();
  let currentAffiliateId = startAffiliateId;
  let hops = 0;

  while (currentAffiliateId && hops < 30) {
    hops++;
    if (seen.has(currentAffiliateId)) break;
    seen.add(currentAffiliateId);

    if (company.affiliateId != null && currentAffiliateId === company.affiliateId) {
      chain.push(companyRootNode(company));
      return { chain, affiliateByUserId };
    }

    const nodeResult = await client.query(
      `SELECT a.id, a.user_id, a.parent_affiliate_id,
              (to_jsonb(a)->>'is_ghost_slot')::boolean AS is_ghost_slot, a.status,
              to_jsonb(a)->>'heartbeat_status' AS heartbeat_status,
              (to_jsonb(a)->>'is_master_node')::boolean AS is_master_node,
              u.email,
              (to_jsonb(u)->>'is_admin')::boolean AS is_admin,
              (to_jsonb(u)->>'is_creator')::boolean AS is_creator,
              (to_jsonb(u)->>'income_programs_blocked')::boolean AS income_programs_blocked
       FROM affiliates a
       LEFT JOIN users u ON u.id = a.user_id
       WHERE a.id = $1`,
      [currentAffiliateId]
    );
    if (nodeResult.rows.length === 0) break;
    const node = nodeResult.rows[0];

    const userRow = node.user_id
      ? {
          id: node.user_id,
          email: node.email,
          is_admin: node.is_admin,
          is_creator: node.is_creator,
          income_programs_blocked: node.income_programs_blocked
        }
      : null;

    const userKey = node.user_id != null ? String(node.user_id) : `aff:${node.id}`;
    affiliateByUserId.set(userKey, node.id);

    chain.push({
      userId: userKey,
      isCompany: !!node.is_master_node,
      isActiveAndQualified: await canEarnCommission(client, userRow, node),
      affiliateId: node.id
    });

    if (node.is_master_node) {
      return { chain, affiliateByUserId };
    }

    currentAffiliateId = node.parent_affiliate_id;
  }

  if (!chain.some((n) => n.isCompany)) {
    chain.push(companyRootNode(company));
  }
  return { chain, affiliateByUserId };
}

/**
 * Persist pure-waterfall allocations to commissions ledger.
 * Company roll-up uses level=0 (tierIndex null). User tiers use 1..5.
 */
async function applyCommissionAllocations(
  client,
  {
    allocations,
    company,
    affiliateByUserId,
    subscriptionId,
    referralId,
    commissionType,
    sourceUserId
  }
) {
  let fieldTierCount = 0;
  let allocatedPct = 0;

  for (const alloc of allocations) {
    if (alloc.amount <= 0 && !(alloc.isCompany && alloc.rate > 0)) continue;

    const amountCents = Math.round(alloc.amount * 100);
    if (amountCents <= 0) continue;

    const percentage = Number((alloc.rate * 100).toFixed(4)); // 0.16 → 16
    let affiliateId = null;
    let level = alloc.tierIndex;

    if (alloc.isCompany) {
      affiliateId = company.affiliateId;
      level = 0; // company roll-up sentinel
      if (!affiliateId) {
        console.warn(
          `[Commission] Company root unresolved — ${percentage}% ($${alloc.amount.toFixed(2)}) retained off-ledger`
        );
        continue;
      }
    } else {
      affiliateId = affiliateByUserId.get(String(alloc.recipientId)) || null;
      if (!affiliateId) {
        // Fallback: resolve by user id
        const affRes = await client.query(
          `SELECT id FROM affiliates WHERE user_id = $1
           ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, id ASC LIMIT 1`,
          [alloc.recipientId]
        );
        affiliateId = affRes.rows[0]?.id || null;
      }
      if (!affiliateId) {
        console.warn(`[Commission] No affiliate for user ${alloc.recipientId} — skipping tier ${level}`);
        continue;
      }
      fieldTierCount++;
    }

    await insertCommissionRecord(client, {
      affiliateId,
      referralId,
      subscriptionId,
      commissionType,
      amountCents,
      percentage,
      level,
      sourceUserId
    });

    allocatedPct = Number((allocatedPct + percentage).toFixed(4));

    if (alloc.isCompany) {
      console.log(
        `[Commission] Company Master Node (aff ${affiliateId}) roll-up ` +
        `${percentage}% = $${alloc.amount.toFixed(2)}`
      );
    }
  }

  return { fieldTierCount, allocatedPct };
}

// ─── Legacy Renewal Commission (Month 2+) ───────────────────────────────────
// Placement-tree walk → same pure 31% waterfall as standard referrals.
async function processLegacyRenewalCommission(client, recruitAffiliate, subscriptionId, referralId, sourceUser, subscription) {
  const commissionType = 'renewal';
  const company = await resolveCompanyRoot(client);
  const companyId = company.affiliateId != null
    ? String(company.affiliateId)
    : 'company';

  const { chain, affiliateByUserId } = await buildPlacementUplineChain(
    client,
    recruitAffiliate.parent_affiliate_id,
    company
  );

  const dollars = Number((subscription.amount_cents / 100).toFixed(2));
  const allocations = calculateCommissionWaterfall(dollars, chain, companyId);

  return applyCommissionAllocations(client, {
    allocations,
    company,
    affiliateByUserId,
    subscriptionId,
    referralId,
    commissionType,
    sourceUserId: sourceUser.id
  });
}

async function processCommission(subscriptionId, isRenewal = false, verifiedPayment = null) {
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const commissionSource = require('./lib/affiliateCommissionSource');
      const hasLegacySubscriptions = await commissionSource.tableExists(client, 'subscriptions');
      const hasLegacyReferrals = await commissionSource.tableExists(client, 'referrals');
      const productionSource = !!verifiedPayment || !hasLegacySubscriptions;

      // ── Load subscription ─────────────────────────────────────────────────
      let subscription;
      if (verifiedPayment) {
        subscription = verifiedPayment;
      } else if (hasLegacySubscriptions) {
        const subResult = await client.query(
          'SELECT * FROM subscriptions WHERE id = $1', [subscriptionId]
        );
        subscription = subResult.rows[0];
      } else if (await commissionSource.tableExists(client, 'stripe_subscriptions')) {
        const subResult = await client.query(
          `SELECT to_jsonb(s) AS data, u.id AS user_id, u.email
             FROM stripe_subscriptions s JOIN users u ON u.id = s.user_id
            WHERE s.id::text = $1 OR s.stripe_subscription_id::text = $1
            LIMIT 1`,
          [String(subscriptionId)]
        );
        if (subResult.rows.length) {
          const row = subResult.rows[0];
          const data = row.data;
          const plan = PLAN_TO_PRICING_TIER[data.plan] || data.plan;
          const annual = data.plan_type === 'annual' || data.billing_interval === 'year'
            || (data.current_period_start && data.current_period_end
              && new Date(data.current_period_end) - new Date(data.current_period_start) > 180 * 86400000);
          const amount = data.amount_cents != null
            ? Number(data.amount_cents)
            : (annual ? ANNUAL_TIER_AMOUNT_CENTS[plan] : NEW_TIER_AMOUNT_CENTS[plan]);
          if (data.status === 'active' && amount > 0) {
            subscription = {
              ...data, user_id: row.user_id, email: row.email, plan, amount_cents: amount
            };
          }
        }
      }
      if (!subscription) { await client.query('ROLLBACK'); return; }
      if (productionSource && (
        commissionSource.isExcludedPayment(subscription)
        || !Number.isFinite(Number(subscription.amount_cents))
        || Number(subscription.amount_cents) <= 0
      )) {
        await client.query('ROLLBACK');
        return;
      }

      // ── Find the payer user ───────────────────────────────────────────────
      const userResult = productionSource && subscription.user_id != null
        ? await client.query(
          'SELECT to_jsonb(u) AS data FROM users u WHERE u.id = $1 FOR UPDATE',
          [subscription.user_id]
        )
        : await client.query(
          'SELECT to_jsonb(u) AS data FROM users u WHERE LOWER(u.email) = LOWER($1)',
          [subscription.email]
        );
      if (userResult.rows.length === 0) { await client.query('ROLLBACK'); return; }
      const sourceUser = userResult.rows[0].data;

      // ── Find the referral record linked to this subscription ──────────────
      let referralId = null;
      if (!productionSource && hasLegacyReferrals) {
        const referralResult = await client.query(
          'SELECT id, affiliate_id FROM referrals WHERE subscription_id = $1 LIMIT 1',
          [subscriptionId]
        );
        referralId = referralResult.rows.length > 0 ? referralResult.rows[0].id : null;
      }

      if (productionSource) {
        const duplicate = await client.query(
          'SELECT 1 FROM commissions WHERE subscription_id::text = $1 LIMIT 1',
          [String(subscriptionId)]
        );
        if (duplicate.rows.length) {
          await client.query('ROLLBACK');
          return;
        }
        const referrer = await commissionSource.referrerForUser(client, sourceUser);
        sourceUser.referred_by_user_id = referrer.userId;
        sourceUser.referred_by_affiliate_id = referrer.affiliateId;
        if (referrer.userId != null && String(referrer.userId) === String(sourceUser.id)) {
          sourceUser.referred_by_user_id = null;
          sourceUser.referred_by_affiliate_id = null;
        }
      } else if (!hasLegacyReferrals) {
        const referrer = await commissionSource.referrerForUser(client, sourceUser);
        sourceUser.referred_by_user_id = referrer.userId;
        sourceUser.referred_by_affiliate_id = referrer.affiliateId;
      }

      // ── Check if recruit has a Legacy Placement ─────────────────────────────
      const recruitAffResult = await client.query(
        `SELECT * FROM affiliates WHERE user_id = $1`,
        [sourceUser.id]
      );
      const recruitAffiliate = recruitAffResult.rows.length > 0 ? recruitAffResult.rows[0] : null;

      const isLegacy = recruitAffiliate && recruitAffiliate.enrollment_type === 'legacy';
      const commissionType = isRenewal ? 'renewal' : 'initial';
      let allocatedPct = 0;
      let paidTierCount = 0;

      if (isLegacy && !isRenewal) {
        // ── Legacy Month 1: 20-5-3-2-1 startup bonus ─────────────────────────
        console.log(`[Commission] Legacy startup commission for user ${sourceUser.id} (sub ${subscriptionId})`);
        await processLegacyStartupCommission(client, recruitAffiliate, subscriptionId, referralId, sourceUser, subscription);
        // Legacy startup retains unclaimed slots as company by not paying them (no Full Capture).
      } else if (isLegacy && isRenewal) {
        console.log(`[Commission] Legacy renewal commission for user ${sourceUser.id} (sub ${subscriptionId})`);
        const legacyApplied = await processLegacyRenewalCommission(
          client, recruitAffiliate, subscriptionId, referralId, sourceUser, subscription
        );
        allocatedPct = legacyApplied.allocatedPct;
        paidTierCount = legacyApplied.fieldTierCount;
      } else {
        // ── Standard path: build upline → pure waterfall → ledger ────────────
        const company = await resolveCompanyRoot(client);
        const companyId = company.affiliateId != null
          ? String(company.affiliateId)
          : 'company';

        const referredByUserId = sourceUser.referred_by_user_id || null;
        const referredByAffiliateId = sourceUser.referred_by_affiliate_id || null;

        let startUserId = referredByUserId;
        if (!startUserId && referredByAffiliateId && company.affiliateId !== referredByAffiliateId) {
          const startAff = await client.query(
            `SELECT user_id FROM affiliates WHERE id = $1 LIMIT 1`,
            [referredByAffiliateId]
          );
          startUserId = startAff.rows[0]?.user_id || null;
        }

        // A saved member referral takes precedence over an earlier company tree placement.
        const isCompanyOrigin =
          (!referredByUserId && !referredByAffiliateId) ||
          (company.userId != null && referredByUserId === company.userId) ||
          (!referredByUserId && company.affiliateId != null && referredByAffiliateId === company.affiliateId) ||
          !startUserId;

        let chain;
        let affiliateByUserId;

        if (isCompanyOrigin) {
          console.log(
            `[Commission] Company-origin subscription #${subscriptionId} — Company receives full ${FG_POOL_PCT}%`
          );
          chain = [companyRootNode(company)];
          affiliateByUserId = new Map();
        } else {
          ({ chain, affiliateByUserId } = await buildReferralUplineChain(
            client, startUserId, company, productionSource
          ));
        }

        const dollars = Number((subscription.amount_cents / 100).toFixed(2));
        const allocations = calculateCommissionWaterfall(dollars, chain, companyId);

        const applied = await applyCommissionAllocations(client, {
          allocations,
          company,
          affiliateByUserId,
          subscriptionId,
          referralId,
          commissionType,
          sourceUserId: sourceUser.id
        });
        allocatedPct = applied.allocatedPct;
        paidTierCount = applied.fieldTierCount;
      }

      if (!isRenewal && productionSource) {
        await commissionSource.markPartnerReferralConverted(client, sourceUser.id);
      }

      // ── Mark referral as converted (initial subscriptions only) ───────────
      if (!isRenewal && referralId) {
        await client.query(
          `UPDATE referrals
           SET status = 'converted', converted_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [referralId]
        );
      }

      await client.query('COMMIT');

      console.log(
        `[Commission] Subscription #${subscriptionId} (${commissionType}) processed — ` +
        `field tiers paid=${paidTierCount}, allocated≈${allocatedPct}% of ${FG_POOL_PCT}% pool ` +
        `(unassigned → Company Master Node)`
      );

    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('processCommission error:', err.message);
    if (verifiedPayment) throw err;
  }
}


// ═══════════════════════════════════════════════════════════
// ─── FUTURE GENERATIONS ─────────────────────────────────
// ═══════════════════════════════════════════════════════════

// Join The Freedom Engine — any authenticated user can join
app.post('/api/future-generations/join', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    // Check if already a member
    const existing = await pool.query('SELECT * FROM affiliates WHERE user_id = $1', [userId]);
    if (existing.rows.length > 0) {
      return res.json({
        message: 'Already a member of The Freedom Engine',
        affiliate: existing.rows[0]
      });
    }

    // Get user email
    const userResult = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const email = userResult.rows[0].email;

    // Generate unique referral code
    let referralCode;
    let attempts = 0;
    while (attempts < 10) {
      referralCode = generateReferralCode(email);
      const codeCheck = await pool.query('SELECT id FROM affiliates WHERE referral_code = $1', [referralCode]);
      if (codeCheck.rows.length === 0) break;
      attempts++;
    }

    // If user is already Pro, start the 30-day good standing clock immediately
    const proCheck = await hasProAccess(userId);

    // Determine placement: seed / BFS / code
    const placement = await determineAffiliatePlacement(userId);

    const result = await pool.query(
      `INSERT INTO affiliates (user_id, email, referral_code, status, good_standing_started_at,
                               parent_affiliate_id, affiliate_level, placement_method)
       VALUES ($1, $2, $3, 'active', $4, $5, $6, $7) RETURNING *`,
      [userId, email.toLowerCase(), referralCode, proCheck ? new Date() : null,
       placement.parentAffiliateId, placement.affiliateLevel, placement.placementMethod]
    );

    // Sync users.referred_by_user_id for BFS placements (ensures commission chain works for renewals)
    if (placement.parentUserId) {
      await pool.query(
        `UPDATE users SET referred_by_user_id = $1 WHERE id = $2 AND referred_by_user_id IS NULL`,
        [placement.parentUserId, userId]
      );
    }

    res.json({
      message: 'Welcome to The Freedom Engine!',
      affiliate: result.rows[0]
    });
  } catch (err) {
    console.error('POST /api/future-generations/join error:', err.message);
    if (err.code === '23505') {
      // Unique constraint — already exists
      const existing = await pool.query('SELECT * FROM affiliates WHERE user_id = $1', [req.userId]);
      if (existing.rows.length > 0) {
        return res.json({ message: 'Already a member', affiliate: existing.rows[0] });
      }
    }
    res.status(500).json({ error: 'Failed to join The Freedom Engine' });
  }
});

// Freedom Engine Dashboard
app.get('/api/future-generations/dashboard', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    // Check if user is a member
    const affiliateResult = await pool.query('SELECT * FROM affiliates WHERE user_id = $1', [userId]);

    if (affiliateResult.rows.length === 0) {
      const orgRes = await pool.query('SELECT COUNT(*) FROM affiliates');
      return res.json({ member: false, total_org_size: parseInt(orgRes.rows[0].count, 10) });
    }

    const affiliate = affiliateResult.rows[0];

    // Count referrals
    const referralCount = await pool.query(
      `SELECT COUNT(*) as total_referrals,
              COUNT(*) FILTER (WHERE status = 'converted') as active_referrals
       FROM referrals WHERE affiliate_id = $1`,
      [affiliate.id]
    );

    // Count descendants in the tree (all levels)
    const treeCount = await pool.query(`
      WITH RECURSIVE referral_tree AS (
        SELECT id, 1 as level FROM users WHERE referred_by_user_id = $1
        UNION ALL
        SELECT u.id, rt.level + 1
        FROM users u
        JOIN referral_tree rt ON u.referred_by_user_id = rt.id
        WHERE rt.level < 5
      )
      SELECT level, COUNT(*) as count FROM referral_tree GROUP BY level ORDER BY level
    `, [userId]);

    // Commission breakdown by level
    const commissionsByLevel = await pool.query(`
      SELECT level, type,
             SUM(amount_cents) as total_cents,
             COUNT(*) as count
      FROM commissions
      WHERE affiliate_id = $1 AND status != 'forfeited'
      GROUP BY level, type
      ORDER BY level, type
    `, [affiliate.id]);

    // Recent commissions
    const recentCommissions = await pool.query(`
      SELECT c.level, c.type, c.amount_cents, c.status, c.earned_at
      FROM commissions c
      WHERE c.affiliate_id = $1
      ORDER BY c.earned_at DESC
      LIMIT 10
    `, [affiliate.id]);

    const totalBalance = affiliate.pending_balance_cents + affiliate.approved_balance_cents;

    // Downline count by affiliate_level (using parent_affiliate_id chain)
    const downlineByLevel = await pool.query(`
      WITH RECURSIVE downline AS (
        SELECT a.id, a.affiliate_level, 1 AS depth
        FROM affiliates a
        WHERE a.parent_affiliate_id = $1

        UNION ALL

        SELECT a.id, a.affiliate_level, dl.depth + 1
        FROM affiliates a
        JOIN downline dl ON a.parent_affiliate_id = dl.id
        WHERE dl.depth < 5
      )
      SELECT affiliate_level, COUNT(*) AS count
      FROM downline
      GROUP BY affiliate_level
      ORDER BY affiliate_level
    `, [affiliate.id]);

    const totalDownline = downlineByLevel.rows.reduce((s, r) => s + parseInt(r.count, 10), 0);

    // Total org size
    const orgSizeResult = await pool.query('SELECT COUNT(*) FROM affiliates');
    const totalOrgSize = parseInt(orgSizeResult.rows[0].count, 10);

    // Seed phase status
    const firstLineCount = await getFirstLineAffiliateCount();

    // Commission rates for display
    const COMMISSION_RATES = FG_INITIAL_RATES.map((rate, i) => ({
      level: i + 1,
      percentage: rate,
      label: `Level ${i + 1}`
    }));

    // Good standing info
    const hasPro = await hasProAccess(userId);
    const goodStandingStarted = affiliate.good_standing_started_at ? new Date(affiliate.good_standing_started_at) : null;
    const goodStandingAchieved = affiliate.good_standing_achieved_at ? new Date(affiliate.good_standing_achieved_at) : null;
    const now = new Date();
    let goodStandingDaysCompleted = 0;
    if (goodStandingStarted) {
      goodStandingDaysCompleted = Math.min(
        Math.floor((now - goodStandingStarted) / (1000 * 60 * 60 * 24)),
        30
      );
    }

    // NOTE: usage_points (Aura Restored) intentionally excluded from this endpoint.
    // Aura Restored shopping points are separate from affiliate commissions.
    // Points data is served by /api/future-generations/points instead.

    res.json({
      member: true,
      referral_code: affiliate.referral_code,
      referral_link: `${process.env.APP_URL || 'https://app.factsmoney.com'}/pricing.html?ref=${affiliate.referral_code}`,
      active_referrals: parseInt(referralCount.rows[0]?.active_referrals || 0),
      total_referrals: parseInt(referralCount.rows[0]?.total_referrals || 0),
      balance_cents: totalBalance,
      pending_balance_cents: affiliate.pending_balance_cents,
      approved_balance_cents: affiliate.approved_balance_cents,
      lifetime_earnings_cents: affiliate.lifetime_earnings_cents,
      // Tree placement info
      affiliate_level: affiliate.affiliate_level || 1,
      placement_method: affiliate.placement_method || 'seed',
      // Downline stats
      downline_by_level: downlineByLevel.rows.map(r => ({
        level: r.affiliate_level,
        count: parseInt(r.count, 10)
      })),
      total_downline: totalDownline,
      total_org_size: totalOrgSize,
      // Seed phase info
      seed_phase: {
        active: firstLineCount < 100,
        first_line_count: firstLineCount,
        first_line_capacity: 100,
        first_line_remaining: Math.max(0, 100 - firstLineCount)
      },
      // Commission rates for display
      commission_rates: COMMISSION_RATES,
      tree: treeCount.rows,
      commissions_by_level: commissionsByLevel.rows,
      recent_commissions: recentCommissions.rows,
      payout_info: {
        can_request_payout: affiliate.approved_balance_cents >= PAYOUT_MINIMUM_CENTS,
        minimum_cents: PAYOUT_MINIMUM_CENTS,
        minimum_display: '$50.00'
      },
      good_standing: {
        achieved: !!goodStandingAchieved,
        achieved_at: goodStandingAchieved ? goodStandingAchieved.toISOString() : null,
        days_completed: goodStandingDaysCompleted,
        days_remaining: goodStandingAchieved ? 0 : Math.max(0, 30 - goodStandingDaysCompleted),
        started_at: goodStandingStarted ? goodStandingStarted.toISOString() : null,
        can_collect_bonuses: !!goodStandingAchieved,
        is_pro: hasPro
      },
    });
  } catch (err) {
    console.error('GET /api/future-generations/dashboard error:', err.message);
    res.status(500).json({ error: 'Failed to fetch Freedom Engine dashboard' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── PROMO CODE SYSTEM ────────────────────────────────────
// ═══════════════════════════════════════════════════════════

// NOTE: hasProAccess(), isCreator(), and CREATOR_EMAIL are defined at the top of this file
// (search for "SINGLE SOURCE OF TRUTH: PRO ACCESS")
// DO NOT re-define them here. All Pro checks use the centralized versions.

// Generate unique promo code
function generatePromoCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Removed ambiguous chars
  let code = 'PRO-';
  for (let i = 0; i < 8; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

// Admin: Generate a new promo code (creator only)


// Admin: List all promo codes (creator only)


// GET /api/admin/trial-stats — Trial system metrics for admin panel


// Public: Redeem a promo code
app.post('/api/promo-codes/redeem', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { code } = req.body;

    if (!code || typeof code !== 'string') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Promo code required' });
    }

    // Check if user already has Pro access (using centralized function)
    const userResult = await client.query(
      'SELECT id, email, plan, paid_until, is_creator, promo_code_used, promo_grace_expired FROM users WHERE id = $1',
      [req.userId]
    );

    const user = userResult.rows[0];
    const alreadyHasPro = await hasProAccess(user);

    if (alreadyHasPro) {
      await client.query('ROLLBACK');
      const reason = user.is_creator || (user.email && user.email.toLowerCase() === CREATOR_EMAIL)
        ? 'Creator already has permanent Pro access'
        : user.promo_code_used
          ? 'You have already redeemed a promo code'
          : 'You already have an active Pro subscription';
      return res.status(400).json({ error: reason });
    }

    // Check if promo code exists and is active
    const promoResult = await client.query(
      'SELECT id, status FROM promo_codes WHERE UPPER(code) = UPPER($1)',
      [code.trim()]
    );

    if (promoResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Invalid promo code' });
    }

    const promo = promoResult.rows[0];

    if (promo.status !== 'active') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This promo code has already been redeemed' });
    }

    // Redeem the code
    await client.query(
      `UPDATE promo_codes
       SET status = 'redeemed', redeemed_by = $1, redeemed_at = NOW()
       WHERE id = $2`,
      [req.userId, promo.id]
    );

    // Grant Pro access to user
    await client.query(
      `UPDATE users
       SET promo_code_used = $1, updated_at = NOW()
       WHERE id = $2`,
      [code.trim().toUpperCase(), req.userId]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Promo code redeemed successfully! You now have free Pro access.'
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/promo-codes/redeem error:', err.message);
    res.status(500).json({ error: 'Failed to redeem promo code' });
  } finally {
    client.release();
  }
});

// Check Pro access status (updated to include promo codes)
app.get('/api/pro-status', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    const creator = await isCreator(req.userId);
    const productTier = await getUserProductTier(req.userId);
    const hasSovereign = await hasSovereignAccess(req.userId);

    const userResult = await pool.query(
      'SELECT email, plan, paid_until, promo_code_used, trial_used, trial_expires_at, trial_plan_type, pricing_tier FROM users WHERE id = $1',
      [req.userId]
    );

    const user = userResult.rows[0];
    const trialStatus = calculateTrialStatus(user);
    const isOwner = isOwnerEmail(user && user.email);
    const fullAccess = hasPro || hasSovereign || creator || isOwner || productTier === 'sovereign';

    let accessType = 'free';
    if (creator) accessType = 'creator';
    else if (isOwner || productTier === 'sovereign' || hasSovereign) accessType = 'sovereign';
    else if (trialStatus.active) accessType = 'trial';
    else if (user.promo_code_used) accessType = 'promo_code';
    else if (hasPro) accessType = 'subscription';

    res.json({
      has_pro: fullAccess,
      has_sovereign: hasSovereign || isOwner || productTier === 'sovereign',
      is_creator: creator,
      is_owner: isOwner,
      product_tier: productTier,
      pricing_tier: user.pricing_tier || null,
      trial_active: trialStatus.active,
      trial_expired: trialStatus.expired,
      trial_days_remaining: trialStatus.daysRemaining,
      access_type: accessType,
      promo_code_used: user.promo_code_used
    });
  } catch (err) {
    console.error('GET /api/pro-status error:', err.message);
    res.status(500).json({ error: 'Failed to check Pro status' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── ELITE STATUS (L10-12 GATE) ───────────────────────────
// ═══════════════════════════════════════════════════════════

// GET /api/elite-status
// Returns whether the current user has TFR Elite Pro access (Levels 10-12).
// Gated content: HELOC Velocity Engine calculators.
app.get('/api/elite-status', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, email, plan, paid_until, is_creator, pricing_tier FROM users WHERE id = $1',
      [req.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const user = result.rows[0];

    // Creator always has full access
    if (user.is_creator) {
      return res.json({ has_elite: true, access_type: 'creator', pricing_tier: user.pricing_tier });
    }

    // Email matches CREATOR_EMAIL (belt-and-suspenders)
    if (user.email && user.email.toLowerCase() === CREATOR_EMAIL) {
      return res.json({ has_elite: true, access_type: 'creator', pricing_tier: user.pricing_tier });
    }

    // Owner emails get full sovereign/elite feature access (no admin rights)
    if (isOwnerEmail(user.email)) {
      return res.json({
        has_elite: true,
        access_type: 'sovereign',
        pricing_tier: user.pricing_tier || 'sovereign_executive',
        product_tier: 'sovereign'
      });
    }

    // Active subscription on elite or sovereign tier
    // Sovereign Executive is lifetime — trust pricing_tier without paid_until
    const isSovereignTier = user.pricing_tier === 'sovereign_executive';
    const isEliteTier = user.pricing_tier === 'tfr_elite' || isSovereignTier;
    const isActiveSub = user.plan === 'paid' && user.paid_until && new Date(user.paid_until) > new Date();
    const hasElite = isSovereignTier || (isEliteTier && isActiveSub);

    res.json({
      has_elite: hasElite,
      pricing_tier: user.pricing_tier || null,
      access_type: isSovereignTier ? 'sovereign' : (hasElite ? 'elite_subscription' : 'insufficient_tier'),
      upgrade_plan: 'tfr_elite',
      upgrade_price_monthly: TFR_ELITE_MONTHLY_CENTS,
    });
  } catch (err) {
    console.error('GET /api/elite-status error:', err.message);
    res.status(500).json({ error: 'Failed to check Elite status' });
  }
});

// GET /heloc-velocity-engine — clean URL (no .html)
app.get('/heloc-velocity-engine', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'heloc-velocity-engine.html'));
});

// GET /api/heloc-velocity/debt-data
// Returns user debt data from FACTS ledger for pre-populating the HELOC calculators.
// Includes: all debts, monthly income/expense summary, and any HELOC accounts from bank_accounts.
// Gated to Elite Pro + Sovereign Executive.
app.get('/api/heloc-velocity/debt-data', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    // Check Elite / Sovereign / Owner access
    const eliteCheck = await pool.query(
      'SELECT pricing_tier, plan, paid_until, is_creator, email FROM users WHERE id = $1',
      [userId]
    );
    if (!eliteCheck.rows.length) return res.status(404).json({ error: 'User not found' });
    const u = eliteCheck.rows[0];
    const isCreator = u.is_creator || (u.email && u.email.toLowerCase() === CREATOR_EMAIL);
    const isOwner = isOwnerEmail(u.email);
    const isSovereignTier = u.pricing_tier === 'sovereign_executive';
    const isEliteTier = u.pricing_tier === 'tfr_elite' || isSovereignTier;
    const isActiveSub = u.plan === 'paid' && u.paid_until && new Date(u.paid_until) > new Date();
    if (!isCreator && !isOwner && !isSovereignTier && !(isEliteTier && isActiveSub)) {
      return res.status(403).json({ error: 'Elite Pro access required' });
    }

    // Fetch all debts
    const debtsRes = await pool.query(
      'SELECT id, name, balance, interest_rate, minimum_payment, current_payment, notes FROM debts WHERE user_id = $1 ORDER BY interest_rate DESC, balance DESC',
      [userId]
    );

    // Fetch last 3 months income/expense totals from transactions
    const incomeRes = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM transactions
       WHERE user_id = $1 AND type = 'income'
         AND transaction_date >= (CURRENT_DATE - INTERVAL '3 months')`,
      [userId]
    );
    const expenseRes = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM transactions
       WHERE user_id = $1 AND type = 'expense'
         AND transaction_date >= (CURRENT_DATE - INTERVAL '3 months')`,
      [userId]
    );

    // Fetch bank accounts that are HELOC type
    const helocRes = await pool.query(
      `SELECT id, name, current_balance, institution_name
       FROM bank_accounts
       WHERE user_id = $1 AND LOWER(account_type) LIKE '%heloc%'
       ORDER BY created_at DESC`,
      [userId]
    );

    const avgMonthlyIncome = parseFloat(incomeRes.rows[0].total) / 3;
    const avgMonthlyExpenses = parseFloat(expenseRes.rows[0].total) / 3;

    // Compute total monthly interest across all debts (for Interest Leak display)
    const debts = debtsRes.rows.map(d => ({
      id: d.id,
      name: d.name,
      balance: parseFloat(d.balance),
      interest_rate: parseFloat(d.interest_rate),
      minimum_payment: parseFloat(d.minimum_payment),
      current_payment: d.current_payment ? parseFloat(d.current_payment) : parseFloat(d.minimum_payment),
      notes: d.notes || null,
      // Monthly interest charge at current balance
      monthly_interest: parseFloat(d.balance) * (parseFloat(d.interest_rate) / 100 / 12),
    }));

    const totalMonthlyInterest = debts.reduce((sum, d) => sum + d.monthly_interest, 0);
    const totalAnnualInterest = totalMonthlyInterest * 12;
    const totalDebtBalance = debts.reduce((sum, d) => sum + d.balance, 0);

    res.json({
      debts,
      avg_monthly_income: avgMonthlyIncome,
      avg_monthly_expenses: avgMonthlyExpenses,
      avg_monthly_surplus: avgMonthlyIncome - avgMonthlyExpenses,
      total_monthly_interest_leak: totalMonthlyInterest,
      total_annual_interest_leak: totalAnnualInterest,
      total_debt_balance: totalDebtBalance,
      heloc_accounts: helocRes.rows.map(a => ({
        id: a.id,
        name: a.name,
        balance: parseFloat(a.current_balance || 0),
        institution: a.institution_name || null,
      })),
      has_data: debts.length > 0 || avgMonthlyIncome > 0,
    });
  } catch (err) {
    console.error('GET /api/heloc-velocity/debt-data error:', err.message);
    res.status(500).json({ error: 'Failed to load debt data' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── USER PREFERENCES (TIMEOUT) ──────────────────────────
// ═══════════════════════════════════════════════════════════

// Get user's timeout preference
app.get('/api/user/timeout-preference', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT COALESCE(inactivity_timeout, timeout_minutes, $2) AS timeout_minutes
         FROM users WHERE id = $1`,
      [req.userId, DEFAULT_TIMEOUT_MINUTES]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      timeout_minutes: storedTimeoutMinutes(
        result.rows[0].timeout_minutes,
        DEFAULT_TIMEOUT_MINUTES
      )
    });
  } catch (err) {
    console.error('GET /api/user/timeout-preference error:', err.message);
    res.status(500).json({ error: 'Failed to get timeout preference' });
  }
});

// Update user's timeout preference
app.put('/api/user/timeout-preference', requireAuth, async (req, res) => {
  try {
    const parsed = normalizeTimeoutPreference(req.body && req.body.timeout_minutes);
    if (!parsed.ok) {
      return res.status(400).json({
        error: parsed.error || 'Invalid timeout value.'
      });
    }
    const timeout_minutes = parsed.minutes;

    await pool.query(
      `UPDATE users
          SET timeout_minutes = $1,
              inactivity_timeout = $1,
              updated_at = NOW()
        WHERE id = $2`,
      [timeout_minutes, req.userId]
    );

    res.json({
      success: true,
      timeout_minutes
    });
  } catch (err) {
    console.error('PUT /api/user/timeout-preference error:', err.message);
    res.status(500).json({ error: 'Failed to update timeout preference' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── CSV IMPORT (PRO TIER ONLY) ──────────────────────────
// ═══════════════════════════════════════════════════════════

const multer = require('multer');
const { parse } = require('csv-parse/sync');

// Configure multer for in-memory file storage (10 MB; CSV + OFX + QFX)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB limit
  fileFilter: (req, file, cb) => {
    const name = file.originalname.toLowerCase();
    const allowed = ['.csv', '.ofx', '.qfx'];
    const allowedMimes = ['text/csv', 'application/vnd.intu.qbo', 'application/x-ofx'];
    if (allowed.some(ext => name.endsWith(ext)) || allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only CSV, OFX, and QFX files are supported'));
    }
  }
});

/**
 * Parse an import date as a calendar day (YYYY-MM-DD) without UTC day-shift.
 * Duplicate detection requires exact calendar-date equality.
 */
function parseImportCalendarDate(dateStr) {
  const s = String(dateStr || '').trim();
  if (!s) return null;

  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  m = /^(\d{4})\/(\d{2})\/(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  // US MM/DD/YYYY or M/D/YYYY
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) {
    return `${m[3]}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }

  // US MM-DD-YYYY
  m = /^(\d{1,2})-(\d{1,2})-(\d{4})/.exec(s);
  if (m) {
    return `${m[3]}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
  }

  // YYYYMMDD (OFX-style bare)
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  const parsed = new Date(s);
  if (isNaN(parsed.getTime())) return null;
  // Use local Y/M/D — never toISOString() (UTC) which can shift the calendar day.
  const y = parsed.getFullYear();
  const mo = String(parsed.getMonth() + 1).padStart(2, '0');
  const d = String(parsed.getDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function normalizeCalendarDateKey(value) {
  if (value == null) return '';
  const s = String(value).trim();
  if (!s) return '';
  // Already YYYY-MM-DD or timestamp/date text starting with it
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  return parseImportCalendarDate(s) || '';
}

// ── OFX / QFX parser ─────────────────────────────────────────
// OFX is an SGML/XML hybrid. Strip SGML headers and regex-extract transactions.
function parseOFX(fileContent) {
  // Strip UTF-8 BOM and normalize newlines — bank OFX 1.x is often SGML, not XML.
  let text = fileContent.toString('utf-8').replace(/^\uFEFF/, '');
  const ofxTag = text.search(/<OFX>/i);
  if (ofxTag === -1) throw new Error('Not a valid OFX/QFX file — missing <OFX> tag');
  const xmlBody = text.slice(ofxTag);

  const transactions = [];
  const pushBlock = (block) => {
    const get = (tag) => {
      const m = new RegExp('<' + tag + '>([^<\\r\\n]*)', 'i').exec(block);
      return m ? m[1].trim() : '';
    };
    const dtPosted = get('DTPOSTED');
    const trnAmt = get('TRNAMT');
    const memo = get('MEMO') || get('NAME') || 'OFX Transaction';
    const trnType = get('TRNTYPE');
    if (!dtPosted || !trnAmt) return;
    const dateStr = dtPosted.slice(0, 8); // YYYYMMDD
    if (dateStr.length < 8) return;
    const txDate = dateStr.slice(0, 4) + '-' + dateStr.slice(4, 6) + '-' + dateStr.slice(6, 8);
    const amountRaw = parseFloat(trnAmt.replace(/[^0-9.\-]/g, ''));
    if (isNaN(amountRaw)) return;
    transactions.push({
      date: txDate,
      description: memo.substring(0, 500),
      amount: Math.abs(amountRaw),
      type: amountRaw >= 0 ? 'income' : 'expense',
      ofx_trntype: trnType || null,
    });
  };

  // Prefer closed XML-style blocks when present.
  const closedRegex = /<(STMTTRN|CCSTMTTRN)>([\s\S]*?)<\/\1>/gi;
  let match;
  let closedCount = 0;
  while ((match = closedRegex.exec(xmlBody)) !== null) {
    closedCount += 1;
    pushBlock(match[2]);
  }

  // OFX 1.x / SGML often omits closing tags — split on open tags instead.
  if (closedCount === 0) {
    const parts = xmlBody.split(/<(?:STMTTRN|CCSTMTTRN)>/i);
    for (let i = 1; i < parts.length; i += 1) pushBlock(parts[i]);
  }

  return transactions;
}

// ── Extract a normalized merchant key from a transaction description ──────────
// Used for merchant-learning: "NETFLIX.COM 866-579-7172" → "netflix"
// "STARBUCKS #4567 SEATTLE WA" → "starbucks"
function extractMerchantKey(description) {
  if (!description) return '';
  let s = description.toLowerCase().trim();
  // Remove common suffixes: phone numbers, card last 4, store numbers, city/state
  s = s
    .replace(/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/g, '') // phone
    .replace(/\*?\d{4,}[a-z]*/g, '')                   // card#, store#, order#
    .replace(/[#*]+\S*/g, '')                           // #1234, *1234
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/gi, '')
    .replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, '')  // dates
    .replace(/\b[a-z]{2}\b/g, '')                       // 2-letter state codes
    .replace(/[^a-z0-9\s.&-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Take first 1-2 meaningful words (skip single chars)
  const words = s.split(/\s+/).filter(w => w.length > 1);
  return words.slice(0, 2).join(' ').trim();
}

// Auto-categorize transaction based on description keywords.
// Priority order: specific categories first, Necessities last as catch-all.
// Returns { category_id, category_name, is_default }
// is_default=true means it fell through to Necessities — flag for user review.
// Module-level category ID cache — populated at startup and refreshed every 5 min
let _catIdCache = { bySlug: {}, loaded: false };
async function loadCategoryCache() {
  try {
    const res = await pool.query('SELECT id, slug, name FROM categories WHERE is_active IS DISTINCT FROM FALSE ORDER BY sort_order');
    const bySlug = {};
    for (const r of res.rows) bySlug[r.slug] = { id: r.id, name: r.name };
    _catIdCache = { bySlug, loaded: true };
  } catch (e) { /* ignore — will retry next tick */ }
}
// Refresh every 5 minutes (categories rarely change)
setInterval(loadCategoryCache, 5 * 60 * 1000);

function autoCategorizeFACTS(description) {
  if (!description) return { category_id: 1, category_name: 'Necessities', is_default: true };

  const desc = description.toLowerCase();
  const slugCache = _catIdCache.bySlug;

  // Helper: resolve a slug to { category_id, category_name }
  function bySlug(slug, fallbackId, fallbackName) {
    const c = slugCache[slug];
    return c ? { category_id: c.id, category_name: c.name } : { category_id: fallbackId, category_name: fallbackName };
  }

  // ── Velocity — debt payoff patterns (check FIRST — highest intent signal) ──
  const velocityPatterns = [
    /\bloan payment\b/, /\bloan payoff\b/, /\bdebt payoff\b/,
    /\bcredit card payment\b/, /\bcredit card payoff\b/,
    /\bmortgage payment\b/, /\bprincipal payment\b/,
    /\bstudent loan\b/, /\bauto loan\b/, /\bcar loan\b/,
    /debt.*target/, /extra.*payment/, /\bpayoff\b/
  ];

  // ── Growth (id=6) — investment/brokerage deposits ────────────────────────
  // Check BEFORE Necessities so investment transfers aren't caught elsewhere
  const ffPatterns = [
    /\bvanguard\b/, /\bfidelity\b/, /\bschwab\b/, /\btd ameritrade\b/, /\betrade\b/,
    /\brobinhood\b/, /\bwealthfront\b/, /\bbetterment\b/, /\bacorns\b/, /\bsofi invest\b/,
    /\bmerrill\b/, /\bml direct\b/, /\bedward jones\b/, /\braymond james\b/,
    /\bcoinbase\b/, /\bgemini\b/, /\bkraken\b/, /\bbinance\b/, /\bblockfi\b/,
    /\bdividend\b/, /\binterest income\b/, /\broyalt/,
    /\binvestment property\b/, /\breal estate\b/, /\brental income\b/,
    /transfer to brokerage/, /brokerage deposit/,
    /\b401.?k\b/, /\bira\b/, /\broth\b/, /\bpension\b/, /\bretirement fund\b/,
    /\bbusiness (expense|purchase|supply|invest)/,
    /transfer to investment/, /transfer to retirement/
  ];

  // ── Fun (id=5) — entertainment, dining, hobbies, travel, streaming ──────────
  // Streaming services before Necessities catches "NETFLIX BILL" etc.
  const funPatterns = [
    // Streaming / subscriptions
    /\bnetflix\b/, /\bspotify\b/, /\bhulu\b/, /\bdisney\+?\b/, /\bdisneyplus\b/,
    /\bhbo\b/, /\bmax\b.*stream/, /stream.*\bmax\b/,
    /\bapple tv\b/, /\bparamount\+?\b/, /\bpeacock\b/, /\bshudder\b/,
    /\bdiscovery\+?\b/, /\bfubo\b/, /\bsling\b/, /\byoutube premium\b/,
    /\btwitchprime\b/, /\bamazon prime video\b/, /prime video/,
    /\bcrunchyroll\b/, /\bdazn\b/, /\bespn\+?\b/, /\bdraftking/,
    /\bpandora\b/, /\btidal\b/, /\bamazon music\b/, /\bapple music\b/,
    // Gaming
    /\bsteam\b/, /\bxbox\b/, /\bplaystation\b/, /\bnintendo\b/, /\bepic games\b/,
    /\beathletics\b/, /\bblizzard\b/, /\bunity\b/, /\bgog\.com\b/,
    // Dining / food / coffee
    /\brestaurant\b/, /\bdining\b/, /\bcafe\b/, /\bstarbucks\b/, /\bdunkin\b/,
    /\bcoffee\b/, /\bbar\b/, /\bpub\b/, /\btavern\b/, /\bbistro\b/, /\bbuffet\b/,
    /\bmcdonald/, /\bburger king\b/, /\bwendy/, /\btaco bell\b/, /\bchipotle\b/,
    /\bsubway\b.*restaurant/, /\bpanda express\b/, /\bdomino/, /\bpizza\b/,
    /\bpanera\b/, /\bchick.fil/, /\bpopeye/, /\bzaxby/, /\bwingstop\b/,
    /\bchili.?s\b/, /\bapplebee/, /\bolive garden\b/, /\bdenny/, /\bihop\b/,
    /\bwafflehou/, /\bbob evan/, /\bcracker barrel\b/, /\bfriday/, /\boutback\b/,
    /\bluby/, /\bsonic drive\b/, /\bjack in the box\b/, /\bdairy queen\b/,
    /\bbaskin.?robbins\b/, /\bcold stone\b/, /\bdq\b/, /\byelp\b/,
    /\bdoordash\b/, /\bubereats\b/, /\bgrubhub\b/, /\bpostmate/, /\binstacart\b.*dining/,
    // Movies / entertainment
    /\bcinema\b/, /\bmovie\b/, /\btheater\b/, /\btheatre\b/, /\bcinemark\b/,
    /\bami?\s?c\b/, /\bregal\b/, /\bimax\b/, /\bconcert\b/, /\bticketmaster\b/,
    /\bstubhub\b/, /\beventbrite\b/, /\bfestival\b/, /\bamusement\b/, /\bsix flags\b/,
    /\bdisneyland\b/, /\buniversal studio/, /\bknotts\b/, /\bbusch garden/,
    /\bzoo\b/, /\baquarium\b/, /\bmusesum\b/, /\bmuseum\b/,
    // Fitness / hobbies
    /\bgym\b/, /\bfitness\b/, /\byoga\b/, /\bpeloton\b/, /\bplanet fitness\b/,
    /\bla fitness\b/, /\bequinox\b/, /\banytime fitness\b/, /\bcrossfit\b/,
    /\bsport\b/, /\bhobby\b/, /\bcrafts\b/, /\bdick.?s sporting\b/,
    // Travel
    /\bhotel\b/, /\bairbnb\b/, /\bvrbo\b/, /\btravel\b/, /\bflight\b/,
    /\bairline\b/, /\bdelta\b.*air/, /\bunited airlines\b/, /\bamerican airlines\b/,
    /\bsouthwest\b/, /\bspirit airlines\b/, /\bfrontier airlines\b/, /\balaska airlines\b/,
    /\bexpedia\b/, /\bpriceline\b/, /\bbooking\.com\b/, /\bcayak\b/, /\bkayak\b/,
    /\bholiday inn\b/, /\bmarriott\b/, /\bhilton\b/, /\bhyatt\b/, /\bwyndham\b/,
    /\bcarnival cruise\b/, /\broyal caribbean\b/, /\bncl\b.*cruise/, /vacation/,
    // Alcohol / nightlife
    /\bwinery\b/, /\bbeer\b/, /\bliquor\b/, /\bwine\b/, /\bcellar/,
    /\btotal wine\b/, /\bspirits\b.*store/, /\bnight ?club\b/,
    // Beauty / self-care (discretionary)
    /\bsalon\b/, /\bspa\b/, /\bnail\b.*salon/, /\bhaircut\b/, /\bbarber\b/,
    /\bmassage\b/
  ];

  // ── Give (id=3) — charity, donations, church, gifts ───────────────────────
  const givePatterns = [
    /\bdonat(e|ion)\b/, /\bcharity\b/, /\bcharitable\b/, /\bnonprofit\b/, /\bnon.?profit\b/,
    /\bred cross\b/, /\bsalvation army\b/, /\bgoodwill\b/, /\bunited way\b/,
    /\bhabitat for humanity\b/, /\bst\. ?jude\b/, /\bdoctors without borders\b/,
    /\bamerican cancer\b/, /\bamerican heart\b/, /\bluminary\b/,
    /\bgofundme\b/, /\bkickstarter\b/, /\bindiegogo\b/, /\bpatreon\b/,
    /\bchurch\b/, /\btemple\b/, /\bsynagogue\b/, /\bmosque\b/, /\bmasjid\b/,
    /\btithe\b/, /\boffering\b/, /\btithely\b/, /\bplanning center\b/, /\bpushpay\b/,
    /\bgift\b.*card/, /\bpresent\b/, /\bbirthday.*gift\b/
  ];

  // ── Save (id=4) — savings transfers, emergency fund ───────────────────────
  // (Investment-specific savings → Financial Freedom, handled above)
  const savePatterns = [
    /transfer to savings/, /savings transfer/, /\bsavings account\b/,
    /\bemergency fund\b/, /\bsinking fund\b/, /\bcd\b.*savings/,
    /ally\b.*savings/, /\bhigh.?yield savings\b/, /\bmarcus\b.*savings/,
    /\bnmarcus\b/, /\bamex\b.*savings/, /savings.*deposit/,
    /\bsave\b.*transfer/, /auto.?save/, /\bautomatic savings\b/
  ];

  // ── Education (id=2) — courses, books, tuition ───────────────────────────
  const educationPatterns = [
    /\budemy\b/, /\bcoursera\b/, /\bmasterclass\b/, /\bskillshare\b/,
    /\blinkedin learning\b/, /\bpluralsight\b/, /\begghead\b/, /\bfrontendmaster/,
    /\bkhan academy\b/, /\bduolingo\b/, /\bbabbel\b/, /\brosetta stone\b/,
    /\bnyambari\b/, /\bwondrium\b/, /\bgreat courses\b/,
    /\bcoursework\b/, /\btuition\b/, /\bstudent fee\b/, /\bcollege\b.*fee/,
    /\buniversity\b.*fee/, /\bschool fee\b/, /\bschool supply\b/,
    /\bbookstore\b/, /\btextbook\b/, /\barnold\b.*textbook/,
    /\bbarnes.?noble\b/, /\bpowell.?book/, /\bkindle\b.*book/,
    /\bamazon\b.*book/, /\bbook(s|store)\b/,
    /\bworkshop\b/, /\bseminar\b/, /\bconference\b.*registration/,
    /\bcertificat(e|ion)\b/, /\bproctoring\b/, /\bexam fee\b/, /\blsat\b/, /\bgmat\b/,
    /\bprofessional development\b/, /\btraining\b.*fee/, /\bonline course\b/,
    /\bpiano lesson\b/, /\bguitar lesson\b/, /\bmusic lesson\b/, /\btutor\b/
  ];

  // ── Necessities (id=1) — housing, utilities, groceries, transport, insurance ─
  // Checked LAST — catch-all for everyday required expenses
  const necessitiesPatterns = [
    // Housing
    /\brent\b/, /\bmortgage\b/, /\blandlord\b/, /\bproperty\b.*mgmt/, /\blease\b/,
    /\bhoa\b/, /\bhomeowner\b/, /\bproperty tax\b/,
    // Utilities
    /\belectric(ity)?\b/, /\bpge\b/, /\bcon ed\b/, /\bconedison\b/, /\bxcel energy\b/,
    /\bduke energy\b/, /\bsouthern (power|electric)\b/, /\bfpl\b/, /\bpseg\b/,
    /\bnatural gas\b/, /\bgas company\b/, /\batmos energy\b/, /\bpiedmont natural\b/,
    /\bwater (company|utility|bill)\b/, /\bsewage\b/, /\bsewer\b/,
    /\binternet\b/, /\bwifi\b/, /\bbroadband\b/, /\bcomcast\b/, /\bxfinity\b/,
    /\bspectrum\b/, /\batt\b.*internet/, /\bcox\b.*internet/, /\bverizon\b.*fios/,
    /\bcenpoint\b/, /\bcenergies\b/, /\bcenterpoint\b/,
    // Phone / wireless
    /\bverizon\b.*wireless/, /\bvzw\b/, /\bat&t\b/, /\bt-?mobile\b/,
    /\buscc\b/, /\bmetropcs\b/, /\bcricket wireless\b/, /\bmint mobile\b/,
    /\bboostmobile\b/, /\bstraightalk\b/, /wireless.*payment/,
    // Groceries
    /\bgrocery\b/, /\bgroceries\b/, /\bsafeway\b/, /\bkroger\b/, /\bpublix\b/,
    /\bwhole foods\b/, /\btrader joe/, /\baldi\b/, /\bwegmans\b/, /\bheb\b/,
    /\bfood lion\b/, /\bshoprite\b/, /\bmarket basket\b/, /\bwinco\b/,
    /\bmeijer\b/, /\bfresh market\b/, /\bsprouts\b/, /\bvons\b/, /\bralph/, /\bfry.?s\b/,
    /\binternational\b.*market/, /farmer.?market/,
    /\bwalmrt\b/, /\bwalmart\b.*grocery/, /\btarget\b.*grocery/, /\bcostco\b.*food/,
    // General merchandise (default Necessities unless more specific match above)
    /\bwalmart\b/, /\btarget\b/, /\bcostco\b/, /\bsams club\b/, /\bbjs\b/,
    // Insurance
    /\binsurance\b/, /\bgeico\b/, /\bstate farm\b/, /\ballstate\b/, /\bprogressive\b/,
    /\busaa\b.*insurance/, /\bnationwide\b.*insurance/, /\baaa\b.*insurance/,
    /\bfarmers\b.*insurance/, /\bliberty mutual\b/, /\btravelers\b.*insurance/,
    // Fuel / transportation
    /\bgas station\b/, /\bfuel\b/, /\bshell\b.*gas/, /\bchevron\b/, /\bexxon\b/,
    /\bbp\b.*gas/, /\bsunoco\b/, /\bmarathon\b.*gas/, /\bkwik trip\b/,
    /\bquick trip\b/, /\bcaseys\b/, /\bwawa\b/, /\bsheetz\b/,
    /\buber\b/, /\blyft\b/, /\btaxi\b/, /\bcab\b.*fare/,
    /\btransit\b/, /\bparking\b/, /\bmetro\b.*fare/, /\bsubway fare\b/,
    /\bbus pass\b/, /\btrain\b.*ticket/, /\bbart\b/, /\bwashington metro\b/,
    /\bmta\b/, /\bcta\b/, /\bsmarttrip\b/, /\bventra\b/,
    /\bauto repair\b/, /\bcar wash\b/, /\bjiffy lube\b/, /\bfirestone\b/, /\bpep boys\b/,
    /\badvance auto\b/, /\bauto zone\b/, /\bnapa auto\b/,
    // Medical / health
    /\bdoctor\b/, /\bpharmacy\b/, /\bwalgreen/, /\bcvs\b/, /\brite aid\b/,
    /\bmedical\b/, /\bhospital\b/, /\bclinic\b/, /\bdentist\b/, /\boptometrist\b/,
    /\bprescription\b/, /\bco.?pay\b/, /\bhealth(care)?\b.*payment/,
    // Childcare / misc necessities
    /\bdaycare\b/, /\bchildcare\b/, /\bnursery\b/, /\bpreschool\b.*tuition/,
    // Home improvement (maintenance, not discretionary reno → Necessities)
    /\bhome depot\b/, /\blowe.?s\b/, /\bhardware\b/
  ];

  // Check in priority order — most specific first
  if (velocityPatterns.some(p => p.test(desc))) {
    return { ...bySlug('velocity', 7, 'Velocity'), is_default: false };
  }
  if (ffPatterns.some(p => p.test(desc))) {
    return { ...bySlug('growth', 6, 'Growth'), is_default: false };
  }
  if (funPatterns.some(p => p.test(desc))) {
    return { ...bySlug('lifestyle', 5, 'Lifestyle'), is_default: false };
  }
  if (givePatterns.some(p => p.test(desc))) {
    // Give merged into Legacy
    return { ...bySlug('legacy', 2, 'Legacy'), is_default: false };
  }
  if (savePatterns.some(p => p.test(desc))) {
    return { ...bySlug('reserve', 4, 'The Reserve'), is_default: false };
  }
  if (educationPatterns.some(p => p.test(desc))) {
    return { ...bySlug('legacy', 2, 'Legacy'), is_default: false };
  }
  if (necessitiesPatterns.some(p => p.test(desc))) {
    return { category_id: 1, category_name: 'Necessities', is_default: false };
  }

  // True default — couldn't match anything, flag for user review
  return { category_id: 1, category_name: 'Necessities', is_default: true };
}

const {
  detectCSVFormat,
  parseCsvTransactions
} = require('./lib/csvImport');

const {
  ensureImportSchema,
  ensureManualImportAccount
} = require('./lib/import-schema');

// POST /api/import/csv - Upload and preview CSV (all users)
app.post('/api/import/csv', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    await ensureImportSchema(pool);

    // Load user's custom merchant rules for smart categorization
    const merchantRulesRes = await pool.query(
      'SELECT merchant_key, category_id FROM import_merchant_rules WHERE user_id = $1',
      [req.userId]
    ).catch(() => ({ rows: [] })); // graceful fallback if table doesn't exist yet
    const merchantRules = {};
    for (const row of merchantRulesRes.rows) {
      merchantRules[row.merchant_key] = row.category_id;
    }

    // Category id → name map — prefer live category cache, fall back to FACTS 6-bucket IDs
    const catNames = { 1: 'Necessities', 2: 'Reserve', 3: 'Velocity', 4: 'Growth', 5: 'Lifestyle', 6: 'Legacy' };
    if (_catIdCache && _catIdCache.loaded && _catIdCache.bySlug) {
      for (const slug of Object.keys(_catIdCache.bySlug)) {
        const row = _catIdCache.bySlug[slug];
        if (row && row.id != null) catNames[row.id] = row.name;
      }
    }

    // Apply categorization: merchant rules first, then keyword engine
    function categorizeTx(description) {
      const mKey = extractMerchantKey(description);
      if (mKey && merchantRules[mKey] !== undefined) {
        return {
          category_id: merchantRules[mKey],
          category_name: catNames[merchantRules[mKey]] || 'Necessities',
          is_default: false,
          applied_merchant_rule: true,
          merchant_key: mKey
        };
      }
      const cat = autoCategorizeFACTS(description);
      return { ...cat, applied_merchant_rule: false, merchant_key: mKey };
    }

    const fileName = req.file.originalname.toLowerCase();

    // Route OFX/QFX files through OFX parser
    if (fileName.endsWith('.ofx') || fileName.endsWith('.qfx')) {
      try {
        const parsed = parseOFX(req.file.buffer);
        if (parsed.length === 0) return res.status(400).json({ error: 'No transactions found in OFX/QFX file' });

        // Duplicate detection — dates must match (calendar day)
        const uniqueDates = [...new Set(parsed.map(t => normalizeCalendarDateKey(t.date)).filter(Boolean))];
        const existingSet = new Set();
        if (uniqueDates.length > 0) {
          const eRes = await pool.query(
            `SELECT to_char(transaction_date::date, 'YYYY-MM-DD') AS date,
                    ROUND(amount::numeric,2) AS amount,
                    LOWER(TRIM(description)) AS desc_lower
             FROM transactions WHERE user_id=$1 AND transaction_date::date=ANY($2::date[])`,
            [req.userId, uniqueDates]
          );
          eRes.rows.forEach((r) => {
            const day = normalizeCalendarDateKey(r.date);
            if (!day) return;
            existingSet.add(`${day}|${parseFloat(r.amount).toFixed(2)}|${r.desc_lower}`);
          });
        }
        for (const tx of parsed) {
          const day = normalizeCalendarDateKey(tx.date);
          const key = day
            ? `${day}|${tx.amount.toFixed(2)}|${tx.description.toLowerCase().trim()}`
            : null;
          tx.is_duplicate = Boolean(key && existingSet.has(key));
          tx.duplicate_reason = tx.is_duplicate ? 'exists_in_account' : null;
          tx.duplicate_match_date = tx.is_duplicate ? day : null;
          if (tx.type === 'expense') {
            const cat = categorizeTx(tx.description);
            tx.suggested_category_id = cat.category_id;
            tx.suggested_category_name = cat.category_name;
            tx.is_default = cat.is_default;
            tx.applied_merchant_rule = cat.applied_merchant_rule;
            tx.merchant_key = cat.merchant_key;
          } else {
            tx.suggested_category_id = null;
            tx.suggested_category_name = null;
            tx.is_default = false;
            tx.applied_merchant_rule = false;
            tx.merchant_key = null;
          }
        }
        return res.json({
          success: true,
          file_type: fileName.endsWith('.qfx') ? 'qfx' : 'ofx',
          format: 'ofx',
          format_description: 'OFX/QFX Bank File',
          total_rows: parsed.length,
          parsed: parsed.length,
          duplicate_count: parsed.filter(t => t.is_duplicate).length,
          transactions: parsed,
        });
      } catch (ofxErr) {
        return res.status(400).json({ error: 'Failed to parse OFX/QFX file', details: ofxErr.message });
      }
    }

    // Parse CSV — strip BOM so Excel "CSV UTF-8" headers still match
    const csvContent = req.file.buffer.toString('utf-8').replace(/^\uFEFF/, '');
    let records;

    try {
      records = parse(csvContent, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        relax_column_count: true,
        bom: true
      });
    } catch (parseErr) {
      return res.status(400).json({
        error: 'Failed to parse CSV file. Please ensure it has headers and is properly formatted.',
        details: parseErr.message
      });
    }

    if (records.length === 0) {
      return res.status(400).json({ error: 'CSV file is empty or has no valid data' });
    }

    // Detect column mapping from common bank / brokerage formats.
    // Unsigned amounts stay unsigned until Credit/Debit, type, or an explicit
    // sign says addition vs subtraction. The review screen can still change type.
    const firstRow = records[0];
    const headers = Object.keys(firstRow);
    const { format: detectedFormat, description: formatDescription } = detectCSVFormat(headers);
    const parsedCsv = parseCsvTransactions(records, {
      categorizeTx,
      parseDate: parseImportCalendarDate
    });
    const parsedTransactions = parsedCsv.transactions;
    const errors = parsedCsv.errors;
    const detectedColumns = parsedCsv.columns;

    // ── Duplicate detection ──────────────────────────────────
    // Rule: dates must match (same calendar day). Different dates ⇒ not a duplicate.
    // Match key = calendar date + amount + normalized description.
    function importDupKey(date, amount, description) {
      const day = normalizeCalendarDateKey(date);
      if (!day) return null;
      return `${day}|${Number(amount).toFixed(2)}|${String(description || '').toLowerCase().trim()}`;
    }

    // 1. Flag intra-CSV duplicates (same date + amount + description)
    const seenInCsv = new Map();
    for (const tx of parsedTransactions) {
      const key = importDupKey(tx.date, tx.amount, tx.description);
      if (!key) {
        tx.is_duplicate = false;
        tx.duplicate_reason = null;
        continue;
      }
      if (seenInCsv.has(key)) {
        tx.is_duplicate = true;
        tx.duplicate_reason = 'duplicate_in_csv';
        tx.duplicate_match_date = normalizeCalendarDateKey(tx.date);
      } else {
        seenInCsv.set(key, true);
        tx.is_duplicate = false;
        tx.duplicate_reason = null;
      }
    }

    // 2. Check each non-intra-duplicate against existing DB transactions
    const uniqueDates = [...new Set(parsedTransactions.map(t => normalizeCalendarDateKey(t.date)).filter(Boolean))];
    if (uniqueDates.length > 0) {
      const existingResult = await pool.query(
        `SELECT to_char(transaction_date::date, 'YYYY-MM-DD') AS date,
                ROUND(amount::numeric, 2) AS amount,
                LOWER(TRIM(description)) AS desc_lower
         FROM transactions
         WHERE user_id = $1
           AND transaction_date::date = ANY($2::date[])`,
        [req.userId, uniqueDates]
      );
      const existingSet = new Set();
      for (const r of existingResult.rows) {
        const key = importDupKey(r.date, r.amount, r.desc_lower);
        if (key) existingSet.add(key);
      }
      for (const tx of parsedTransactions) {
        if (tx.is_duplicate) continue;
        const key = importDupKey(tx.date, tx.amount, tx.description);
        if (key && existingSet.has(key)) {
          // Extra guard: never flag if calendar dates somehow diverge
          const day = normalizeCalendarDateKey(tx.date);
          if (!day) continue;
          tx.is_duplicate = true;
          tx.duplicate_reason = 'exists_in_account';
          tx.duplicate_match_date = day;
        }
      }
    }
    // ─────────────────────────────────────────────────────────

    const duplicateCount = parsedTransactions.filter(t => t.is_duplicate).length;

    res.json({
      success: true,
      file_type: 'csv',
      format: detectedFormat,
      format_description: formatDescription,
      total_rows: records.length,
      parsed: parsedTransactions.length,
      duplicate_count: duplicateCount,
      transactions: parsedTransactions,
      errors: errors.length > 0 ? errors : undefined,
      detected_columns: {
        date: detectedColumns.dateCol,
        description: detectedColumns.descCol,
        amount: detectedColumns.amountCol || null,
        debit: detectedColumns.debitCol || null,
        credit: detectedColumns.creditCol || null,
        credit_debit_indicator: detectedColumns.indicatorCol || null,
        type: detectedColumns.txTypeCol || null,
        category: detectedColumns.categoryCol || null,
        format: detectedColumns.hasSeparateDebitCredit ? 'separate_debit_credit' : 'single_amount'
      }
    });
  } catch (err) {
    console.error('POST /api/import/csv error:', err.message);
    res.status(500).json({ error: 'Failed to process CSV file', details: err.message });
  }
});

// POST /api/import/csv/save - Save imported transactions (all users)
app.post('/api/import/csv/save', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureImportSchema(client);
    let { transactions, bank_account_id, brokerage_account_id, file_name, file_type, account_type, merchant_rule_overrides } = req.body;

    if (!transactions || !Array.isArray(transactions) || transactions.length === 0) {
      return res.status(400).json({ error: 'transactions array is required and must not be empty' });
    }

    // Lean beta: if no account chosen, attach to an auto-provisioned Manual Ledger account
    if (!bank_account_id && !brokerage_account_id) {
      const manual = await ensureManualImportAccount(client, req.userId);
      bank_account_id = manual.id;
    }

    // Validate bank account ownership if provided
    let validatedBankAccountId = null;
    if (bank_account_id) {
      const acctCheck = await client.query(
        'SELECT id FROM bank_accounts WHERE id = $1 AND user_id = $2 AND is_archived = false',
        [parseInt(bank_account_id), req.userId]
      );
      if (acctCheck.rows.length === 0) {
        return res.status(400).json({ error: 'Invalid or inaccessible bank account' });
      }
      validatedBankAccountId = parseInt(bank_account_id);
    }

    // Validate brokerage account ownership if provided (table may not exist on lean installs)
    let validatedBrokerageAccountId = null;
    if (brokerage_account_id) {
      try {
        const brokerageCheck = await client.query(
          'SELECT id FROM brokerage_accounts WHERE id = $1 AND user_id = $2',
          [parseInt(brokerage_account_id), req.userId]
        );
        if (brokerageCheck.rows.length === 0) {
          return res.status(400).json({ error: 'Invalid or inaccessible brokerage account' });
        }
        validatedBrokerageAccountId = parseInt(brokerage_account_id);
      } catch (brokerageErr) {
        if (brokerageErr && brokerageErr.code === '42P01') {
          return res.status(400).json({ error: 'Brokerage accounts are not available on this install yet' });
        }
        throw brokerageErr;
      }
    }

    await client.query('BEGIN');

    // Create import batch record for history + undo support
    const batchRes = await client.query(
      `INSERT INTO import_batches (user_id, file_name, file_type, account_type, record_count, imported_at, metadata)
       VALUES ($1, $2, $3, $4, $5, NOW(), $6)
       RETURNING id`,
      [
        req.userId,
        file_name || 'unknown',
        file_type || 'csv',
        account_type || null,
        transactions.length,
        JSON.stringify({
          bank_account_id: validatedBankAccountId || null,
          brokerage_account_id: validatedBrokerageAccountId || null
        })
      ]
    );
    const importBatchId = batchRes.rows[0].id;

    const savedTransactions = [];
    const errors = [];
    let duplicatesSkipped = 0;
    let balanceDelta = 0; // track net balance change for account update

    for (let i = 0; i < transactions.length; i++) {
      const tx = transactions[i];
      const savepoint = `tx_row_${i}`;

      try {
        // Validate required fields. Type is the plus/minus; unsigned amounts
        // must already have been marked income or expense on the review screen.
        if (!tx.type || !['income', 'expense'].includes(tx.type)) {
          errors.push(`Transaction ${i + 1}: Set addition or subtraction (income or expense) before commit`);
          continue;
        }
        const editedAmount = Math.abs(parseFloat(tx.amount));
        if (!Number.isFinite(editedAmount) || editedAmount <= 0) {
          errors.push(`Transaction ${i + 1}: Invalid amount`);
          continue;
        }
        tx.amount = editedAmount;
        if (!tx.date) {
          errors.push(`Transaction ${i + 1}: Date is required`);
          continue;
        }
        if (tx.type === 'expense' && !tx.category_id) {
          errors.push(`Transaction ${i + 1}: Category is required for expenses`);
          continue;
        }

        // DB-level duplicate guard: same calendar date + amount + description only
        const txDescription = tx.description || 'Imported from CSV';
        const txDate = normalizeCalendarDateKey(tx.date) || tx.date;
        if (!txDate) {
          errors.push(`Transaction ${i + 1}: Date is required`);
          continue;
        }

        await client.query(`SAVEPOINT ${savepoint}`);

        const dupCheck = await client.query(
          `SELECT 1 FROM transactions
           WHERE user_id = $1
             AND transaction_date::date = $2::date
             AND ROUND(COALESCE(amount, amount_cents / 100.0)::numeric, 2) = ROUND($3::numeric, 2)
             AND LOWER(TRIM(description)) = LOWER(TRIM($4))
           LIMIT 1`,
          [req.userId, txDate, parseFloat(tx.amount), txDescription]
        );
        if (dupCheck.rows.length > 0) {
          await client.query(`RELEASE SAVEPOINT ${savepoint}`);
          console.log(`[CSV SAVE] Skipping duplicate: ${txDate}|${tx.amount}|${txDescription}`);
          duplicatesSkipped++;
          continue;
        }

        const amountNum = parseFloat(tx.amount);
        const amountCents = Math.round(amountNum * 100);
        // Live Neon requires amount_cents + occurred_at; amount/transaction_date are optional companions.
        const result = await client.query(
          `INSERT INTO transactions (
            user_id, type, amount, amount_cents, description, category_id, subcategory,
            transaction_date, occurred_at, bank_account_id, brokerage_account_id, source, import_batch_id, created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, ($8::date + TIME '12:00') AT TIME ZONE 'UTC', $9, $10, 'import', $11, NOW())
          RETURNING id`,
          [
            req.userId,
            tx.type,
            amountNum,
            amountCents,
            txDescription,
            tx.category_id || null,
            tx.subcategory || null,
            txDate,
            validatedBankAccountId,
            validatedBrokerageAccountId,
            importBatchId
          ]
        );

        await client.query(`RELEASE SAVEPOINT ${savepoint}`);

        // Track balance delta for account update
        if (validatedBankAccountId || validatedBrokerageAccountId) {
          balanceDelta += tx.type === 'income' ? amountNum : -amountNum;
        }

        savedTransactions.push({
          id: result.rows[0].id,
          ...tx
        });
      } catch (err) {
        try { await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`); } catch (_spErr) { /* ignore */ }
        errors.push(`Transaction ${i + 1}: ${err.message}`);
      }
    }

    // Update bank account balance if one was selected
    if (validatedBankAccountId && balanceDelta !== 0) {
      await client.query(
        'UPDATE bank_accounts SET current_balance = current_balance + $1, updated_at = NOW() WHERE id = $2',
        [balanceDelta, validatedBankAccountId]
      );
    }

    // Update brokerage account balance if one was selected
    if (validatedBrokerageAccountId && balanceDelta !== 0) {
      try {
        await client.query(
          'UPDATE brokerage_accounts SET current_balance = current_balance + $1 WHERE id = $2',
          [balanceDelta, validatedBrokerageAccountId]
        );
      } catch (brokerageBalErr) {
        if (!brokerageBalErr || brokerageBalErr.code !== '42P01') throw brokerageBalErr;
      }
    }

    // Update batch record count to actual imported count
    await client.query(
      'UPDATE import_batches SET record_count = $1 WHERE id = $2',
      [savedTransactions.length, importBatchId]
    );

    await client.query('COMMIT');

    // Learn merchant rules from user's category choices (outside main transaction)
    if (Array.isArray(merchant_rule_overrides) && merchant_rule_overrides.length > 0) {
      const validOverrides = merchant_rule_overrides.filter(o =>
        o && typeof o.merchant_key === 'string' && o.merchant_key.trim().length > 0 &&
        Number.isInteger(o.category_id) && o.category_id >= 1 && o.category_id <= 6
      );
      for (const override of validOverrides) {
        const mKey = override.merchant_key.toLowerCase().trim().substring(0, 100);
        await pool.query(
          `INSERT INTO import_merchant_rules (user_id, merchant_key, category_id, use_count, last_used_at)
           VALUES ($1, $2, $3, 1, NOW())
           ON CONFLICT (user_id, merchant_key)
           DO UPDATE SET category_id = EXCLUDED.category_id,
                         use_count = import_merchant_rules.use_count + 1,
                         last_used_at = NOW()`,
          [req.userId, mKey, override.category_id]
        ).catch(e => console.error('[merchant rules] failed to save rule:', e.message));
      }
    }

    res.json({
      success: true,
      imported: savedTransactions.length,
      total: transactions.length,
      duplicates_skipped: duplicatesSkipped,
      batch_id: importBatchId,
      transactions: savedTransactions,
      errors: errors.length > 0 ? errors : undefined
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/import/csv/save error:', err.message);
    res.status(500).json({ error: 'Failed to save imported transactions', details: err.message });
  } finally {
    client.release();
  }
});

// GET /api/import/history — list past import batches for the user
app.get('/api/import/history', requireAuth, async (req, res) => {
  try {
    await ensureImportSchema(pool);
    const result = await pool.query(
      `SELECT id, file_name, file_type, account_type, record_count, imported_at, metadata
       FROM import_batches
       WHERE user_id = $1
       ORDER BY imported_at DESC
       LIMIT 50`,
      [req.userId]
    );
    res.json({ success: true, batches: result.rows });
  } catch (err) {
    console.error('GET /api/import/history error:', err.message);
    res.status(500).json({ error: 'Failed to fetch import history' });
  }
});

// GET /api/import/merchant-rules — list user's learned merchant→category mappings
app.get('/api/import/merchant-rules', requireAuth, async (req, res) => {
  try {
    await ensureImportSchema(pool);
    const result = await pool.query(
      `SELECT r.id, r.merchant_key, r.category_id, c.name AS category_name,
              r.use_count, r.last_used_at
       FROM import_merchant_rules r
       JOIN categories c ON c.id = r.category_id
       WHERE r.user_id = $1
       ORDER BY r.use_count DESC, r.last_used_at DESC
       LIMIT 200`,
      [req.userId]
    );
    res.json({ success: true, rules: result.rows });
  } catch (err) {
    console.error('GET /api/import/merchant-rules error:', err.message);
    res.status(500).json({ error: 'Failed to fetch merchant rules' });
  }
});

// POST /api/import/merchant-rules — save / update a single merchant rule
app.post('/api/import/merchant-rules', requireAuth, async (req, res) => {
  try {
    await ensureImportSchema(pool);
    const { merchant_key, category_id } = req.body;
    if (!merchant_key || typeof merchant_key !== 'string' || !merchant_key.trim()) {
      return res.status(400).json({ error: 'merchant_key is required' });
    }
    if (!category_id || !Number.isInteger(category_id) || category_id < 1 || category_id > 6) {
      return res.status(400).json({ error: 'category_id must be 1–6' });
    }
    const mKey = merchant_key.toLowerCase().trim().substring(0, 100);
    const result = await pool.query(
      `INSERT INTO import_merchant_rules (user_id, merchant_key, category_id, use_count, last_used_at)
       VALUES ($1, $2, $3, 1, NOW())
       ON CONFLICT (user_id, merchant_key)
       DO UPDATE SET category_id = EXCLUDED.category_id, last_used_at = NOW()
       RETURNING id`,
      [req.userId, mKey, category_id]
    );
    res.json({ success: true, id: result.rows[0].id });
  } catch (err) {
    console.error('POST /api/import/merchant-rules error:', err.message);
    res.status(500).json({ error: 'Failed to save merchant rule' });
  }
});

// DELETE /api/import/merchant-rules/:id — delete a single merchant rule
app.delete('/api/import/merchant-rules/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid rule ID' });
    await pool.query(
      'DELETE FROM import_merchant_rules WHERE id = $1 AND user_id = $2',
      [id, req.userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/import/merchant-rules/:id error:', err.message);
    res.status(500).json({ error: 'Failed to delete merchant rule' });
  }
});

// DELETE /api/import/batch/:id — undo an import (delete all transactions from that batch)
app.delete('/api/import/batch/:id', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const batchId = parseInt(req.params.id);
    if (isNaN(batchId)) return res.status(400).json({ error: 'Invalid batch ID' });

    // Verify ownership
    const batchCheck = await client.query(
      'SELECT id, record_count, file_name FROM import_batches WHERE id = $1 AND user_id = $2',
      [batchId, req.userId]
    );
    if (batchCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Import batch not found' });
    }
    const batch = batchCheck.rows[0];

    await client.query('BEGIN');

    // Delete the transactions linked to this batch
    const delResult = await client.query(
      'DELETE FROM transactions WHERE import_batch_id = $1 AND user_id = $2',
      [batchId, req.userId]
    );

    // Delete the batch record
    await client.query('DELETE FROM import_batches WHERE id = $1', [batchId]);

    await client.query('COMMIT');

    res.json({
      success: true,
      deleted_transactions: delResult.rowCount,
      file_name: batch.file_name,
      message: `Removed ${delResult.rowCount} transactions from "${batch.file_name}"`
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('DELETE /api/import/batch/:id error:', err.message);
    res.status(500).json({ error: 'Failed to undo import', details: err.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════════════════════
// ─── PLAID INTEGRATION (PRO TIER ONLY) ───────────────────
// ═══════════════════════════════════════════════════════════

const { Configuration, PlaidApi, PlaidEnvironments, Products, CountryCode } = require('plaid');

// Initialize Plaid client
let plaidClient = null;
const PLAID_CLIENT_ID = process.env.PLAID_CLIENT_ID;
const PLAID_SECRET = process.env.PLAID_SECRET;
const PLAID_ENV = process.env.PLAID_ENV || 'sandbox'; // sandbox, development, or production

if (PLAID_CLIENT_ID && PLAID_SECRET) {
  const configuration = new Configuration({
    basePath: PlaidEnvironments[PLAID_ENV],
    baseOptions: {
      headers: {
        'PLAID-CLIENT-ID': PLAID_CLIENT_ID,
        'PLAID-SECRET': PLAID_SECRET,
      },
    },
  });
  plaidClient = new PlaidApi(configuration);
  console.log(`Plaid initialized in ${PLAID_ENV} mode`);
} else {
  console.warn('Plaid credentials not configured. Plaid integration disabled.');
}

// Middleware to check Plaid availability
function requirePlaid(req, res, next) {
  if (!plaidClient) {
    return res.status(503).json({
      error: 'Plaid integration is not configured. Please contact support.',
      code: 'PLAID_NOT_CONFIGURED'
    });
  }
  next();
}

// ─── LEGACY Plaid create/exchange DISABLED by default ─────────────────────────
// Canonical implementation: modules/mod_plaid (AES-encrypted access_token in
// mod_plaid.user_items). These legacy handlers stored plaintext tokens in
// public.plaid_accounts (table not present on Neon) and shadowed mod_plaid
// because they registered before ModuleLoader.mountModules().
// Set PLAID_USE_LEGACY=1 only for emergency rollback.
const PLAID_USE_LEGACY = process.env.PLAID_USE_LEGACY === '1';

// POST /api/plaid/create-link-token — legacy (opt-in). Prefer modules/mod_plaid.
if (PLAID_USE_LEGACY) app.post('/api/plaid/create-link-token', requireAuth, requirePlaid, async (req, res) => {
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Plaid integration is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const userResult = await pool.query('SELECT email FROM users WHERE id = $1', [req.userId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const request = {
      user: {
        client_user_id: String(req.userId),
      },
      client_name: 'Financial Revolution',
      products: [Products.Transactions],
      country_codes: [CountryCode.Us],
      language: 'en',
      webhook: process.env.PLAID_WEBHOOK_URL,
    };

    const response = await plaidClient.linkTokenCreate(request);
    res.json({ link_token: response.data.link_token });
  } catch (err) {
    console.error('POST /api/plaid/create-link-token error:', err.message);
    res.status(500).json({ error: 'Failed to create link token' });
  }
});

// POST /api/plaid/exchange-token — legacy (opt-in). Prefer modules/mod_plaid.
if (PLAID_USE_LEGACY) app.post('/api/plaid/exchange-token', requireAuth, requirePlaid, async (req, res) => {
  const client = await pool.connect();
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Plaid integration is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const { public_token } = req.body;

    if (!public_token) {
      return res.status(400).json({ error: 'public_token is required' });
    }

    // Exchange public token for access token
    const tokenResponse = await plaidClient.itemPublicTokenExchange({
      public_token: public_token,
    });

    const accessToken = tokenResponse.data.access_token;
    const itemId = tokenResponse.data.item_id;

    // Get institution info
    const itemResponse = await plaidClient.itemGet({
      access_token: accessToken,
    });

    let institutionName = 'Unknown Institution';
    let institutionId = null;

    if (itemResponse.data.item.institution_id) {
      institutionId = itemResponse.data.item.institution_id;
      try {
        const instResponse = await plaidClient.institutionsGetById({
          institution_id: institutionId,
          country_codes: [CountryCode.Us],
        });
        institutionName = instResponse.data.institution.name;
      } catch (err) {
        console.error('Failed to get institution name:', err.message);
      }
    }

    // Get accounts
    const accountsResponse = await plaidClient.accountsGet({
      access_token: accessToken,
    });

    await client.query('BEGIN');

    // Save each account
    const savedAccounts = [];
    for (const account of accountsResponse.data.accounts) {
      const result = await client.query(
        `INSERT INTO plaid_accounts (
          user_id, item_id, access_token, institution_id, institution_name,
          account_id, account_name, account_mask, account_type, account_subtype,
          available_balance, current_balance, currency_code, last_synced_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
        ON CONFLICT (user_id, account_id)
        DO UPDATE SET
          access_token = EXCLUDED.access_token,
          institution_name = EXCLUDED.institution_name,
          account_name = EXCLUDED.account_name,
          account_mask = EXCLUDED.account_mask,
          available_balance = EXCLUDED.available_balance,
          current_balance = EXCLUDED.current_balance,
          last_synced_at = NOW(),
          updated_at = NOW()
        RETURNING id`,
        [
          req.userId,
          itemId,
          accessToken,
          institutionId,
          institutionName,
          account.account_id,
          account.name,
          account.mask,
          account.type,
          account.subtype,
          account.balances.available,
          account.balances.current,
          account.balances.iso_currency_code || 'USD'
        ]
      );

      savedAccounts.push({
        id: result.rows[0].id,
        name: account.name,
        mask: account.mask,
        type: account.type,
        subtype: account.subtype,
        balance: account.balances.current,
      });
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      message: `${savedAccounts.length} account(s) connected successfully`,
      accounts: savedAccounts,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/plaid/exchange-token error:', err.message);
    res.status(500).json({ error: 'Failed to connect accounts' });
  } finally {
    client.release();
  }
});

// GET /api/plaid/accounts — legacy (opt-in). Prefer modules/mod_plaid.
if (PLAID_USE_LEGACY) app.get('/api/plaid/accounts', requireAuth, requirePlaid, async (req, res) => {
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Plaid integration is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const result = await pool.query(
      `SELECT
        id, institution_name, account_name, account_mask, account_type,
        account_subtype, available_balance, current_balance, currency_code,
        last_synced_at, created_at
      FROM plaid_accounts
      WHERE user_id = $1
      ORDER BY created_at DESC`,
      [req.userId]
    );

    res.json({ accounts: result.rows });
  } catch (err) {
    console.error('GET /api/plaid/accounts error:', err.message);
    res.status(500).json({ error: 'Failed to fetch accounts' });
  }
});

// POST /api/plaid/sync — legacy (opt-in). Prefer modules/mod_plaid sync-transactions.
if (PLAID_USE_LEGACY) app.post('/api/plaid/sync', requireAuth, requirePlaid, async (req, res) => {
  const client = await pool.connect();
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Plaid integration is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    // Get all connected accounts for this user
    const accountsResult = await pool.query(
      'SELECT id, access_token, account_id FROM plaid_accounts WHERE user_id = $1',
      [req.userId]
    );

    if (accountsResult.rows.length === 0) {
      return res.json({ message: 'No accounts connected', synced: 0 });
    }

    let totalTransactions = 0;

    await client.query('BEGIN');

    // Group accounts by access_token (one API call per institution)
    const tokenMap = new Map();
    for (const account of accountsResult.rows) {
      if (!tokenMap.has(account.access_token)) {
        tokenMap.set(account.access_token, []);
      }
      tokenMap.get(account.access_token).push(account);
    }

    // Sync each institution
    for (const [accessToken, accounts] of tokenMap) {
      try {
        // Get latest balances
        const balancesResponse = await plaidClient.accountsBalanceGet({
          access_token: accessToken,
        });

        // Update balances
        for (const accountData of balancesResponse.data.accounts) {
          await client.query(
            `UPDATE plaid_accounts
             SET available_balance = $1, current_balance = $2, last_synced_at = NOW(), updated_at = NOW()
             WHERE user_id = $3 AND account_id = $4`,
            [
              accountData.balances.available,
              accountData.balances.current,
              req.userId,
              accountData.account_id,
            ]
          );
        }

        // Get transactions (last 30 days)
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - 30);
        const endDate = new Date();

        const transactionsResponse = await plaidClient.transactionsGet({
          access_token: accessToken,
          start_date: startDate.toISOString().split('T')[0],
          end_date: endDate.toISOString().split('T')[0],
        });

        // Save transactions
        for (const tx of transactionsResponse.data.transactions) {
          const accountInfo = accounts.find(a => a.account_id === tx.account_id);
          if (!accountInfo) continue;

          await client.query(
            `INSERT INTO plaid_transactions (
              user_id, plaid_account_id, plaid_transaction_id, amount, date,
              name, merchant_name, category_primary, category_detailed, pending
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (plaid_transaction_id)
            DO UPDATE SET
              amount = EXCLUDED.amount,
              name = EXCLUDED.name,
              merchant_name = EXCLUDED.merchant_name,
              pending = EXCLUDED.pending,
              updated_at = NOW()`,
            [
              req.userId,
              accountInfo.id,
              tx.transaction_id,
              Math.abs(tx.amount),
              tx.date,
              tx.name,
              tx.merchant_name,
              tx.category ? tx.category[0] : null,
              tx.category ? tx.category.join(' > ') : null,
              tx.pending,
            ]
          );
          totalTransactions++;
        }
      } catch (err) {
        console.error('Error syncing account:', err.message);
        // Continue with other accounts
      }
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      message: `Synced ${totalTransactions} transaction(s)`,
      synced: totalTransactions,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/plaid/sync error:', err.message);
    res.status(500).json({ error: 'Failed to sync accounts' });
  } finally {
    client.release();
  }
});

// GET /api/plaid/transactions — legacy (opt-in)
if (PLAID_USE_LEGACY) app.get('/api/plaid/transactions', requireAuth, requirePlaid, async (req, res) => {
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Plaid integration is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const result = await pool.query(
      `SELECT
        pt.id, pt.amount, pt.date, pt.name, pt.merchant_name,
        pt.category_primary, pt.category_detailed, pt.pending, pt.imported_to_facts,
        pa.account_name, pa.institution_name
      FROM plaid_transactions pt
      JOIN plaid_accounts pa ON pt.plaid_account_id = pa.id
      WHERE pt.user_id = $1 AND pt.imported_to_facts = false AND pt.pending = false
      ORDER BY pt.date DESC
      LIMIT 100`,
      [req.userId]
    );

    res.json({ transactions: result.rows });
  } catch (err) {
    console.error('GET /api/plaid/transactions error:', err.message);
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// POST /api/plaid/import-transaction — legacy (opt-in)
if (PLAID_USE_LEGACY) app.post('/api/plaid/import-transaction', requireAuth, requirePlaid, async (req, res) => {
  const client = await pool.connect();
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Plaid integration is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const { plaid_transaction_id, category_id, subcategory, type } = req.body;

    if (!plaid_transaction_id || !category_id || !type) {
      return res.status(400).json({ error: 'plaid_transaction_id, category_id, and type are required' });
    }

    if (!['income', 'expense'].includes(type)) {
      return res.status(400).json({ error: 'type must be income or expense' });
    }

    await client.query('BEGIN');

    // Get Plaid transaction
    const ptResult = await client.query(
      'SELECT * FROM plaid_transactions WHERE id = $1 AND user_id = $2',
      [plaid_transaction_id, req.userId]
    );

    if (ptResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Transaction not found' });
    }

    const pt = ptResult.rows[0];

    if (pt.imported_to_facts) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Transaction already imported' });
    }

    // Create FACTS transaction
    const txResult = await client.query(
      `INSERT INTO transactions (
        user_id, type, amount, description, category_id, subcategory,
        transaction_date, source, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'plaid', NOW(), NOW())
      RETURNING id`,
      [
        req.userId,
        type,
        pt.amount,
        pt.name || pt.merchant_name || 'Imported from bank',
        category_id,
        subcategory || null,
        pt.date,
      ]
    );

    // Mark as imported
    await client.query(
      `UPDATE plaid_transactions
       SET imported_to_facts = true, facts_transaction_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [txResult.rows[0].id, plaid_transaction_id]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Transaction imported successfully',
      transaction_id: txResult.rows[0].id,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/plaid/import-transaction error:', err.message);
    res.status(500).json({ error: 'Failed to import transaction' });
  } finally {
    client.release();
  }
});

// DELETE /api/plaid/accounts/:id — legacy (opt-in)
if (PLAID_USE_LEGACY) app.delete('/api/plaid/accounts/:id', requireAuth, requirePlaid, async (req, res) => {
  try {
    // Check Pro access
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Plaid integration is a paid feature. Please upgrade to access.',
        code: 'PRO_REQUIRED'
      });
    }

    const accountId = parseInt(req.params.id);

    // Verify ownership and get access token for cleanup
    const accountResult = await pool.query(
      'SELECT access_token FROM plaid_accounts WHERE id = $1 AND user_id = $2',
      [accountId, req.userId]
    );

    if (accountResult.rows.length === 0) {
      return res.status(404).json({ error: 'Account not found' });
    }

    // Note: We're just deleting from our DB. In production, you might want to call
    // plaidClient.itemRemove() to revoke the access token at Plaid

    // Delete account and cascade to transactions
    await pool.query('DELETE FROM plaid_accounts WHERE id = $1 AND user_id = $2', [accountId, req.userId]);

    res.json({ success: true, message: 'Account disconnected successfully' });
  } catch (err) {
    console.error('DELETE /api/plaid/accounts/:id error:', err.message);
    res.status(500).json({ error: 'Failed to disconnect account' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── PAGE ROUTES ─────────────────────────────────────────
// ═══════════════════════════════════════════════════════════

// Public homepage stays the new FACTS marketing page.
// Do not send visitors into the legacy /app shell from here.
app.get('/', optionalAuth, (req, res) => {
  const htmlPath = path.join(__dirname, 'public', 'index.html');

  if (fs.existsSync(htmlPath)) {
    const html = fs.readFileSync(htmlPath, 'utf8');
    res.type('html').send(html);
  } else {
    res.json({ message: 'FACTS — Brand Hub' });
  }
});

// FACTS App — requires authentication; Phase Zero check handled inside the app
// IMPORTANT: The Report Issue Injection middleware (line ~268) MUST skip /app
// and /app.html — otherwise it intercepts the request, serves raw app.html
// without auth injection, and the user sees the marketing page. This was the
// root cause of the post-login redirect bug (4 attempts to fix).
app.get('/app', requireAuth, enforceNda, async (req, res) => {
  const htmlPath = path.join(__dirname, 'public', 'app.html');

  if (fs.existsSync(htmlPath)) {
    let html = fs.readFileSync(htmlPath, 'utf8');

    let isAdminSession = false;
    try {
      isAdminSession = await userCanOpenAdmin(pool, req.session.userId);
    } catch (adminLookErr) {
      console.error('Admin button lookup failed:', adminLookErr.message);
    }

    // ── Nuclear fix: server-side view swap ──────────────────────────────────
    // Instead of relying on client-side JS to toggle visibility (which failed
    // in 3 prior attempts), the server directly sets inline styles on the HTML
    // elements. This eliminates ALL dependency on JavaScript for initial view.
    // The authenticated user sees the dashboard immediately — no flash, no race.
    // The upper-left Admin button is painted here too. Client auth can fail to
    // send the session cookie in privacy browsers, which used to leave the
    // button at display:none for the rest of the session.
    const authScript = `<script>window.__SERVER_AUTHENTICATED=true;window.__SERVER_USER_ID=${JSON.stringify(req.session.userId)};window.__SERVER_IS_ADMIN=${isAdminSession ? 'true' : 'false'};window.__SAFE_MODE=${SAFE_MODE ? 'true' : 'false'};</script>`;
    html = html.replace('</head>', authScript + '</head>');
    if (isAdminSession) {
      html = html.replace(
        'id="header-admin-chip" class="admin-chip creator-only" style="display:none;"',
        'id="header-admin-chip" class="admin-chip creator-only admin-entry" style="display:inline-flex;"'
      );
    }

    // Hide landing page and show app page via inline style injection.
    // These override the default CSS where #landing-page is visible and
    // #app-page has display:none.
    html = html.replace('<div id="landing-page">', '<div id="landing-page" style="display:none !important">');
    html = html.replace('<div id="app-page">', '<div id="app-page" style="display:block !important">');

    // Also inject the report-issue script since this route bypasses that middleware
    if (html.includes('</body>') && !html.includes('report-issue.js')) {
      html = html.replace(/<\/body>/i, '\n<script src="/report-issue.js" defer></script>\n</body>');
    }
    if (html.includes('</body>') && !html.includes('facts-logout.js')) {
      html = html.replace(/<\/body>/i, '\n<script src="/js/facts-logout.js"></script>\n</body>');
    }
    applyPrivateCache(res);

    res.type('html').send(html);
  } else {
    res.redirect('/');
  }
});

// ═══════════════════════════════════════════════════════════
// ─── BACKGROUND JOBS ────────────────────────────────────────
// ═══════════════════════════════════════════════════════════

const cron = require('node-cron');
const { runInactivityJob } = require('./jobs/inactivity-manager');
const { runPriceChangeNotifierJob } = require('./jobs/price-change-notifier');
const { runPromoGraceJob } = require('./jobs/promo-grace-manager');

// Initialize inactivity manager scheduler (runs daily at 2 AM UTC)
// Missed paid payments get weekly warnings; free accounts are deleted after six months
function initializeInactivityScheduler() {
  const schedule = '0 2 * * *'; // 2 AM UTC daily

  if (!cron.validate(schedule)) {
    console.error('[Scheduler] Invalid cron schedule:', schedule);
    return null;
  }

  const task = cron.schedule(schedule, () => {
    const p = getPool();
    if (!p) {
      console.error('[Scheduler] Inactivity job skipped: pool unavailable');
      return;
    }
    console.log('[Scheduler] Triggering inactivity check job');
    runInactivityJob(p).catch(err => {
      console.error('[Scheduler] Inactivity job error:', err.message);
    });
  }, {
    scheduled: true,
    timezone: 'UTC'
  });

  console.log('[Scheduler] Inactivity job initialized (daily at 2 AM UTC)');

  return {
    task,
    runNow: () => {
      const p = getPool();
      return p ? runInactivityJob(p) : Promise.reject(new Error('pool unavailable'));
    }
  };
}

// Initialize scheduler on startup — skip if in-process crons are disabled
let scheduler = null;
if (process.env.IN_PROCESS_CRONS_ENABLED === 'true') {
  try {
    scheduler = initializeInactivityScheduler();
  } catch (err) {
    console.error('[Scheduler] Failed to initialize:', err.message);
  }
} else {
  console.log('[Scheduler] Inactivity scheduler skipped: IN_PROCESS_CRONS_ENABLED != true');
}

// Initialize price change notifier scheduler (runs daily at 9 AM UTC)
function initializePriceChangeNotifierScheduler() {
  const schedule = '0 9 * * *'; // 9 AM UTC daily

  if (!cron.validate(schedule)) {
    console.error('[PriceScheduler] Invalid cron schedule:', schedule);
    return null;
  }

  const task = cron.schedule(schedule, () => {
    const p = getPool();
    if (!p) {
      console.error('[PriceScheduler] Price notifier job skipped: pool unavailable');
      return;
    }
    console.log('[PriceScheduler] Triggering price change notification check');
    runPriceChangeNotifierJob(p).catch(err => {
      console.error('[PriceScheduler] Price notifier job error:', err.message);
    });
  }, {
    scheduled: true,
    timezone: 'UTC'
  });

  console.log('[PriceScheduler] Price change notifier initialized (daily at 9 AM UTC)');

  return {
    task,
    runNow: () => {
      const p = getPool();
      return p ? runPriceChangeNotifierJob(p) : Promise.reject(new Error('pool unavailable'));
    }
  };
}

let priceScheduler = null;
if (process.env.IN_PROCESS_CRONS_ENABLED === 'true') {
  try {
    priceScheduler = initializePriceChangeNotifierScheduler();
  } catch (err) {
    console.error('[PriceScheduler] Failed to initialize:', err.message);
  }
} else {
  console.log('[PriceScheduler] Skipped: IN_PROCESS_CRONS_ENABLED != true');
}

// Initialize promo grace period scheduler (runs daily at 3 AM UTC)
// Starts 14-day grace countdowns for promo users post-launch, and expires them.
function initializePromoGraceScheduler() {
  const schedule = '0 3 * * *'; // 3 AM UTC daily

  if (!cron.validate(schedule)) {
    console.error('[PromoGrace] Invalid cron schedule:', schedule);
    return null;
  }

  const task = cron.schedule(schedule, () => {
    const p = getPool();
    if (!p) {
      console.error('[PromoGrace] Job skipped: pool unavailable');
      return;
    }
    console.log('[PromoGrace] Triggering promo grace period check');
    runPromoGraceJob(p).catch(err => {
      console.error('[PromoGrace] Job error:', err.message);
    });
  }, {
    scheduled: true,
    timezone: 'UTC'
  });

  console.log('[PromoGrace] Scheduler initialized (daily at 3 AM UTC)');

  return {
    task,
    runNow: () => {
      const p = getPool();
      return p ? runPromoGraceJob(p) : Promise.reject(new Error('pool unavailable'));
    }
  };
}

let promoGraceScheduler = null;
if (process.env.IN_PROCESS_CRONS_ENABLED === 'true') {
  try {
    promoGraceScheduler = initializePromoGraceScheduler();
  } catch (err) {
    console.error('[PromoGrace] Failed to initialize scheduler:', err.message);
  }
} else {
  console.log('[PromoGrace] Skipped: IN_PROCESS_CRONS_ENABLED != true');
}

// Initialize trial expiry scheduler (runs daily at 4 AM UTC)
// Sends Day-7, Day-20 warning emails and expiry notifications for 21-day free trials.
const { runTrialExpiryJob } = require('./jobs/trial-expiry-manager');

function initializeTrialExpiryScheduler() {
  const schedule = '0 4 * * *'; // 4 AM UTC daily

  if (!cron.validate(schedule)) {
    console.error('[TrialExpiry] Invalid cron schedule:', schedule);
    return null;
  }

  const task = cron.schedule(schedule, () => {
    const p = getPool();
    if (!p) {
      console.error('[TrialExpiry] Job skipped: pool unavailable');
      return;
    }
    console.log('[TrialExpiry] Triggering trial lifecycle check');
    runTrialExpiryJob(p).catch(err => {
      console.error('[TrialExpiry] Job error:', err.message);
    });
  }, {
    scheduled: true,
    timezone: 'UTC'
  });

  console.log('[TrialExpiry] Scheduler initialized (daily at 4 AM UTC)');

  return {
    task,
    runNow: () => {
      const p = getPool();
      return p ? runTrialExpiryJob(p) : Promise.reject(new Error('pool unavailable'));
    }
  };
}

let trialExpiryScheduler = null;
if (process.env.IN_PROCESS_CRONS_ENABLED === 'true') {
  try {
    trialExpiryScheduler = initializeTrialExpiryScheduler();
  } catch (err) {
    console.error('[TrialExpiry] Failed to initialize scheduler:', err.message);
  }
} else {
  console.log('[TrialExpiry] Skipped: IN_PROCESS_CRONS_ENABLED != true');
}

// POST /api/admin/trigger-trial-expiry — Manual trigger for trial expiry job (admin only)


// Initialize affiliate jobs scheduler (runs daily at 6 AM UTC)
// Handles: grace period monitoring, dunning emails, Day-21 forfeiture + downline compression,
// Net-30 commission approval, good standing tracking, inactivity pausing.
// checkAndUpdateDepthGates is part of the daily affiliate-jobs run.
const { runAffiliateJobs, checkAndUpdateDepthGates: runDepthGateCheck } = require('./jobs/affiliate-jobs');

function initializeAffiliateJobsScheduler() {
  const schedule = '0 6 * * *'; // 6 AM UTC daily

  if (!cron.validate(schedule)) {
    console.error('[AffiliateJobs] Invalid cron schedule:', schedule);
    return null;
  }

  const task = cron.schedule(schedule, () => {
    const p = getPool();
    if (!p) {
      console.error('[AffiliateJobs] Job skipped: pool unavailable');
      return;
    }
    console.log('[AffiliateJobs] Triggering daily affiliate jobs');
    runAffiliateJobs(p).catch(err => {
      console.error('[AffiliateJobs] Job error:', err.message);
    });
  }, {
    scheduled: true,
    timezone: 'UTC'
  });

  console.log('[AffiliateJobs] Scheduler initialized (daily at 6 AM UTC)');

  return {
    task,
    runNow: () => {
      const p = getPool();
      return p ? runAffiliateJobs(p) : Promise.reject(new Error('pool unavailable'));
    }
  };
}

let affiliateJobsScheduler = null;
if (process.env.IN_PROCESS_CRONS_ENABLED === 'true') {
  try {
    affiliateJobsScheduler = initializeAffiliateJobsScheduler();
  } catch (err) {
    console.error('[AffiliateJobs] Failed to initialize scheduler:', err.message);
  }
} else {
  console.log('[AffiliateJobs] Skipped: IN_PROCESS_CRONS_ENABLED != true');
}

// Initialize heartbeat compliance schedulers (Monthly Heartbeat v2)
// - 1st of month 08:00 UTC: Day 1 reminders (heartbeat window open)
// - 5th of month 09:00 UTC: squad health reports + family tag alerts ("2 days left")
// - 8th of month 00:30 UTC: flip non-completers to 'pending', move commissions to escrow
// - Daily 10:00 UTC: Day 60/90 cliff warning checks
const {
  runHeartbeatComplianceCheck,
  runDay1Reminders,
  runDay5Jobs,
  runDay60and90Warnings,
  releaseEscrow: releaseHeartbeatEscrow
} = require('./jobs/heartbeat-compliance');

function initializeHeartbeatComplianceScheduler() {
  // 1st of every month at 08:00 UTC — Day 1 heartbeat window open reminders
  const schedule1st = '0 8 1 * *';
  if (!cron.validate(schedule1st)) {
    console.error('[HeartbeatV2] Invalid cron schedule (Day 1):', schedule1st);
    return null;
  }
  const task1st = cron.schedule(schedule1st, () => {
    const p = getPool();
    if (!p) { console.error('[HeartbeatV2] Day 1 reminders skipped: pool unavailable'); return; }
    console.log('[HeartbeatV2] Running Day 1 heartbeat reminders (1st of month)');
    runDay1Reminders(p).catch(err => {
      console.error('[HeartbeatV2] Day 1 reminders error:', err.message);
    });
  }, { scheduled: true, timezone: 'UTC' });

  // 5th of every month at 09:00 UTC — squad health report + family alerts
  const schedule5th = '0 9 5 * *';
  const task5th = cron.schedule(schedule5th, () => {
    const p = getPool();
    if (!p) { console.error('[HeartbeatV2] Day 5 jobs skipped: pool unavailable'); return; }
    console.log('[HeartbeatV2] Running Day 5 squad health + family alerts');
    runDay5Jobs(p).catch(err => {
      console.error('[HeartbeatV2] Day 5 job error:', err.message);
    });
  }, { scheduled: true, timezone: 'UTC' });

  // 8th of every month at 00:30 UTC — main compliance check: pending + escrow
  const schedule8th = '30 0 8 * *';
  const task8th = cron.schedule(schedule8th, () => {
    const p = getPool();
    if (!p) { console.error('[HeartbeatV2] Compliance check skipped: pool unavailable'); return; }
    console.log('[HeartbeatV2] Running monthly compliance check (8th) — escrow + cliff');
    runHeartbeatComplianceCheck(p).catch(err => {
      console.error('[HeartbeatV2] 8th compliance check error:', err.message);
    });
  }, { scheduled: true, timezone: 'UTC' });

  // Daily at 10:00 UTC — Day 60/90 cliff warning checks
  const scheduleDailyCliff = '0 10 * * *';
  const taskDailyCliff = cron.schedule(scheduleDailyCliff, () => {
    const p = getPool();
    if (!p) { console.error('[HeartbeatV2] Cliff warnings skipped: pool unavailable'); return; }
    runDay60and90Warnings(p).catch(err => {
      console.error('[HeartbeatV2] Day 60/90 cliff check error:', err.message);
    });
  }, { scheduled: true, timezone: 'UTC' });

  console.log('[HeartbeatV2] Schedulers initialized: Day1 08:00 | Day5 09:00 | Day8 00:30 | Daily cliff 10:00 (all UTC)');

  return {
    task1st,
    task5th,
    task8th,
    taskDailyCliff,
    runDay1: () => { const p = getPool(); return p ? runDay1Reminders(p) : Promise.reject(new Error('pool unavailable')); },
    runComplianceCheck: () => { const p = getPool(); return p ? runHeartbeatComplianceCheck(p) : Promise.reject(new Error('pool unavailable')); },
    runDay5: () => { const p = getPool(); return p ? runDay5Jobs(p) : Promise.reject(new Error('pool unavailable')); },
    runCliffWarnings: () => { const p = getPool(); return p ? runDay60and90Warnings(p) : Promise.reject(new Error('pool unavailable')); }
  };
}

let heartbeatComplianceScheduler = null;
if (process.env.IN_PROCESS_CRONS_ENABLED === 'true') {
  try {
    heartbeatComplianceScheduler = initializeHeartbeatComplianceScheduler();
  } catch (err) {
    console.error('[HeartbeatV2] Failed to initialize schedulers:', err.message);
  }
} else {
  console.log('[HeartbeatV2] Schedulers skipped: IN_PROCESS_CRONS_ENABLED != true');
}

// ═══════════════════════════════════════════════════════════
// ─── SOVEREIGN LENS NIGHTLY CYCLE ───────────────────────────
// ═══════════════════════════════════════════════════════════
// Runs at 12:01 AM UTC daily for all active lending deals.
// Checks Plaid balances, enforces discipline (Locked-Open),
// triggers auto-revokes on $0 balance, and runs 9 Asset Shield monitors.

const { runSovereignLensNightlyCycle } = require('./jobs/sovereign-lens-nightly');

// Track last cycle metadata in memory for health endpoint
let sovereignLensLastCycle = {
  lastRun:          null,
  lastDealsChecked: 0,
  lastAlertsGenerated: 0,
};

function initializeSovereignLensScheduler() {
  const schedule = '1 0 * * *'; // 12:01 AM UTC daily

  if (!cron.validate(schedule)) {
    console.error('[SovereignLens] Invalid cron schedule:', schedule);
    return null;
  }

  const task = cron.schedule(schedule, () => {
    console.log('[SovereignLens] Triggering nightly cycle (12:01 AM UTC)');
    runSovereignLensNightlyCycle(pool)
      .then(summary => {
        sovereignLensLastCycle = {
          lastRun:             new Date().toISOString(),
          lastDealsChecked:    summary.dealsChecked,
          lastAlertsGenerated: summary.alertsGenerated,
        };
      })
      .catch(err => {
        console.error('[SovereignLens] Nightly cycle error:', err.message);
      });
  }, {
    scheduled: true,
    timezone: 'UTC'
  });

  console.log('[SovereignLens] Scheduler initialized (daily at 12:01 AM UTC)');

  return {
    task,
    runNow: () => runSovereignLensNightlyCycle(pool).then(s => {
      sovereignLensLastCycle = {
        lastRun:             new Date().toISOString(),
        lastDealsChecked:    s.dealsChecked,
        lastAlertsGenerated: s.alertsGenerated,
      };
      return s;
    })
  };
}

let sovereignLensScheduler = null;
try {
  sovereignLensScheduler = initializeSovereignLensScheduler();
} catch (err) {
  console.error('[SovereignLens] Failed to initialize scheduler:', err.message);
}

// ─── Vault health endpoint ────────────────────────────────────────────────────
// GET /api/vault/health — module health including last cycle status

// [Phase4] vault health → routes/vault.js

































// ─── Manual trigger endpoint ──────────────────────────────────────────────────
// POST /api/vault/admin/trigger-nightly-cycle — trigger cycle immediately (admin only)



// ─── Admin cycle history endpoint ────────────────────────────────────────────
// GET /api/vault/admin/cycle-history — last 30 days of nightly cycle runs (admin only)



// ─── Admin/Test endpoints ──────────────────────────────────

// Manual trigger for inactivity job (creator/admin only, for testing)


// Manual trigger for price change notifier (creator/admin only)


// Manual trigger for promo grace job (creator/admin only, for testing)


// Manual trigger for affiliate jobs (creator/admin only, for testing)
// Runs the full affiliate job suite: grace periods, dunning emails, forfeiture, commission approval.


// Manual trigger: heartbeat compliance check (8th-of-month job, creator/admin only)


// Manual trigger: Day 5 squad health report + family alerts (creator/admin only)
// Manual trigger: heartbeat Day 1 reminders (admin only)


// Manual trigger: heartbeat Day 60/90 cliff warnings (admin only)




// ── VERIFICATION METHOD SETTINGS ──────────────────────────────────────────

// GET /api/user/verification-method — Get current 2FA delivery method
app.get('/api/user/verification-method', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT verification_method, verified_phone FROM users WHERE id = $1',
      [req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });

    const { verification_method, verified_phone } = result.rows[0];
    res.json({
      success: true,
      method: verification_method || 'email',
      phone: verified_phone || null
    });
  } catch (err) {
    console.error('GET /api/user/verification-method error:', err.message);
    res.status(500).json({ error: 'Failed to fetch verification method' });
  }
});

// PATCH /api/user/verification-method — Update 2FA delivery method (email or sms)
app.patch('/api/user/verification-method', requireAuth, async (req, res) => {
  try {
    const { method, phone } = req.body;

    if (!method || !['email', 'sms'].includes(method)) {
      return res.status(400).json({ error: 'Method must be "email" or "sms"' });
    }

    if (method === 'sms') {
      if (!phone) return res.status(400).json({ error: 'Phone number required for SMS verification' });

      // Validate E.164: + followed by 7-15 digits
      const e164Regex = /^\+[1-9]\d{6,14}$/;
      const cleanPhone = phone.trim();
      if (!e164Regex.test(cleanPhone)) {
        return res.status(400).json({
          error: 'Phone number must be in E.164 format, e.g. +12025551234'
        });
      }

      // Send a test verification to confirm the number is reachable
      const smsResult = await sendVerification(cleanPhone);
      if (!smsResult.success && !smsResult.stub) {
        return res.status(400).json({ error: smsResult.error || 'Failed to send verification code to that number.' });
      }

      await pool.query(
        `UPDATE users SET verification_method = 'sms', verified_phone = $1, updated_at = NOW() WHERE id = $2`,
        [cleanPhone, req.userId]
      );

      return res.json({
        success: true,
        message: smsResult.stub
          ? 'Phone saved (SMS in test mode — any 6-digit code will be accepted on your next login).'
          : 'Saved. SMS verification is now active for your account.',
        method: 'sms',
        phone: cleanPhone
      });
    }

    // Switching to email — keep phone stored but change method
    await pool.query(
      `UPDATE users SET verification_method = 'email', updated_at = NOW() WHERE id = $1`,
      [req.userId]
    );
    res.json({ success: true, message: 'Verification codes will be sent to your email.', method: 'email' });
  } catch (err) {
    console.error('PATCH /api/user/verification-method error:', err.message);
    res.status(500).json({ error: 'Failed to update verification method' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════════════════════
// ─── FINANCIAL NEWS HUB ───────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

const NEWS_CACHE = { data: null, timestamp: 0 };
const NEWS_CACHE_TTL = 30 * 60 * 1000; // 30 minutes

const NEWS_FEEDS = [
  { url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html', source: 'CNBC Markets' },
  { url: 'https://www.cnbc.com/id/10000664/device/rss/rss.html', source: 'CNBC Finance' },
  { url: 'https://www.cnbc.com/id/15839135/device/rss/rss.html', source: 'CNBC Economy' },
  { url: 'https://feeds.content.dowjones.io/public/rss/mw_realtimeheadlines', source: 'MarketWatch' },
  { url: 'https://feeds.reuters.com/reuters/businessNews', source: 'Reuters' },
  { url: 'https://feeds.reuters.com/reuters/topNews', source: 'Reuters Top' },
];

function parseRSSXML(xml) {
  const items = [];
  const itemRegex = /<item[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const item = match[1];
    const getField = (tag) => {
      const m = item.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i'));
      if (!m) return '';
      return m[1]
        .replace(/<[^>]+>/g, '')
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&amp;/g, '&')
        .replace(/&nbsp;/g, ' ')
        .trim();
    };
    const linkMatch = item.match(/<link[^>]*>\s*(https?:\/\/[^\s<]+)/i)
      || item.match(/<guid[^>]*>(https?:\/\/[^\s<]+)<\/guid>/i);
    const link = linkMatch ? linkMatch[1].trim() : '';
    const title = getField('title');
    const description = getField('description').substring(0, 280);
    const pubDate = getField('pubDate');
    if (title && link) {
      items.push({
        title,
        link,
        description,
        pubDate,
        timestamp: pubDate ? new Date(pubDate).getTime() : 0
      });
    }
  }
  return items;
}

function categorizeNews(title, description) {
  const text = (title + ' ' + description).toLowerCase();
  if (/\binterest rate|federal reserve|\bthe fed\b|inflation\b|cpi\b|monetary policy|rate cut|rate hike|treasury yield|fomc/.test(text)) return 'Rates';
  if (/\btax\b|irs\b|tax deduction|tax refund|tax filing|w-2\b|1099\b|capital gains tax|tax season/.test(text)) return 'Taxes';
  if (/housing market|mortgage rate|real estate|home price|home sale|foreclosure|rental price|property tax|housing cost/.test(text)) return 'Housing';
  if (/social security|medicare|medicaid|retirement fund|401k|403b|\bira\b|pension fund|roth ira|annuity|retire/.test(text)) return 'Retirement';
  if (/student loan|tuition cost|college cost|financial aid|fafsa|student debt/.test(text)) return 'Student Loans';
  if (/credit card|credit score|fico|personal loan rate|auto loan|consumer debt|credit limit/.test(text)) return 'Credit';
  if (/job market|unemployment|layoff|hiring|wage growth|payroll|job loss|employment rate|jobless/.test(text)) return 'Jobs';
  if (/stock market|\bs&p\b|nasdaq|dow jones|wall street|equity market|shares|stock index|bull market|bear market|\betf\b/.test(text)) return 'Markets';
  return 'Economy';
}

// GET /api/news — Aggregated financial news from RSS feeds
app.get('/api/news', async (req, res) => {
  try {
    const now = Date.now();
    if (NEWS_CACHE.data && (now - NEWS_CACHE.timestamp) < NEWS_CACHE_TTL) {
      return res.json({
        success: true,
        articles: NEWS_CACHE.data,
        cached: true,
        count: NEWS_CACHE.data.length,
        lastUpdated: new Date(NEWS_CACHE.timestamp).toISOString()
      });
    }

    const fetchFeed = async (feed) => {
      try {
        const response = await fetch(feed.url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; FinancialRevolution/1.0; +https://app.factsmoney.com/news)',
            'Accept': 'application/rss+xml, application/xml, text/xml, */*'
          },
          signal: AbortSignal.timeout(8000)
        });
        if (!response.ok) {
          console.warn(`[News] Feed ${feed.source} returned ${response.status}`);
          return [];
        }
        const xml = await response.text();
        const items = parseRSSXML(xml);
        return items.map(item => ({
          ...item,
          source: feed.source,
          category: categorizeNews(item.title, item.description)
        }));
      } catch (err) {
        console.warn(`[News] Feed failed: ${feed.source} — ${err.message}`);
        return [];
      }
    };

    const results = await Promise.allSettled(NEWS_FEEDS.map(fetchFeed));
    let articles = [];
    for (const r of results) {
      if (r.status === 'fulfilled') articles.push(...r.value);
    }

    // Deduplicate by first 60 chars of title
    const seen = new Set();
    articles = articles.filter(a => {
      const key = a.title.toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 60);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Sort newest first
    articles.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    articles = articles.slice(0, 100);

    NEWS_CACHE.data = articles;
    NEWS_CACHE.timestamp = now;

    console.log(`[News] Fetched ${articles.length} articles from ${NEWS_FEEDS.length} feeds`);
    res.json({
      success: true,
      articles,
      cached: false,
      count: articles.length,
      lastUpdated: new Date().toISOString()
    });
  } catch (err) {
    console.error('[News] API error:', err.message);
    // If cache has stale data, return it
    if (NEWS_CACHE.data) {
      return res.json({
        success: true,
        articles: NEWS_CACHE.data,
        cached: true,
        stale: true,
        count: NEWS_CACHE.data.length,
        lastUpdated: new Date(NEWS_CACHE.timestamp).toISOString()
      });
    }
    res.status(500).json({ success: false, error: 'Failed to fetch news' });
  }
});

// GET /news — Financial News Hub page
app.get('/news', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'news.html'));
});

// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════════════════════
// ─── NET WORTH DASHBOARD ──────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// GET /net-worth — Net Worth Dashboard page
app.get('/net-worth', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'net-worth.html'));
});

// GET /api/net-worth — Get all entries for the logged-in user (enhanced with category)
app.get('/api/net-worth', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Net Worth Dashboard is a paid feature. Upgrade to unlock.', code: 'PRO_REQUIRED' });
    const result = await pool.query(
      `SELECT id, type, name, value, category, interest_rate, created_at, updated_at
       FROM net_worth_entries
       WHERE user_id = $1
       ORDER BY type, category, created_at ASC`,
      [req.userId]
    );
    const assets = result.rows.filter(r => r.type === 'asset');
    const debts  = result.rows.filter(r => r.type === 'debt');
    const totalAssets = assets.reduce((s, r) => s + parseFloat(r.value), 0);
    const totalDebts  = debts.reduce((s, r) => s + parseFloat(r.value), 0);

    // Build category breakdowns
    const assetsByCategory = {};
    assets.forEach(r => {
      const cat = r.category || 'other';
      assetsByCategory[cat] = (assetsByCategory[cat] || 0) + parseFloat(r.value);
    });
    const debtsByCategory = {};
    debts.forEach(r => {
      const cat = r.category || 'other';
      debtsByCategory[cat] = (debtsByCategory[cat] || 0) + parseFloat(r.value);
    });

    res.json({
      success: true,
      entries: result.rows,
      summary: {
        total_assets: totalAssets,
        total_debts: totalDebts,
        net_worth: totalAssets - totalDebts,
        assets_by_category: assetsByCategory,
        debts_by_category: debtsByCategory
      }
    });
  } catch (err) {
    console.error('[NetWorth] GET error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch net worth data' });
  }
});

// POST /api/net-worth — Create a new asset or debt entry
app.post('/api/net-worth', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Net Worth Dashboard is a paid feature. Upgrade to unlock.', code: 'PRO_REQUIRED' });
    const { type, name, value, category, interest_rate } = req.body;
    if (!type || !['asset', 'debt'].includes(type)) {
      return res.status(400).json({ success: false, error: 'type must be "asset" or "debt"' });
    }
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, error: 'name is required' });
    }
    const numValue = parseFloat(value);
    if (isNaN(numValue) || numValue < 0) {
      return res.status(400).json({ success: false, error: 'value must be a non-negative number' });
    }
    const cat = (typeof category === 'string' && category.trim()) ? category.trim() : 'other';
    const rate = (interest_rate !== undefined && interest_rate !== null && interest_rate !== '') ? parseFloat(interest_rate) : null;
    if (rate !== null && (isNaN(rate) || rate < 0 || rate > 100)) {
      return res.status(400).json({ success: false, error: 'interest_rate must be between 0 and 100' });
    }
    const result = await pool.query(
      `INSERT INTO net_worth_entries (user_id, type, name, value, category, interest_rate)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, type, name, value, category, interest_rate, created_at, updated_at`,
      [req.userId, type, name.trim(), numValue, cat, rate]
    );
    res.status(201).json({ success: true, entry: result.rows[0] });
  } catch (err) {
    console.error('[NetWorth] POST error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to create entry' });
  }
});

// PUT /api/net-worth/:id — Update an existing entry
app.put('/api/net-worth/:id', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Net Worth Dashboard is a paid feature. Upgrade to unlock.', code: 'PRO_REQUIRED' });
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid entry ID' });
    const { name, value, category, interest_rate } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, error: 'name is required' });
    }
    const numValue = parseFloat(value);
    if (isNaN(numValue) || numValue < 0) {
      return res.status(400).json({ success: false, error: 'value must be a non-negative number' });
    }
    const cat = (typeof category === 'string' && category.trim()) ? category.trim() : 'other';
    const rate = (interest_rate !== undefined && interest_rate !== null && interest_rate !== '') ? parseFloat(interest_rate) : null;
    if (rate !== null && (isNaN(rate) || rate < 0 || rate > 100)) {
      return res.status(400).json({ success: false, error: 'interest_rate must be between 0 and 100' });
    }
    const result = await pool.query(
      `UPDATE net_worth_entries
       SET name = $1, value = $2, category = $3, interest_rate = $4, updated_at = NOW()
       WHERE id = $5 AND user_id = $6
       RETURNING id, type, name, value, category, interest_rate, created_at, updated_at`,
      [name.trim(), numValue, cat, rate, id, req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Entry not found' });
    }
    res.json({ success: true, entry: result.rows[0] });
  } catch (err) {
    console.error('[NetWorth] PUT error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to update entry' });
  }
});

// DELETE /api/net-worth/:id — Delete an entry
app.delete('/api/net-worth/:id', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Net Worth Dashboard is a paid feature. Upgrade to unlock.', code: 'PRO_REQUIRED' });
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ success: false, error: 'Invalid entry ID' });
    const result = await pool.query(
      `DELETE FROM net_worth_entries WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Entry not found' });
    }
    res.json({ success: true, deleted: true });
  } catch (err) {
    console.error('[NetWorth] DELETE error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete entry' });
  }
});

// POST /api/net-worth/snapshot — Save today's net worth snapshot
app.post('/api/net-worth/snapshot', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Net Worth Dashboard is a paid feature. Upgrade to unlock.', code: 'PRO_REQUIRED' });
    const result = await pool.query(
      `SELECT id, type, value FROM net_worth_entries WHERE user_id = $1`,
      [req.userId]
    );
    const assets = result.rows.filter(r => r.type === 'asset');
    const debts  = result.rows.filter(r => r.type === 'debt');
    const totalAssets = assets.reduce((s, r) => s + parseFloat(r.value), 0);
    const totalDebts  = debts.reduce((s, r) => s + parseFloat(r.value), 0);
    const netWorth = totalAssets - totalDebts;

    const snapshotDate = new Date().toISOString().split('T')[0];
    // Upsert: one snapshot per user per day
    const snap = await pool.query(
      `INSERT INTO net_worth_snapshots (user_id, total_assets, total_debts, net_worth, snapshot_date)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, snapshot_date) DO UPDATE
         SET total_assets = EXCLUDED.total_assets,
             total_debts  = EXCLUDED.total_debts,
             net_worth    = EXCLUDED.net_worth,
             created_at   = NOW()
       RETURNING *`,
      [req.userId, totalAssets, totalDebts, netWorth, snapshotDate]
    );
    res.json({ success: true, snapshot: snap.rows[0] });
  } catch (err) {
    console.error('[NetWorth] Snapshot error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to save snapshot' });
  }
});

// GET /api/net-worth/snapshots — Get historical snapshots for trend chart
app.get('/api/net-worth/snapshots', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Net Worth Dashboard is a paid feature. Upgrade to unlock.', code: 'PRO_REQUIRED' });
    const { period } = req.query; // 'monthly', 'quarterly', 'yearly'
    let limit = 24; // default: last 24 months
    if (period === 'quarterly') limit = 12; // last 12 quarters = 3 years
    if (period === 'yearly') limit = 10;    // last 10 years

    // Always return daily snapshots; the frontend groups them
    const result = await pool.query(
      `SELECT id, total_assets, total_debts, net_worth, snapshot_date, created_at
       FROM net_worth_snapshots
       WHERE user_id = $1
       ORDER BY snapshot_date ASC
       LIMIT 365`,
      [req.userId]
    );
    res.json({ success: true, snapshots: result.rows });
  } catch (err) {
    console.error('[NetWorth] Snapshots GET error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch snapshots' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════════════════════
// ─── FUTURE GENERATIONS ─────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// Helper: ensure fg_points_balances row exists for user
async function ensureFgBalance(userId) {
  await pool.query(
    `INSERT INTO fg_points_balances (user_id, balance, total_earned, total_redeemed)
     VALUES ($1, 0, 0, 0)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
}

// [Phase5] FG points routes → routes/gamification.js



















































































































































































































// ─────────────────────────────────────────────────────────────────────────────
// DUPLICATE DETECTION
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/duplicates/scan?type=all|transactions|debts|net_worth|bills|bank_accounts|gift_cards
app.get('/api/duplicates/scan', requireAuth, async (req, res) => {
  try {
    const { type = 'all' } = req.query;
    const userId = req.userId;
    const results = {};
    const shouldScan = (t) => type === 'all' || type === t;

    // --- Transactions ---
    if (shouldScan('transactions')) {
      const r = await pool.query(`
        SELECT
          transaction_date::text AS key_date,
          ROUND(amount::numeric, 2)::text AS key_amount,
          LOWER(TRIM(description)) AS key_desc,
          json_agg(
            json_build_object(
              'id', id,
              'description', description,
              'amount', amount,
              'transaction_date', transaction_date::text,
              'type', type,
              'category_id', category_id,
              'created_at', created_at::text
            ) ORDER BY created_at ASC
          ) AS entries
        FROM transactions
        WHERE user_id = $1
        GROUP BY key_date, key_amount, key_desc
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC
      `, [userId]);
      if (r.rows.length > 0) results.transactions = r.rows.map(row => row.entries);
    }

    // --- Debts ---
    if (shouldScan('debts')) {
      const r = await pool.query(`
        SELECT
          LOWER(TRIM(name)) AS key_name,
          ROUND(balance::numeric, 2) AS key_balance,
          ROUND(interest_rate::numeric, 2) AS key_rate,
          json_agg(
            json_build_object(
              'id', id,
              'name', name,
              'balance', balance,
              'interest_rate', interest_rate,
              'minimum_payment', minimum_payment,
              'created_at', created_at::text
            ) ORDER BY created_at ASC
          ) AS entries
        FROM debts
        WHERE user_id = $1
        GROUP BY key_name, key_balance, key_rate
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC
      `, [userId]);
      if (r.rows.length > 0) results.debts = r.rows.map(row => row.entries);
    }

    // --- Net Worth ---
    if (shouldScan('net_worth')) {
      const r = await pool.query(`
        SELECT
          LOWER(TRIM(name)) AS key_name,
          type AS key_type,
          ROUND(value::numeric, 2) AS key_value,
          json_agg(
            json_build_object(
              'id', id,
              'name', name,
              'type', type,
              'value', value,
              'category', category,
              'created_at', created_at::text
            ) ORDER BY created_at ASC
          ) AS entries
        FROM net_worth_entries
        WHERE user_id = $1
        GROUP BY key_name, key_type, key_value
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC
      `, [userId]);
      if (r.rows.length > 0) results.net_worth = r.rows.map(row => row.entries);
    }

    // --- Bills ---
    if (shouldScan('bills')) {
      const r = await pool.query(`
        SELECT
          LOWER(TRIM(name)) AS key_name,
          ROUND(amount::numeric, 2) AS key_amount,
          due_day AS key_due,
          json_agg(
            json_build_object(
              'id', id,
              'name', name,
              'amount', amount,
              'due_day', due_day,
              'frequency', frequency,
              'created_at', created_at::text
            ) ORDER BY created_at ASC
          ) AS entries
        FROM recurring_bills
        WHERE user_id = $1
        GROUP BY key_name, key_amount, key_due
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC
      `, [userId]);
      if (r.rows.length > 0) results.bills = r.rows.map(row => row.entries);
    }

    // --- Bank Accounts ---
    if (shouldScan('bank_accounts')) {
      const r = await pool.query(`
        SELECT
          LOWER(TRIM(name)) AS key_name,
          json_agg(
            json_build_object(
              'id', id,
              'name', name,
              'current_balance', current_balance,
              'starting_balance', starting_balance,
              'created_at', created_at::text
            ) ORDER BY created_at ASC
          ) AS entries
        FROM bank_accounts
        WHERE user_id = $1 AND is_archived = FALSE
        GROUP BY key_name
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC
      `, [userId]);
      if (r.rows.length > 0) results.bank_accounts = r.rows.map(row => row.entries);
    }

    // --- Gift Cards ---
    if (shouldScan('gift_cards')) {
      const r = await pool.query(`
        SELECT
          LOWER(TRIM(name)) AS key_name,
          ROUND(initial_balance::numeric, 2) AS key_balance,
          json_agg(
            json_build_object(
              'id', id,
              'name', name,
              'initial_balance', initial_balance,
              'current_balance', current_balance,
              'created_at', created_at::text
            ) ORDER BY created_at ASC
          ) AS entries
        FROM gift_cards
        WHERE user_id = $1 AND is_archived = FALSE
        GROUP BY key_name, key_balance
        HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC
      `, [userId]);
      if (r.rows.length > 0) results.gift_cards = r.rows.map(row => row.entries);
    }

    const totalGroups = Object.values(results).reduce((sum, groups) => sum + groups.length, 0);
    const totalDuplicates = Object.values(results).reduce(
      (sum, groups) => sum + groups.reduce((s, g) => s + g.length - 1, 0), 0
    );

    res.json({ success: true, results, totalGroups, totalDuplicates });
  } catch (err) {
    console.error('[Duplicates] scan error:', err.message);
    res.status(500).json({ success: false, error: 'Duplicate scan failed' });
  }
});

// DELETE /api/duplicates/bulk — delete selected duplicate entries
app.delete('/api/duplicates/bulk', requireAuth, async (req, res) => {
  try {
    const { deletions } = req.body; // Array of { type, ids: [...] }
    if (!Array.isArray(deletions) || deletions.length === 0) {
      return res.status(400).json({ success: false, error: 'No deletions specified' });
    }

    const userId = req.userId;
    let totalDeleted = 0;
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      for (const { type, ids } of deletions) {
        if (!ids || !Array.isArray(ids) || ids.length === 0) continue;

        if (type === 'transactions') {
          // Handle each transaction individually (bank balance reversal)
          for (const id of ids) {
            const txnRes = await client.query(
              'DELETE FROM transactions WHERE id = $1 AND user_id = $2 RETURNING *',
              [parseInt(id), userId]
            );
            if (txnRes.rows.length === 0) continue;
            const deleted = txnRes.rows[0];
            // Reverse bank account balance if tagged (allocations cascade-delete automatically)
            if (deleted.bank_account_id) {
              const reversal = deleted.type === 'income' ? -parseFloat(deleted.amount) : parseFloat(deleted.amount);
              await client.query(
                'UPDATE bank_accounts SET current_balance = current_balance + $1, updated_at = NOW() WHERE id = $2',
                [reversal, deleted.bank_account_id]
              );
            }
            totalDeleted++;
          }
        } else {
          const tableMap = {
            debts: 'debts',
            net_worth: 'net_worth_entries',
            bills: 'recurring_bills',
            bank_accounts: 'bank_accounts',
            gift_cards: 'gift_cards'
          };
          const table = tableMap[type];
          if (!table) continue;
          const result = await client.query(
            `DELETE FROM ${table} WHERE id = ANY($1::int[]) AND user_id = $2`,
            [ids.map(Number), userId]
          );
          totalDeleted += result.rowCount;
        }
      }

      await client.query('COMMIT');
      res.json({ success: true, deleted: totalDeleted });
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[Duplicates] bulk delete error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete duplicates' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ─── PORTFOLIO TRACKER (Pro Feature) ─────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// GET /portfolio — serve portfolio HTML (handled by static + SPA redirect is not needed,
// the tab is inside app.html directly)

// ── Helper: ensure user has portfolio accounts initialized ───────────────
async function ensurePortfolioAccounts(userId) {
  const accountTypes = [
    { type: 'ira',       name: 'Traditional IRA' },
    { type: 'roth_ira',  name: 'Roth IRA' },
    { type: 'brokerage', name: 'Brokerage' }
  ];
  for (const { type, name } of accountTypes) {
    await pool.query(
      `INSERT INTO portfolio_accounts (user_id, account_type, display_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, account_type) DO NOTHING`,
      [userId, type, name]
    );
  }
}

// GET /api/portfolio/accounts — list the 3 accounts for this user
app.get('/api/portfolio/accounts', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    await ensurePortfolioAccounts(req.userId);

    const result = await pool.query(
      `SELECT id, account_type, display_name, starting_value, starting_date
       FROM portfolio_accounts
       WHERE user_id = $1
       ORDER BY CASE account_type WHEN 'ira' THEN 1 WHEN 'roth_ira' THEN 2 WHEN 'brokerage' THEN 3 ELSE 4 END`,
      [req.userId]
    );
    res.json({ success: true, accounts: result.rows });
  } catch (err) {
    console.error('[Portfolio] accounts error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch accounts' });
  }
});

// PUT /api/portfolio/accounts/:id — update starting value / starting date
app.put('/api/portfolio/accounts/:id', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const { starting_value, starting_date, display_name } = req.body;
    const result = await pool.query(
      `UPDATE portfolio_accounts
       SET starting_value = COALESCE($1, starting_value),
           starting_date  = COALESCE($2, starting_date),
           display_name   = COALESCE($3, display_name),
           updated_at     = NOW()
       WHERE id = $4 AND user_id = $5
       RETURNING *`,
      [starting_value ?? null, starting_date ?? null, display_name ?? null, req.params.id, req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, error: 'Account not found' });
    res.json({ success: true, account: result.rows[0] });
  } catch (err) {
    console.error('[Portfolio] account update error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to update account' });
  }
});

// GET /api/portfolio/transactions — list transactions
// ?account_id= &ticker= &account_type= &sort=date|ticker|action
app.get('/api/portfolio/transactions', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const { account_id, ticker, account_type, sort } = req.query;
    let sql = `
      SELECT t.id, t.account_id, t.ticker, t.transaction_type,
             t.shares, t.price_per_share, t.amount, t.transaction_date, t.notes, t.created_at,
             COALESCE(t.fee, 0)             AS fee,
             COALESCE(t.dividend_amount, 0) AS dividend_amount,
             COALESCE(t.lending_income, 0)  AS lending_income,
             COALESCE(t.interest_amount, 0) AS interest_amount,
             COALESCE(t.borrowing_cost, 0)  AS borrowing_cost,
             t.strike_price, t.expiration_date, t.contract_type,
             a.account_type, a.display_name
      FROM portfolio_transactions t
      JOIN portfolio_accounts a ON a.id = t.account_id
      WHERE t.user_id = $1
    `;
    const params = [req.userId];
    if (account_id)   { params.push(account_id);              sql += ` AND t.account_id = $${params.length}`; }
    if (ticker)       { params.push(ticker.toUpperCase());     sql += ` AND UPPER(t.ticker) = $${params.length}`; }
    if (account_type) { params.push(account_type);            sql += ` AND a.account_type = $${params.length}`; }

    const sortCol = sort === 'ticker' ? 't.ticker ASC, t.transaction_date DESC, t.created_at DESC'
                  : sort === 'action' ? 't.transaction_type ASC, t.transaction_date DESC, t.created_at DESC'
                  : 't.transaction_date DESC, t.created_at DESC';
    sql += ` ORDER BY ${sortCol}`;

    const result = await pool.query(sql, params);
    res.json({ success: true, transactions: result.rows });
  } catch (err) {
    console.error('[Portfolio] transactions error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch transactions' });
  }
});

// POST /api/portfolio/transactions — add a trade
// Valid transaction_type: buy, sell, sto, btc, dividend, transfer, expired, interest, lending, deposit, withdrawal
app.post('/api/portfolio/transactions', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const {
      account_id, ticker, transaction_type, shares, price_per_share, amount, transaction_date, notes,
      fee, dividend_amount, lending_income, interest_amount, borrowing_cost,
      strike_price, expiration_date, contract_type
    } = req.body;

    if (!account_id || !ticker || !transaction_type || !transaction_date) {
      return res.status(400).json({ success: false, error: 'account_id, ticker, transaction_type, transaction_date required' });
    }

    // Verify account belongs to this user
    const acct = await pool.query('SELECT id FROM portfolio_accounts WHERE id = $1 AND user_id = $2', [account_id, req.userId]);
    if (!acct.rows.length) return res.status(404).json({ success: false, error: 'Account not found' });

    // Cost = amount, or auto-calc from shares × price if not provided
    const computedAmount = (amount != null && amount !== '') ? parseFloat(amount) : (parseFloat(shares || 0) * parseFloat(price_per_share || 0));

    const result = await pool.query(
      `INSERT INTO portfolio_transactions
         (user_id, account_id, ticker, transaction_type, shares, price_per_share, amount, transaction_date, notes,
          fee, dividend_amount, lending_income, interest_amount, borrowing_cost,
          strike_price, expiration_date, contract_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING *`,
      [req.userId, account_id, ticker.toUpperCase(), transaction_type,
       parseFloat(shares || 0), parseFloat(price_per_share || 0), computedAmount,
       transaction_date, notes || null,
       parseFloat(fee || 0), parseFloat(dividend_amount || 0), parseFloat(lending_income || 0),
       parseFloat(interest_amount || 0), parseFloat(borrowing_cost || 0),
       strike_price ? parseFloat(strike_price) : null,
       expiration_date || null,
       contract_type || null]
    );

    // Also upsert price snapshot for buy/sell/sto/btc when price available
    if (['buy', 'sell', 'sto', 'btc'].includes(transaction_type) && parseFloat(price_per_share || 0) > 0) {
      await pool.query(
        `INSERT INTO portfolio_price_snapshots (user_id, ticker, price, snapshot_date)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, ticker, snapshot_date) DO UPDATE SET price = EXCLUDED.price`,
        [req.userId, ticker.toUpperCase(), parseFloat(price_per_share), transaction_date]
      );
    }

    res.json({ success: true, transaction: result.rows[0] });
  } catch (err) {
    console.error('[Portfolio] add transaction error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to add transaction' });
  }
});

// PUT /api/portfolio/transactions/:id — update a trade
app.put('/api/portfolio/transactions/:id', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const {
      account_id, ticker, transaction_type, shares, price_per_share, amount, transaction_date, notes,
      fee, dividend_amount, lending_income, interest_amount, borrowing_cost,
      strike_price, expiration_date, contract_type
    } = req.body;

    // If account_id provided, verify it belongs to this user
    if (account_id) {
      const acct = await pool.query(
        'SELECT id FROM portfolio_accounts WHERE id = $1 AND user_id = $2',
        [account_id, req.userId]
      );
      if (!acct.rows.length) {
        return res.status(404).json({ success: false, error: 'Account not found or access denied' });
      }
    }

    const computedAmount = (amount != null && amount !== '') ? parseFloat(amount) : (parseFloat(shares || 0) * parseFloat(price_per_share || 0));

    const result = await pool.query(
      `UPDATE portfolio_transactions
       SET account_id       = COALESCE($1, account_id),
           ticker           = COALESCE(UPPER($2), ticker),
           transaction_type = COALESCE($3, transaction_type),
           shares           = COALESCE($4, shares),
           price_per_share  = COALESCE($5, price_per_share),
           amount           = COALESCE($6, amount),
           transaction_date = COALESCE($7, transaction_date),
           notes            = $8,
           fee              = COALESCE($9, fee),
           dividend_amount  = COALESCE($10, dividend_amount),
           lending_income   = COALESCE($11, lending_income),
           interest_amount  = COALESCE($12, interest_amount),
           borrowing_cost   = COALESCE($13, borrowing_cost),
           strike_price     = $14,
           expiration_date  = $15,
           contract_type    = $16
       WHERE id = $17 AND user_id = $18
       RETURNING *`,
      [account_id ? parseInt(account_id) : null,
       ticker || null, transaction_type || null,
       shares != null ? parseFloat(shares) : null,
       price_per_share != null ? parseFloat(price_per_share) : null,
       computedAmount || null, transaction_date || null, notes || null,
       fee != null ? parseFloat(fee) : null,
       dividend_amount != null ? parseFloat(dividend_amount) : null,
       lending_income  != null ? parseFloat(lending_income)  : null,
       interest_amount != null ? parseFloat(interest_amount) : null,
       borrowing_cost  != null ? parseFloat(borrowing_cost)  : null,
       strike_price    != null && strike_price !== '' ? parseFloat(strike_price) : null,
       expiration_date || null,
       contract_type   || null,
       req.params.id, req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, error: 'Transaction not found' });
    res.json({ success: true, transaction: result.rows[0] });
  } catch (err) {
    console.error('[Portfolio] update transaction error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to update transaction' });
  }
});

// DELETE /api/portfolio/transactions/:id — delete a trade
app.delete('/api/portfolio/transactions/:id', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const result = await pool.query(
      `DELETE FROM portfolio_transactions WHERE id = $1 AND user_id = $2 RETURNING id`,
      [req.params.id, req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, error: 'Transaction not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('[Portfolio] delete transaction error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete transaction' });
  }
});

// GET /api/portfolio/prices — get latest prices for all user's tickers
app.get('/api/portfolio/prices', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const result = await pool.query(
      `SELECT ticker, current_price, updated_at FROM portfolio_prices WHERE user_id = $1 ORDER BY ticker`,
      [req.userId]
    );
    res.json({ success: true, prices: result.rows });
  } catch (err) {
    console.error('[Portfolio] prices error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch prices' });
  }
});

// PUT /api/portfolio/prices — batch upsert current prices (and create price snapshot)
app.put('/api/portfolio/prices', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const { prices } = req.body; // Array of { ticker, price }
    if (!Array.isArray(prices) || prices.length === 0) {
      return res.status(400).json({ success: false, error: 'prices array required' });
    }

    const today = new Date().toISOString().split('T')[0];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const { ticker, price } of prices) {
        if (!ticker || price == null) continue;
        const t = ticker.toUpperCase();
        const p = parseFloat(price);
        // Upsert current price
        await client.query(
          `INSERT INTO portfolio_prices (user_id, ticker, current_price, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (user_id, ticker) DO UPDATE SET current_price = EXCLUDED.current_price, updated_at = NOW()`,
          [req.userId, t, p]
        );
        // Upsert today's snapshot (only one snapshot per ticker per day)
        await client.query(
          `INSERT INTO portfolio_price_snapshots (user_id, ticker, price, snapshot_date)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, ticker, snapshot_date) DO UPDATE SET price = EXCLUDED.price`,
          [req.userId, t, p, today]
        );
      }
      await client.query('COMMIT');
      res.json({ success: true });
    } catch (innerErr) {
      await client.query('ROLLBACK');
      throw innerErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[Portfolio] update prices error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to update prices' });
  }
});

// GET /api/portfolio/holdings — computed holdings per account (or combined)
// ?account_type=ira|roth_ira|brokerage|combined  (default: combined)
// ?ticker=SOC  (optional — filter to a specific ticker)
app.get('/api/portfolio/holdings', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    await ensurePortfolioAccounts(req.userId);

    const { account_type = 'combined', ticker: filterTicker } = req.query;

    // Fetch accounts
    const acctResult = await pool.query(
      `SELECT id, account_type, display_name, starting_value, starting_date
       FROM portfolio_accounts WHERE user_id = $1`,
      [req.userId]
    );
    const accounts = acctResult.rows;
    const accountMap = {};
    accounts.forEach(a => { accountMap[a.id] = a; });

    // Build account_id filter
    let acctIds = accounts.map(a => a.id);
    if (account_type !== 'combined') {
      const filtered = accounts.filter(a => a.account_type === account_type);
      if (!filtered.length) return res.json({ success: true, holdings: [], summary: {}, accounts });
      acctIds = filtered.map(a => a.id);
    }

    // Fetch all transactions for these accounts
    let txSql = `
      SELECT t.id, t.account_id, t.ticker, t.transaction_type,
             t.shares, t.price_per_share, t.amount, t.transaction_date,
             a.account_type, a.display_name
      FROM portfolio_transactions t
      JOIN portfolio_accounts a ON a.id = t.account_id
      WHERE t.account_id = ANY($1::int[])
    `;
    const txParams = [acctIds];
    if (filterTicker) { txParams.push(filterTicker.toUpperCase()); txSql += ` AND UPPER(t.ticker) = $${txParams.length}`; }
    txSql += ' ORDER BY t.transaction_date ASC';

    const txResult = await pool.query(txSql, txParams);
    const transactions = txResult.rows;

    // Fetch current prices
    const priceResult = await pool.query(
      `SELECT ticker, current_price FROM portfolio_prices WHERE user_id = $1`,
      [req.userId]
    );
    const priceMap = {};
    priceResult.rows.forEach(p => { priceMap[p.ticker.toUpperCase()] = parseFloat(p.current_price); });

    // Compute holdings grouped by (account_id, ticker)
    // holdingsMap[`${account_id}:${ticker}`] = { shares, costBasis, accountId, accountType, displayName, ticker }
    const holdingsMap = {};
    const cashMap = {}; // cashMap[account_id] = cash balance

    for (const tx of transactions) {
      const key = `${tx.account_id}:${tx.ticker.toUpperCase()}`;
      const acctKey = String(tx.account_id);

      if (!holdingsMap[key]) {
        holdingsMap[key] = {
          ticker: tx.ticker.toUpperCase(),
          account_id: tx.account_id,
          account_type: tx.account_type,
          display_name: tx.display_name,
          shares: 0,
          cost_basis: 0
        };
      }
      if (!cashMap[acctKey]) cashMap[acctKey] = 0;

      const shares = parseFloat(tx.shares || 0);
      const price  = parseFloat(tx.price_per_share || 0);
      const amount = parseFloat(tx.amount || 0);

      const divAmt   = parseFloat(tx.dividend_amount || 0);
      const lendAmt  = parseFloat(tx.lending_income  || 0);
      const intAmt   = parseFloat(tx.interest_amount || 0);
      const borrowAmt= parseFloat(tx.borrowing_cost  || 0);
      const feeAmt   = parseFloat(tx.fee             || 0);

      switch (tx.transaction_type) {
        case 'buy':
          holdingsMap[key].shares     += shares;
          holdingsMap[key].cost_basis += amount + feeAmt;
          cashMap[acctKey]            -= (amount + feeAmt);
          break;
        case 'sell':
          // Proportionally reduce cost basis
          if (holdingsMap[key].shares > 0) {
            const avgCost = holdingsMap[key].cost_basis / holdingsMap[key].shares;
            holdingsMap[key].cost_basis -= avgCost * shares;
          }
          holdingsMap[key].shares -= shares;
          cashMap[acctKey]        += (amount - feeAmt);
          break;
        case 'sto':
          // Sell To Open (covered call / put): premium received, does NOT add shares
          cashMap[acctKey] += (amount - feeAmt);
          break;
        case 'btc':
          // Buy To Close: premium paid, does NOT remove shares
          cashMap[acctKey] -= (amount + feeAmt);
          break;
        case 'expired':
          // Option expires worthless — no cash change (premium already captured via STO)
          break;
        case 'transfer':
          // Transfer shares in/out — share count changes, treated like buy cost-basis-wise
          if (shares > 0) {
            holdingsMap[key].shares     += shares;
            holdingsMap[key].cost_basis += amount;
          } else {
            const sh = Math.abs(shares);
            if (holdingsMap[key].shares > 0) {
              const avgCost = holdingsMap[key].cost_basis / holdingsMap[key].shares;
              holdingsMap[key].cost_basis -= avgCost * sh;
            }
            holdingsMap[key].shares += shares; // shares is negative here
          }
          break;
        case 'dividend':
          cashMap[acctKey] += (divAmt > 0 ? divAmt : amount);
          break;
        case 'interest':
          // Positive = earned; negative = paid (margin interest)
          cashMap[acctKey] += (intAmt !== 0 ? intAmt : amount);
          break;
        case 'lending':
          cashMap[acctKey] += (lendAmt > 0 ? lendAmt : amount);
          break;
        case 'deposit':
          cashMap[acctKey] += amount;
          break;
        case 'withdrawal':
          cashMap[acctKey] -= amount;
          break;
      }
    }

    // Build holdings array
    const holdings = [];
    for (const h of Object.values(holdingsMap)) {
      if (h.shares <= 0.0001) continue; // skip fully sold positions
      const currentPrice  = priceMap[h.ticker] ?? 0;
      const currentValue  = h.shares * currentPrice;
      const gainLoss      = currentValue - h.cost_basis;
      const gainLossPct   = h.cost_basis > 0 ? (gainLoss / h.cost_basis) * 100 : 0;
      const avgCost       = h.shares > 0 ? h.cost_basis / h.shares : 0;

      holdings.push({
        ticker:         h.ticker,
        account_id:     h.account_id,
        account_type:   h.account_type,
        display_name:   h.display_name,
        shares:         parseFloat(h.shares.toFixed(6)),
        avg_cost:       parseFloat(avgCost.toFixed(4)),
        actual_cost:    parseFloat(h.cost_basis.toFixed(2)),
        current_price:  currentPrice,
        current_value:  parseFloat(currentValue.toFixed(2)),
        gain_loss:      parseFloat(gainLoss.toFixed(2)),
        gain_loss_pct:  parseFloat(gainLossPct.toFixed(2))
      });
    }

    // Cash balances per account
    const cashRows = [];
    for (const [acctId, balance] of Object.entries(cashMap)) {
      const acct = accountMap[parseInt(acctId)];
      if (!acct) continue;
      cashRows.push({
        ticker:         'CASH',
        account_id:     parseInt(acctId),
        account_type:   acct.account_type,
        display_name:   acct.display_name,
        shares:         null,
        avg_cost:       1,
        actual_cost:    parseFloat(balance.toFixed(2)),
        current_price:  1,
        current_value:  parseFloat(balance.toFixed(2)),
        gain_loss:      0,
        gain_loss_pct:  0,
        is_cash:        true,
        cash_balance:   parseFloat(balance.toFixed(2))
      });
    }

    // Summary
    const allHoldings   = [...holdings, ...cashRows];
    const totalValue    = allHoldings.reduce((s, h) => s + (h.current_value || 0), 0);
    const sharesTotal   = holdings.reduce((s, h) => s + (h.current_value || 0), 0);
    const cashTotal     = cashRows.reduce((s, h) => s + (h.current_value || 0), 0);

    // Starting value (sum of starting_value for selected accounts)
    const selectedAccounts = account_type === 'combined' ? accounts : accounts.filter(a => a.account_type === account_type);
    const startingValue = selectedAccounts.reduce((s, a) => s + parseFloat(a.starting_value || 0), 0);
    const totalGainLoss = totalValue - startingValue;
    const totalGainLossPct = startingValue > 0 ? (totalGainLoss / startingValue) * 100 : 0;

    res.json({
      success: true,
      holdings: allHoldings,
      cash_rows: cashRows,
      equity_holdings: holdings,
      accounts,
      summary: {
        starting_value:    parseFloat(startingValue.toFixed(2)),
        current_value:     parseFloat(totalValue.toFixed(2)),
        total_gain_loss:   parseFloat(totalGainLoss.toFixed(2)),
        gain_loss_pct:     parseFloat(totalGainLossPct.toFixed(2)),
        shares_total:      parseFloat(sharesTotal.toFixed(2)),
        cash_total:        parseFloat(cashTotal.toFixed(2)),
        grand_total:       parseFloat(totalValue.toFixed(2))
      }
    });
  } catch (err) {
    console.error('[Portfolio] holdings error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to compute holdings' });
  }
});


// GET /api/portfolio/closed-positions — FIFO-computed closed positions for the current calendar year
// ?account_type=ira|roth_ira|brokerage|combined  (default: combined)
app.get('/api/portfolio/closed-positions', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    await ensurePortfolioAccounts(req.userId);

    const { account_type = 'combined' } = req.query;

    // Fetch accounts
    const acctResult = await pool.query(
      `SELECT id, account_type, display_name FROM portfolio_accounts WHERE user_id = $1`,
      [req.userId]
    );
    const accounts = acctResult.rows;

    // Build account_id filter
    let acctIds = accounts.map(a => a.id);
    if (account_type !== 'combined') {
      const filtered = accounts.filter(a => a.account_type === account_type);
      if (!filtered.length) return res.json({
        success: true, closed_positions: [],
        summary: { total_gain_loss: 0, total_gain_loss_pct: 0, total_proceeds: 0, total_cost: 0, wins: 0, losses: 0, total_positions: 0 },
        tax_implications: { by_account: {}, brokerage_only: { short_term_gains: 0, short_term_losses: 0, long_term_gains: 0, long_term_losses: 0, net_short_term: 0, net_long_term: 0 } }
      });
      acctIds = filtered.map(a => a.id);
    }

    // Fetch all buy/sell/transfer transactions sorted chronologically for FIFO lot tracking
    const txResult = await pool.query(
      `SELECT t.id, t.account_id, t.ticker, t.transaction_type,
              t.shares, t.price_per_share, t.amount, t.transaction_date,
              a.account_type, a.display_name
       FROM portfolio_transactions t
       JOIN portfolio_accounts a ON a.id = t.account_id
       WHERE t.account_id = ANY($1::int[])
         AND t.transaction_type IN ('buy', 'sell', 'transfer')
       ORDER BY t.transaction_date ASC, t.id ASC`,
      [acctIds]
    );
    const transactions = txResult.rows;

    // FIFO lot tracking
    const lotsMap = {};
    const closedEvents = [];

    for (const tx of transactions) {
      const key      = tx.account_id + ':' + tx.ticker.toUpperCase();
      const ticker   = tx.ticker.toUpperCase();
      if (!lotsMap[key]) lotsMap[key] = [];

      const txShares = parseFloat(tx.shares || 0);
      const txPrice  = parseFloat(tx.price_per_share || 0);
      const txAmount = parseFloat(tx.amount || 0);
      const txDate   = new Date(tx.transaction_date);

      if (tx.transaction_type === 'buy' || tx.transaction_type === 'transfer') {
        // Transfer shares in: add lot at cost basis (use price_per_share if available, else 0)
        if (txShares > 0) {
          lotsMap[key].push({ purchaseDate: txDate, shares: txShares, pricePerShare: txPrice });
        }
      } else if (tx.transaction_type === 'sell') {
        const lots = lotsMap[key];
        if (!lots || lots.length === 0) continue;

        let remainingShares = txShares;
        let totalCostBasis  = 0;
        const consumedLots  = [];

        while (remainingShares > 0.00001 && lots.length > 0) {
          const lot             = lots[0];
          const sharesToConsume = Math.min(remainingShares, lot.shares);
          const costOfConsumed  = sharesToConsume * lot.pricePerShare;
          consumedLots.push({ purchaseDate: lot.purchaseDate, shares: sharesToConsume, pricePerShare: lot.pricePerShare, cost: costOfConsumed });
          totalCostBasis  += costOfConsumed;
          remainingShares -= sharesToConsume;
          lot.shares      -= sharesToConsume;
          if (lot.shares < 0.00001) lots.shift();
        }

        // Record closed position only when ALL lots consumed
        if (lots.length === 0 && remainingShares < 0.00001) {
          const totalShares = consumedLots.reduce((s, cl) => s + cl.shares, 0);
          const proceeds    = txAmount || (txShares * txPrice);
          const gainLoss    = proceeds - totalCostBasis;
          const gainLossPct = totalCostBasis > 0 ? (gainLoss / totalCostBasis) * 100 : 0;

          // Weighted average holding period
          let weightedDays = 0;
          for (const cl of consumedLots) {
            const days = Math.round((txDate - cl.purchaseDate) / (1000 * 60 * 60 * 24));
            weightedDays += days * (cl.shares / totalShares);
          }
          const holdingDays = Math.round(weightedDays);

          // Per-lot short/long-term breakdown
          let stCost = 0, stProceeds = 0, ltCost = 0;
          for (const cl of consumedLots) {
            const days    = Math.round((txDate - cl.purchaseDate) / (1000 * 60 * 60 * 24));
            const lotProc = (cl.shares / totalShares) * proceeds;
            if (days < 365) { stCost += cl.cost; stProceeds += lotProc; }
            else             { ltCost += cl.cost; }
          }
          const ltProceeds = proceeds - stProceeds;

          let taxClassification;
          if      (stCost > 0 && ltCost > 0) taxClassification = 'Mixed';
          else if (ltCost > 0)               taxClassification = 'Long-term';
          else                               taxClassification = 'Short-term';

          const dateOpened = consumedLots.reduce(
            (earliest, cl) => cl.purchaseDate < earliest ? cl.purchaseDate : earliest,
            consumedLots[0].purchaseDate
          );

          closedEvents.push({
            ticker,
            account_id:         tx.account_id,
            account_type:       tx.account_type,
            display_name:       tx.display_name,
            date_opened:        dateOpened.toISOString().split('T')[0],
            date_closed:        txDate.toISOString().split('T')[0],
            shares:             parseFloat(totalShares.toFixed(6)),
            avg_cost:           parseFloat((totalCostBasis / totalShares).toFixed(4)),
            actual_cost:        parseFloat(totalCostBasis.toFixed(2)),
            proceeds:           parseFloat(proceeds.toFixed(2)),
            gain_loss:          parseFloat(gainLoss.toFixed(2)),
            gain_loss_pct:      parseFloat(gainLossPct.toFixed(2)),
            holding_days:       holdingDays,
            tax_classification: taxClassification,
            st_cost:            parseFloat(stCost.toFixed(2)),
            st_proceeds:        parseFloat(stProceeds.toFixed(2)),
            lt_cost:            parseFloat(ltCost.toFixed(2)),
            lt_proceeds:        parseFloat(ltProceeds.toFixed(2))
          });
        }
      }
    }

    // Filter to current calendar year
    const currentYear = new Date().getFullYear();
    const ytd = closedEvents.filter(p => parseInt(p.date_closed.split('-')[0]) === currentYear);

    const totalGL   = ytd.reduce((s, p) => s + p.gain_loss, 0);
    const totalCost = ytd.reduce((s, p) => s + p.actual_cost, 0);
    const totalProc = ytd.reduce((s, p) => s + p.proceeds, 0);
    const wins      = ytd.filter(p => p.gain_loss >= 0).length;
    const losses    = ytd.filter(p => p.gain_loss < 0).length;

    const buildTax = (positions) => {
      const stG = positions.reduce((s, p) => s + Math.max(0, p.st_proceeds - p.st_cost), 0);
      const stL = positions.reduce((s, p) => s + Math.min(0, p.st_proceeds - p.st_cost), 0);
      const ltG = positions.reduce((s, p) => s + Math.max(0, p.lt_proceeds - p.lt_cost), 0);
      const ltL = positions.reduce((s, p) => s + Math.min(0, p.lt_proceeds - p.lt_cost), 0);
      return {
        short_term_gains:  parseFloat(stG.toFixed(2)),
        short_term_losses: parseFloat(Math.abs(stL).toFixed(2)),
        long_term_gains:   parseFloat(ltG.toFixed(2)),
        long_term_losses:  parseFloat(Math.abs(ltL).toFixed(2)),
        net_short_term:    parseFloat((stG + stL).toFixed(2)),
        net_long_term:     parseFloat((ltG + ltL).toFixed(2))
      };
    };

    const byAccount = {};
    for (const at of ['ira', 'roth_ira', 'brokerage']) {
      byAccount[at] = buildTax(ytd.filter(p => p.account_type === at));
    }

    res.json({
      success: true,
      closed_positions: ytd,
      summary: {
        total_gain_loss:     parseFloat(totalGL.toFixed(2)),
        total_gain_loss_pct: totalCost > 0 ? parseFloat(((totalProc - totalCost) / totalCost * 100).toFixed(2)) : 0,
        total_proceeds:      parseFloat(totalProc.toFixed(2)),
        total_cost:          parseFloat(totalCost.toFixed(2)),
        wins,
        losses,
        total_positions: ytd.length
      },
      tax_implications: {
        by_account:     byAccount,
        brokerage_only: buildTax(ytd.filter(p => p.account_type === 'brokerage'))
      }
    });
  } catch (err) {
    console.error('[Portfolio] closed-positions error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to compute closed positions' });
  }
});

// GET /api/portfolio/performance — historical performance data for chart
// Returns: { tickers: [...], series: { TICKER: [{date, price_pct}] } }
// price_pct = % change from first price point (or avg_cost as baseline)
app.get('/api/portfolio/performance', requireAuth, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ success: false, error: 'Paid subscription required' });

    const { account_type = 'combined', start_date, end_date } = req.query;

    // Determine account filter
    const acctResult = await pool.query(
      `SELECT id, account_type FROM portfolio_accounts WHERE user_id = $1`,
      [req.userId]
    );
    let acctIds = acctResult.rows.map(a => a.id);
    if (account_type !== 'combined') {
      const filtered = acctResult.rows.filter(a => a.account_type === account_type);
      acctIds = filtered.map(a => a.id);
    }
    if (!acctIds.length) return res.json({ success: true, tickers: [], series: {} });

    // Get distinct tickers in these accounts (equity only)
    const tickerResult = await pool.query(
      `SELECT DISTINCT ticker FROM portfolio_transactions
       WHERE account_id = ANY($1::int[]) AND transaction_type IN ('buy','sell')`,
      [acctIds]
    );
    const tickers = tickerResult.rows.map(r => r.ticker.toUpperCase());
    if (!tickers.length) return res.json({ success: true, tickers: [], series: {} });

    // YTD default: Jan 1 of current year
    const today = new Date().toISOString().split('T')[0];
    const ytdStart = `${new Date().getFullYear()}-01-01`;
    const effectiveStart = start_date || ytdStart;
    const effectiveEnd   = end_date   || today;

    // Get price snapshots for these tickers in the date range
    const snapResult = await pool.query(
      `SELECT ticker, price, snapshot_date
       FROM portfolio_price_snapshots
       WHERE user_id = $1
         AND UPPER(ticker) = ANY($2::text[])
         AND snapshot_date >= $3
         AND snapshot_date <= $4
       ORDER BY ticker, snapshot_date ASC`,
      [req.userId, tickers, effectiveStart, effectiveEnd]
    );

    // Also add avg_cost as a baseline data point per ticker using transaction history
    const avgCostResult = await pool.query(
      `SELECT ticker, transaction_date, price_per_share
       FROM portfolio_transactions
       WHERE account_id = ANY($1::int[])
         AND transaction_type = 'buy'
       ORDER BY ticker, transaction_date ASC`,
      [acctIds]
    );

    // Build series per ticker
    const series = {};
    for (const ticker of tickers) {
      const tickerSnaps = snapResult.rows
        .filter(r => r.ticker.toUpperCase() === ticker)
        .map(r => ({ date: r.snapshot_date.toISOString().split('T')[0], price: parseFloat(r.price) }));

      // Also add first buy price as anchor if no snapshots before effective start
      const firstBuy = avgCostResult.rows.find(r => r.ticker.toUpperCase() === ticker);
      if (firstBuy && parseFloat(firstBuy.price_per_share) > 0) {
        const firstBuyDate = firstBuy.transaction_date.toISOString().split('T')[0];
        if (!tickerSnaps.find(s => s.date === firstBuyDate)) {
          tickerSnaps.unshift({ date: firstBuyDate, price: parseFloat(firstBuy.price_per_share) });
          tickerSnaps.sort((a, b) => a.date.localeCompare(b.date));
        }
      }

      if (tickerSnaps.length === 0) continue;

      // Compute % change from first snapshot
      const basePrice = tickerSnaps[0].price;
      series[ticker] = tickerSnaps.map(s => ({
        date: s.date,
        price: s.price,
        pct: basePrice > 0 ? parseFloat(((s.price - basePrice) / basePrice * 100).toFixed(2)) : 0
      }));
    }

    res.json({
      success: true,
      tickers: Object.keys(series),
      series,
      date_range: { start: effectiveStart, end: effectiveEnd }
    });
  } catch (err) {
    console.error('[Portfolio] performance error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to compute performance' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Annual Performance Goals
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/portfolio/annual-goal — get user's target return %
app.get('/api/portfolio/annual-goal', requireAuth, async (req, res) => {
  try {
    if (!await hasProAccess(req.userId)) return res.status(403).json({ success: false, error: 'Paid plan required' });
    const r = await pool.query('SELECT goal_pct FROM portfolio_annual_goals WHERE user_id = $1', [req.userId]);
    res.json({ success: true, goal_pct: r.rows.length ? parseFloat(r.rows[0].goal_pct) : 20.0 });
  } catch (err) {
    console.error('[Portfolio] annual-goal GET error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to fetch goal' });
  }
});

// PUT /api/portfolio/annual-goal — upsert user's target return %
app.put('/api/portfolio/annual-goal', requireAuth, async (req, res) => {
  try {
    if (!await hasProAccess(req.userId)) return res.status(403).json({ success: false, error: 'Paid plan required' });
    const { goal_pct } = req.body;
    if (goal_pct == null || isNaN(goal_pct)) return res.status(400).json({ success: false, error: 'goal_pct required' });
    const val = Math.max(0, Math.min(999, parseFloat(goal_pct)));
    await pool.query(`
      INSERT INTO portfolio_annual_goals (user_id, goal_pct, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (user_id) DO UPDATE SET goal_pct = EXCLUDED.goal_pct, updated_at = NOW()
    `, [req.userId, val]);
    res.json({ success: true, goal_pct: val });
  } catch (err) {
    console.error('[Portfolio] annual-goal PUT error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to save goal' });
  }
});

// GET /api/portfolio/annual-performance — full year-by-year table
// ?account_type=combined|ira|roth_ira|brokerage  (default: combined)
app.get('/api/portfolio/annual-performance', requireAuth, async (req, res) => {
  try {
    if (!await hasProAccess(req.userId)) return res.status(403).json({ success: false, error: 'Paid plan required' });

    const accountType = req.query.account_type || 'combined';
    const currentYear = new Date().getFullYear();

    // 1. Goal %
    const goalRow = await pool.query('SELECT goal_pct FROM portfolio_annual_goals WHERE user_id = $1', [req.userId]);
    const goalPct = goalRow.rows.length ? parseFloat(goalRow.rows[0].goal_pct) : 20.0;

    // 2. Account starting dates to determine earliest year
    const acctRows = await pool.query(
      'SELECT account_type, starting_value, starting_date FROM portfolio_accounts WHERE user_id = $1',
      [req.userId]
    );
    const acctMap = {};
    let earliestYear = currentYear;
    for (const a of acctRows.rows) {
      acctMap[a.account_type] = { starting_value: parseFloat(a.starting_value), starting_date: a.starting_date };
      const yr = new Date(a.starting_date).getFullYear();
      if (yr < earliestYear) earliestYear = yr;
    }

    // 3. Locked historical records
    const types = accountType === 'combined' ? ['ira', 'roth_ira', 'brokerage'] : [accountType];
    const recRows = await pool.query(
      `SELECT * FROM portfolio_annual_records WHERE user_id = $1 AND account_type = ANY($2) ORDER BY year, account_type`,
      [req.userId, types]
    );
    // Index by year → account_type
    const recMap = {}; // recMap[year][account_type] = record
    for (const r of recRows.rows) {
      if (!recMap[r.year]) recMap[r.year] = {};
      recMap[r.year][r.account_type] = r;
    }

    // 4. Current-year live data from holdings + transactions
    const yearStart = `${currentYear}-01-01`;
    const yearEnd   = `${currentYear}-12-31`;

    // Current holdings value per account
    const holdingsRows = await pool.query(
      `SELECT a.account_type,
              SUM(CASE WHEN t.transaction_type IN ('deposit','dividend','sto','interest','lending') THEN t.amount
                       WHEN t.transaction_type IN ('withdrawal','btc') THEN -t.amount
                       WHEN t.transaction_type = 'buy'  THEN -t.amount
                       WHEN t.transaction_type = 'sell' THEN t.amount
                       ELSE 0 END) AS cash_flow
       FROM portfolio_transactions t
       JOIN portfolio_accounts a ON a.id = t.account_id
       WHERE t.user_id = $1
       GROUP BY a.account_type`,
      [req.userId]
    );
    // Get total current value from holdings endpoint logic — simplified: use account starting + cash flow + equity value
    // We'll compute via the same approach as the holdings endpoint but summarised
    const holdingsSummary = await pool.query(
      `WITH tx AS (
         SELECT a.account_type,
                t.transaction_type,
                t.shares,
                t.amount,
                t.ticker
         FROM portfolio_transactions t
         JOIN portfolio_accounts a ON a.id = t.account_id
         WHERE t.user_id = $1
       ),
       equity AS (
         SELECT tx.account_type,
                SUM(CASE WHEN tx.transaction_type IN ('buy','transfer')  THEN tx.shares
                         WHEN tx.transaction_type = 'sell'               THEN -tx.shares
                         ELSE 0 END) AS total_shares,
                tx.ticker
         FROM tx GROUP BY tx.account_type, tx.ticker
       ),
       priced AS (
         SELECT e.account_type,
                e.total_shares * COALESCE(p.current_price, 0) AS equity_value
         FROM equity e
         LEFT JOIN portfolio_prices p ON p.user_id = $1 AND p.ticker = e.ticker
         WHERE e.total_shares > 0
       ),
       cash AS (
         SELECT tx.account_type,
                SUM(CASE WHEN tx.transaction_type IN ('deposit','dividend','sto','interest','lending') THEN tx.amount
                         WHEN tx.transaction_type IN ('withdrawal','btc','buy')                       THEN -tx.amount
                         WHEN tx.transaction_type = 'sell'                                            THEN tx.amount
                         ELSE 0 END) AS cash_balance
         FROM tx GROUP BY tx.account_type
       )
       SELECT
         COALESCE(priced.account_type, cash.account_type) AS account_type,
         COALESCE(SUM(priced.equity_value), 0) AS equity_value,
         COALESCE(MAX(cash.cash_balance), 0)   AS cash_balance
       FROM priced
       FULL OUTER JOIN cash ON cash.account_type = priced.account_type
       GROUP BY COALESCE(priced.account_type, cash.account_type)`,
      [req.userId]
    );

    // Live value map: account_type → {equity, cash, total}
    const liveValueMap = {};
    for (const a of acctRows.rows) {
      const sv = parseFloat(a.starting_value) || 0;
      const hs = holdingsSummary.rows.find(h => h.account_type === a.account_type);
      const equity = hs ? parseFloat(hs.equity_value) : 0;
      const cash   = hs ? parseFloat(hs.cash_balance)  : 0;
      liveValueMap[a.account_type] = { total: sv + cash + equity };
    }

    // Year-to-date deposits + withdrawals per account (current year only)
    const ytdTxRows = await pool.query(
      `SELECT a.account_type,
              SUM(CASE WHEN t.transaction_type = 'deposit'    THEN t.amount ELSE 0 END) AS deposits,
              SUM(CASE WHEN t.transaction_type = 'withdrawal' THEN t.amount ELSE 0 END) AS withdrawals
       FROM portfolio_transactions t
       JOIN portfolio_accounts a ON a.id = t.account_id
       WHERE t.user_id = $1
         AND t.transaction_date >= $2 AND t.transaction_date <= $3
       GROUP BY a.account_type`,
      [req.userId, yearStart, yearEnd]
    );
    const ytdMap = {};
    for (const t of ytdTxRows.rows) {
      ytdMap[t.account_type] = {
        deposits:    parseFloat(t.deposits)    || 0,
        withdrawals: parseFloat(t.withdrawals) || 0
      };
    }

    // 5. Build year rows
    const futureYears = 10;
    const endYear = currentYear + futureYears;
    const years = [];
    for (let y = earliestYear; y <= endYear; y++) years.push(y);

    // Helper: get last year's ending value for an account (for starting value chain)
    function getStartingValue(acctType, year) {
      // Check stored record from previous year
      if (recMap[year - 1] && recMap[year - 1][acctType]) {
        return parseFloat(recMap[year - 1][acctType].ending_value);
      }
      // Fall back to account starting_value if this is the first year
      if (acctMap[acctType]) {
        const acctStartYear = new Date(acctMap[acctType].starting_date).getFullYear();
        if (year === acctStartYear || year <= acctStartYear) {
          return parseFloat(acctMap[acctType].starting_value);
        }
      }
      return 0;
    }

    // For current year, starting value = last year's end OR account starting_value
    function getCurrentYearStart(acctType) {
      if (recMap[currentYear - 1] && recMap[currentYear - 1][acctType]) {
        return parseFloat(recMap[currentYear - 1][acctType].ending_value);
      }
      return parseFloat((acctMap[acctType] || {}).starting_value) || 0;
    }

    // Build combined or single-account rows
    const result = [];

    for (const year of years) {
      if (accountType === 'combined') {
        // Sum all 3 accounts
        let startTotal = 0, depositTotal = 0, withdrawalTotal = 0, endTotal = 0;
        let isPast = year < currentYear, isCurrent = year === currentYear, isFuture = year > currentYear;

        if (isPast) {
          for (const at of ['ira', 'roth_ira', 'brokerage']) {
            const rec = recMap[year] && recMap[year][at];
            if (rec) {
              startTotal      += parseFloat(rec.starting_value);
              depositTotal    += parseFloat(rec.deposits);
              withdrawalTotal += parseFloat(rec.withdrawals);
              endTotal        += parseFloat(rec.ending_value);
            }
          }
          if (startTotal === 0 && endTotal === 0) continue; // skip empty past years
        } else if (isCurrent) {
          for (const at of ['ira', 'roth_ira', 'brokerage']) {
            startTotal      += getCurrentYearStart(at);
            depositTotal    += (ytdMap[at] || {}).deposits    || 0;
            withdrawalTotal += (ytdMap[at] || {}).withdrawals || 0;
            endTotal        += (liveValueMap[at] || {}).total || 0;
          }
        } else {
          // Future: project from previous year ending
          let prevEndTotal = 0;
          for (const at of ['ira', 'roth_ira', 'brokerage']) {
            prevEndTotal += getProjectedEnd(at, year - 1, currentYear, goalPct, recMap, liveValueMap, ytdMap, acctMap);
          }
          startTotal = prevEndTotal;
          depositTotal = 0; withdrawalTotal = 0;
          endTotal = startTotal * (1 + goalPct / 100);
        }

        const gain       = endTotal - startTotal + withdrawalTotal - depositTotal;
        const gainPct    = startTotal > 0 ? (gain / startTotal) * 100 : 0;
        const goalEnd    = startTotal * (1 + goalPct / 100) + depositTotal - withdrawalTotal;
        const onTrack    = isFuture ? true : gainPct >= goalPct;

        result.push({
          year,
          account_type: 'combined',
          starting_value:  startTotal,
          deposits:        depositTotal,
          withdrawals:     withdrawalTotal,
          ending_value:    endTotal,
          gain_loss:       gain,
          gain_loss_pct:   gainPct,
          goal_end_value:  goalEnd,
          on_track:        onTrack,
          is_current:      isCurrent,
          is_future:       isFuture,
          is_locked:       isPast,
          records:         recMap[year] || null
        });
      } else {
        // Single account
        const at = accountType;
        let startVal, deposits, withdrawals, endVal;
        let isPast = year < currentYear, isCurrent = year === currentYear, isFuture = year > currentYear;

        if (isPast) {
          const rec = recMap[year] && recMap[year][at];
          if (!rec) continue; // skip years without data
          startVal    = parseFloat(rec.starting_value);
          deposits    = parseFloat(rec.deposits);
          withdrawals = parseFloat(rec.withdrawals);
          endVal      = parseFloat(rec.ending_value);
        } else if (isCurrent) {
          startVal    = getCurrentYearStart(at);
          deposits    = (ytdMap[at] || {}).deposits    || 0;
          withdrawals = (ytdMap[at] || {}).withdrawals || 0;
          endVal      = (liveValueMap[at] || {}).total || 0;
        } else {
          // Projected
          const prevEnd = getProjectedEnd(at, year - 1, currentYear, goalPct, recMap, liveValueMap, ytdMap, acctMap);
          startVal    = prevEnd;
          deposits    = 0; withdrawals = 0;
          endVal      = startVal * (1 + goalPct / 100);
        }

        const gain    = endVal - startVal + withdrawals - deposits;
        const gainPct = startVal > 0 ? (gain / startVal) * 100 : 0;
        const goalEnd = startVal * (1 + goalPct / 100) + deposits - withdrawals;
        const onTrack = isFuture ? true : gainPct >= goalPct;

        result.push({
          year,
          account_type:    at,
          starting_value:  startVal,
          deposits,
          withdrawals,
          ending_value:    endVal,
          gain_loss:       gain,
          gain_loss_pct:   gainPct,
          goal_end_value:  goalEnd,
          on_track:        onTrack,
          is_current:      isCurrent,
          is_future:       isFuture,
          is_locked:       isPast,
          record_id:       recMap[year] && recMap[year][at] ? recMap[year][at].id : null
        });
      }
    }

    res.json({ success: true, rows: result, goal_pct: goalPct });
  } catch (err) {
    console.error('[Portfolio] annual-performance error:', err.message, err.stack);
    res.status(500).json({ success: false, error: 'Failed to compute annual performance' });
  }
});

// Helper: get projected end value for an account in a given year
function getProjectedEnd(acctType, year, currentYear, goalPct, recMap, liveValueMap, ytdMap, acctMap) {
  if (year < currentYear) {
    const rec = recMap[year] && recMap[year][acctType];
    if (rec) return parseFloat(rec.ending_value);
    return 0;
  }
  if (year === currentYear) {
    return (liveValueMap[acctType] || {}).total || 0;
  }
  // Recurse for future
  const prevEnd = getProjectedEnd(acctType, year - 1, currentYear, goalPct, recMap, liveValueMap, ytdMap, acctMap);
  return prevEnd * (1 + goalPct / 100);
}

// POST /api/portfolio/annual-records — save/upsert a historical year record
app.post('/api/portfolio/annual-records', requireAuth, async (req, res) => {
  try {
    if (!await hasProAccess(req.userId)) return res.status(403).json({ success: false, error: 'Paid plan required' });
    const { account_type, year, starting_value, deposits, withdrawals, ending_value, notes } = req.body;
    if (!account_type || !year) return res.status(400).json({ success: false, error: 'account_type and year required' });
    const validTypes = ['ira', 'roth_ira', 'brokerage'];
    if (!validTypes.includes(account_type)) return res.status(400).json({ success: false, error: 'Invalid account_type' });

    const r = await pool.query(`
      INSERT INTO portfolio_annual_records
        (user_id, account_type, year, starting_value, deposits, withdrawals, ending_value, notes, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
      ON CONFLICT (user_id, account_type, year) DO UPDATE SET
        starting_value = EXCLUDED.starting_value,
        deposits       = EXCLUDED.deposits,
        withdrawals    = EXCLUDED.withdrawals,
        ending_value   = EXCLUDED.ending_value,
        notes          = EXCLUDED.notes,
        updated_at     = NOW()
      RETURNING *
    `, [req.userId, account_type, parseInt(year),
        parseFloat(starting_value) || 0, parseFloat(deposits) || 0,
        parseFloat(withdrawals) || 0, parseFloat(ending_value) || 0,
        notes || null]);

    res.json({ success: true, record: r.rows[0] });
  } catch (err) {
    console.error('[Portfolio] annual-records POST error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to save record' });
  }
});

// DELETE /api/portfolio/annual-records/:id — remove a historical record
app.delete('/api/portfolio/annual-records/:id', requireAuth, async (req, res) => {
  try {
    if (!await hasProAccess(req.userId)) return res.status(403).json({ success: false, error: 'Paid plan required' });
    await pool.query('DELETE FROM portfolio_annual_records WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
    res.json({ success: true });
  } catch (err) {
    console.error('[Portfolio] annual-records DELETE error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete record' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Custom Payment Methods
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/payment-methods/custom — list user's custom payment methods
app.get('/api/payment-methods/custom', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, created_at FROM custom_payment_methods WHERE user_id = $1 ORDER BY name ASC',
      [req.userId]
    );
    res.json({ success: true, payment_methods: result.rows });
  } catch (err) {
    console.error('[PaymentMethods] GET error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load payment methods' });
  }
});

// POST /api/payment-methods/custom — create a custom payment method
app.post('/api/payment-methods/custom', requireAuth, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Name is required' });
    }
    const trimmed = name.trim();
    if (trimmed.length > 100) {
      return res.status(400).json({ success: false, error: 'Name must be 100 characters or less' });
    }
    const result = await pool.query(
      'INSERT INTO custom_payment_methods (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id, name, created_at',
      [req.userId, trimmed]
    );
    res.json({ success: true, payment_method: result.rows[0] });
  } catch (err) {
    console.error('[PaymentMethods] POST error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to create payment method' });
  }
});

// PUT /api/payment-methods/custom/:id — rename a custom payment method
app.put('/api/payment-methods/custom/:id', requireAuth, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Name is required' });
    }
    const trimmed = name.trim();
    if (trimmed.length > 100) {
      return res.status(400).json({ success: false, error: 'Name must be 100 characters or less' });
    }
    const result = await pool.query(
      'UPDATE custom_payment_methods SET name = $1 WHERE id = $2 AND user_id = $3 RETURNING id, name',
      [trimmed, req.params.id, req.userId]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, error: 'Payment method not found' });
    }
    res.json({ success: true, payment_method: result.rows[0] });
  } catch (err) {
    console.error('[PaymentMethods] PUT error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to update payment method' });
  }
});

// DELETE /api/payment-methods/custom/:id — delete a custom payment method
app.delete('/api/payment-methods/custom/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM custom_payment_methods WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.userId]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, error: 'Payment method not found' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('[PaymentMethods] DELETE error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to delete payment method' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
//  JUNIOR REVOLUTIONARIES — Child Command Console, Missions & Family Panel
// ═══════════════════════════════════════════════════════════════════════════

// Level thresholds (XP required to *reach* each level)
const JR_LEVEL_THRESHOLDS = [0, 0, 100, 300, 600, 1000, 1500];
const JR_LEVEL_NAMES      = ['', 'Recruit', 'Cadet', 'Specialist', 'Sergeant', 'Commander', 'General'];
const JR_LEVEL_EMOJIS     = ['', '🏕️', '⛺', '🗼', '🏯', '🏰', '🏰'];
const JR_FORTRESS_NAMES   = ['', 'Base Camp', 'Forward Outpost', 'Watchtower', 'Border Fort', 'Fortress', 'Grand Citadel'];

function calcJrLevel(xp) {
  let lv = 1;
  for (let i = 2; i <= 6; i++) { if (xp >= JR_LEVEL_THRESHOLDS[i]) lv = i; }
  return lv;
}
function xpToNextLevel(xp, lv) {
  if (lv >= 6) return { needed: 0, progress: 0, pct: 100 };
  const next = JR_LEVEL_THRESHOLDS[lv + 1];
  const prev = JR_LEVEL_THRESHOLDS[lv];
  return { needed: next - prev, progress: xp - prev, pct: Math.min(100, Math.floor(((xp - prev) / (next - prev)) * 100)) };
}
function genAccessCode() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length: 12 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

// Badge definitions
const BADGE_DEFS = [
  { key: 'first_mission',     name: 'First Mission',    emoji: '🎯', desc: 'Complete your very first mission' },
  { key: 'on_fire',           name: 'On Fire',          emoji: '🔥', desc: 'Complete 3 missions in a row' },
  { key: 'speed_demon',       name: 'Speed Demon',      emoji: '⚡', desc: 'Complete a mission quickly' },
  { key: 'champion',          name: 'Champion',         emoji: '🏆', desc: 'Reach Specialist rank (Level 3)' },
  { key: 'money_mind',        name: 'Money Mind',       emoji: '💰', desc: 'Complete 5 money-related missions' },
  { key: 'fortress_builder',  name: 'Fortress Builder', emoji: '🏰', desc: 'Reach the highest rank: General' },
  { key: 'star_cadet',        name: 'Star Cadet',       emoji: '⭐', desc: 'Complete 10 missions total' },
  { key: 'legend',            name: 'Legend',           emoji: '🌟', desc: 'Complete 25 missions total' },
  { key: 'quick_learner',     name: 'Quick Learner',    emoji: '📚', desc: 'Unlock 3 Knowledge Vault entries' },
  { key: 'dedicated',         name: 'Dedicated',        emoji: '💪', desc: 'Maintain a 5-mission streak' },
];

async function checkAndAwardBadges(kid_id) {
  try {
    const kid    = (await pool.query('SELECT * FROM junior_profiles WHERE id = $1', [kid_id])).rows[0];
    if (!kid) return [];
    const done   = parseInt((await pool.query("SELECT COUNT(*) as n FROM apprentice_missions WHERE kid_id = $1 AND status = 'completed'", [kid_id])).rows[0].n);
    const earned = new Set((await pool.query('SELECT badge_key FROM junior_badges WHERE kid_id = $1', [kid_id])).rows.map(r => r.badge_key));
    const toAward = [];
    const tryBadge = (key) => { if (!earned.has(key)) toAward.push(key); };
    const lv = calcJrLevel(kid.xp);
    if (done >= 1)  tryBadge('first_mission');
    if (done >= 10) tryBadge('star_cadet');
    if (done >= 25) tryBadge('legend');
    if (lv >= 3) tryBadge('champion');
    if (lv >= 6) tryBadge('fortress_builder');
    if (kid.current_streak >= 5) tryBadge('dedicated');
    const moneyCount = parseInt((await pool.query(
      "SELECT COUNT(*) as n FROM apprentice_missions WHERE kid_id = $1 AND status = 'completed' AND (title ILIKE '%money%' OR title ILIKE '%save%' OR title ILIKE '%budget%' OR title ILIKE '%spend%')",
      [kid_id]
    )).rows[0].n);
    if (moneyCount >= 5) tryBadge('money_mind');
    const vaultCount = parseInt((await pool.query(
      'SELECT COUNT(*) as n FROM knowledge_vault_entries WHERE parent_user_id = $1 AND level_required <= $2',
      [kid.parent_user_id, lv]
    )).rows[0].n);
    if (vaultCount >= 3) tryBadge('quick_learner');
    for (const key of toAward) {
      const def = BADGE_DEFS.find(b => b.key === key);
      if (!def) continue;
      await pool.query(
        'INSERT INTO junior_badges (kid_id, badge_key, badge_name, badge_emoji) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [kid_id, key, def.name, def.emoji]
      );
    }
    return toAward;
  } catch (err) {
    console.error('[Junior] checkAndAwardBadges error:', err.message);
    return [];
  }
}

// ─── Page routes ───────────────────────────────────────────────────────────
app.get('/junior-command', (req, res) => {
  res.sendFile(__dirname + '/public/junior-command.html');
});
app.get('/junior-parent', (req, res) => {
  res.sendFile(__dirname + '/public/junior-parent.html');
});

// ─── PARENT ROUTES (requireAuth) ──────────────────────────────────────────

// GET /api/junior/profiles — list parent's children
app.get('/api/junior/profiles', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT * FROM junior_profiles WHERE parent_user_id = $1 ORDER BY created_at ASC',
      [req.userId]
    );
    res.json({ profiles: r.rows });
  } catch (err) {
    console.error('[Junior] GET profiles:', err.message);
    res.status(500).json({ error: 'Failed to load profiles' });
  }
});

// POST /api/junior/profiles — create child profile
app.post('/api/junior/profiles', requireAuth, async (req, res) => {
  try {
    const { name, avatar_emoji = '🧒' } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });
    const code = genAccessCode();
    const r = await pool.query(
      'INSERT INTO junior_profiles (parent_user_id, name, avatar_emoji, access_code) VALUES ($1,$2,$3,$4) RETURNING *',
      [req.userId, name.trim(), avatar_emoji, code]
    );
    const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
    res.json({ profile: r.rows[0], share_url: `${appUrl}/junior-command?child=${r.rows[0].id}&code=${code}` });
  } catch (err) {
    console.error('[Junior] POST profiles:', err.message);
    res.status(500).json({ error: 'Failed to create profile' });
  }
});

// PUT /api/junior/profiles/:id — update child profile
app.put('/api/junior/profiles/:id', requireAuth, async (req, res) => {
  try {
    const { name, avatar_emoji } = req.body;
    const r = await pool.query(
      'UPDATE junior_profiles SET name = COALESCE($1, name), avatar_emoji = COALESCE($2, avatar_emoji), updated_at = NOW() WHERE id = $3 AND parent_user_id = $4 RETURNING *',
      [name, avatar_emoji, req.params.id, req.userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Profile not found' });
    res.json({ profile: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// DELETE /api/junior/profiles/:id — delete child profile
app.delete('/api/junior/profiles/:id', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'DELETE FROM junior_profiles WHERE id = $1 AND parent_user_id = $2 RETURNING id',
      [req.params.id, req.userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Profile not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete profile' });
  }
});

// GET /api/junior/family-progress — full family dashboard for parent
app.get('/api/junior/family-progress', requireAuth, async (req, res) => {
  try {
    const kids = (await pool.query('SELECT * FROM junior_profiles WHERE parent_user_id = $1 ORDER BY created_at ASC', [req.userId])).rows;
    const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
    const result = [];
    for (const k of kids) {
      const missions  = (await pool.query("SELECT * FROM apprentice_missions WHERE kid_id = $1 ORDER BY created_at DESC LIMIT 20", [k.id])).rows;
      const badges    = (await pool.query('SELECT * FROM junior_badges WHERE kid_id = $1', [k.id])).rows;
      const total     = missions.length;
      const completed = missions.filter(m => m.status === 'completed').length;
      const pending   = missions.filter(m => m.status === 'pending_confirm').length;
      const active    = missions.filter(m => m.status === 'active').length;
      const lv        = calcJrLevel(k.xp);
      result.push({
        ...k,
        level: lv,
        level_name: JR_LEVEL_NAMES[lv],
        level_emoji: JR_LEVEL_EMOJIS[lv],
        fortress_name: JR_FORTRESS_NAMES[lv],
        next_xp: xpToNextLevel(k.xp, lv),
        missions_summary: { total, completed, pending, active },
        completion_rate: total ? Math.round((completed / total) * 100) : 0,
        badges,
        recent_missions: missions.slice(0, 5),
        share_url: `${appUrl}/junior-command?child=${k.id}&code=${k.access_code}`
      });
    }
    res.json({ children: result, kids: result });
  } catch (err) {
    console.error('[Junior] GET family-progress:', err.message);
    res.status(500).json({ error: 'Failed to load family progress' });
  }
});

// GET /api/junior/missions/pending-confirmations
app.get('/api/junior/missions/pending-confirmations', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT am.*, jp.name AS child_name, jp.name AS kid_name, jp.avatar_emoji
       FROM apprentice_missions am
       JOIN junior_profiles jp ON jp.id = am.kid_id
       WHERE am.parent_user_id = $1 AND am.status = 'pending_confirm'
       ORDER BY am.created_at DESC`,
      [req.userId]
    );
    res.json({ missions: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load pending confirmations' });
  }
});

// POST /api/junior/missions — assign mission to child
app.post('/api/junior/missions', requireAuth, async (req, res) => {
  try {
    const child_id = req.body.child_id || req.body.kid_id;
    const { title, description, xp_reward = 50, mission_type = 'real_world' } = req.body;
    if (!child_id || !title?.trim()) return res.status(400).json({ error: 'child_id and title required' });
    const child = (await pool.query('SELECT id FROM junior_profiles WHERE id = $1 AND parent_user_id = $2', [child_id, req.userId])).rows[0];
    if (!child) return res.status(404).json({ error: 'Child profile not found' });
    const r = await pool.query(
      'INSERT INTO apprentice_missions (kid_id, parent_user_id, title, description, xp_reward, mission_type) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [child_id, req.userId, title.trim(), description || null, parseInt(xp_reward) || 50, mission_type]
    );
    res.json({ mission: r.rows[0] });
  } catch (err) {
    console.error('[Junior] POST missions:', err.message);
    res.status(500).json({ error: 'Failed to create mission' });
  }
});

// PUT /api/junior/missions/:id/confirm — parent confirms or rejects
app.put('/api/junior/missions/:id/confirm', requireAuth, async (req, res) => {
  try {
    const { action = 'approve', notes } = req.body;
    const mission = (await pool.query(
      'SELECT * FROM apprentice_missions WHERE id = $1 AND parent_user_id = $2',
      [req.params.id, req.userId]
    )).rows[0];
    if (!mission) return res.status(404).json({ error: 'Mission not found' });
    if (action === 'approve') {
      await pool.query(
        "UPDATE apprentice_missions SET status = 'completed', completed_at = NOW(), notes = $1 WHERE id = $2",
        [notes || null, req.params.id]
      );
      const updKid = (await pool.query(
        'UPDATE junior_profiles SET xp = xp + $1, last_activity = CURRENT_DATE, current_streak = current_streak + 1, updated_at = NOW() WHERE id = $2 RETURNING *',
        [mission.xp_reward, mission.kid_id]
      )).rows[0];
      const newLevel = calcJrLevel(updKid.xp);
      if (newLevel !== updKid.level) {
        await pool.query('UPDATE junior_profiles SET level = $1 WHERE id = $2', [newLevel, updKid.id]);
      }
      const newBadges = await checkAndAwardBadges(mission.kid_id);
      res.json({ success: true, xp_awarded: mission.xp_reward, new_level: newLevel, new_badges: newBadges });
    } else {
      await pool.query("UPDATE apprentice_missions SET status = 'active', notes = $1 WHERE id = $2", [notes || null, req.params.id]);
      res.json({ success: true, action: 'returned_to_active' });
    }
  } catch (err) {
    console.error('[Junior] PUT missions confirm:', err.message);
    res.status(500).json({ error: 'Failed to confirm mission' });
  }
});

// DELETE /api/junior/missions/:id
app.delete('/api/junior/missions/:id', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'DELETE FROM apprentice_missions WHERE id = $1 AND parent_user_id = $2 RETURNING id',
      [req.params.id, req.userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Mission not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete mission' });
  }
});

// GET /api/junior/mission-templates
app.get('/api/junior/mission-templates', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT * FROM mission_templates WHERE user_id IS NULL OR user_id = $1 ORDER BY is_default DESC, title ASC',
      [req.userId]
    );
    res.json({ templates: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load templates' });
  }
});

// ─── KNOWLEDGE VAULT (Parent) ─────────────────────────────────────────────
app.get('/api/junior/vault', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT * FROM knowledge_vault_entries WHERE parent_user_id = $1 ORDER BY level_required ASC, created_at DESC',
      [req.userId]
    );
    res.json({ entries: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load vault' });
  }
});

app.post('/api/junior/vault', requireAuth, async (req, res) => {
  try {
    const { title, content, level_required = 1, emoji = '📖' } = req.body;
    if (!title?.trim() || !content?.trim()) return res.status(400).json({ error: 'Title and content required' });
    const r = await pool.query(
      'INSERT INTO knowledge_vault_entries (parent_user_id, title, content, level_required, emoji) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [req.userId, title.trim(), content.trim(), parseInt(level_required) || 1, emoji]
    );
    res.json({ entry: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save vault entry' });
  }
});

app.delete('/api/junior/vault/:id', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'DELETE FROM knowledge_vault_entries WHERE id = $1 AND parent_user_id = $2 RETURNING id',
      [req.params.id, req.userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Entry not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete vault entry' });
  }
});

// ─── CHILD ROUTES (access_code based, no JWT required) ───────────────────

// GET /api/junior/child-dashboard (alias: /kid-dashboard)
async function juniorChildDashboard(req, res) {
  try {
    const child_id = req.query.child_id || req.query.kid_id || req.query.child || req.query.kid;
    const { code } = req.query;
    if (!child_id || !code) return res.status(400).json({ error: 'child_id and code required' });
    const kidRow = (await pool.query('SELECT * FROM junior_profiles WHERE id = $1 AND access_code = $2', [child_id, code])).rows[0];
    if (!kidRow) return res.status(403).json({ error: 'Invalid access' });
    const lv     = calcJrLevel(kidRow.xp);
    if (lv !== kidRow.level) {
      await pool.query('UPDATE junior_profiles SET level = $1 WHERE id = $2', [lv, child_id]);
      kidRow.level = lv;
    }
    const missions  = (await pool.query("SELECT * FROM apprentice_missions WHERE kid_id = $1 ORDER BY created_at DESC", [child_id])).rows;
    const badges    = (await pool.query('SELECT * FROM junior_badges WHERE kid_id = $1 ORDER BY earned_at ASC', [child_id])).rows;
    const earnedKeys = new Set(badges.map(b => b.badge_key));
    const allBadges  = BADGE_DEFS.map(b => ({ ...b, earned: earnedKeys.has(b.key), earned_at: badges.find(x => x.badge_key === b.key)?.earned_at || null }));
    const vaultRows  = (await pool.query(
      'SELECT id, title, emoji, level_required, created_at FROM knowledge_vault_entries WHERE parent_user_id = $1 ORDER BY level_required ASC, created_at DESC',
      [kidRow.parent_user_id]
    )).rows;
    const profile = {
      ...kidRow,
      level: lv,
      level_name: JR_LEVEL_NAMES[lv],
      level_emoji: JR_LEVEL_EMOJIS[lv],
      fortress_name: JR_FORTRESS_NAMES[lv],
      next_xp: xpToNextLevel(kidRow.xp, lv)
    };
    res.json({
      child: profile,
      kid: profile, // legacy alias
      missions: {
        active:    missions.filter(m => m.status === 'active'),
        pending:   missions.filter(m => m.status === 'pending_confirm'),
        completed: missions.filter(m => m.status === 'completed'),
      },
      badges: allBadges,
      vault: vaultRows.map(e => ({ ...e, locked: e.level_required > lv }))
    });
  } catch (err) {
    console.error('[Junior] GET child-dashboard:', err.message);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
}
app.get('/api/junior/child-dashboard', juniorChildDashboard);
app.get('/api/junior/kid-dashboard', juniorChildDashboard);

// GET /api/junior/vault-entry/:id — child reads unlocked vault entry
app.get('/api/junior/vault-entry/:id', async (req, res) => {
  try {
    const child_id = req.query.child_id || req.query.kid_id || req.query.child || req.query.kid;
    const { code } = req.query;
    const kidRow = (await pool.query('SELECT * FROM junior_profiles WHERE id = $1 AND access_code = $2', [child_id, code])).rows[0];
    if (!kidRow) return res.status(403).json({ error: 'Invalid access' });
    const lv = calcJrLevel(kidRow.xp);
    const entry = (await pool.query(
      'SELECT * FROM knowledge_vault_entries WHERE id = $1 AND parent_user_id = $2',
      [req.params.id, kidRow.parent_user_id]
    )).rows[0];
    if (!entry) return res.status(404).json({ error: 'Entry not found' });
    if (entry.level_required > lv) return res.status(403).json({ error: 'Level too low', required: entry.level_required, current: lv });
    res.json({ entry });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load vault entry' });
  }
});

// POST /api/junior/missions/:id/request-confirm — child requests parent confirmation
app.post('/api/junior/missions/:id/request-confirm', async (req, res) => {
  try {
    const child_id = req.body.child_id || req.body.kid_id;
    const { code } = req.body;
    if (!child_id || !code) return res.status(400).json({ error: 'child_id and code required' });
    const kidRow = (await pool.query('SELECT * FROM junior_profiles WHERE id = $1 AND access_code = $2', [child_id, code])).rows[0];
    if (!kidRow) return res.status(403).json({ error: 'Invalid access' });
    const mission = (await pool.query(
      "SELECT * FROM apprentice_missions WHERE id = $1 AND kid_id = $2 AND status = 'active'",
      [req.params.id, child_id]
    )).rows[0];
    if (!mission) return res.status(404).json({ error: 'Active mission not found' });
    await pool.query("UPDATE apprentice_missions SET status = 'pending_confirm' WHERE id = $1", [req.params.id]);
    res.json({ success: true, message: 'Confirmation request sent!' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to request confirmation' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════
//  TFR ENGAGEMENT SYSTEM — Command Console, Rank/XP, Leak Detector, Micro-Wins
// ══════════════════════════════════════════════════════════════════════════════

const TFR_RANKS = [
  { level: 1,  name: 'THE INITIATE',   phase: 1, xp_required: 0     },
  { level: 2,  name: 'THE SCOUT',      phase: 1, xp_required: 100   },
  { level: 3,  name: 'THE TACTICIAN',  phase: 1, xp_required: 300   },
  { level: 4,  name: 'THE DISRUPTOR',  phase: 2, xp_required: 600   },
  { level: 5,  name: 'THE INSURGENT',  phase: 2, xp_required: 1000  },
  { level: 6,  name: 'THE COMMANDER',  phase: 2, xp_required: 1600  },
  { level: 7,  name: 'THE STRATEGIST', phase: 3, xp_required: 2400  },
  { level: 8,  name: 'THE ARCHITECT',  phase: 3, xp_required: 3400  },
  { level: 9,  name: 'THE MARSHAL',    phase: 3, xp_required: 4600  },
  { level: 10, name: 'THE LIBERATOR',  phase: 4, xp_required: 6000  },
  { level: 11, name: 'THE VANGUARD',   phase: 4, xp_required: 8000  },
  { level: 12, name: 'THE SOVEREIGN',  phase: 4, xp_required: 10500 },
];

const TFR_PHASE_NAMES = { 1: 'RESISTANCE', 2: 'UPRISING', 3: 'EXPANSION', 4: 'LIBERATION' };

const TFR_PHASE_THEMES = {
  1: { accent: '#cd7f32', accent2: '#e8a857', label: 'bronze',   bg: 'rgba(205,127,50,0.12)' },
  2: { accent: '#a8b8c8', accent2: '#d4e1ec', label: 'silver',   bg: 'rgba(168,184,200,0.12)' },
  3: { accent: '#c9a227', accent2: '#e8c96a', label: 'gold',     bg: 'rgba(201,162,39,0.12)' },
  4: { accent: '#e5e4e2', accent2: '#f0f0f0', label: 'platinum', bg: 'rgba(229,228,226,0.12)' },
};

function tfrCalcLevel(xp) {
  let lvl = 1;
  for (let i = TFR_RANKS.length - 1; i >= 0; i--) {
    if (xp >= TFR_RANKS[i].xp_required) { lvl = TFR_RANKS[i].level; break; }
  }
  return lvl;
}

function tfrXpToNext(xp, level) {
  const next = TFR_RANKS.find(r => r.level === level + 1);
  if (!next) return 0;
  return next.xp_required - xp;
}

// ── Timezone-aware date helpers for daily check-in ────────────────────────
function getUserLocalDate(timezone) {
  // Returns the user's local date as "YYYY-MM-DD" using their IANA timezone.
  // Falls back to UTC if timezone is missing or invalid.
  try {
    if (!timezone) throw new Error('no tz');
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
    });
    return formatter.format(new Date()); // "2026-04-12"
  } catch {
    return new Date().toISOString().split('T')[0];
  }
}

function getUserLocalYesterday(timezone) {
  try {
    if (!timezone) throw new Error('no tz');
    const now = new Date();
    const yesterday = new Date(now.getTime() - 86400000);
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
    });
    return formatter.format(yesterday);
  } catch {
    return new Date(Date.now() - 86400000).toISOString().split('T')[0];
  }
}

function isValidTimezone(tz) {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch { return false; }
}

async function tfrEnsureStats(userId, client) {
  const existing = (await client.query(
    'SELECT * FROM tfr_user_stats WHERE user_id = $1', [userId]
  )).rows[0];
  if (existing) return existing;
  const deadline = new Date(Date.now() + 48 * 60 * 60 * 1000);
  const row = (await client.query(`
    INSERT INTO tfr_user_stats (user_id, first_blood_deadline)
    VALUES ($1, $2)
    ON CONFLICT (user_id) DO UPDATE SET updated_at = NOW()
    RETURNING *
  `, [userId, deadline])).rows[0];
  return row;
}

async function tfrAwardXp(userId, source, description, baseXp, client) {
  const stats = (await client.query('SELECT * FROM tfr_user_stats WHERE user_id = $1', [userId])).rows[0];
  if (!stats) return { xp: baseXp, level: 1, leveled_up: false };
  const streak = stats.streak_days || 0;
  const multiplier = streak >= 3 ? 1.5 : 1.0;
  const earned = Math.round(baseXp * multiplier);
  const prevLevel = tfrCalcLevel(stats.xp);
  const newXp = stats.xp + earned;
  const newLevel = tfrCalcLevel(newXp);
  const leveledUp = newLevel > prevLevel;
  const prevPhase = TFR_RANKS.find(r => r.level === prevLevel)?.phase || 1;
  const newPhase = TFR_RANKS.find(r => r.level === newLevel)?.phase || 1;
  const phaseUp = newPhase > prevPhase;
  const prestige = newLevel >= 12;
  await client.query(`
    UPDATE tfr_user_stats
    SET xp = $1, level = $2, phase = $3, prestige = $4, updated_at = NOW()
    WHERE user_id = $5
  `, [newXp, newLevel, newPhase, prestige, userId]);
  await client.query(`
    INSERT INTO tfr_xp_events (user_id, xp_earned, multiplier, source, description)
    VALUES ($1, $2, $3, $4, $5)
  `, [userId, earned, multiplier, source, description]);
  return { xp: newXp, level: newLevel, xp_earned: earned, multiplier, leveled_up: leveledUp, phase_up: phaseUp, new_rank: TFR_RANKS.find(r => r.level === newLevel) };
}

// [Phase5] TFR routes → routes/gamification.js


















































































































































































































































































































































































































































































































// GET /knowledge-vault — serve the knowledge vault page
app.get('/knowledge-vault', optionalAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'knowledge-vault.html'));
});

// GET /api/knowledge-vault/content — returns level-gated content for current user
app.get('/api/knowledge-vault/content', requireAuth, async (req, res) => {
  try {
    const isPro = await hasProAccess(req.userId);
    const isBusiness = await hasBusinessAccess(req.userId);
    const isElite = await hasEliteAccess(req.userId);
    const isSovereign = await hasSovereignAccess(req.userId);

    // Content library — gated by tier_band
    const VAULT_CONTENT = [
      // ── FREE (L1-3) ──────────────────────────────────────────────────────
      { id: 'f1', tier: 'free', title: 'The FACTS Method: Your Financial Foundation', type: 'guide', icon: '📋', desc: 'Master zero-based budgeting — allocate every dollar before you spend it.', tags: ['budgeting','foundational'], read_time: '12 min' },
      { id: 'f2', tier: 'free', title: 'Day Zero: Your Debt Baseline Snapshot', type: 'guide', icon: '🗂️', desc: 'Understand exactly where you stand financially before charting a new course.', tags: ['debt','foundational'], read_time: '8 min' },
      { id: 'f3', tier: 'free', title: 'The 4 Phases of Financial Revolution', type: 'guide', icon: '⚔️', desc: 'Resistance → Uprising → Expansion → Liberation. Know the path ahead.', tags: ['strategy','phases'], read_time: '10 min' },
      { id: 'f4', tier: 'free', title: 'Phantom Charges: The Silent Budget Killers', type: 'guide', icon: '👻', desc: 'How to find and eliminate the recurring charges draining your account.', tags: ['leaks','budgeting'], read_time: '6 min' },
      { id: 'f5', tier: 'free', title: 'The XP System: Gamify Your Finances', type: 'guide', icon: '🎖️', desc: 'How the TFR Engagement System works and how to maximize your XP.', tags: ['gamification','levels'], read_time: '5 min' },
      { id: 'f6', tier: 'free', title: 'Emergency Fund Protocol', type: 'guide', icon: '🛡️', desc: 'Build your financial defense layer before going on financial offense.', tags: ['savings','foundational'], read_time: '9 min' },

      // ── PRO (L4-6) ───────────────────────────────────────────────────────
      { id: 'p1', tier: 'pro', title: 'Advanced Debt Payoff: Avalanche vs. Velocity', type: 'strategy', icon: '💥', desc: 'The mathematical case for interest rate ordering vs. the psychological case for quick wins.', tags: ['debt','advanced'], read_time: '15 min' },
      { id: 'p2', tier: 'pro', title: 'Credit Score Architecture', type: 'strategy', icon: '📊', desc: 'Understand your credit score components and build a systematic improvement plan.', tags: ['credit','advanced'], read_time: '18 min' },
      { id: 'p3', tier: 'pro', title: 'SDIRA Wealth Hub: Self-Directed IRA Basics', type: 'strategy', icon: '🏛️', desc: 'How to use an SDIRA to invest in real estate, private equity, and more inside a tax-advantaged account.', tags: ['investing','retirement'], read_time: '22 min' },
      { id: 'p4', tier: 'pro', title: 'The Automation Playbook', type: 'strategy', icon: '⚡', desc: 'Automate savings, debt payoff, and investment contributions to remove willpower from the equation.', tags: ['automation','systems'], read_time: '12 min' },
      { id: 'p5', tier: 'pro', title: 'Reading Your Credit Report: Day Zero Analysis', type: 'guide', icon: '🔍', desc: 'A line-by-line breakdown of what your credit report reveals and what actions to take.', tags: ['credit','debt'], read_time: '20 min' },
      { id: 'p6', tier: 'pro', title: 'Debt Consolidation: When It Makes Sense', type: 'strategy', icon: '🔀', desc: 'The conditions under which consolidating debt accelerates payoff vs. when it extends it.', tags: ['debt','advanced'], read_time: '14 min' },

      // ── BUSINESS (L7-9) ──────────────────────────────────────────────────
      { id: 'b1', tier: 'business', title: 'Profit First: The Business Allocation Framework', type: 'masterclass', icon: '💼', desc: 'Mike Michalowicz\'s system for ensuring your business is always profitable from day one.', tags: ['business','profitfirst'], read_time: '25 min' },
      { id: 'b2', tier: 'business', title: 'The Friday Sweep System', type: 'masterclass', icon: '🧹', desc: 'Every Friday: sweep excess cash into designated accounts. How to implement and automate it.', tags: ['automation','business'], read_time: '15 min' },
      { id: 'b3', tier: 'business', title: 'Business Tax Strategy 101', type: 'strategy', icon: '📑', desc: 'Legitimate tax reduction strategies for small business owners — depreciation, home office, vehicle.', tags: ['tax','business'], read_time: '30 min' },
      { id: 'b4', tier: 'business', title: 'S-Corp vs. LLC: The Tax Decision', type: 'guide', icon: '🏢', desc: 'When to elect S-Corp status to reduce self-employment taxes and how to implement payroll.', tags: ['tax','structure'], read_time: '20 min' },
      { id: 'b5', tier: 'business', title: 'The Business Allocation Percentages', type: 'masterclass', icon: '📐', desc: 'How to allocate business revenue across Operating Expenses, Owner\'s Pay, Taxes, and Profit accounts.', tags: ['business','allocation'], read_time: '18 min' },
      { id: 'b6', tier: 'business', title: 'Receipt Scanner: Getting the Most Out of It', type: 'guide', icon: '🧾', desc: 'Best practices for using TFR\'s receipt scanner for expense categorization and tax prep.', tags: ['tools','automation'], read_time: '8 min' },

      // ── ELITE (L10-12) ───────────────────────────────────────────────────
      { id: 'e1', tier: 'elite', title: 'HELOC Velocity: The Mortgage Acceleration Strategy', type: 'masterclass', icon: '🏠', desc: 'How to use a Home Equity Line of Credit as a checking account to slash mortgage interest.', tags: ['heloc','wealth'], read_time: '35 min' },
      { id: 'e2', tier: 'elite', title: 'Interest Recapture: Getting Back What the Bank Took', type: 'masterclass', icon: '💰', desc: 'The math behind interest recapture using the HELOC velocity strategy.', tags: ['heloc','interest'], read_time: '28 min' },
      { id: 'e3', tier: 'elite', title: 'The Infinite Banking Concept', type: 'strategy', icon: '🏦', desc: 'Using whole life insurance as a private banking system for tax-free wealth accumulation.', tags: ['wealth','insurance'], read_time: '40 min' },
      { id: 'e4', tier: 'elite', title: 'Real Estate Wealth Acceleration', type: 'masterclass', icon: '🏗️', desc: 'Using equity velocity and cash-out refinancing to scale a real estate portfolio.', tags: ['realestate','wealth'], read_time: '45 min' },
      { id: 'e5', tier: 'elite', title: 'Tax-Advantaged Wealth Vehicles at Scale', type: 'strategy', icon: '🌟', desc: 'Backdoor Roth IRA, Mega Backdoor Roth, Solo 401(k), SEP IRA — the full spectrum.', tags: ['tax','retirement','wealth'], read_time: '38 min' },
      { id: 'e6', tier: 'elite', title: 'The Prestige Protocol: Life at Level 12', type: 'guide', icon: '👑', desc: 'What it means to reach THE SOVEREIGN rank — and what comes next.', tags: ['sovereign','prestige'], read_time: '10 min' },

      // ── SOVEREIGN ────────────────────────────────────────────────────────
      { id: 's1', tier: 'sovereign', title: 'Legacy Architecture: Building Generational Wealth', type: 'exclusive', icon: '🏰', desc: 'The full framework for creating a wealth system that outlasts you — trusts, succession planning, heir preparation.', tags: ['legacy','sovereign'], read_time: '60 min' },
      { id: 's2', tier: 'sovereign', title: 'Sovereign P2P Lending Strategies', type: 'exclusive', icon: '🤝', desc: 'How to deploy capital into peer-to-peer lending for passive income diversification.', tags: ['investing','p2p'], read_time: '45 min' },
      { id: 's3', tier: 'sovereign', title: 'The Mastermind Playbook', type: 'exclusive', icon: '🧠', desc: 'Exclusive strategies discussed in the Sovereign Executive mastermind group.', tags: ['mastermind','exclusive'], read_time: '50 min' },
    ];

    // Filter to what the user can access
    const canAccess = (tier) => {
      if (tier === 'free') return true;
      if (tier === 'pro') return isPro;
      if (tier === 'business') return isBusiness;
      if (tier === 'elite') return isElite;
      if (tier === 'sovereign') return isSovereign;
      return false;
    };

    const contentWithAccess = VAULT_CONTENT.map(item => ({
      ...item,
      accessible: canAccess(item.tier),
      locked: !canAccess(item.tier),
      upgrade_tier: item.tier,
    }));

    res.json({
      success: true,
      content: contentWithAccess,
      access: { free: true, pro: isPro, business: isBusiness, elite: isElite, sovereign: isSovereign },
    });
  } catch (err) {
    console.error('[Knowledge Vault] content error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load vault content' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// TFR TRAINING (Program-Specific Content)
// ─────────────────────────────────────────────────────────────────────────────

// Serve the training page
app.get('/training', optionalAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'training.html'));
});

// GET /api/training/content — returns tier-gated training modules for current user
app.get('/api/training/content', requireAuth, async (req, res) => {
  try {
    const isPro = await hasProAccess(req.userId);
    const isBusiness = await hasBusinessAccess(req.userId);
    const isElite = await hasEliteAccess(req.userId);

    // TFR Protocol Training Modules — gated by tier
    const TRAINING_MODULES = [
      // ── FREE (L1-3) ──────────────────────────────────────────────────────
      {
        id: 't-manifesto', tier: 'free', title: 'The Manifesto',
        module_type: 'manifesto', icon: '📜',
        desc: 'The founding principles of FACTS. Why we exist, what we believe, and the mission ahead.',
        duration: '8 min read',
      },
      {
        id: 't-protocol-overview', tier: 'free', title: 'Sovereign Protocol Overview',
        module_type: 'protocol', icon: '⚔️',
        desc: 'A walkthrough of the 12-Level Sovereign Protocol system. Understand the path from Level 1 to Financial Sovereignty.',
        duration: '12 min read',
      },
      {
        id: 't-allocation-intro', tier: 'free', title: 'Allocation Methodology: The Basics',
        module_type: 'methodology', icon: '📊',
        desc: 'Why every dollar gets a mission. The default allocation splits and how custom percentages work.',
        duration: '10 min read',
      },
      {
        id: 't-heartbeat-intro', tier: 'free', title: 'How the Heartbeat Audit Works',
        module_type: 'system', icon: '💓',
        desc: 'The accountability engine behind TFR. Daily check-ins, weekly reviews, monthly reconciliation.',
        duration: '7 min read',
      },

      // ── PRO (L4-6) ───────────────────────────────────────────────────────
      {
        id: 't-protocol-deep', tier: 'pro', title: 'Sovereign Protocol Deep Dive: All 12 Levels',
        module_type: 'protocol', icon: '🗺️',
        desc: 'Comprehensive walkthrough of every level — requirements, tool unlocks, phase transitions, and time estimates.',
        duration: '25 min read',
      },
      {
        id: 't-allocation-adv', tier: 'pro', title: 'Advanced Allocation: Custom Splits & the 10/10/10/70 Model',
        module_type: 'methodology', icon: '📐',
        desc: 'Phase-based allocation strategies and the Business Pro revenue split explained in detail.',
        duration: '18 min read',
      },
      {
        id: 't-xp-levels', tier: 'pro', title: 'XP & Level Progression System',
        module_type: 'system', icon: '🎖️',
        desc: 'How experience points work, streak mechanics, level gates, and credit gate requirements.',
        duration: '15 min read',
      },

      // ── BUSINESS (L7-9) ──────────────────────────────────────────────────
      {
        id: 't-friday-sweep', tier: 'business', title: 'Friday Sweep Process Guide',
        module_type: 'process', icon: '🧹',
        desc: 'Step-by-step guide to the weekly cash allocation ritual. Check, calculate, sweep, log, review.',
        duration: '15 min read',
      },
      {
        id: 't-5bucket', tier: 'business', title: 'The 5-Bucket Protocol',
        module_type: 'methodology', icon: '🪣',
        desc: 'Set up and operate the 5 business allocation accounts: Profit, Tax, Owner Pay, Operating, Growth.',
        duration: '20 min read',
      },
      {
        id: 't-heartbeat-biz', tier: 'business', title: 'Heartbeat Audit: Business Pro Edition',
        module_type: 'system', icon: '💼',
        desc: 'Extended compliance checks for business users: sweep compliance, profit health, tax reserves, escrow rules.',
        duration: '12 min read',
      },

      // ── ELITE (L10-12) ───────────────────────────────────────────────────
      {
        id: 't-heloc-velocity', tier: 'elite', title: 'HELOC Velocity Overview',
        module_type: 'masterclass', icon: '🏠',
        desc: 'The mortgage acceleration strategy that turns your HELOC into a checking account. Full walkthrough with math.',
        duration: '30 min read',
      },
      {
        id: 't-interest-recapture', tier: 'elite', title: 'Interest Recapture: The Deep Dive',
        module_type: 'masterclass', icon: '💰',
        desc: 'Simple vs. compound interest arbitrage. How HELOC Velocity actually recaptures mortgage interest with real numbers.',
        duration: '25 min read',
      },
      {
        id: 't-wealth-accel', tier: 'elite', title: 'Wealth Acceleration Framework',
        module_type: 'masterclass', icon: '🚀',
        desc: 'Tax-advantaged accounts at scale, real estate equity strategies, and business scaling for permanent wealth.',
        duration: '35 min read',
      },
    ];

    const canAccess = (tier) => {
      if (tier === 'free') return true;
      if (tier === 'pro') return isPro;
      if (tier === 'business') return isBusiness;
      if (tier === 'elite') return isElite;
      return false;
    };

    const modulesWithAccess = TRAINING_MODULES.map(item => ({
      ...item,
      accessible: canAccess(item.tier),
      locked: !canAccess(item.tier),
    }));

    res.json({
      success: true,
      modules: modulesWithAccess,
      access: { free: true, pro: isPro, business: isBusiness, elite: isElite },
    });
  } catch (err) {
    console.error('[Training] content error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load training content' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CRYPTO WALLET TRACKER (Pro tier)
// ─────────────────────────────────────────────────────────────────────────────

// Serve the crypto tracker page
app.get('/crypto-tracker', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'crypto-tracker.html'));
});

// ── Helpers ──────────────────────────────────────────────────────────────────

// [Phase4] crypto → routes/investments.js



































































































































































































































































































































































































































































































































// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════
// ─── EDUCATION CONTENT SYSTEM ─────────────────────────────
// ═══════════════════════════════════════════════════════════
// Available to all users (Free + Pro). No tier gate.
// Admin CRUD restricted to creator only.

// GET /api/education/content — all published content, grouped by category
app.get('/api/education/content', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, category, title, description, content_type, body, embed_url, external_url, sort_order, is_published, created_at, updated_at
      FROM education_content
      WHERE is_published = true
      ORDER BY category ASC, sort_order ASC, id ASC
    `);
    res.json({ success: true, items: result.rows });
  } catch (err) {
    console.error('GET /api/education/content error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load education content' });
  }
});

// GET /api/admin/education/content — all content including unpublished (creator only)


// POST /api/admin/education/content — create new education item (creator only)


// PUT /api/admin/education/content/:id — update existing item (creator only)


// DELETE /api/admin/education/content/:id — delete item (creator only)


// ─────────────────────────────────────────────────────────────────────────────
// SHOP & SAVE — Affiliate Link Hub
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/shop/links — all active shop links (all authenticated users)
app.get('/api/shop/links', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, category_key, category_name, icon, description, url, button_text, sort_order
      FROM shop_links
      WHERE is_active = true
      ORDER BY sort_order ASC, id ASC
    `);
    res.json({ success: true, links: result.rows });
  } catch (err) {
    console.error('GET /api/shop/links error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to load shop links' });
  }
});

// GET /api/admin/shop/links — all links including inactive (creator only)


// PUT /api/admin/shop/links/:id — update a shop link (creator only)


// POST /api/admin/shop/links — create a new shop link category (creator only)


// DELETE /api/admin/shop/links/:id — delete a shop link (creator only)


// ─────────────────────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════
// ─── NDA / BETA AGREEMENT ROUTES ──────────────────────────
// ═══════════════════════════════════════════════════════════

// GET /api/nda/status — check if current user needs to accept NDA and whether they have
app.get('/api/nda/status', requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const isBeforeLaunch = now < NDA_LAUNCH_DATE;

    // After launch date, no NDA required
    if (!isBeforeLaunch) {
      return res.json({ success: true, required: false, accepted: true });
    }

    // Creator is exempt
    const creatorCheck = await isCreator(req.userId);
    if (creatorCheck) {
      return res.json({ success: true, required: false, accepted: true });
    }

    const ndaResult = await pool.query(
      'SELECT id, accepted_at, nda_version FROM nda_acceptances WHERE user_id = $1 AND nda_version = $2',
      [req.userId, NDA_VERSION]
    );

    res.json({
      success: true,
      required: true,
      accepted: ndaResult.rows.length > 0,
      accepted_at: ndaResult.rows[0]?.accepted_at || null,
      nda_version: NDA_VERSION
    });
  } catch (err) {
    console.error('GET /api/nda/status error:', err.message);
    res.status(500).json({ error: 'Failed to check NDA status' });
  }
});

// POST /api/nda/accept — record user's NDA acceptance
// Note: routes/betaNda.js mounts first and is the primary handler for React onboarding.
app.post('/api/nda/accept', requireAuth, async (req, res) => {
  try {
    const { setGateCookies } = require('./lib/gateCookies');
    const ipAddress = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();

    await pool.query(
      `INSERT INTO nda_acceptances (user_id, accepted_at, nda_version, ip_address)
       VALUES ($1, NOW(), $2, $3)
       ON CONFLICT (user_id, nda_version) DO UPDATE SET accepted_at = NOW()`,
      [req.userId, NDA_VERSION, ipAddress]
    );

    let onboardingCompleted = false;
    try {
      const userRes = await pool.query(
        `UPDATE users
         SET nda_accepted_at = COALESCE(nda_accepted_at, NOW()),
             onboarding_completed = COALESCE(onboarding_completed, FALSE)
         WHERE id = $1
         RETURNING onboarding_completed`,
        [req.userId]
      );
      onboardingCompleted = Boolean(userRes.rows[0]?.onboarding_completed);
    } catch (colErr) {
      console.warn('NDA accept (legacy): onboarding columns unavailable:', colErr.message);
    }

    setGateCookies(res, { ndaAccepted: true, onboardingCompleted });
    const redirectUrl = onboardingCompleted ? '/dashboard' : '/welcome';

    res.json({
      success: true,
      message: 'Beta NDA accepted. Welcome to FACTS!',
      redirectUrl,
      onboarding_completed: onboardingCompleted
    });
  } catch (err) {
    console.error('POST /api/nda/accept error:', err.message);
    res.status(500).json({ error: 'Failed to record NDA acceptance' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── REFERRAL CODE ROUTES ─────────────────────────────────
// ═══════════════════════════════════════════════════════════

// GET /api/user/referral-code — get (or generate) current user's referral code
app.get('/api/user/referral-code', requireAuth, async (req, res) => {
  try {
    const { requireSignedCohortGate } = require('./modules/mod_cohort_invites/gate');
    const cohortGate = await requireSignedCohortGate(pool, req.userId);
    if (!cohortGate.allowed) {
      return res.status(403).json({
        error: cohortGate.reason || cohortGate.error,
        code: cohortGate.code || 'COHORT_AGREEMENT_REQUIRED',
        redirect: '/beta-benefits.html'
      });
    }
    const userResult = await pool.query(
      'SELECT referral_code FROM users WHERE id = $1',
      [req.userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    let referralCode = userResult.rows[0].referral_code;

    // Generate code if missing (for existing users who pre-date this feature)
    if (!referralCode) {
      referralCode = await generateUniqueReferralCode();
      await pool.query(
        'UPDATE users SET referral_code = $1 WHERE id = $2',
        [referralCode, req.userId]
      );
    }

    const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
    const referralLink = `${appUrl}/signup.html?ref=${referralCode}`;

    // Count referrals made by this user
    const referralCount = await pool.query(
      'SELECT COUNT(*) as count FROM users WHERE referred_by_user_id = $1',
      [req.userId]
    );

    res.json({
      success: true,
      referral_code: referralCode,
      referral_link: referralLink,
      referral_count: parseInt(referralCount.rows[0].count)
    });
  } catch (err) {
    console.error('GET /api/user/referral-code error:', err.message);
    res.status(500).json({ error: 'Failed to get referral code' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── ADMIN NDA STATUS ROUTE ───────────────────────────────
// ═══════════════════════════════════════════════════════════

// GET /api/admin/nda-status — list all users with their NDA acceptance status


// ─── Admin: Account Deletion & User Management ───────────────────────────────

// GET /api/admin/users/search?q=<email_or_name> — search users by email or name


// GET /api/admin/users/:id/details — full account details before deletion


// DELETE /api/admin/users/:id — hard delete user with affiliate tree re-linking


// GET /api/admin/deletion-log — audit log of admin-deleted accounts


// ─── PWA: Push Notification Endpoints ────────────────────────────────────────

// Returns the VAPID public key for the client to use when subscribing
app.get('/api/push/vapid-public-key', (req, res) => {
  if (!vapidKeys || !vapidKeys.publicKey) {
    return res.status(503).json({ error: 'Push notifications not configured' });
  }
  res.json({ publicKey: vapidKeys.publicKey });
});

// Save a push subscription
app.post('/api/push/subscribe', async (req, res) => {
  if (!vapidKeys) return res.status(503).json({ error: 'Push not configured' });
  try {
    const { subscription } = req.body;
    if (!subscription || !subscription.endpoint) {
      return res.status(400).json({ error: 'Invalid subscription' });
    }
    const userId = req.session?.userId || null;
    const userAgent = req.headers['user-agent'] || null;
    const p256dh = subscription.keys?.p256dh || null;
    const auth = subscription.keys?.auth || null;

    await pool.query(`
      INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, updated_at)
      VALUES ($1, $2, $3, $4, $5, NOW())
      ON CONFLICT (endpoint)
        DO UPDATE SET user_id = EXCLUDED.user_id,
                      p256dh = EXCLUDED.p256dh,
                      auth = EXCLUDED.auth,
                      user_agent = EXCLUDED.user_agent,
                      updated_at = NOW()
    `, [userId, subscription.endpoint, p256dh, auth, userAgent]);

    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/push/subscribe error:', err.message);
    res.status(500).json({ error: 'Failed to save subscription' });
  }
});

// Remove a push subscription
app.post('/api/push/unsubscribe', async (req, res) => {
  try {
    const { endpoint } = req.body;
    if (!endpoint) return res.status(400).json({ error: 'endpoint required' });
    await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/push/unsubscribe error:', err.message);
    res.status(500).json({ error: 'Failed to remove subscription' });
  }
});

// Send a push notification to a specific user (internal/admin)
app.post('/api/push/send', async (req, res) => {
  if (!webPush || !vapidKeys) return res.status(503).json({ error: 'Push not configured' });
  const { userId, title, body, url } = req.body;
  if (!userId || !title) return res.status(400).json({ error: 'userId and title required' });

  try {
    const result = await pool.query(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1',
      [userId]
    );
    if (!result.rows.length) return res.json({ success: true, sent: 0 });

    const payload = JSON.stringify({ title, body: body || '', url: url || '/app' });
    let sent = 0;
    for (const sub of result.rows) {
      try {
        await webPush.sendNotification({
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth }
        }, payload);
        sent++;
      } catch (pushErr) {
        if (pushErr.statusCode === 410 || pushErr.statusCode === 404) {
          // Subscription expired — clean it up
          await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [sub.endpoint]);
        } else {
          console.warn('[PWA] Push send error:', pushErr.message);
        }
      }
    }
    res.json({ success: true, sent });
  } catch (err) {
    console.error('POST /api/push/send error:', err.message);
    res.status(500).json({ error: 'Failed to send push' });
  }
});

// ═══════════════════════════════════════════════════════════
// ─── YEAR-END ARCHIVE ROUTES ──────────────────────────────
// ═══════════════════════════════════════════════════════════

/**
 * GET /api/year-archive/years
 * Returns list of years with archive metadata for the current user.
 * Includes: is_locked, is_visible (2 most recent), is_collapsed (years 3-5),
 * scheduled_deletion_at, has_snapshot, grace_period_ends.
 */
app.get('/api/year-archive/years', requireAuth, async (req, res) => {
  const { ensureYearArchiveSchema } = require('./lib/ensureYearArchiveSchema');

  async function buildYearsPayload(userId) {
    const currentYear = new Date().getFullYear();

    // Get all snapshots for user
    const snapshotRes = await pool.query(
      `SELECT year, is_locked, grace_period_ends, locked_at, created_at
       FROM year_end_snapshots
       WHERE user_id = $1
       ORDER BY year DESC`,
      [userId]
    );
    const snapshotMap = {};
    snapshotRes.rows.forEach(s => { snapshotMap[s.year] = s; });

    // Get the earliest year the user has data for (transactions or snapshots)
    const earliestRes = await pool.query(
      `SELECT MIN(EXTRACT(YEAR FROM transaction_date)::INTEGER) as min_year
       FROM transactions
       WHERE user_id = $1`,
      [userId]
    );
    const snapshotYears = snapshotRes.rows.map(s => s.year);
    const minTransactionYear = earliestRes.rows[0]?.min_year || currentYear;
    const earliestYear = Math.min(minTransactionYear, ...snapshotYears, currentYear);

    // Build year list: current year + up to 4 prior years visible, plus any snapshots
    const allYears = new Set();
    allYears.add(currentYear);
    for (let y = currentYear - 1; y >= Math.max(currentYear - 4, earliestYear); y--) {
      allYears.add(y);
    }
    snapshotYears.forEach(y => allYears.add(y));

    const years = Array.from(allYears).sort((a, b) => b - a).map(year => {
      const snap = snapshotMap[year] || null;
      const isCurrentYear = year === currentYear;
      const yearsSinceNow = currentYear - year;

      // Visibility: current year + 1 prior = fully visible; years 2-4 prior = collapsed; 5+ = to be deleted
      const isVisible = yearsSinceNow <= 1; // current year and last year
      const isCollapsed = yearsSinceNow >= 2 && yearsSinceNow <= 4; // years 3-5
      const isEligibleForDeletion = yearsSinceNow >= 5;

      // Deletion date: Jan 1 of (year + 6)
      const scheduledDeletionAt = `${year + 6}-01-01`;

      // Grace period: Jan 1 - Jan 31 of year+1 (can edit prior year)
      const gracePeriodEnds = snap?.grace_period_ends || `${year + 1}-01-31`;
      const isInGracePeriod = !snap?.is_locked && new Date() <= new Date(gracePeriodEnds);
      const isLocked = snap?.is_locked || (!isCurrentYear && !isInGracePeriod);

      return {
        year,
        has_snapshot: !!snap,
        is_current: isCurrentYear,
        is_visible: isVisible,
        is_collapsed: isCollapsed,
        is_eligible_for_deletion: isEligibleForDeletion,
        is_locked: isLocked,
        is_in_grace_period: isInGracePeriod,
        grace_period_ends: gracePeriodEnds,
        scheduled_deletion_at: scheduledDeletionAt,
        snapshot_created_at: snap?.created_at || null
      };
    });

    return { success: true, years, current_year: currentYear };
  }

  try {
    const payload = await buildYearsPayload(req.userId);
    return res.json(payload);
  } catch (err) {
    if (err && /year_end_snapshots|archive_warnings|does not exist/i.test(String(err.message || ''))) {
      try {
        await ensureYearArchiveSchema(pool);
        const payload = await buildYearsPayload(req.userId);
        return res.json(payload);
      } catch (retryErr) {
        console.error('GET /api/year-archive/years retry error:', retryErr.message);
        return res.status(500).json({ error: 'Failed to fetch archive years' });
      }
    }
    console.error('GET /api/year-archive/years error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch archive years' });
  }
});

/**
 * GET /api/year-archive/snapshot/:year
 * Returns the full year-end snapshot (balance data) for a given year.
 * If no snapshot exists, builds a live one (for current year or unlocked years).
 */
app.get('/api/year-archive/snapshot/:year', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const year = parseInt(req.params.year);

    if (isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Invalid year' });
    }

    // Check if snapshot exists
    const snapshotRes = await pool.query(
      `SELECT * FROM year_end_snapshots WHERE user_id = $1 AND year = $2`,
      [userId, year]
    );

    if (snapshotRes.rows.length > 0) {
      return res.json({ success: true, snapshot: snapshotRes.rows[0] });
    }

    // Build live summary for years without a snapshot
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const txRes = await pool.query(
      `SELECT type, SUM(amount) as total
       FROM transactions
       WHERE user_id = $1
         AND transaction_date >= $2
         AND transaction_date <= $3
       GROUP BY type`,
      [userId, yearStart, yearEnd]
    );

    const summary = { income: 0, expense: 0, net: 0 };
    txRes.rows.forEach(r => {
      if (r.type === 'income') summary.income = parseFloat(r.total || 0);
      if (r.type === 'expense') summary.expense = parseFloat(r.total || 0);
    });
    summary.net = summary.income - summary.expense;

    // Transaction count
    const txCountRes = await pool.query(
      `SELECT COUNT(*) as count
       FROM transactions
       WHERE user_id = $1
         AND transaction_date >= $2
         AND transaction_date <= $3`,
      [userId, yearStart, yearEnd]
    );

    const liveSummary = {
      year,
      is_live: true,
      transactions_summary: summary,
      transaction_count: parseInt(txCountRes.rows[0]?.count || 0)
    };

    res.json({ success: true, snapshot: liveSummary, is_live: true });
  } catch (err) {
    console.error(`GET /api/year-archive/snapshot/${req.params.year} error:`, err.message);
    res.status(500).json({ error: 'Failed to fetch year snapshot' });
  }
});

/**
 * GET /api/year-archive/transactions/:year
 * Returns paginated transactions filtered to a specific year.
 * Supports all existing filters (type, category_id) plus year.
 */
app.get('/api/year-archive/transactions/:year', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const year = parseInt(req.params.year);

    if (isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Invalid year' });
    }

    const { type, category_id, limit = 100, offset = 0 } = req.query;
    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    let query = `
      SELECT t.*, c.name as category_name, c.slug as category_slug,
             c.color as category_color, c.icon as category_icon,
             COALESCE(ba.name, bra.name) as bank_account_name
      FROM transactions t
      LEFT JOIN categories c ON c.id = t.category_id
      LEFT JOIN bank_accounts ba ON ba.id = t.bank_account_id
      LEFT JOIN brokerage_accounts bra ON bra.id = t.brokerage_account_id
      WHERE t.user_id = $1
        AND t.transaction_date >= $2
        AND t.transaction_date <= $3
    `;
    const params = [userId, yearStart, yearEnd];
    let paramIdx = 4;

    if (type) {
      query += ` AND t.type = $${paramIdx++}`;
      params.push(type);
    }
    if (category_id) {
      query += ` AND t.category_id = $${paramIdx++}`;
      params.push(parseInt(category_id));
    }

    // Count query
    const countQuery = query.replace(
      /SELECT t\.\*, c\.name.*FROM transactions t/,
      'SELECT COUNT(*) as total FROM transactions t'
    );
    const countParams = params.slice(0, paramIdx - 1);

    query += ` ORDER BY t.transaction_date DESC, t.created_at DESC`;
    query += ` LIMIT $${paramIdx++} OFFSET $${paramIdx++}`;
    params.push(parseInt(limit), parseInt(offset));

    const [result, countResult] = await Promise.all([
      pool.query(query, params),
      pool.query(`SELECT COUNT(*) as total FROM transactions WHERE user_id = $1 AND transaction_date >= $2 AND transaction_date <= $3`, [userId, yearStart, yearEnd])
    ]);

    const rows = result.rows.map(t => ({
      ...t,
      transaction_date: t.transaction_date
        ? (t.transaction_date instanceof Date
            ? t.transaction_date.toISOString().split('T')[0]
            : String(t.transaction_date).split('T')[0])
        : null
    }));

    res.json({
      success: true,
      transactions: rows,
      total: parseInt(countResult.rows[0]?.total || 0),
      year
    });
  } catch (err) {
    console.error(`GET /api/year-archive/transactions/${req.params.year} error:`, err.message);
    res.status(500).json({ error: 'Failed to fetch year transactions' });
  }
});

/**
 * POST /api/year-archive/close/:year
 * Manually trigger year-end close for a specific year (creates/updates snapshot).
 * Admin-only in production, available for testing.
 */
app.post('/api/year-archive/close/:year', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.userId;
    const year = parseInt(req.params.year);

    if (isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Invalid year' });
    }

    // Check if already locked
    const existing = await client.query(
      `SELECT id, is_locked FROM year_end_snapshots WHERE user_id = $1 AND year = $2`,
      [userId, year]
    );
    if (existing.rows.length > 0 && existing.rows[0].is_locked) {
      return res.status(409).json({ error: `Year ${year} is already locked and cannot be re-closed` });
    }

    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;
    const gracePeriodEnds = `${year + 1}-01-31`;

    // Gather balance data
    const [bankRes, debtRes, txRes] = await Promise.all([
      client.query(
        `SELECT id, name, current_balance FROM bank_accounts WHERE user_id = $1 AND (is_archived = FALSE OR is_archived IS NULL)`,
        [userId]
      ),
      client.query(`SELECT id, name, balance, interest_rate FROM debts WHERE user_id = $1`, [userId]),
      client.query(
        `SELECT type, SUM(amount) as total FROM transactions WHERE user_id = $1 AND transaction_date >= $2 AND transaction_date <= $3 GROUP BY type`,
        [userId, yearStart, yearEnd]
      )
    ]);

    const txSummary = { income: 0, expense: 0, net: 0 };
    txRes.rows.forEach(r => {
      if (r.type === 'income') txSummary.income = parseFloat(r.total || 0);
      if (r.type === 'expense') txSummary.expense = parseFloat(r.total || 0);
    });
    txSummary.net = txSummary.income - txSummary.expense;

    const balanceData = {
      year,
      snapshot_date: yearEnd,
      bank_accounts: bankRes.rows.map(r => ({ id: r.id, name: r.name, balance: parseFloat(r.current_balance || 0) })),
      debts: debtRes.rows.map(r => ({ id: r.id, name: r.name, balance: parseFloat(r.balance || 0), interest_rate: parseFloat(r.interest_rate || 0) })),
      transactions_summary: txSummary
    };

    const result = await client.query(
      `INSERT INTO year_end_snapshots (user_id, year, snapshot_date, balance_data, is_locked, grace_period_ends)
       VALUES ($1, $2, $3, $4, FALSE, $5)
       ON CONFLICT (user_id, year) DO UPDATE SET
         balance_data = EXCLUDED.balance_data,
         grace_period_ends = EXCLUDED.grace_period_ends,
         updated_at = NOW()
       RETURNING *`,
      [userId, year, yearEnd, balanceData, gracePeriodEnds]
    );

    res.json({ success: true, snapshot: result.rows[0] });
  } catch (err) {
    console.error(`POST /api/year-archive/close/${req.params.year} error:`, err.message);
    res.status(500).json({ error: 'Failed to create year-end snapshot' });
  } finally {
    client.release();
  }
});

/**
 * GET /api/year-archive/warnings/pending
 * Returns unacknowledged archive warnings for the current user.
 * Used by the frontend to show login-gate modal.
 */
app.get('/api/year-archive/warnings/pending', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    const result = await pool.query(
      `SELECT id, year_to_delete, deletion_date, warning_level, sent_at
       FROM archive_warnings
       WHERE user_id = $1 AND acknowledged_at IS NULL
       ORDER BY warning_level ASC`,
      [userId]
    );

    // Also check if a warning should exist based on current date (in case job hasn't run)
    const currentYear = new Date().getFullYear();
    const yearToDelete = currentYear - 5;
    const deletionDate = new Date(`${currentYear + 1}-01-01`);
    const daysLeft = Math.ceil((deletionDate - new Date()) / (1000 * 60 * 60 * 24));

    // Synthesize a warning if within warning window and no stored warning
    let pendingWarnings = result.rows;
    if (daysLeft <= 90 && result.rows.length === 0) {
      const warningLevel = [90, 60, 30, 7, 1].find(l => daysLeft <= l) || 90;
      // Check if user has data for that year
      const hasData = await pool.query(
        `SELECT 1 FROM transactions WHERE user_id = $1 AND EXTRACT(YEAR FROM transaction_date)::INTEGER = $2 LIMIT 1`,
        [userId, yearToDelete]
      );
      if (hasData.rows.length > 0) {
        // Auto-create the warning record
        try {
          await pool.query(
            `INSERT INTO archive_warnings (user_id, year_to_delete, deletion_date, warning_level, sent_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (user_id, year_to_delete, warning_level) DO NOTHING`,
            [userId, yearToDelete, deletionDate.toISOString().split('T')[0], warningLevel]
          );
          // Fetch the newly created warning
          const newResult = await pool.query(
            `SELECT id, year_to_delete, deletion_date, warning_level, sent_at
             FROM archive_warnings
             WHERE user_id = $1 AND acknowledged_at IS NULL
             ORDER BY warning_level ASC`,
            [userId]
          );
          pendingWarnings = newResult.rows;
        } catch (e) {
          // Ignore - table may not exist yet in migration window
        }
      }
    }

    res.json({
      success: true,
      warnings: pendingWarnings,
      has_pending: pendingWarnings.length > 0
    });
  } catch (err) {
    console.error('GET /api/year-archive/warnings/pending error:', err.message);
    res.status(500).json({ error: 'Failed to fetch pending warnings' });
  }
});

/**
 * POST /api/year-archive/warnings/:id/acknowledge
 * Marks a specific archive warning as acknowledged.
 */
app.post('/api/year-archive/warnings/:id/acknowledge', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const warningId = parseInt(req.params.id);

    const result = await pool.query(
      `UPDATE archive_warnings
       SET acknowledged_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [warningId, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Warning not found' });
    }

    res.json({ success: true, warning: result.rows[0] });
  } catch (err) {
    console.error(`POST /api/year-archive/warnings/${req.params.id}/acknowledge error:`, err.message);
    res.status(500).json({ error: 'Failed to acknowledge warning' });
  }
});

/**
 * POST /api/year-archive/warnings/acknowledge-all
 * Acknowledges all pending warnings for the user.
 */
app.post('/api/year-archive/warnings/acknowledge-all', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    const result = await pool.query(
      `UPDATE archive_warnings
       SET acknowledged_at = NOW()
       WHERE user_id = $1 AND acknowledged_at IS NULL
       RETURNING id`,
      [userId]
    );

    res.json({ success: true, acknowledged: result.rows.length });
  } catch (err) {
    console.error('POST /api/year-archive/warnings/acknowledge-all error:', err.message);
    res.status(500).json({ error: 'Failed to acknowledge warnings' });
  }
});

/**
 * GET /api/year-archive/export/:year
 * Export all transactions for a given year as CSV.
 * Pro feature — free users see a prompt to upgrade.
 */
app.get('/api/year-archive/export/:year', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const year = parseInt(req.params.year);

    if (isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Invalid year' });
    }

    // Check Pro access
    const hasPro = await hasProAccess(userId);
    if (!hasPro) {
      return res.status(403).json({
        error: `CSV export for archived years is a paid feature. Please upgrade to download your ${year} data.`,
        code: 'PRO_REQUIRED'
      });
    }

    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const result = await pool.query(
      `SELECT
         t.transaction_date,
         t.type,
         c.name as category,
         t.subcategory,
         t.amount,
         t.description,
         COALESCE(ba.name, bra.name) as bank_account
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       LEFT JOIN bank_accounts ba ON t.bank_account_id = ba.id
       LEFT JOIN brokerage_accounts bra ON bra.id = t.brokerage_account_id
       WHERE t.user_id = $1
         AND t.transaction_date >= $2
         AND t.transaction_date <= $3
       ORDER BY t.transaction_date DESC`,
      [userId, yearStart, yearEnd]
    );

    const csvRows = ['Date,Type,Category,Subcategory,Amount,Description,Bank Account'];
    for (const row of result.rows) {
      const date = row.transaction_date ? new Date(row.transaction_date).toISOString().split('T')[0] : '';
      const type = row.type || '';
      const category = (row.category || '').replace(/"/g, '""');
      const subcategory = (row.subcategory || '').replace(/"/g, '""');
      const amount = row.amount || '0.00';
      const description = (row.description || '').replace(/"/g, '""');
      const bankAccount = (row.bank_account || '').replace(/"/g, '""');
      csvRows.push(`${date},${type},"${category}","${subcategory}",${amount},"${description}","${bankAccount}"`);
    }

    const csvContent = csvRows.join('\n');
    const filename = `facts_transactions_${year}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csvContent);
  } catch (err) {
    console.error(`GET /api/year-archive/export/${req.params.year} error:`, err.message);
    res.status(500).json({ error: 'Failed to export year data' });
  }
});

/**
 * GET /api/year-archive/summary/:year
 * Returns income/expense summary + category breakdown for a year.
 */
app.get('/api/year-archive/summary/:year', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const year = parseInt(req.params.year);

    if (isNaN(year) || year < 2000 || year > 2100) {
      return res.status(400).json({ error: 'Invalid year' });
    }

    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const [txSummary, categoryBreakdown, monthlyBreakdown] = await Promise.all([
      // Overall summary
      pool.query(
        `SELECT type, SUM(amount) as total, COUNT(*) as count
         FROM transactions
         WHERE user_id = $1 AND transaction_date >= $2 AND transaction_date <= $3
         GROUP BY type`,
        [userId, yearStart, yearEnd]
      ),
      // Category breakdown
      pool.query(
        `SELECT c.name as category_name, c.color as category_color, c.slug as category_slug,
                t.type, SUM(t.amount) as total, COUNT(*) as count
         FROM transactions t
         LEFT JOIN categories c ON c.id = t.category_id
         WHERE t.user_id = $1
           AND t.transaction_date >= $2
           AND t.transaction_date <= $3
           AND t.type = 'expense'
         GROUP BY c.name, c.color, c.slug, t.type
         ORDER BY total DESC`,
        [userId, yearStart, yearEnd]
      ),
      // Monthly breakdown
      pool.query(
        `SELECT
           EXTRACT(MONTH FROM transaction_date)::INTEGER as month,
           type,
           SUM(amount) as total
         FROM transactions
         WHERE user_id = $1
           AND transaction_date >= $2
           AND transaction_date <= $3
         GROUP BY month, type
         ORDER BY month`,
        [userId, yearStart, yearEnd]
      )
    ]);

    const summary = { income: 0, expense: 0, net: 0, income_count: 0, expense_count: 0 };
    txSummary.rows.forEach(r => {
      if (r.type === 'income') {
        summary.income = parseFloat(r.total || 0);
        summary.income_count = parseInt(r.count || 0);
      }
      if (r.type === 'expense') {
        summary.expense = parseFloat(r.total || 0);
        summary.expense_count = parseInt(r.count || 0);
      }
    });
    summary.net = summary.income - summary.expense;

    // Build monthly data (12 months)
    const monthly = Array.from({ length: 12 }, (_, i) => ({
      month: i + 1,
      month_name: new Date(year, i, 1).toLocaleString('en-US', { month: 'short' }),
      income: 0,
      expense: 0
    }));
    monthlyBreakdown.rows.forEach(r => {
      const m = monthly[r.month - 1];
      if (r.type === 'income') m.income = parseFloat(r.total || 0);
      if (r.type === 'expense') m.expense = parseFloat(r.total || 0);
    });

    res.json({
      success: true,
      year,
      summary,
      categories: categoryBreakdown.rows.map(r => ({
        name: r.category_name || 'Uncategorized',
        color: r.category_color || '#6b7280',
        slug: r.category_slug,
        total: parseFloat(r.total || 0),
        count: parseInt(r.count || 0)
      })),
      monthly
    });
  } catch (err) {
    console.error(`GET /api/year-archive/summary/${req.params.year} error:`, err.message);
    res.status(500).json({ error: 'Failed to fetch year summary' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// ── Startup hook: ensure PWA icons exist with CORRECT DIMENSIONS ─────────────
// Icons are committed to git, so they should always exist. This is a safety net
// that also validates actual PNG dimensions match manifest declarations.
// Chrome rejects icons where declared sizes don't match actual dimensions,
// preventing beforeinstallprompt from firing.
function ensurePWAIconsSync() {
  const iconDir = path.join(__dirname, 'public', 'icons');
  const iconSpecs = [
    { file: 'icon-192.png', minW: 192, minH: 192, maskable: false },
    { file: 'icon-512.png', minW: 512, minH: 512, maskable: false },
    { file: 'icon-maskable.png', minW: 512, minH: 512, maskable: true },
  ];

  if (!fs.existsSync(iconDir)) {
    fs.mkdirSync(iconDir, { recursive: true });
    console.log('[PWA] Created icons directory');
  }

  // Check each icon: exists, valid PNG, and correct dimensions
  let allValid = true;
  for (const spec of iconSpecs) {
    const iconPath = path.join(iconDir, spec.file);
    if (fs.existsSync(iconPath)) {
      const buf = fs.readFileSync(iconPath);
      if (buf.length >= 24 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71) {
        const w = buf.readUInt32BE(16);
        const h = buf.readUInt32BE(20);
        const aspect = Math.min(w, h) / Math.max(w, h);
        if (w >= spec.minW && h >= spec.minH && aspect >= 0.9) {
          continue; // This icon is valid (correct size AND square)
        }
        if (aspect < 0.9) {
          console.warn('[PWA] ' + spec.file + ': NOT SQUARE ' + w + 'x' + h + ' (aspect ' + aspect.toFixed(2) + '). PWA icons must be square.');
        } else {
          console.warn('[PWA] ' + spec.file + ': dimensions ' + w + 'x' + h + ' < required ' + spec.minW + 'x' + spec.minH);
        }
      } else {
        console.warn('[PWA] ' + spec.file + ': invalid PNG signature');
      }
    } else {
      console.warn('[PWA] ' + spec.file + ': missing');
    }
    allValid = false;
  }

  if (allValid) {
    console.log('[PWA] All icons valid with correct dimensions');
    return;
  }

  // Generate icons at EXACT declared sizes (emergency fallback)
  console.warn('[PWA] Generating emergency fallback icons at correct sizes...');
  try {
    const zlibMod = require('zlib');
    const CRC_T = new Uint32Array(256);
    for (let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);CRC_T[n]=c;}
    function crc(b){let c=0xffffffff;for(let i=0;i<b.length;i++)c=CRC_T[(c^b[i])&0xff]^(c>>>8);return(c^0xffffffff)>>>0;}
    function chunk(t,d){const tb=Buffer.from(t,'ascii');const l=Buffer.alloc(4);l.writeUInt32BE(d.length,0);const cr=Buffer.alloc(4);cr.writeUInt32BE(crc(Buffer.concat([tb,d])),0);return Buffer.concat([l,tb,d,cr]);}

    function genIcon(W, H, isMaskable) {
      const BG = [0x0a,0x0f,0x1a,0xff];
      const FG = [0x10,0xb9,0x81,0xff];
      const pad = isMaskable ? Math.floor(W*0.2) : 0;
      const aW = W-pad*2, aH = H-pad*2;
      const lL=pad+Math.floor(aW*0.28), lR=pad+Math.floor(aW*0.72);
      const lT=pad+Math.floor(aH*0.15), lB=pad+Math.floor(aH*0.85);
      const sW=Math.floor(aW*0.14), bH=Math.floor(aH*0.11);
      const mR=pad+Math.floor(aW*0.64), mT=lT+Math.floor((lB-lT)*0.38);
      const rowLen=1+W*4;
      const raw=Buffer.alloc(rowLen*H);
      for(let y=0;y<H;y++){
        const off=y*rowLen; raw[off]=0;
        for(let x=0;x<W;x++){
          const px=off+1+x*4; let c=BG;
          if(y>=lT&&y<lB&&x>=lL&&x<lL+sW) c=FG;
          if(y>=lT&&y<lT+bH&&x>=lL&&x<lR) c=FG;
          if(y>=mT&&y<mT+bH&&x>=lL&&x<mR) c=FG;
          raw[px]=c[0];raw[px+1]=c[1];raw[px+2]=c[2];raw[px+3]=c[3];
        }
      }
      const comp=zlibMod.deflateSync(raw,{level:9});
      const sig=Buffer.from([137,80,78,71,13,10,26,10]);
      const ihdr=Buffer.alloc(13);
      ihdr.writeUInt32BE(W,0);ihdr.writeUInt32BE(H,4);
      ihdr[8]=8;ihdr[9]=6;ihdr[10]=0;ihdr[11]=0;ihdr[12]=0;
      return Buffer.concat([sig,chunk('IHDR',ihdr),chunk('IDAT',comp),chunk('IEND',Buffer.alloc(0))]);
    }

    for (const spec of iconSpecs) {
      const iconPath = path.join(iconDir, spec.file);
      // Only overwrite if missing or wrong dimensions
      let needsWrite = true;
      if (fs.existsSync(iconPath)) {
        const buf = fs.readFileSync(iconPath);
        if (buf.length >= 24 && buf[0]===137 && buf[1]===80) {
          const w=buf.readUInt32BE(16), h=buf.readUInt32BE(20);
          if (w >= spec.minW && h >= spec.minH) needsWrite = false;
        }
      }
      if (needsWrite) {
        const png = genIcon(spec.minW, spec.minH, spec.maskable);
        fs.writeFileSync(iconPath, png);
        console.log('[PWA] Fallback icon saved: ' + spec.file + ' (' + spec.minW + 'x' + spec.minH + ')');
      }
    }
  } catch (err) {
    console.error('[PWA] Fallback icon generation failed:', err.message);
  }
}

// ── PWA Diagnostic Endpoint ─────────────────────────────────────────────────
// Helps debug install issues: verifies all PWA install criteria are met
app.get('/api/pwa/diagnostic', (req, res) => {
  const iconDir = path.join(__dirname, 'public', 'icons');
  const manifestPath = path.join(__dirname, 'public', 'manifest.json');
  const swPath = path.join(__dirname, 'public', 'sw.js');
  const pwaPath = path.join(__dirname, 'public', 'pwa.js');

  const checks = {
    timestamp: new Date().toISOString(),
    manifest: {
      exists: fs.existsSync(manifestPath),
      size: fs.existsSync(manifestPath) ? fs.statSync(manifestPath).size : 0,
    },
    serviceWorker: {
      exists: fs.existsSync(swPath),
      size: fs.existsSync(swPath) ? fs.statSync(swPath).size : 0,
    },
    pwaScript: {
      exists: fs.existsSync(pwaPath),
      size: fs.existsSync(pwaPath) ? fs.statSync(pwaPath).size : 0,
    },
    icons: {},
    https: req.protocol === 'https' || req.get('x-forwarded-proto') === 'https',
  };

  // Chrome requires icon-192 to be >= 192x192 and icon-512 to be >= 512x512.
  // If actual PNG dimensions don't match manifest, beforeinstallprompt won't fire.
  const iconSpecs = [
    { file: 'icon-192.png', declaredW: 192, declaredH: 192 },
    { file: 'icon-512.png', declaredW: 512, declaredH: 512 },
    { file: 'icon-maskable.png', declaredW: 512, declaredH: 512 },
  ];
  let allIconsValid = true;
  for (const spec of iconSpecs) {
    const iconPath = path.join(iconDir, spec.file);
    const exists = fs.existsSync(iconPath);
    const size = exists ? fs.statSync(iconPath).size : 0;
    let validPng = false;
    let actualWidth = 0, actualHeight = 0;
    let dimensionsMatch = false;
    if (exists && size >= 24) {
      try {
        const fd = fs.openSync(iconPath, 'r');
        const hdr = Buffer.alloc(24);
        fs.readSync(fd, hdr, 0, 24, 0);
        fs.closeSync(fd);
        validPng = hdr[0]===137 && hdr[1]===80 && hdr[2]===78 && hdr[3]===71;
        if (validPng) {
          actualWidth = hdr.readUInt32BE(16);
          actualHeight = hdr.readUInt32BE(20);
          var aspect = Math.min(actualWidth, actualHeight) / Math.max(actualWidth, actualHeight);
          // Icon must be >= declared size AND roughly square (aspect >= 0.9)
          dimensionsMatch = actualWidth >= spec.declaredW && actualHeight >= spec.declaredH && aspect >= 0.9;
        }
      } catch { validPng = false; }
    }
    checks.icons[spec.file] = {
      exists, size, validPng,
      actualDimensions: actualWidth + 'x' + actualHeight,
      declaredDimensions: spec.declaredW + 'x' + spec.declaredH,
      dimensionsMatch
    };
    if (!exists || !validPng || !dimensionsMatch) allIconsValid = false;
  }

  checks.installable = checks.manifest.exists && checks.serviceWorker.exists &&
                        checks.pwaScript.exists && allIconsValid && checks.https;
  checks.swCacheVersion = 'v4';

  res.json(checks);
});

// ═══════════════════════════════════════════════════════════
// ─── ACCOUNT SETTINGS ROUTES ──────────────────────────────
// ═══════════════════════════════════════════════════════════

// Route: serve settings page at /settings (legacy HTML in production;
// non-production is handled by the Next.js page proxy above).
if (isProduction) {
  app.get('/settings', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'settings.html'));
  });
}

// Route: serve family settings page at /family-settings
app.get('/family-settings', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'family-settings.html'));
});

// Route: serve family invite page at /family-invite
app.get('/family-invite', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'family-invite.html'));
});

// Route: serve family dashboard page at /family-dashboard
app.get('/family-dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'family-dashboard.html'));
});

// GET /api/settings/all — Get all settings data in one request
app.get('/api/settings/all', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const result = await pool.query(
      `SELECT id, email, name, display_name, avatar_url, avatar_color,
              notification_prefs, plan, paid_until, is_creator, promo_code_used, promo_grace_expired,
              two_factor_enabled, referral_code, created_at,
              pricing_tier, subscription_tier, subscription_plan_type
       FROM users WHERE id = $1`,
      [userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });

    const user = result.rows[0];
    const hasPro = await hasProAccess(user);

    // Get Plaid accounts (Pro only)
    let plaidAccounts = [];
    if (hasPro) {
      const plaidResult = await pool.query(
        `SELECT id, institution_name, account_name, account_type, account_subtype,
                account_mask, available_balance, current_balance, currency_code, last_synced_at
         FROM plaid_accounts WHERE user_id = $1 ORDER BY created_at ASC`,
        [userId]
      );
      plaidAccounts = plaidResult.rows;
    }

    // Get subscription info
    const subResult = await pool.query(
      `SELECT plan, amount_cents, status, started_at, expires_at, stripe_payment_link
       FROM subscriptions WHERE user_id = $1 AND status IN ('completed', 'pending')
       ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    const subscription = subResult.rows[0] || null;

    // Get family/family plan membership info
    let householdInfo = null;
    try {
      const hhResult = await pool.query(`
        SELECT h.id, h.name, hm.role, hm.status,
               h.owner_id, owner.email as owner_email, owner.name as owner_name,
               owner.paid_until as owner_paid_until,
               h.cancelled_at, h.cancellation_grace_ends_at
        FROM household_members hm
        JOIN households h ON h.id = hm.household_id
        JOIN users owner ON owner.id = h.owner_id
        WHERE hm.user_id = $1 AND hm.status = 'active'
        ORDER BY hm.joined_at DESC LIMIT 1
      `, [userId]);
      if (hhResult.rows.length > 0) {
        const hh = hhResult.rows[0];
        householdInfo = {
          id: hh.id,
          name: hh.name,
          role: hh.role,
          is_owner: hh.owner_id === userId,
          owner_name: hh.owner_name,
          owner_email: hh.owner_email,
          owner_paid_until: hh.owner_paid_until,
          cancelled_at: hh.cancelled_at,
          grace_ends_at: hh.cancellation_grace_ends_at
        };
      }
    } catch (hhErr) {
      console.error('Settings: family lookup failed (non-fatal):', hhErr.message);
    }

    // Default notification prefs
    const defaultNotifPrefs = {
      bill_due_reminders: true,
      budget_overspend: true,
      subscription_renewal: true,
      fg_commission: true,
      product_updates: false
    };
    const notifPrefs = Object.assign({}, defaultNotifPrefs, user.notification_prefs || {});

    res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        display_name: user.display_name,
        avatar_url: user.avatar_url,
        avatar_color: user.avatar_color || '#10b981',
        two_factor_enabled: user.two_factor_enabled || false,
        plan: hasPro ? 'paid' : 'free',
        paid_until: user.paid_until,
        is_creator: user.is_creator,
        promo_code_used: user.promo_code_used,
        created_at: user.created_at,
        pricing_tier: user.pricing_tier || 'none',
        subscription_tier: user.subscription_tier || 'individual',
        subscription_plan_type: user.subscription_plan_type || 'monthly'
      },
      notification_prefs: notifPrefs,
      subscription,
      plaid_accounts: plaidAccounts,
      has_pro: hasPro,
      stripe_monthly_link: STRIPE_INDIVIDUAL_MONTHLY_LINK,
      stripe_annual_link: STRIPE_INDIVIDUAL_ANNUAL_LINK,
      pricing: {
        monthly_cents: INDIVIDUAL_MONTHLY_CENTS,
        annual_cents: INDIVIDUAL_ANNUAL_CENTS
      },
      family: householdInfo,
      family_plan: {
        monthly_cents: TFR_PRO_MONTHLY_CENTS,
        stripe_monthly_link: STRIPE_TFR_PRO_MONTHLY_LINK
      },
      new_tiers: {
        tfr_pro: {
          monthly_cents: TFR_PRO_MONTHLY_CENTS,
          stripe_link: STRIPE_TFR_PRO_MONTHLY_LINK
        },
        business_core: {
          monthly_cents: BUSINESS_CORE_MONTHLY_CENTS,
          stripe_link: STRIPE_BUSINESS_CORE_MONTHLY_LINK
        },
        business_bundle: {
          monthly_cents: BUSINESS_BUNDLE_MONTHLY_CENTS,
          stripe_link: STRIPE_BUSINESS_BUNDLE_MONTHLY_LINK
        },
        tfr_elite: {
          monthly_cents: TFR_ELITE_MONTHLY_CENTS,
          stripe_link: STRIPE_TFR_ELITE_MONTHLY_LINK
        },
        sovereign_executive: {
          one_time_cents: SOVEREIGN_EXEC_CENTS,
          stripe_link: STRIPE_SOVEREIGN_LINK
        }
      }
    });
  } catch (err) {
    console.error('GET /api/settings/all error:', err.message);
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

// PUT /api/settings/profile — Update display name and avatar
app.put('/api/settings/profile', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { display_name, avatar_color } = req.body;

    // Validate display name
    if (display_name !== undefined && display_name !== null) {
      const trimmed = display_name.trim();
      if (trimmed.length > 100) {
        return res.status(400).json({ error: 'Display name must be 100 characters or less' });
      }
    }

    // Validate avatar color
    const validColors = ['#10b981', '#3b82f6', '#8b5cf6', '#f59e0b', '#f43f5e', '#06b6d4', '#84cc16', '#ec4899'];
    const color = avatar_color && validColors.includes(avatar_color) ? avatar_color : null;

    const updates = [];
    const params = [];
    let paramIdx = 1;

    if (display_name !== undefined) {
      updates.push(`display_name = $${paramIdx++}`);
      params.push(display_name ? display_name.trim() || null : null);
    }
    if (color) {
      updates.push(`avatar_color = $${paramIdx++}`);
      params.push(color);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    updates.push(`updated_at = NOW()`);
    params.push(userId);

    const result = await pool.query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${paramIdx} RETURNING display_name, avatar_color, name, email`,
      params
    );

    const updated = result.rows[0];
    res.json({
      success: true,
      display_name: updated.display_name,
      avatar_color: updated.avatar_color,
      display_label: updated.display_name || updated.name || updated.email
    });
  } catch (err) {
    console.error('PUT /api/settings/profile error:', err.message);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// POST /api/settings/change-password — Change password
app.post('/api/settings/change-password', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { current_password, new_password, confirm_password } = req.body;

    if (!current_password || !new_password || !confirm_password) {
      return res.status(400).json({ error: 'All password fields are required' });
    }

    if (new_password !== confirm_password) {
      return res.status(400).json({ error: 'New passwords do not match' });
    }

    const { valid, errors } = validatePassword(new_password);
    if (!valid) {
      return res.status(400).json({ error: errors[0], errors });
    }

    // Get current password hash
    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });

    const user = result.rows[0];
    if (!user.password_hash) {
      return res.status(400).json({ error: 'No password set on this account' });
    }

    // Verify current password
    const match = await bcrypt.compare(current_password, user.password_hash);
    if (!match) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    // Hash and save new password
    const newHash = await bcrypt.hash(new_password, BCRYPT_ROUNDS);
    await pool.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [newHash, userId]
    );

    res.json({ success: true, message: 'Password changed successfully' });
  } catch (err) {
    console.error('POST /api/settings/change-password error:', err.message);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

// POST /api/settings/change-email/request — Request email change
app.post('/api/settings/change-email/request', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { new_email, password } = req.body;

    if (!new_email || !new_email.includes('@')) {
      return res.status(400).json({ error: 'Valid email address required' });
    }
    if (!password) {
      return res.status(400).json({ error: 'Password required to change email' });
    }

    const normalizedEmail = new_email.toLowerCase().trim();

    // Get user
    const userResult = await pool.query(
      'SELECT email, password_hash FROM users WHERE id = $1',
      [userId]
    );
    if (!userResult.rows.length) return res.status(404).json({ error: 'User not found' });

    const user = userResult.rows[0];

    // Verify password
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return res.status(400).json({ error: 'Password is incorrect' });
    }

    // Check new email isn't already in use
    const emailCheck = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2',
      [normalizedEmail, userId]
    );
    if (emailCheck.rows.length > 0) {
      return res.status(409).json({ error: 'This email address is already in use' });
    }

    // Rate limit: max 3 requests per hour
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentReqs = await pool.query(
      'SELECT COUNT(*) as count FROM email_change_tokens WHERE user_id = $1 AND created_at > $2',
      [userId, oneHourAgo]
    );
    if (parseInt(recentReqs.rows[0].count) >= 3) {
      return res.status(429).json({ error: 'Too many email change requests. Please try again later.' });
    }

    // Generate token
    const token = crypto.randomBytes(48).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    // Invalidate old tokens for this user
    await pool.query(
      'UPDATE email_change_tokens SET used = true WHERE user_id = $1 AND used = false',
      [userId]
    );

    // Store new token
    await pool.query(
      'INSERT INTO email_change_tokens (user_id, new_email, token, expires_at) VALUES ($1, $2, $3, $4)',
      [userId, normalizedEmail, token, expiresAt]
    );

    const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
    const confirmUrl = `${appUrl}/settings?action=confirm-email&token=${token}`;

    // Send confirmation email
    try {
      await sendEmail({
          to: normalizedEmail,
          subject: 'Confirm your new FACTS email address',
          html: `
            <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:600px;margin:0 auto;padding:20px;">
              <h2 style="color:#10b981;margin-bottom:16px;">Confirm Your New Email</h2>
              <p style="color:#333;line-height:1.6;margin-bottom:20px;">
                You requested to change your FACTS account email to this address. Click the button below to confirm the change.
              </p>
              <p style="margin-bottom:24px;">
                <a href="${confirmUrl}" style="display:inline-block;background:#10b981;color:#000;padding:12px 32px;text-decoration:none;border-radius:8px;font-weight:600;">
                  Confirm Email Change
                </a>
              </p>
              <p style="color:#666;font-size:0.875rem;">This link expires in 24 hours. If you didn't request this change, you can safely ignore this email.</p>
            </div>
          `,
          text: `Confirm your FACTS email change: ${confirmUrl}\n\nThis link expires in 24 hours.`
      });
    } catch (emailErr) {
      console.error('[Settings] Email change confirmation email failed:', emailErr.message);
    }

    // Also notify old email
    try {
      await sendEmail({
          to: user.email,
          subject: 'FACTS: Email change requested',
          html: `
            <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:600px;margin:0 auto;padding:20px;">
              <h2 style="color:#f59e0b;margin-bottom:16px;">Email Change Requested</h2>
              <p style="color:#333;line-height:1.6;">
                A request was made to change your FACTS account email to <strong>${normalizedEmail}</strong>.
                If this wasn't you, please change your password immediately.
              </p>
            </div>
          `,
          text: `A request was made to change your FACTS account email to ${normalizedEmail}. If this wasn't you, please change your password.`
      });
    } catch (notifyErr) {
      console.error('[Settings] Old email notification failed:', notifyErr.message);
    }

    res.json({
      success: true,
      message: `Confirmation link sent to ${normalizedEmail}. Check your inbox and click the link to confirm.`
    });
  } catch (err) {
    console.error('POST /api/settings/change-email/request error:', err.message);
    res.status(500).json({ error: 'Failed to send email change request' });
  }
});

// GET /api/settings/change-email/confirm — Confirm email change via token
app.get('/api/settings/change-email/confirm', async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).json({ error: 'Token required' });

    const tokenResult = await pool.query(
      `SELECT ect.*, u.email as current_email
       FROM email_change_tokens ect
       JOIN users u ON u.id = ect.user_id
       WHERE ect.token = $1`,
      [token]
    );

    if (!tokenResult.rows.length) {
      return res.status(400).json({ error: 'Invalid or expired confirmation link' });
    }

    const tokenRow = tokenResult.rows[0];

    if (tokenRow.used) {
      return res.status(400).json({ error: 'This confirmation link has already been used' });
    }
    if (new Date(tokenRow.expires_at) < new Date()) {
      return res.status(400).json({ error: 'This confirmation link has expired. Please request a new one.' });
    }

    // Check new email isn't taken (double-check)
    const emailCheck = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2',
      [tokenRow.new_email, tokenRow.user_id]
    );
    if (emailCheck.rows.length > 0) {
      return res.status(409).json({ error: 'This email address is already in use by another account' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'UPDATE users SET email = $1, updated_at = NOW() WHERE id = $2',
        [tokenRow.new_email, tokenRow.user_id]
      );
      await client.query(
        'UPDATE email_change_tokens SET used = true WHERE id = $1',
        [tokenRow.id]
      );
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    res.json({ success: true, message: 'Email address updated successfully', new_email: tokenRow.new_email });
  } catch (err) {
    console.error('GET /api/settings/change-email/confirm error:', err.message);
    res.status(500).json({ error: 'Failed to confirm email change' });
  }
});

// PUT /api/settings/notifications — Update notification preferences
app.put('/api/settings/notifications', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { bill_due_reminders, budget_overspend, subscription_renewal, fg_commission, product_updates } = req.body;

    const prefs = {};
    if (typeof bill_due_reminders === 'boolean') prefs.bill_due_reminders = bill_due_reminders;
    if (typeof budget_overspend === 'boolean') prefs.budget_overspend = budget_overspend;
    if (typeof subscription_renewal === 'boolean') prefs.subscription_renewal = subscription_renewal;
    if (typeof fg_commission === 'boolean') prefs.fg_commission = fg_commission;
    if (typeof product_updates === 'boolean') prefs.product_updates = product_updates;

    // Merge with existing prefs
    const existing = await pool.query('SELECT notification_prefs FROM users WHERE id = $1', [userId]);
    const currentPrefs = existing.rows[0]?.notification_prefs || {};
    const merged = Object.assign({}, currentPrefs, prefs);

    await pool.query(
      'UPDATE users SET notification_prefs = $1, updated_at = NOW() WHERE id = $2',
      [JSON.stringify(merged), userId]
    );

    res.json({ success: true, notification_prefs: merged });
  } catch (err) {
    console.error('PUT /api/settings/notifications error:', err.message);
    res.status(500).json({ error: 'Failed to save notification preferences' });
  }
});

// DELETE /api/settings/plaid-accounts/:id — Disconnect a Plaid account
app.delete('/api/settings/plaid-accounts/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const accountId = parseInt(req.params.id);

    if (!accountId || isNaN(accountId)) {
      return res.status(400).json({ error: 'Invalid account ID' });
    }

    // Verify ownership
    const acctResult = await pool.query(
      'SELECT id, institution_name, account_name FROM plaid_accounts WHERE id = $1 AND user_id = $2',
      [accountId, userId]
    );
    if (!acctResult.rows.length) {
      return res.status(404).json({ error: 'Account not found' });
    }

    const acct = acctResult.rows[0];

    // Delete the account (cascades to related transactions if FK set, otherwise just remove)
    await pool.query('DELETE FROM plaid_accounts WHERE id = $1 AND user_id = $2', [accountId, userId]);

    res.json({
      success: true,
      message: `${acct.institution_name} - ${acct.account_name} disconnected successfully`
    });
  } catch (err) {
    console.error('DELETE /api/settings/plaid-accounts/:id error:', err.message);
    res.status(500).json({ error: 'Failed to disconnect account' });
  }
});

// POST /api/settings/delete-account — Delete account with safeguards
app.post('/api/settings/delete-account', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { password, confirmation } = req.body;

    if (!password) {
      return res.status(400).json({ error: 'Password required to delete account' });
    }
    if (confirmation !== 'DELETE') {
      return res.status(400).json({ error: 'Please type DELETE to confirm account deletion' });
    }

    // Get user
    const userResult = await pool.query(
      'SELECT email, password_hash, is_creator FROM users WHERE id = $1',
      [userId]
    );
    if (!userResult.rows.length) return res.status(404).json({ error: 'User not found' });

    const user = userResult.rows[0];

    // Prevent creator account deletion
    if (user.is_creator) {
      return res.status(403).json({ error: 'Creator account cannot be deleted through this flow' });
    }

    if (!user.password_hash) {
      return res.status(400).json({ error: 'No password set on this account' });
    }

    // Verify password
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return res.status(400).json({ error: 'Incorrect password' });
    }

    // Send farewell email before deletion
    try {
      await sendEmail({
          to: user.email,
          subject: 'Your FACTS account has been deleted',
          html: `
            <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:600px;margin:0 auto;padding:20px;">
              <h2 style="color:#f43f5e;margin-bottom:16px;">Account Deleted</h2>
              <p style="color:#333;line-height:1.6;">
                Your FACTS account and all associated data have been permanently deleted as requested.
              </p>
              <p style="color:#333;line-height:1.6;">
                If you ever want to start fresh, you're always welcome back at
                <a href="https://app.factsmoney.com" style="color:#10b981;">app.factsmoney.com</a>.
              </p>
              <p style="color:#666;font-size:0.875rem;margin-top:24px;">If you did not request this deletion, please contact us immediately.</p>
            </div>
          `,
          text: `Your FACTS account has been deleted. All data has been permanently erased.`
      });
    } catch (emailErr) {
      console.error('[Settings] Account deletion email failed:', emailErr.message);
    }

    // Destroy session first
    req.session.destroy(() => {});

    // Delete user (cascades to related data via FK constraints)
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);

    res.json({ success: true, message: 'Your account has been permanently deleted' });
  } catch (err) {
    console.error('POST /api/settings/delete-account error:', err.message);
    res.status(500).json({ error: 'Failed to delete account. Please try again.' });
  }
});

// POST /api/settings/avatar/upload — Upload profile photo (stored as data URL or R2)
// For now: accept a base64 image and store as avatar_url (small-scale approach)
// Note: For production scale, move to R2 upload
app.post('/api/settings/avatar', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { avatar_url } = req.body;

    // Accept either null (remove avatar) or a URL
    if (avatar_url !== null && avatar_url !== undefined) {
      // Basic validation: must be a URL or data URL
      const isDataUrl = typeof avatar_url === 'string' && avatar_url.startsWith('data:image/');
      const isHttpUrl = typeof avatar_url === 'string' && (avatar_url.startsWith('http://') || avatar_url.startsWith('https://'));

      if (!isDataUrl && !isHttpUrl && avatar_url !== '') {
        return res.status(400).json({ error: 'Invalid avatar URL' });
      }

      // Limit data URL size to 500KB
      if (isDataUrl && avatar_url.length > 700000) {
        return res.status(400).json({ error: 'Image too large. Please use an image under 500KB.' });
      }
    }

    await pool.query(
      'UPDATE users SET avatar_url = $1, updated_at = NOW() WHERE id = $2',
      [avatar_url || null, userId]
    );

    res.json({ success: true, avatar_url: avatar_url || null });
  } catch (err) {
    console.error('POST /api/settings/avatar error:', err.message);
    res.status(500).json({ error: 'Failed to update avatar' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════
// ─── DISCOVERY SCAN ───────────────────────────────────────
// ═══════════════════════════════════════════════════════════
// Mandatory 7-screen onboarding questionnaire for the Future
// Generations affiliate program. Maps the user's financial
// footprint before Certification begins.

// GET /api/discovery-scan/status
// Returns whether the current user has completed their scan, plus
// any previously-saved data so the UI can resume mid-session.
app.get('/api/discovery-scan/status', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT discovery_scan_completed, discovery_scan_date,
              survival_runway_months,
              estimated_total_debt_cents, monthly_burn_cents,
              family_intent, legacy_anchor, master_goal_monthly_cents
       FROM users WHERE id = $1`,
      [req.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const u = result.rows[0];
    res.json({
      completed: u.discovery_scan_completed || false,
      scan_date: u.discovery_scan_date,
      survival_runway_months: u.survival_runway_months,
      estimated_total_debt_cents: u.estimated_total_debt_cents ? parseInt(u.estimated_total_debt_cents) : null,
      monthly_burn_cents: u.monthly_burn_cents ? parseInt(u.monthly_burn_cents) : null,
      family_intent: u.family_intent || false,
      legacy_anchor: u.legacy_anchor,
      master_goal_monthly_cents: u.master_goal_monthly_cents ? parseInt(u.master_goal_monthly_cents) : null
    });
  } catch (err) {
    console.error('GET /api/discovery-scan/status error:', err.message);
    res.status(500).json({ error: 'Failed to load scan status' });
  }
});

// POST /api/discovery-scan/complete
// Saves all 7 screens of data and marks the scan as completed.
// Accepts all fields at once (final submit) or partial saves.
// Once discovery_scan_completed = true, the affiliate gate unlocks.
app.post('/api/discovery-scan/complete', requireAuth, async (req, res) => {
  try {
    const {
      survival_runway_months,
      estimated_total_debt,   // dollars (decimal)
      monthly_burn,           // dollars (decimal)
      legacy_anchor,          // "just_me" | "children" | "family" | "charity"
      master_goal_monthly,    // dollars (decimal)
      completed               // boolean: true = mark as done
    } = req.body;

    // Convert dollar amounts → cents (integer)
    const debtCents  = estimated_total_debt  != null ? Math.round(parseFloat(estimated_total_debt)  * 100) : null;
    const burnCents  = monthly_burn          != null ? Math.round(parseFloat(monthly_burn)          * 100) : null;
    const goalCents  = master_goal_monthly   != null ? Math.round(parseFloat(master_goal_monthly)   * 100) : null;

    const familyAnchors = ['children', 'family', 'charity'];
    const familyIntent  = legacy_anchor ? familyAnchors.includes(legacy_anchor) : null;

    // Validate runway
    if (survival_runway_months != null) {
      const r = parseInt(survival_runway_months);
      if (isNaN(r) || r < 0 || r > 25) {
        return res.status(400).json({ error: 'survival_runway_months must be 0–25' });
      }
    }

    // Build dynamic SET clause — only update fields that were sent
    const updates = [];
    const values  = [];
    let   idx     = 1;

    if (survival_runway_months != null) { updates.push(`survival_runway_months = $${idx++}`);      values.push(parseInt(survival_runway_months)); }
    if (debtCents  != null)             { updates.push(`estimated_total_debt_cents = $${idx++}`);  values.push(debtCents);  }
    if (burnCents  != null)             { updates.push(`monthly_burn_cents = $${idx++}`);          values.push(burnCents);  }
    if (legacy_anchor != null)          { updates.push(`legacy_anchor = $${idx++}`);               values.push(legacy_anchor); }
    if (familyIntent != null)           { updates.push(`family_intent = $${idx++}`);               values.push(familyIntent); }
    if (goalCents  != null)             { updates.push(`master_goal_monthly_cents = $${idx++}`);   values.push(goalCents);  }

    if (completed === true) {
      updates.push(`discovery_scan_completed = $${idx++}`);  values.push(true);
      updates.push(`discovery_scan_date = $${idx++}`);       values.push(new Date().toISOString().split('T')[0]);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    updates.push(`updated_at = NOW()`);
    values.push(req.userId);

    await pool.query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${idx}`,
      values
    );

    console.log(`[DiscoveryScan] user ${req.userId} saved scan data${completed ? ' (COMPLETED)' : ''}`);

    res.json({
      success: true,
      completed: completed === true
    });
  } catch (err) {
    console.error('POST /api/discovery-scan/complete error:', err.message);
    res.status(500).json({ error: 'Failed to save scan data' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ══════════════════════════════════════════════════════════════════════════════
//  SOVEREIGN DASHBOARD — Freedom Engine Command Center
// ══════════════════════════════════════════════════════════════════════════════

const SOVEREIGN_PHASES = [
  { phase: 1, label: 'Phase 1', slots: [1, 2, 3, 4] },
  { phase: 2, label: 'Phase 2', slots: [5, 6, 7, 8] },
  { phase: 3, label: 'Phase 3', slots: [9, 10, 11, 12] },
  { phase: 4, label: 'Phase 4', slots: [13, 14, 15, 16] },
  { phase: 5, label: 'Phase 5', slots: [17, 18, 19, 20] },
];
const SOVEREIGN_DEPTH_TARGET = 5;

// Compute depth of a sub-tree from a given root user_id (max 5 levels deep)
async function computeLegDepth(rootUserId, maxDepth = 5) {
  try {
    const { getTableColumns } = require('./lib/affiliateWorkspace');
    const cols = await getTableColumns(pool, 'users');
    const linkCol = cols.has('referred_by_user_id')
      ? 'referred_by_user_id'
      : cols.has('referrer_id')
        ? 'referrer_id'
        : null;
    if (!linkCol) return { depth: 0, member_count: 0 };
    const result = await pool.query(
      `
      WITH RECURSIVE subtree AS (
        SELECT id, 1 AS depth
        FROM users
        WHERE ${linkCol} = $1
        UNION ALL
        SELECT u.id, st.depth + 1
        FROM users u
        JOIN subtree st ON u.${linkCol} = st.id
        WHERE st.depth < $2
      )
      SELECT COALESCE(MAX(depth), 0) AS max_depth,
             COUNT(*) AS member_count
      FROM subtree
      `,
      [rootUserId, maxDepth]
    );
    return {
      depth: parseInt(result.rows[0]?.max_depth || 0, 10),
      member_count: parseInt(result.rows[0]?.member_count || 0, 10)
    };
  } catch (_) {
    return { depth: 0, member_count: 0 };
  }
}

// GET /api/affiliate/sovereign-dashboard
// Returns the complete aggregated data set for the Sovereign Command Center UI.
// Uses session auth — no email param needed.
app.get('/api/affiliate/sovereign-dashboard', optionalAuth, async (req, res) => {
  try {
    const userId = await resolveRequestUserId(pool, req, { allowEmail: true });
    if (!userId) {
      return res.status(401).json({ error: 'Authentication required', authenticated: false });
    }
    req.userId = userId;
    const { getTableColumns, ensureLeanAffiliate } = require('./lib/affiliateWorkspace');
    const userCols = await getTableColumns(pool, 'users');
    const affCols = await getTableColumns(pool, 'affiliates');

    // ── 1. User + Discovery Scan data ───────────────────────────────────────
    const userSelect = ['id', 'email', 'name']
      .concat(
        [
          'plan',
          'paid_until',
          'survival_runway_months',
          'monthly_burn_cents',
          'is_facts_certified',
          'sovereign_oath_signed',
          'sovereign_oath_signed_at',
          'last_login',
          'referral_code',
          'affiliate_code',
          'display_name'
        ].filter((c) => userCols.has(c))
      )
      .join(', ');
    const userRes = await pool.query(
      `SELECT ${userSelect} FROM users WHERE id = $1`,
      [userId]
    );

    if (!userRes.rows.length) {
      return res.status(404).json({ error: 'User not found', authenticated: false });
    }
    const user = userRes.rows[0];

    // ── 2. Affiliate record ─────────────────────────────────────────────────
    let affRes = await pool.query(
      `SELECT * FROM affiliates WHERE user_id = $1 ORDER BY id ASC LIMIT 1`,
      [userId]
    );
    if (!affRes.rows.length && (user.referral_code || user.affiliate_code)) {
      await ensureLeanAffiliate(pool, user);
      affRes = await pool.query(
        `SELECT * FROM affiliates WHERE user_id = $1 ORDER BY id ASC LIMIT 1`,
        [userId]
      );
    }

    if (!affRes.rows.length) {
      return res.json({
        authenticated: true,
        is_affiliate: false,
        user: { email: user.email, name: user.name }
      });
    }
    const aff = affRes.rows[0];

    // ── 3. TFR Game level ───────────────────────────────────────────────────
    let tfrLevel = 1, tfrRankName = 'THE INITIATE', tfrPhase = 1, tfrXp = 0, tfrXpProgress = 0;
    try {
      const tfrRes = await pool.query(
        'SELECT xp, level, phase FROM tfr_user_stats WHERE user_id = $1', [userId]
      );
      if (tfrRes.rows.length) {
        const ts = tfrRes.rows[0];
        tfrXp = ts.xp || 0;
        tfrLevel = ts.level || tfrCalcLevel(tfrXp);
        const rank = TFR_RANKS.find(r => r.level === tfrLevel) || TFR_RANKS[0];
        const nextRank = TFR_RANKS.find(r => r.level === tfrLevel + 1);
        tfrRankName = rank.name;
        tfrPhase = rank.phase;
        tfrXpProgress = nextRank
          ? Math.round(((tfrXp - rank.xp_required) / (nextRank.xp_required - rank.xp_required)) * 100)
          : 100;
      }
    } catch (e) { /* tfr_user_stats might not exist in test envs */ }

    // ── 4. Heartbeat status for current month ───────────────────────────────
    const now = new Date();
    const monthYear = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 7);
    const dueDateStr = nextMonth.toISOString().split('T')[0];

    let heartbeatComplete = false;
    let heartbeatCompletedAt = null;
    try {
      const hbRes = await pool.query(
        'SELECT completed_at FROM affiliate_heartbeats WHERE user_id = $1 AND month_year = $2',
        [userId, monthYear]
      );
      if (hbRes.rows.length) {
        heartbeatComplete = true;
        heartbeatCompletedAt = hbRes.rows[0].completed_at;
      }
    } catch (e) { /* table may not exist yet if migration pending */ }

    // ── 5. Wallet / vesting data ────────────────────────────────────────────
    const PAYOUT_MIN = 5000; // $50.00
    let oldestPendingDate = null;
    let vestingDay = 0;
    let vestingDate = null;
    try {
      const pendingRes = await pool.query(`
        SELECT MIN(earned_at) AS oldest_pending
        FROM commissions
        WHERE affiliate_id = $1 AND status = 'pending'
      `, [aff.id]);
      if (pendingRes.rows[0]?.oldest_pending) {
        oldestPendingDate = pendingRes.rows[0].oldest_pending;
        vestingDay = Math.min(30, Math.floor((Date.now() - new Date(oldestPendingDate)) / 86400000));
        const vestEnd = new Date(new Date(oldestPendingDate).getTime() + 30 * 86400000);
        vestingDate = vestEnd.toISOString().split('T')[0];
      }
    } catch (e) { /* non-fatal */ }

    // Next payout = first day of next month + 30 days (Net-30)
    const nextPayoutDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    nextPayoutDate.setDate(nextPayoutDate.getDate() + 30);

    // ── 6. Direct referrals for 4x5 leg map (up to 20) ─────────────────────
    const childLinkCol = userCols.has('referrer_id')
      ? 'referrer_id'
      : userCols.has('referred_by_user_id')
        ? 'referred_by_user_id'
        : null;
    let directReferrals = [];
    if (childLinkCol) {
      const affBits = [];
      if (affCols.has('status')) affBits.push('a.status AS affiliate_status');
      else affBits.push(`'active'::text AS affiliate_status`);
      if (affCols.has('placement_method')) affBits.push('a.placement_method');
      else affBits.push('NULL::text AS placement_method');
      if (affCols.has('referral_code')) affBits.push('a.referral_code AS aff_code');
      else affBits.push('NULL::text AS aff_code');
      try {
        const directRes = await pool.query(
          `
          SELECT u.id, u.name, u.email, u.plan, u.paid_until, u.last_login, u.created_at,
                 ${affBits.join(', ')}
          FROM users u
          LEFT JOIN affiliates a ON a.user_id = u.id
          WHERE u.${childLinkCol} = $1
          ORDER BY u.created_at ASC
          LIMIT 20
          `,
          [userId]
        );
        directReferrals = directRes.rows;
      } catch (directErr) {
        console.warn('[Sovereign] direct referrals soft-fail:', directErr.message);
        directReferrals = [];
      }
    }

    // Compute depth for each leg in parallel
    const legDepths = await Promise.all(
      directReferrals.map(r => computeLegDepth(r.id))
    );

    const legMap = directReferrals.map((r, i) => {
      const isPro = r.plan === 'paid' && r.paid_until && new Date(r.paid_until) > now;
      const isOrphan = ['bfs', 'seed'].includes(r.placement_method);
      // "recently upgraded" = upgraded to pro within last 14 days
      const recentlyUpgraded = isPro && r.paid_until &&
        (now - new Date(r.paid_until)) < 0 &&
        r.created_at && (now - new Date(r.created_at)) < 14 * 86400000;

      const slotNum = i + 1;
      const phase = Math.ceil(slotNum / 4);
      return {
        slot: slotNum,
        phase,
        user_id: r.id,
        name: r.name || r.email.split('@')[0],
        email: r.email,
        is_pro: isPro,
        is_orphan: isOrphan,
        recently_upgraded: recentlyUpgraded,
        depth: legDepths[i].depth,
        depth_target: SOVEREIGN_DEPTH_TARGET,
        member_count: legDepths[i].member_count,
        affiliate_status: r.affiliate_status || null,
        last_login: r.last_login
      };
    });

    // Fill remaining slots as empty
    for (let s = directReferrals.length + 1; s <= 20; s++) {
      legMap.push({
        slot: s,
        phase: Math.ceil(s / 4),
        user_id: null,
        empty: true,
        depth: 0,
        depth_target: SOVEREIGN_DEPTH_TARGET
      });
    }

    // ── 7. Phase unlock status ──────────────────────────────────────────────
    const phaseStatus = SOVEREIGN_PHASES.map(p => {
      const phaseLegSlots = legMap.filter(l => l.phase === p.phase);
      const filled = phaseLegSlots.filter(l => !l.empty).length;
      const all5Deep = phaseLegSlots.filter(l => !l.empty).every(l => l.depth >= SOVEREIGN_DEPTH_TARGET);
      const prevPhase = p.phase > 1 ? SOVEREIGN_PHASES[p.phase - 2] : null;
      const prevPhaseLegs = prevPhase ? legMap.filter(l => l.phase === prevPhase.phase) : null;
      const prevPhaseUnlocked = !prevPhase || (
        prevPhaseLegs.filter(l => !l.empty).length === 4 &&
        prevPhaseLegs.filter(l => !l.empty).every(l => l.depth >= SOVEREIGN_DEPTH_TARGET)
      );
      return {
        phase: p.phase,
        label: p.label,
        unlocked: p.phase === 1 || prevPhaseUnlocked,
        slots_filled: filled,
        all_5deep: all5Deep,
        unlock_message: (p.phase > 1 && !prevPhaseUnlocked)
          ? `Anchor all 4 Phase ${p.phase - 1} legs to 5-deep to unlock`
          : null
      };
    });

    // ── 8. Family Legacy members ────────────────────────────────────────────
    // Direct referrals with family_intent = true from the users table
    let familyMembers = [];
    try {
      const familyLink = userCols.has('referred_by_user_id')
        ? 'referred_by_user_id'
        : userCols.has('referrer_id')
          ? 'referrer_id'
          : null;
      if (familyLink && userCols.has('family_intent')) {
        const legacySelect = userCols.has('legacy_anchor')
          ? 'u.legacy_anchor'
          : 'NULL::text AS legacy_anchor';
        const familyRes = await pool.query(
          `
          SELECT u.id, u.name, u.email, u.plan, u.paid_until, u.last_login,
                 ${legacySelect}
          FROM users u
          WHERE u.${familyLink} = $1
            AND u.family_intent = TRUE
          ORDER BY u.created_at ASC
          `,
          [userId]
        );
        familyMembers = familyRes.rows.map((r) => {
          const isPro = r.plan === 'paid' && r.paid_until && new Date(r.paid_until) > now;
          const lastLoginDate = r.last_login ? new Date(r.last_login) : null;
          const loginedThisMonth =
            lastLoginDate &&
            lastLoginDate.getMonth() === now.getMonth() &&
            lastLoginDate.getFullYear() === now.getFullYear();
          return {
            id: r.id,
            name: r.name || (r.email ? r.email.split('@')[0] : 'Member'),
            email: r.email,
            is_pro: isPro,
            legacy_anchor: r.legacy_anchor,
            heartbeat_ok: loginedThisMonth && isPro,
            at_risk: !isPro
          };
        });
      }
    } catch (familyErr) {
      console.warn('[Sovereign] family legacy soft-fail:', familyErr.message);
      familyMembers = [];
    }

    // ── 9. Orphan pool (company-level free-user holding tank) ───────────────
    let holdingTankCount = 0;
    try {
      const tankRes = await pool.query(`
        SELECT COUNT(*) AS cnt
        FROM users u
        LEFT JOIN affiliates a ON a.user_id = u.id
        WHERE a.id IS NULL
          AND u.referred_by_user_id IS NULL
          AND u.plan != 'paid'
          AND u.created_at > NOW() - INTERVAL '90 days'
      `);
      holdingTankCount = parseInt(tankRes.rows[0]?.cnt || 0);
    } catch (e) { /* non-fatal */ }

    // "Next orphan" — user needs recruits to qualify; show first empty slot >= slot 9
    const firstEmptySlot = legMap.find(l => l.empty);
    const directPersonalCount = directReferrals.filter(r => !['bfs', 'seed'].includes(r.placement_method)).length;
    const recruitsNeededForNextOrphan = Math.max(0, 2 - (directPersonalCount % 20));

    // ── 10. Compliance lights (direct team members) ─────────────────────────
    const complianceLights = legMap
      .filter(l => !l.empty)
      .slice(0, 20)
      .map(l => {
        const lastLogin = l.last_login ? new Date(l.last_login) : null;
        const loginedThisMonth = lastLogin &&
          lastLogin.getMonth() === now.getMonth() &&
          lastLogin.getFullYear() === now.getFullYear();
        const today = now.getDate();
        // Red = past 7th AND not logged in this month OR not active
        // Yellow = logged in but no audit yet
        // Green = active pro + logged in this month
        let status;
        if (l.is_pro && loginedThisMonth) {
          status = 'green'; // subscription active + active this month
        } else if (!l.is_pro) {
          status = 'red';   // subscription lapsed
        } else if (today > 7 && !loginedThisMonth) {
          status = 'red';   // past the 7th, no login
        } else {
          status = 'yellow'; // logged in but audit pending
        }
        return {
          slot: l.slot,
          name: l.name,
          is_pro: l.is_pro,
          status, // 'green' | 'yellow' | 'red'
          last_login: l.last_login
        };
      });

    // ── Build response ───────────────────────────────────────────────────────
    res.json({
      authenticated: true,
      is_affiliate: true,
      affiliate: {
        id: aff.id,
        referral_code: aff.referral_code || user.referral_code || user.affiliate_code || null,
        referral_link: `${process.env.APP_URL || 'https://app.factsmoney.com'}/pricing.html?ref=${encodeURIComponent(aff.referral_code || user.referral_code || user.affiliate_code || '')}`,
        family_referral_link: `${process.env.APP_URL || 'https://app.factsmoney.com'}/pricing.html?ref=${encodeURIComponent(aff.referral_code || user.referral_code || user.affiliate_code || '')}&legacy=1`,
        referral_link_mode: aff.referral_link_mode || 'general',
        status: aff.status || 'active',
        pending_balance_cents: aff.pending_balance_cents || 0,
        approved_balance_cents: aff.approved_balance_cents || 0,
        lifetime_earnings_cents: aff.lifetime_earnings_cents || 0,
        grace_period_ends_at: aff.grace_period_ends_at || null,
        affiliate_level: aff.affiliate_level || 1,
        can_cash_out: (aff.approved_balance_cents || 0) >= PAYOUT_MIN
      },
      user: {
        email: user.email,
        name: user.name,
        survival_runway_months: user.survival_runway_months != null ? user.survival_runway_months : null,
        monthly_burn_cents: user.monthly_burn_cents != null ? user.monthly_burn_cents : null,
        is_facts_certified: user.is_facts_certified || false,
        sovereign_oath_signed: user.sovereign_oath_signed || false
      },
      tfr: {
        level: tfrLevel,
        rank_name: tfrRankName,
        phase: tfrPhase,
        xp: tfrXp,
        xp_progress: tfrXpProgress
      },
      heartbeat: {
        this_month_complete: heartbeatComplete,
        completed_at: heartbeatCompletedAt,
        month_year: monthYear,
        due_date: dueDateStr
      },
      wallet: {
        pending_balance_cents: aff.pending_balance_cents || 0,
        approved_balance_cents: aff.approved_balance_cents || 0,
        can_cash_out: (aff.approved_balance_cents || 0) >= PAYOUT_MIN,
        minimum_cents: PAYOUT_MIN,
        vesting_day: vestingDay,
        vesting_completion_date: vestingDate,
        oldest_pending_date: oldestPendingDate,
        next_payout_date: nextPayoutDate.toISOString().split('T')[0]
      },
      leg_map: legMap,
      phases: phaseStatus,
      family_members: familyMembers,
      orphan_pool: {
        company_release_split: '20:1',
        holding_tank_count: holdingTankCount,
        recruits_needed_for_next_orphan: recruitsNeededForNextOrphan,
        next_orphan_slot: firstEmptySlot?.slot || null
      },
      compliance: complianceLights
    });
  } catch (err) {
    console.error('[Sovereign] GET /api/affiliate/sovereign-dashboard error:', err.message);
    res.status(500).json({ error: 'Failed to load sovereign dashboard' });
  }
});

// POST /api/affiliate/heartbeat — mark current month's heartbeat complete
app.post('/api/affiliate/heartbeat', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const now = new Date();
    const monthYear = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Verify user is an affiliate
    const affRes = await pool.query('SELECT id FROM affiliates WHERE user_id = $1', [userId]);
    if (!affRes.rows.length) {
      return res.status(403).json({ error: 'Not an affiliate' });
    }

    // Upsert heartbeat
    await pool.query(`
      INSERT INTO affiliate_heartbeats (user_id, month_year, completed_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (user_id, month_year) DO UPDATE SET completed_at = EXCLUDED.completed_at
    `, [userId, monthYear]);

    // Update last_heartbeat_at on affiliate record
    await pool.query(
      `UPDATE affiliates SET last_heartbeat_at = NOW(), updated_at = NOW() WHERE user_id = $1`,
      [userId]
    );

    res.json({ success: true, month_year: monthYear, completed_at: now.toISOString() });
  } catch (err) {
    console.error('[Sovereign] POST /api/affiliate/heartbeat error:', err.message);
    res.status(500).json({ error: 'Failed to save heartbeat' });
  }
});

// POST /api/affiliate/referral-link-mode — toggle referral link mode
app.post('/api/affiliate/referral-link-mode', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { mode } = req.body;
    if (!['general', 'family_legacy'].includes(mode)) {
      return res.status(400).json({ error: 'Invalid mode. Use general or family_legacy' });
    }
    const result = await pool.query(
      `UPDATE affiliates SET referral_link_mode = $1, updated_at = NOW()
       WHERE user_id = $2 RETURNING referral_link_mode`,
      [mode, userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Not an affiliate' });
    res.json({ success: true, referral_link_mode: result.rows[0].referral_link_mode });
  } catch (err) {
    console.error('[Sovereign] POST /api/affiliate/referral-link-mode error:', err.message);
    res.status(500).json({ error: 'Failed to update referral link mode' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ════════════════════════════════════════════════════════════════════════════
//  FUTURE GENERATIONS — SUCCESSION & TRANSFERABILITY SYSTEM
// ════════════════════════════════════════════════════════════════════════════

// ─── Helper: generate secure random token ──────────────────────────────────
function generateSuccessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

// ─── GET /api/affiliate/succession ─────────────────────────────────────────
// Returns the current user's succession plan (designation) + any active transfer
app.get('/api/affiliate/succession', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    // Get affiliate record with succession plan fields
    const affResult = await pool.query(
      `SELECT a.id, a.user_id, a.status, a.referral_code,
              a.successor_name, a.successor_email, a.successor_relationship,
              a.succession_authorized_date, a.succession_signature_data, a.successor_id,
              u2.email AS successor_user_email, u2.name AS successor_user_name
         FROM affiliates a
         LEFT JOIN users u2 ON u2.id = a.successor_id
        WHERE a.user_id = $1`,
      [userId]
    );

    if (!affResult.rows.length) {
      return res.status(404).json({ error: 'Not an affiliate' });
    }

    const aff = affResult.rows[0];

    // Get any pending/active transfer
    const transferResult = await pool.query(
      `SELECT st.*, u_succ.email AS successor_user_email, u_admin.email AS admin_email
         FROM succession_transfers st
         LEFT JOIN users u_succ ON u_succ.id = st.successor_id
         LEFT JOIN users u_admin ON u_admin.id = st.admin_id
        WHERE st.affiliate_id = $1
          AND st.status NOT IN ('rejected','cancelled')
        ORDER BY st.created_at DESC
        LIMIT 1`,
      [aff.id]
    );

    res.json({
      success: true,
      succession_plan: {
        successor_name: aff.successor_name,
        successor_email: aff.successor_email,
        successor_relationship: aff.successor_relationship,
        succession_authorized_date: aff.succession_authorized_date,
        successor_id: aff.successor_id,
        successor_user_email: aff.successor_user_email,
        successor_user_name: aff.successor_user_name,
        is_designated: !!(aff.successor_email)
      },
      active_transfer: transferResult.rows[0] || null
    });
  } catch (err) {
    console.error('[Succession] GET /api/affiliate/succession error:', err.message);
    res.status(500).json({ error: 'Failed to load succession plan' });
  }
});

// ─── POST /api/affiliate/succession ────────────────────────────────────────
// Save / update the succession designation (the account holder signs here)
app.post('/api/affiliate/succession', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { successor_name, successor_email, successor_relationship, signature } = req.body;

    if (!successor_email || !successor_name || !successor_relationship || !signature) {
      return res.status(400).json({ error: 'successor_name, successor_email, successor_relationship, and signature are required' });
    }

    const validRelationships = ['child','grandchild','spouse','sibling','trust','other'];
    if (!validRelationships.includes(successor_relationship)) {
      return res.status(400).json({ error: 'Invalid relationship. Must be one of: ' + validRelationships.join(', ') });
    }

    // Verify caller is an affiliate
    const affResult = await pool.query(
      `SELECT id FROM affiliates WHERE user_id = $1`,
      [userId]
    );
    if (!affResult.rows.length) {
      return res.status(404).json({ error: 'You must be an affiliate to designate a successor' });
    }

    // Try to find the successor by email (they may not have an account yet)
    const successorUserResult = await pool.query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
      [successor_email]
    );
    const successorUserId = successorUserResult.rows[0]?.id || null;

    // Save the designation
    await pool.query(
      `UPDATE affiliates SET
        successor_name = $1,
        successor_email = $2,
        successor_relationship = $3,
        succession_authorized_date = NOW(),
        succession_signature_data = $4,
        successor_id = $5,
        updated_at = NOW()
       WHERE user_id = $6`,
      [successor_name, successor_email, successor_relationship, signature, successorUserId, userId]
    );

    res.json({
      success: true,
      message: 'Succession plan saved. Your designated successor has been recorded.',
      successor_found_in_system: !!successorUserId
    });
  } catch (err) {
    console.error('[Succession] POST /api/affiliate/succession error:', err.message);
    res.status(500).json({ error: 'Failed to save succession plan' });
  }
});

// ─── POST /api/affiliate/succession/initiate-transfer ──────────────────────
// Account holder initiates a voluntary transfer (creates a succession_transfer record)
app.post('/api/affiliate/succession/initiate-transfer', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { signature } = req.body;

    if (!signature) return res.status(400).json({ error: 'Digital signature is required to initiate transfer' });

    // Verify caller is active affiliate with a succession plan
    const affResult = await pool.query(
      `SELECT id, successor_email, successor_name, successor_relationship, successor_id, status
         FROM affiliates
        WHERE user_id = $1`,
      [userId]
    );
    if (!affResult.rows.length) return res.status(404).json({ error: 'Not an affiliate' });

    const aff = affResult.rows[0];
    if (!aff.successor_email) {
      return res.status(400).json({ error: 'No successor designated. Please save your succession plan first.' });
    }

    // Check no active transfer already pending
    const existingResult = await pool.query(
      `SELECT id, status FROM succession_transfers
        WHERE affiliate_id = $1 AND status IN ('pending_successor_signature','pending_admin_approval')
        LIMIT 1`,
      [aff.id]
    );
    if (existingResult.rows.length) {
      return res.status(409).json({ error: 'A transfer request is already in progress.', status: existingResult.rows[0].status });
    }

    // Generate successor sign token
    const signToken = generateSuccessionToken();
    const tokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    // Create the transfer record
    const insertResult = await pool.query(
      `INSERT INTO succession_transfers (
        affiliate_id, transfer_type, status,
        successor_id, successor_email, successor_name, successor_relationship,
        transferor_signed_at, transferor_signature,
        successor_sign_token, successor_sign_token_expires,
        created_at, updated_at
       ) VALUES ($1, 'voluntary', 'pending_successor_signature',
                 $2, $3, $4, $5,
                 NOW(), $6,
                 $7, $8,
                 NOW(), NOW())
       RETURNING id`,
      [
        aff.id,
        aff.successor_id, aff.successor_email, aff.successor_name, aff.successor_relationship,
        signature,
        signToken, tokenExpiry
      ]
    );

    const transferId = insertResult.rows[0].id;

    // Generate the sign URL for the successor
    const baseUrl = process.env.APP_URL || 'https://app.factsmoney.com';
    const signUrl = `${baseUrl}/succession-sign?token=${signToken}`;

    console.log(`[Succession] Transfer #${transferId} initiated by user ${userId}. Successor sign URL: ${signUrl}`);

    res.json({
      success: true,
      message: 'Voluntary transfer initiated. Your successor must sign to proceed.',
      transfer_id: transferId,
      successor_sign_url: signUrl,
      token_expires: tokenExpiry.toISOString()
    });
  } catch (err) {
    console.error('[Succession] POST /api/affiliate/succession/initiate-transfer error:', err.message);
    res.status(500).json({ error: 'Failed to initiate transfer' });
  }
});

// ─── GET /succession-sign ───────────────────────────────────────────────────
// Public page for successor to review and sign a transfer
app.get('/succession-sign', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'succession-sign.html'));
});

// ─── GET /api/succession/sign/:token ───────────────────────────────────────
// Get transfer details for the sign page (public, no auth)
app.get('/api/succession/sign/:token', async (req, res) => {
  try {
    const { token } = req.params;

    const result = await pool.query(
      `SELECT st.id, st.status, st.successor_email, st.successor_name, st.successor_relationship,
              st.transfer_type, st.transferor_signed_at, st.successor_sign_token_expires,
              a.referral_code, u_orig.name AS original_holder_name, u_orig.email AS original_holder_email
         FROM succession_transfers st
         JOIN affiliates a ON a.id = st.affiliate_id
         JOIN users u_orig ON u_orig.id = a.user_id
        WHERE st.successor_sign_token = $1`,
      [token]
    );

    if (!result.rows.length) return res.status(404).json({ error: 'Invalid or expired sign link' });

    const transfer = result.rows[0];

    if (transfer.status !== 'pending_successor_signature') {
      return res.json({ success: true, transfer, already_signed: true });
    }

    if (new Date(transfer.successor_sign_token_expires) < new Date()) {
      return res.status(410).json({ error: 'This sign link has expired. Ask the transfer initiator to resend.' });
    }

    res.json({ success: true, transfer, already_signed: false });
  } catch (err) {
    console.error('[Succession] GET /api/succession/sign/:token error:', err.message);
    res.status(500).json({ error: 'Failed to load transfer' });
  }
});

// ─── POST /api/succession/sign/:token ──────────────────────────────────────
// Successor signs the transfer (public, no auth — verified by token)
app.post('/api/succession/sign/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const { signature } = req.body;

    if (!signature) return res.status(400).json({ error: 'Signature is required' });

    // Find the transfer
    const result = await pool.query(
      `SELECT id, status, successor_sign_token_expires, affiliate_id
         FROM succession_transfers
        WHERE successor_sign_token = $1`,
      [token]
    );

    if (!result.rows.length) return res.status(404).json({ error: 'Invalid or expired sign link' });

    const transfer = result.rows[0];

    if (transfer.status !== 'pending_successor_signature') {
      return res.status(409).json({ error: 'This transfer has already been signed or processed' });
    }

    if (new Date(transfer.successor_sign_token_expires) < new Date()) {
      return res.status(410).json({ error: 'This sign link has expired' });
    }

    // Try to find successor's user account
    const affiliateResult = await pool.query(
      `SELECT successor_email, successor_id FROM affiliates
        WHERE id = $1`, [transfer.affiliate_id]
    );
    const succEmail = affiliateResult.rows[0]?.successor_email;
    const succUserResult = succEmail
      ? await pool.query(`SELECT id FROM users WHERE LOWER(email) = LOWER($1)`, [succEmail])
      : { rows: [] };
    const successorUserId = succUserResult.rows[0]?.id || null;

    // Record successor signature → move to pending_admin_approval
    await pool.query(
      `UPDATE succession_transfers SET
        successor_signed_at = NOW(),
        successor_signature = $1,
        successor_id = COALESCE(successor_id, $2),
        status = 'pending_admin_approval',
        updated_at = NOW()
       WHERE id = $3`,
      [signature, successorUserId, transfer.id]
    );

    res.json({
      success: true,
      message: 'Thank you for signing. This transfer is now pending corporate approval.'
    });
  } catch (err) {
    console.error('[Succession] POST /api/succession/sign/:token error:', err.message);
    res.status(500).json({ error: 'Failed to record signature' });
  }
});

// ─── GET /api/admin/succession/plans ───────────────────────────────────────
// Admin: list all affiliate succession plans


// ─── GET /api/admin/succession/transfers ───────────────────────────────────
// Admin: list all succession transfers


// ─── POST /api/admin/succession/transfers/:id/execute ──────────────────────
// Admin: execute a voluntary transfer (both parties have signed)


// ─── POST /api/admin/succession/transfers/:id/reject ───────────────────────
// Admin: reject a transfer


// ─── POST /api/admin/succession/transfers/:id/death-override ───────────────
// Admin: corporate override for death/incapacitation (no successor signature required)
// This swaps legal_name + tax_id on the account, keeping node_id intact


// ─── GET /api/admin/succession/probation ───────────────────────────────────
// Admin: list transfers in probation (monitoring successor compliance)


// ─────────────────────────────────────────────────────────────────────────────
// ─── RETAIL-TO-AFFILIATE CONVERSION FLOW ─────────────────────────────────────
// Phase 2 / Task 4 of Freedom Engine rebuild.
// These routes power the Graduation Screen that appears when a Pro user
// completes their FACTS Certification and has not yet joined as an affiliate.
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/affiliate/graduation-check
// Returns whether the graduation modal should be shown for the current user.
// Conditions: Pro subscriber + FACTS certified + not already affiliate + not already chose retail
app.get('/api/affiliate/graduation-check', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    const userRes = await pool.query(
      `SELECT plan, paid_until, is_creator,
              is_facts_certified, sovereign_oath_signed,
              retail_choice_logged, retail_choice_logged_at,
              graduation_modal_shown
         FROM users WHERE id = $1`,
      [userId]
    );

    if (!userRes.rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = userRes.rows[0];

    // Admin / creator cannot participate in income-generating programs
    if (isAdminIncomeBlockedUser(user)) {
      return res.json({ should_show: false, reason: 'admin_income_blocked' });
    }

    // Must be a paid Pro subscriber
    const isPro = await hasProAccess(userId);
    if (!isPro) {
      return res.json({ should_show: false, reason: 'not_pro' });
    }

    // Must have completed FACTS Certification, or be an eligible waived beta member
    if (!user.is_facts_certified
        && !(await require('./lib/affiliateCommissionWaiver').isWaivedUser(pool, userId))) {
      return res.json({ should_show: false, reason: 'not_certified',
                        is_certified: false });
    }

    // Check if already an affiliate
    const affiliateRes = await pool.query(
      'SELECT id, status, referral_code FROM affiliates WHERE user_id = $1',
      [userId]
    );
    const isAffiliate = affiliateRes.rows.length > 0;
    if (isAffiliate) {
      return res.json({
        should_show: false,
        reason: 'already_affiliate',
        is_certified: true,
        is_affiliate: true,
        referral_code: affiliateRes.rows[0].referral_code
      });
    }

    // Already explicitly chose retail — don't show again (they can unlock via settings)
    if (user.retail_choice_logged) {
      return res.json({
        should_show: false,
        reason: 'chose_retail',
        is_certified: true,
        is_affiliate: false,
        chose_retail: true,
        retail_choice_logged_at: user.retail_choice_logged_at
      });
    }

    // Show the graduation screen
    res.json({
      should_show: true,
      is_certified: true,
      is_affiliate: false,
      chose_retail: false,
      sovereign_oath_signed: user.sovereign_oath_signed || false,
      graduation_modal_shown: user.graduation_modal_shown || false
    });
  } catch (err) {
    console.error('[Graduation] GET /api/affiliate/graduation-check error:', err.message);
    res.status(500).json({ error: 'Failed to check graduation status' });
  }
});

// POST /api/affiliate/graduation-shown
// Records that the graduation modal was displayed (idempotent).
app.post('/api/affiliate/graduation-shown', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    await pool.query(
      `UPDATE users SET graduation_modal_shown = TRUE, graduation_modal_shown_at = NOW()
         WHERE id = $1 AND graduation_modal_shown = FALSE`,
      [userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('[Graduation] POST /api/affiliate/graduation-shown error:', err.message);
    res.status(500).json({ error: 'Failed to record modal shown' });
  }
});

// POST /api/affiliate/retail-choice
// Logs that the user explicitly chose to remain a Retail user.
// Critical for FTC compliance — proves opt-in is voluntary and people use
// the software independently of the affiliate opportunity.
app.post('/api/affiliate/retail-choice', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    await pool.query(
      `UPDATE users
          SET retail_choice_logged = TRUE,
              retail_choice_logged_at = NOW()
        WHERE id = $1`,
      [userId]
    );

    console.log(`[Graduation] User ${userId} chose Retail. Logged at ${new Date().toISOString()} (FTC record).`);

    res.json({
      success: true,
      message: 'Retail choice recorded. You can unlock affiliate status any time from Settings.',
      retail_choice_logged_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('[Graduation] POST /api/affiliate/retail-choice error:', err.message);
    res.status(500).json({ error: 'Failed to log retail choice' });
  }
});

// POST /api/affiliate/sign-oath
// Signs the Sovereign Oath — a prerequisite for activating affiliate status.
// Records signature with timestamp and IP for audit trail.
app.post('/api/affiliate/sign-oath', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { signature_name } = req.body;

    if (!signature_name || signature_name.trim().length < 2) {
      return res.status(400).json({ error: 'A valid signature name is required to sign the Sovereign Oath.' });
    }

    // Check user exists and isn't creator
    const userRes = await pool.query(
      'SELECT id, is_creator, sovereign_oath_signed FROM users WHERE id = $1',
      [userId]
    );
    if (!userRes.rows.length) return res.status(404).json({ error: 'User not found' });
    if (userRes.rows[0].is_creator) return res.status(403).json({ error: 'Account not eligible.' });

    // Idempotent — already signed is fine
    if (userRes.rows[0].sovereign_oath_signed) {
      return res.json({ success: true, already_signed: true });
    }

    await pool.query(
      `UPDATE users
          SET sovereign_oath_signed = TRUE,
              sovereign_oath_signed_at = NOW()
        WHERE id = $1`,
      [userId]
    );

    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress;
    console.log(`[Sovereign Oath] User ${userId} signed oath as "${signature_name.trim()}" from ${ip} at ${new Date().toISOString()}`);

    res.json({ success: true, signed_at: new Date().toISOString() });
  } catch (err) {
    console.error('[Graduation] POST /api/affiliate/sign-oath error:', err.message);
    res.status(500).json({ error: 'Failed to sign oath' });
  }
});

// POST /api/affiliate/graduate
// Full graduation flow: sign oath (if not already) + create affiliate record.
// Returns the referral link immediately after completion.
app.post('/api/affiliate/graduate', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { signature_name } = req.body;

    if (!signature_name || signature_name.trim().length < 2) {
      return res.status(400).json({ error: 'A valid signature name is required to sign the Sovereign Oath.' });
    }

    // Load user details
    const userRes = await pool.query(
      `SELECT id, email, name, plan, paid_until, is_creator,
              is_facts_certified, sovereign_oath_signed
         FROM users WHERE id = $1`,
      [userId]
    );
    if (!userRes.rows.length) return res.status(404).json({ error: 'User not found' });

    const user = userRes.rows[0];

    if (user.is_creator) {
      return res.status(403).json({ error: 'This account is not eligible to join The Freedom Engine.' });
    }

    // Must be Pro
    const isPro = await hasProAccess(userId);
    if (!isPro) {
      return res.status(403).json({ error: 'Only active paid subscribers can unlock Freedom Engine affiliate status.' });
    }

    // Must be FACTS certified, or be an eligible waived beta member
    const waivedGraduate = await require('./lib/affiliateCommissionWaiver').isWaivedUser(pool, userId);
    if (!user.is_facts_certified && !waivedGraduate) {
      return res.status(403).json({ error: 'FACTS Certification must be complete before unlocking affiliate status.' });
    }

    // Check if already an affiliate
    const existingAffiliate = await pool.query(
      'SELECT * FROM affiliates WHERE user_id = $1',
      [userId]
    );
    if (existingAffiliate.rows.length > 0) {
      const aff = existingAffiliate.rows[0];
      const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
      return res.json({
        success: true,
        already_affiliate: true,
        referral_code: aff.referral_code,
        referral_link: `${appUrl}/signup?ref=${aff.referral_code}`,
        affiliate_status: aff.status
      });
    }

    // Step 1: Sign the Sovereign Oath (idempotent)
    if (!user.sovereign_oath_signed) {
      await pool.query(
        `UPDATE users
            SET sovereign_oath_signed = TRUE,
                sovereign_oath_signed_at = NOW()
          WHERE id = $1`,
        [userId]
      );
      const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress;
      console.log(`[Sovereign Oath] User ${userId} signed oath as "${signature_name.trim()}" from ${ip} at ${new Date().toISOString()}`);
    }

    // Step 2: Clear any prior retail_choice flag (they changed their mind)
    await pool.query(
      `UPDATE users SET retail_choice_logged = FALSE, retail_choice_logged_at = NULL WHERE id = $1`,
      [userId]
    );

    // Step 3: Generate unique referral code
    let referralCode;
    let attempts = 0;
    while (attempts < 10) {
      referralCode = generateReferralCode(user.email);
      const codeCheck = await pool.query('SELECT id FROM affiliates WHERE referral_code = $1', [referralCode]);
      if (codeCheck.rows.length === 0) break;
      attempts++;
    }

    // Step 4: Determine tree placement
    const placement = await determineAffiliatePlacement(userId);

    // Step 5: Create affiliate record with status = active
    const result = await pool.query(
      `INSERT INTO affiliates (user_id, email, referral_code, status, good_standing_started_at,
                               parent_affiliate_id, affiliate_level, placement_method)
       VALUES ($1, $2, $3, 'active', NOW(), $4, $5, $6) RETURNING *`,
      [userId, user.email.toLowerCase(), referralCode,
       placement.parentAffiliateId, placement.affiliateLevel, placement.placementMethod]
    );

    // Step 6: Sync referred_by_user_id for commission chain
    if (placement.parentUserId) {
      await pool.query(
        `UPDATE users SET referred_by_user_id = $1 WHERE id = $2 AND referred_by_user_id IS NULL`,
        [placement.parentUserId, userId]
      );
    }

    const aff = result.rows[0];
    const appUrl = process.env.APP_URL || 'https://app.factsmoney.com';
    const referralLink = `${appUrl}/signup?ref=${referralCode}`;

    console.log(`[Graduation] User ${userId} graduated to affiliate. Code: ${referralCode}, Level: ${placement.affiliateLevel}`);

    res.json({
      success: true,
      message: 'Welcome to The Freedom Engine! Your affiliate link is active.',
      referral_code: referralCode,
      referral_link: referralLink,
      affiliate_status: 'active',
      affiliate_activation_date: new Date().toISOString(),
      affiliate_level: placement.affiliateLevel,
      orphan_eligible: true // First orphan is available on join
    });
  } catch (err) {
    console.error('[Graduation] POST /api/affiliate/graduate error:', err.message);
    res.status(500).json({ error: 'Failed to complete graduation' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ─── CERTIFICATION GATE ──────────────────────────────────────────────────────
// Controls access to the Freedom Engine referral link.
// All 5 conditions must be met before the referral link is revealed.
//
//   1. Active Pro subscription         (hasProAccess)
//   2. Discovery Scan completed        (users.discovery_scan_completed)
//   3. Bank account linked via Plaid   (plaid_accounts count > 0, cached in users.bank_linked)
//   4. Credit profile uploaded         (users.credit_report_uploaded)
//   5. Sovereign Oath signed           (users.sovereign_oath_signed)
//
// AI Sweep: once bank is linked, scan plaid_transactions for outgoing payments
// to financial institutions not covered by a linked plaid_account.
// ─────────────────────────────────────────────────────────────────────────────

// Known financial institution keywords for AI Sweep transaction matching
const FINANCIAL_INSTITUTION_KEYWORDS = [
  'chase', 'wells fargo', 'bank of america', 'citibank', 'citi ', 'us bank',
  'pnc bank', 'capital one', 'td bank', 'truist', 'regions bank', 'suntrust',
  'fifth third', 'citizens bank', 'huntington', 'keybank', 'ally bank',
  'discover bank', 'synchrony', 'american express', 'amex', 'barclays',
  'vanguard', 'fidelity', 'schwab', 'merrill', 'edward jones', 'td ameritrade',
  'e*trade', 'etrade', 'robinhood', 'betterment', 'wealthfront', 'sofi',
  'navient', 'sallie mae', 'nelnet', 'mohela', 'aidvantage', 'fedloan',
  'great lakes', 'cornerstone', 'granite state', 'aspire', 'uheaa',
  'usaa', 'navy federal', 'pentagon federal', 'penfed', 'alliant',
  'affirm', 'afterpay', 'klarna', 'sezzle', 'uplift', 'bread financial',
  'paypal credit', 'marcus', 'goldman sachs', 'credit acceptance',
  'carmax auto', 'carvana', 'loan payment', 'mortgage payment', 'home loan',
  'car payment', 'auto loan', 'student loan', 'credit card payment'
];

/**
 * Run the AI Sweep for a user.
 * Looks at outgoing Plaid transactions and flags institutions found in transaction
 * names/merchant_names that are NOT already linked as plaid_accounts.
 * Returns array of { institution, transaction_id, amount, date, name }
 */
async function runCertificationAISweep(userId) {
  try {
    // Get linked Plaid institution names for this user (already declared)
    const linkedRes = await pool.query(
      `SELECT DISTINCT LOWER(institution_name) AS inst
         FROM plaid_accounts
        WHERE user_id = $1 AND institution_name IS NOT NULL`,
      [userId]
    );
    const linkedInstitutions = new Set(linkedRes.rows.map(r => r.inst));

    // Get recent outgoing transactions (last 90 days, negative amount = outgoing in Plaid)
    const txnRes = await pool.query(
      `SELECT plaid_transaction_id, name, merchant_name, amount, date
         FROM plaid_transactions
        WHERE user_id = $1
          AND amount > 0
          AND date >= NOW() - INTERVAL '90 days'
        ORDER BY date DESC
        LIMIT 500`,
      [userId]
    );

    const flagged = [];
    const seenInstitutions = new Set();

    for (const txn of txnRes.rows) {
      const txnName = (txn.name || '').toLowerCase();
      const merchantName = (txn.merchant_name || '').toLowerCase();
      const combined = txnName + ' ' + merchantName;

      for (const keyword of FINANCIAL_INSTITUTION_KEYWORDS) {
        if (combined.includes(keyword)) {
          // Check if this institution is already linked
          let isLinked = false;
          for (const linkedInst of linkedInstitutions) {
            if (linkedInst.includes(keyword) || keyword.includes(linkedInst)) {
              isLinked = true;
              break;
            }
          }

          if (!isLinked && !seenInstitutions.has(keyword)) {
            seenInstitutions.add(keyword);
            // Canonicalize institution name from the transaction
            const displayName = txn.merchant_name || txn.name;
            flagged.push({
              institution: displayName,
              keyword: keyword,
              amount: txn.amount,
              date: txn.date,
              transaction_name: txn.name
            });
          }
          break; // Don't double-flag same transaction
        }
      }
    }

    return flagged;
  } catch (err) {
    console.error('[Certification] AI Sweep error:', err.message);
    return []; // Non-fatal — sweep failure doesn't block certification
  }
}

// GET /api/certification/status
// Returns the full certification gate state for the authenticated user.
app.get('/api/certification/status', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;

    const userRes = await pool.query(
      `SELECT id, plan, paid_until, is_creator,
              discovery_scan_completed,
              bank_linked, credit_report_uploaded,
              sovereign_oath_signed,
              certification_status, certification_date,
              is_facts_certified, flagged_institutions
         FROM users WHERE id = $1`,
      [userId]
    );

    if (!userRes.rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = userRes.rows[0];

    // ── Gate 1: Pro subscription ──
    const isPro = await hasProAccess(userId);

    // ── Gate 2: Discovery Scan ──
    const discoveryDone = user.discovery_scan_completed === true;

    // ── Gate 3: Bank Linked (Plaid) ──
    const plaidRes = await pool.query(
      'SELECT COUNT(*) AS cnt FROM plaid_accounts WHERE user_id = $1',
      [userId]
    );
    const bankLinked = parseInt(plaidRes.rows[0].cnt) > 0;

    // Sync bank_linked field if it changed
    if (bankLinked !== user.bank_linked) {
      await pool.query('UPDATE users SET bank_linked = $1 WHERE id = $2', [bankLinked, userId]);
    }

    // ── Gate 4: Credit Report Uploaded ──
    const creditReportUploaded = user.credit_report_uploaded === true;

    // ── Gate 5: Sovereign Oath Signed ──
    const oathSigned = user.sovereign_oath_signed === true;

    // ── AI Sweep (only if bank is linked) ──
    let sweepAlerts = [];
    let currentFlagged = user.flagged_institutions || [];

    if (bankLinked) {
      sweepAlerts = await runCertificationAISweep(userId);
      // Only keep alerts that haven't been acknowledged yet
      const acknowledgedNames = new Set(
        currentFlagged.filter(f => f.acknowledged).map(f => f.institution?.toLowerCase())
      );
      sweepAlerts = sweepAlerts.filter(
        a => !acknowledgedNames.has((a.institution || '').toLowerCase())
      );
    }

    // ── Compute certification gate ──
    const allGatesMet = isPro && discoveryDone && bankLinked && creditReportUploaded && oathSigned && sweepAlerts.length === 0;

    let certStatus = user.certification_status || 'incomplete';

    if (allGatesMet && certStatus !== 'certified') {
      // Promote to certified!
      certStatus = 'certified';
      await pool.query(
        `UPDATE users
            SET certification_status = 'certified',
                certification_date    = NOW(),
                is_facts_certified    = TRUE
          WHERE id = $1`,
        [userId]
      );
      console.log(`[Certification] User ${userId} earned Sovereign Certification`);
    } else if (!allGatesMet && certStatus === 'certified') {
      // Lost certification (e.g., subscription lapsed) — downgrade gracefully
      certStatus = 'incomplete';
      await pool.query(
        `UPDATE users
            SET certification_status = 'incomplete',
                is_facts_certified    = FALSE
          WHERE id = $1`,
        [userId]
      );
      console.log(`[Certification] User ${userId} lost Sovereign Certification — gate condition no longer met`);
    }

    res.json({
      success: true,
      certification: {
        status: certStatus,
        certificationDate: user.certification_date,
        isCertified: certStatus === 'certified',
        gates: {
          isPro,
          discoveryDone,
          bankLinked,
          creditReportUploaded,
          oathSigned
        },
        sweepAlerts,       // New undeclared institutions found
        pendingSweepCount: sweepAlerts.length,
        allGatesMet
      }
    });
  } catch (err) {
    console.error('[Certification] GET /api/certification/status error:', err.message);
    res.status(500).json({ error: 'Failed to load certification status' });
  }
});

// POST /api/certification/upload-credit-report
// Marks the credit profile as uploaded/acknowledged by the user.
// Accepts either a PDF upload marker or a manual debt acknowledgment.
app.post('/api/certification/upload-credit-report', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { method } = req.body; // 'pdf_upload' | 'manual_entry'

    await pool.query(
      `UPDATE users SET credit_report_uploaded = TRUE WHERE id = $1`,
      [userId]
    );

    console.log(`[Certification] User ${userId} completed credit profile (method: ${method || 'not specified'})`);

    res.json({
      success: true,
      message: 'Credit profile recorded. This gate is now complete.',
      credit_report_uploaded: true
    });
  } catch (err) {
    console.error('[Certification] POST /api/certification/upload-credit-report error:', err.message);
    res.status(500).json({ error: 'Failed to update credit report status' });
  }
});

// POST /api/certification/acknowledge-sweep
// User acknowledges flagged institutions from the AI Sweep.
// They confirm the institution is closed/inactive or link it via Plaid.
app.post('/api/certification/acknowledge-sweep', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { institutionName, action } = req.body; // action: 'acknowledge' | 'will_link'

    if (!institutionName) {
      return res.status(400).json({ error: 'institutionName is required' });
    }

    // Load existing flagged list
    const userRes = await pool.query(
      'SELECT flagged_institutions FROM users WHERE id = $1',
      [userId]
    );
    const currentFlagged = userRes.rows[0]?.flagged_institutions || [];

    // Find or create entry for this institution
    const existing = currentFlagged.find(
      f => (f.institution || '').toLowerCase() === institutionName.toLowerCase()
    );

    if (existing) {
      existing.acknowledged = true;
      existing.acknowledgedAt = new Date().toISOString();
      existing.action = action || 'acknowledge';
    } else {
      currentFlagged.push({
        institution: institutionName,
        acknowledged: true,
        acknowledgedAt: new Date().toISOString(),
        action: action || 'acknowledge'
      });
    }

    await pool.query(
      'UPDATE users SET flagged_institutions = $1 WHERE id = $2',
      [JSON.stringify(currentFlagged), userId]
    );

    console.log(`[Certification] User ${userId} acknowledged institution: ${institutionName} (action: ${action})`);

    res.json({
      success: true,
      message: `"${institutionName}" has been acknowledged.`,
      acknowledged: true
    });
  } catch (err) {
    console.error('[Certification] POST /api/certification/acknowledge-sweep error:', err.message);
    res.status(500).json({ error: 'Failed to acknowledge institution' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════
// ─── SOVEREIGN OATH — DIGITAL SIGNING FLOW ───────────────
// ═══════════════════════════════════════════════════════════
// The mandatory digital contract every user must sign before
// their Freedom Engine referral link is revealed.
// This is the final step of the Certification Gate.
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/sovereign-oath/status
// Returns current oath status for the authenticated user.
// Used by the sovereign-oath.html page to determine whether to show the form
// or the already-signed state.
app.get('/api/sovereign-oath/status', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT name, email,
              sovereign_oath_signed,
              sovereign_oath_signed_at,
              sovereign_oath_legal_name,
              sovereign_oath_version,
              discovery_scan_completed
         FROM users WHERE id = $1`,
      [req.userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    const u = result.rows[0];

    res.json({
      success: true,
      signed: u.sovereign_oath_signed === true,
      signed_at: u.sovereign_oath_signed_at || null,
      legal_name: u.sovereign_oath_legal_name || null,
      version: u.sovereign_oath_version || null,
      discovery_scan_completed: u.discovery_scan_completed === true,
      user_name: u.name || null,
      user_email: u.email || null
    });
  } catch (err) {
    console.error('[SovereignOath] GET /api/sovereign-oath/status error:', err.message);
    res.status(500).json({ error: 'Failed to load oath status' });
  }
});

// POST /api/sovereign-oath/sign
// Records the user's digital signature for the Sovereign Oath.
// Requires: typed legal name, both checkboxes confirmed, version identifier.
// Idempotent — calling again after signing returns the existing record.
app.post('/api/sovereign-oath/sign', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const {
      legal_name,
      version,
      check_product_first,
      check_independent_contractor
    } = req.body;

    // Validation
    if (!legal_name || typeof legal_name !== 'string' || legal_name.trim().length < 2) {
      return res.status(400).json({ error: 'A valid full legal name is required.' });
    }
    if (!check_product_first || !check_independent_contractor) {
      return res.status(400).json({ error: 'Both agreement checkboxes must be confirmed.' });
    }

    const cleanName = legal_name.trim();
    const oathVersion = (version && typeof version === 'string') ? version.trim() : 'v1';

    // Check if already signed — idempotent
    const existing = await pool.query(
      'SELECT sovereign_oath_signed, sovereign_oath_signed_at, sovereign_oath_legal_name FROM users WHERE id = $1',
      [userId]
    );
    if (existing.rows[0]?.sovereign_oath_signed === true) {
      return res.json({
        success: true,
        already_signed: true,
        signed_at: existing.rows[0].sovereign_oath_signed_at,
        legal_name: existing.rows[0].sovereign_oath_legal_name,
        message: 'Sovereign Oath already on record.'
      });
    }

    const signedAt = new Date();

    // Record the signature
    await pool.query(
      `UPDATE users
          SET sovereign_oath_signed      = TRUE,
              sovereign_oath_signed_at   = $1,
              sovereign_oath_legal_name  = $2,
              sovereign_oath_version     = $3,
              updated_at                 = NOW()
        WHERE id = $4`,
      [signedAt, cleanName, oathVersion, userId]
    );

    console.log(`[SovereignOath] User ${userId} signed Sovereign Oath (name: "${cleanName}", version: ${oathVersion})`);

    // Trigger certification gate re-check — promotes to 'certified' if all gates met
    // (fires async, non-blocking — user gets instant success response)
    pool.query(
      `SELECT certification_status, discovery_scan_completed, bank_linked, credit_report_uploaded
         FROM users WHERE id = $1`,
      [userId]
    ).then(async (gateRes) => {
      if (!gateRes.rows.length) return;
      const g = gateRes.rows[0];
      const isPro = await hasProAccess(userId);
      const allMet = isPro && g.discovery_scan_completed && g.bank_linked && g.credit_report_uploaded;
      if (allMet && g.certification_status !== 'certified') {
        await pool.query(
          `UPDATE users
              SET certification_status = 'certified',
                  certification_date   = NOW(),
                  is_facts_certified   = TRUE
            WHERE id = $1`,
          [userId]
        );
        console.log(`[SovereignOath] User ${userId} auto-promoted to Sovereign Certified`);
      }
    }).catch(err => {
      console.error('[SovereignOath] Gate auto-check error (non-fatal):', err.message);
    });

    res.json({
      success: true,
      signed: true,
      signed_at: signedAt,
      legal_name: cleanName,
      version: oathVersion,
      message: 'Sovereign Oath signed successfully. Your referral link is now active.'
    });
  } catch (err) {
    console.error('[SovereignOath] POST /api/sovereign-oath/sign error:', err.message);
    res.status(500).json({ error: 'Failed to record signature. Please try again.' });
  }
});

// GET /api/sovereign-oath/view
// Returns the full signed oath record for display in the Legacy Vault.
// Only returns data if the user has actually signed.
app.get('/api/sovereign-oath/view', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT name, email,
              sovereign_oath_signed,
              sovereign_oath_signed_at,
              sovereign_oath_legal_name,
              sovereign_oath_version
         FROM users WHERE id = $1`,
      [req.userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: 'User not found' });
    }

    const u = result.rows[0];

    if (!u.sovereign_oath_signed) {
      return res.status(404).json({ error: 'Sovereign Oath not yet signed.' });
    }

    res.json({
      success: true,
      signer_name: u.name,
      signer_email: u.email,
      legal_name: u.sovereign_oath_legal_name,
      signed_at: u.sovereign_oath_signed_at,
      version: u.sovereign_oath_version || 'v1',
      agreement_title: 'Sovereign Oath & Affiliate Compliance Agreement',
      status: 'signed'
    });
  } catch (err) {
    console.error('[SovereignOath] GET /api/sovereign-oath/view error:', err.message);
    res.status(500).json({ error: 'Failed to load oath record' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════
// ─── RESOURCE CENTER ─────────────────────────────────────
// ═══════════════════════════════════════════════════════════

// Multer for resource file uploads (PDF, images, documents — up to 20MB)
const resourceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB
  fileFilter: (req, file, cb) => {
    const name = file.originalname.toLowerCase();
    const allowed = ['.pdf', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp',
                     '.xlsx', '.xls', '.csv', '.docx', '.doc', '.pptx', '.ppt', '.txt'];
    if (allowed.some(ext => name.endsWith(ext))) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file type'));
    }
  }
});

// GET /api/resources — list active resources (filtered by pro/sovereign access)
app.get('/api/resources', requireAuth, async (req, res) => {
  try {
    const user = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
    if (!user.rows.length) return res.status(401).json({ error: 'User not found' });
    const u = user.rows[0];
    const hasPro = await hasProAccess(u);
    const hasSovereign = await hasSovereignAccess(req.userId);
    const productTier = await getUserProductTier(req.userId);
    const creator = await isCreator(req.userId);
    const isOwner = isOwnerEmail(u.email);
    // Sovereign / Owner / Creator bypass all resource paywall locks
    const fullAccess = hasPro || hasSovereign || creator || isOwner || productTier === 'sovereign';

    const { category, search } = req.query;

    let query = `
      SELECT id, title, description, category, resource_type, file_url, file_name,
             file_size_bytes, file_mime_type, thumbnail_emoji, is_pro_only,
             sort_order, download_count, created_at
      FROM resource_center_items
      WHERE is_active = true
    `;
    const params = [];

    if (category && category !== 'all') {
      params.push(category);
      query += ` AND category = $${params.length}`;
    }

    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      query += ` AND (LOWER(title) LIKE $${params.length} OR LOWER(description) LIKE $${params.length})`;
    }

    query += ' ORDER BY sort_order ASC, created_at DESC';

    const result = await pool.query(query, params);

    // Mark items as locked for free users (but still return them so UI can show lock)
    const items = result.rows.map(item => ({
      ...item,
      locked: item.is_pro_only && !fullAccess
    }));

    // Get distinct categories for filter UI
    const catResult = await pool.query(
      `SELECT DISTINCT category FROM resource_center_items WHERE is_active = true ORDER BY category`
    );

    res.json({
      success: true,
      resources: items,
      categories: catResult.rows.map(r => r.category),
      has_pro: fullAccess,
      has_sovereign: hasSovereign || isOwner || productTier === 'sovereign',
      product_tier: productTier,
      is_owner: isOwner
    });
  } catch (err) {
    console.error('GET /api/resources error:', err.message);
    res.status(500).json({ error: 'Failed to load resources' });
  }
});

// GET /api/resources/:id/download — stream file or redirect to URL
app.get('/api/resources/:id/download', requireAuth, async (req, res) => {
  try {
    const user = await pool.query('SELECT * FROM users WHERE id = $1', [req.userId]);
    if (!user.rows.length) return res.status(401).json({ error: 'User not found' });
    const u = user.rows[0];
    const hasPro = await hasProAccess(u);
    const hasSovereign = await hasSovereignAccess(req.userId);
    const productTier = await getUserProductTier(req.userId);
    const creator = await isCreator(req.userId);
    const fullAccess = hasPro || hasSovereign || creator || isOwnerEmail(u.email) || productTier === 'sovereign';

    const result = await pool.query(
      'SELECT * FROM resource_center_items WHERE id = $1 AND is_active = true',
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Resource not found' });

    const item = result.rows[0];

    // Pro / Sovereign / Owner gate
    if (item.is_pro_only && !fullAccess) {
      return res.status(403).json({ error: 'Paid plan required', upgrade_required: true });
    }

    // Increment download count (fire and forget)
    pool.query('UPDATE resource_center_items SET download_count = download_count + 1 WHERE id = $1', [item.id]).catch(() => {});

    // If file stored in DB (BYTEA)
    if (item.file_data) {
      const mime = item.file_mime_type || 'application/octet-stream';
      const filename = item.file_name || `resource-${item.id}`;
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      return res.send(item.file_data);
    }

    // If external URL
    if (item.file_url) {
      return res.redirect(item.file_url);
    }

    res.status(404).json({ error: 'No file available for this resource yet' });
  } catch (err) {
    console.error('GET /api/resources/:id/download error:', err.message);
    res.status(500).json({ error: 'Failed to download resource' });
  }
});

// POST /api/admin/resources — create resource (creator only)


// PUT /api/admin/resources/:id — update resource (creator only)


// DELETE /api/admin/resources/:id — delete resource (creator only)


// GET /api/admin/resources — list ALL resources including inactive (creator only)


// ═══════════════════════════════════════════════════════════════════════════════
// ─── CONTENT FEED ROUTES ──────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/feed/posts — public paginated feed
app.get('/api/feed/posts', optionalAuth, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 10));
    const offset = (page - 1) * limit;
    const type = req.query.type || null;
    const sort = req.query.sort || 'for_you';

    let typeFilter = '';
    const params = [limit, offset];
    if (type && ['quote','news','story','tip','digest'].includes(type)) {
      typeFilter = ` AND p.type = $${params.length + 1}`;
      params.push(type);
    }

    const orderClause = sort === 'latest' ? 'p.pinned DESC, p.created_at DESC' : 'p.pinned DESC, p.created_at DESC';

    const result = await pool.query(`
      SELECT p.id, p.type, p.title, p.content, p.source_url, p.author,
             p.pinned, p.category, p.like_count, p.comment_count, p.bookmark_count,
             p.created_at
      FROM feed_posts p
      WHERE p.is_active = true
        AND (p.scheduled_at IS NULL OR p.scheduled_at <= NOW())
        ${typeFilter}
      ORDER BY ${orderClause}
      LIMIT $1 OFFSET $2
    `, params);

    // Fetch interaction state for logged-in users
    let likedIds = [], bookmarkedIds = [];
    if (req.userId && result.rows.length > 0) {
      const postIds = result.rows.map(r => r.id);
      const [likes, bookmarks] = await Promise.all([
        pool.query('SELECT post_id FROM feed_likes WHERE user_id = $1 AND post_id = ANY($2)', [req.userId, postIds]),
        pool.query('SELECT post_id FROM feed_bookmarks WHERE user_id = $1 AND post_id = ANY($2)', [req.userId, postIds])
      ]);
      likedIds = likes.rows.map(r => r.post_id);
      bookmarkedIds = bookmarks.rows.map(r => r.post_id);
    }

    res.json({ success: true, posts: result.rows, liked_ids: likedIds, bookmarked_ids: bookmarkedIds, page, limit });
  } catch (err) {
    console.error('GET /api/feed/posts error:', err.message);
    res.status(500).json({ error: 'Failed to load feed' });
  }
});

// GET /api/feed/bookmarks — user's saved posts
app.get('/api/feed/bookmarks', requireAuth, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 10));
    const offset = (page - 1) * limit;

    const result = await pool.query(`
      SELECT p.id, p.type, p.title, p.content, p.source_url, p.author,
             p.pinned, p.category, p.like_count, p.comment_count, p.bookmark_count,
             p.created_at
      FROM feed_bookmarks b
      JOIN feed_posts p ON p.id = b.post_id
      WHERE b.user_id = $1 AND p.is_active = true
      ORDER BY b.created_at DESC
      LIMIT $2 OFFSET $3
    `, [req.userId, limit, offset]);

    const postIds = result.rows.map(r => r.id);
    let likedIds = [];
    if (postIds.length > 0) {
      const likes = await pool.query('SELECT post_id FROM feed_likes WHERE user_id = $1 AND post_id = ANY($2)', [req.userId, postIds]);
      likedIds = likes.rows.map(r => r.post_id);
    }

    res.json({ success: true, posts: result.rows, liked_ids: likedIds, bookmarked_ids: postIds, page, limit });
  } catch (err) {
    console.error('GET /api/feed/bookmarks error:', err.message);
    res.status(500).json({ error: 'Failed to load bookmarks' });
  }
});

// POST /api/feed/posts/:id/like — toggle like
app.post('/api/feed/posts/:id/like', requireAuth, async (req, res) => {
  try {
    const postId = parseInt(req.params.id);
    if (!postId) return res.status(400).json({ error: 'Invalid post ID' });

    const existing = await pool.query('SELECT id FROM feed_likes WHERE post_id = $1 AND user_id = $2', [postId, req.userId]);
    if (existing.rows.length > 0) {
      await pool.query('DELETE FROM feed_likes WHERE post_id = $1 AND user_id = $2', [postId, req.userId]);
      await pool.query('UPDATE feed_posts SET like_count = GREATEST(0, like_count - 1) WHERE id = $1', [postId]);
      res.json({ success: true, liked: false });
    } else {
      await pool.query('INSERT INTO feed_likes (post_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [postId, req.userId]);
      await pool.query('UPDATE feed_posts SET like_count = like_count + 1 WHERE id = $1', [postId]);
      res.json({ success: true, liked: true });
    }
  } catch (err) {
    console.error('POST /api/feed/posts/:id/like error:', err.message);
    res.status(500).json({ error: 'Failed to toggle like' });
  }
});

// POST /api/feed/posts/:id/bookmark — toggle bookmark
app.post('/api/feed/posts/:id/bookmark', requireAuth, async (req, res) => {
  try {
    const postId = parseInt(req.params.id);
    if (!postId) return res.status(400).json({ error: 'Invalid post ID' });

    const existing = await pool.query('SELECT id FROM feed_bookmarks WHERE post_id = $1 AND user_id = $2', [postId, req.userId]);
    if (existing.rows.length > 0) {
      await pool.query('DELETE FROM feed_bookmarks WHERE post_id = $1 AND user_id = $2', [postId, req.userId]);
      await pool.query('UPDATE feed_posts SET bookmark_count = GREATEST(0, bookmark_count - 1) WHERE id = $1', [postId]);
      res.json({ success: true, bookmarked: false });
    } else {
      await pool.query('INSERT INTO feed_bookmarks (post_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [postId, req.userId]);
      await pool.query('UPDATE feed_posts SET bookmark_count = bookmark_count + 1 WHERE id = $1', [postId]);
      res.json({ success: true, bookmarked: true });
    }
  } catch (err) {
    console.error('POST /api/feed/posts/:id/bookmark error:', err.message);
    res.status(500).json({ error: 'Failed to toggle bookmark' });
  }
});

// GET /api/feed/posts/:id/comments — load comments for a post
app.get('/api/feed/posts/:id/comments', optionalAuth, async (req, res) => {
  try {
    const postId = parseInt(req.params.id);
    const result = await pool.query(`
      SELECT c.id, c.content, c.created_at,
             u.email as author_email
      FROM feed_comments c
      JOIN users u ON u.id = c.user_id
      WHERE c.post_id = $1 AND c.is_active = true
      ORDER BY c.created_at ASC
      LIMIT 50
    `, [postId]);

    const comments = result.rows.map(c => ({
      ...c,
      author: c.author_email ? c.author_email.split('@')[0] : 'Member'
    }));

    res.json({ success: true, comments });
  } catch (err) {
    console.error('GET /api/feed/posts/:id/comments error:', err.message);
    res.status(500).json({ error: 'Failed to load comments' });
  }
});

// POST /api/feed/posts/:id/comments — add comment (Pro only)
app.post('/api/feed/posts/:id/comments', requireAuth, async (req, res) => {
  try {
    const postId = parseInt(req.params.id);
    const { content } = req.body;
    if (!content || !content.trim()) return res.status(400).json({ error: 'Comment content required' });
    if (content.length > 500) return res.status(400).json({ error: 'Comment too long (max 500 chars)' });

    // Check Pro access
    const proAccess = await hasProAccess(req.userId);
    if (!proAccess) return res.status(403).json({ error: 'Paid subscription required to comment' });

    // Check post exists
    const post = await pool.query('SELECT id FROM feed_posts WHERE id = $1 AND is_active = true', [postId]);
    if (!post.rows.length) return res.status(404).json({ error: 'Post not found' });

    // Get user email for display name
    const user = await pool.query('SELECT email FROM users WHERE id = $1', [req.userId]);
    const author = user.rows[0]?.email ? user.rows[0].email.split('@')[0] : 'Member';

    const result = await pool.query(
      'INSERT INTO feed_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING id, content, created_at',
      [postId, req.userId, content.trim()]
    );
    await pool.query('UPDATE feed_posts SET comment_count = comment_count + 1 WHERE id = $1', [postId]);

    res.json({ success: true, comment: { ...result.rows[0], author } });
  } catch (err) {
    console.error('POST /api/feed/posts/:id/comments error:', err.message);
    res.status(500).json({ error: 'Failed to post comment' });
  }
});

// ── Admin feed management ─────────────────────────────────────────────────────

// GET /api/admin/feed/posts — list all posts (creator only)


// POST /api/admin/feed/posts — create post (creator only)


// PUT /api/admin/feed/posts/:id — update post (creator only)


// PATCH /api/admin/feed/posts/:id/toggle — toggle is_active (creator only)


// DELETE /api/admin/feed/posts/:id — delete post (creator only)


// [Phase5] engagement → routes/gamification.js







































































































































































































































































































































































































































































































































































































































































































































































































































// ─────────────────────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════
// ─── FINANCIAL RESPONSIBILITY SCORECARD ───────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Calculate the Financial Responsibility Scorecard for a given user.
 * Returns metrics (percentages only by default, dollar amounts optional).
 */
async function calculateScorecard(userId, showDollarAmounts = false) {
  const now = new Date();
  const ninetyDaysAgo = new Date(now - 90 * 24 * 60 * 60 * 1000);
  const twelveMonthsAgo = new Date(now - 365 * 24 * 60 * 60 * 1000);

  // ── 1. Allocation Adherence ────────────────────────────────────────────────
  // Compare actual spending distribution vs target allocations (last 90 days)
  let allocationScore = 50;
  let allocationData = { target: {}, actual: {}, deviation: 0 };
  try {
    const [allocRows, catRows, txRows] = await Promise.all([
      pool.query('SELECT ua.percentage, c.slug, c.name FROM user_allocations ua JOIN categories c ON c.id = ua.category_id WHERE ua.user_id = $1', [userId]),
      pool.query('SELECT id, slug, name FROM categories ORDER BY sort_order'),
      pool.query(`SELECT category_id, SUM(amount) as total FROM transactions WHERE user_id = $1 AND transaction_date >= $2 AND type != 'income' GROUP BY category_id`, [userId, ninetyDaysAgo])
    ]);

    const targets = {};
    for (const row of allocRows.rows) { targets[row.slug] = parseFloat(row.percentage); }

    const spendingByCategory = {};
    let totalSpend = 0;
    for (const row of txRows.rows) {
      spendingByCategory[row.category_id] = parseFloat(row.total);
      totalSpend += parseFloat(row.total);
    }

    if (totalSpend > 0) {
      const catMap = {};
      for (const c of catRows.rows) { catMap[c.id] = c.slug; }

      const actualPct = {};
      for (const [catId, amount] of Object.entries(spendingByCategory)) {
        const slug = catMap[catId];
        if (slug) actualPct[slug] = (amount / totalSpend) * 100;
      }

      let totalDeviation = 0;
      let categoryCount = 0;
      for (const [slug, targetPct] of Object.entries(targets)) {
        const actualP = actualPct[slug] || 0;
        totalDeviation += Math.abs(targetPct - actualP);
        categoryCount++;
        allocationData.target[slug] = parseFloat(targetPct.toFixed(1));
        allocationData.actual[slug] = parseFloat((actualP).toFixed(1));
      }

      const avgDeviation = categoryCount > 0 ? totalDeviation / categoryCount : 0;
      allocationScore = Math.max(0, Math.round(100 - avgDeviation * 2.5));
      allocationData.deviation = parseFloat(avgDeviation.toFixed(1));
      allocationData.total_tracked_90d = showDollarAmounts ? parseFloat(totalSpend.toFixed(2)) : null;
    } else {
      allocationData.note = 'No expense transactions in last 90 days';
    }
  } catch (e) { console.error('[Scorecard] allocationScore error:', e.message); }

  // ── 2. Savings Consistency ─────────────────────────────────────────────────
  // % of months in past 12 months where Save category has transactions
  let savingsScore = 0;
  let savingsData = { months_with_savings: 0, total_months: 12, trend: 'flat', monthly_data: [] };
  try {
    const saveCategory = (await pool.query("SELECT id FROM categories WHERE slug IN ('reserve','save') LIMIT 1")).rows[0];
    if (saveCategory) {
      const saveTxRows = await pool.query(`
        SELECT DATE_TRUNC('month', transaction_date) as month,
               COUNT(*) as tx_count,
               SUM(amount) as total
        FROM transactions
        WHERE user_id = $1
          AND category_id = $2
          AND transaction_date >= $3
          AND type != 'income'
        GROUP BY DATE_TRUNC('month', transaction_date)
        ORDER BY month ASC
      `, [userId, saveCategory.id, twelveMonthsAgo]);

      savingsData.months_with_savings = saveTxRows.rows.length;
      savingsScore = Math.round((saveTxRows.rows.length / 12) * 100);

      // Trend: compare last 3 months vs 3 months before
      const recent = saveTxRows.rows.filter(r => new Date(r.month) >= new Date(now - 90 * 24 * 60 * 60 * 1000));
      const older = saveTxRows.rows.filter(r => {
        const d = new Date(r.month);
        return d >= new Date(now - 180 * 24 * 60 * 60 * 1000) && d < new Date(now - 90 * 24 * 60 * 60 * 1000);
      });
      if (recent.length > older.length) savingsData.trend = 'improving';
      else if (recent.length < older.length) savingsData.trend = 'declining';

      savingsData.monthly_data = saveTxRows.rows.map(r => ({
        month: r.month,
        count: parseInt(r.tx_count),
        amount: showDollarAmounts ? parseFloat(parseFloat(r.total).toFixed(2)) : null,
        pct_of_income: null // will be set below
      }));
    }
  } catch (e) { console.error('[Scorecard] savingsScore error:', e.message); }

  // ── 3. Debt Reduction Progress ─────────────────────────────────────────────
  let debtScore = 100;
  let debtData = { has_debt: false, debt_count: 0, strategy: null, trajectory: 'none' };
  try {
    const debtRows = await pool.query('SELECT id, name, balance, minimum_payment, current_payment, interest_rate FROM debts WHERE user_id = $1', [userId]);
    if (debtRows.rows.length > 0) {
      debtData.has_debt = true;
      debtData.debt_count = debtRows.rows.length;
      const totalBalance = debtRows.rows.reduce((s, d) => s + parseFloat(d.balance || 0), 0);
      const totalMinPayment = debtRows.rows.reduce((s, d) => s + parseFloat(d.minimum_payment || 0), 0);
      const totalCurrentPayment = debtRows.rows.reduce((s, d) => s + parseFloat(d.current_payment || d.minimum_payment || 0), 0);

      // Score: are they paying more than minimum? How many debts?
      const paymentRatio = totalMinPayment > 0 ? totalCurrentPayment / totalMinPayment : 1;
      debtScore = Math.round(Math.min(90, paymentRatio * 50)); // max 90 when have debt

      if (totalBalance > 0 && totalCurrentPayment > totalMinPayment) {
        debtData.trajectory = 'accelerated_payoff';
        debtScore = Math.min(90, debtScore + 20);
      } else if (totalCurrentPayment >= totalMinPayment) {
        debtData.trajectory = 'on_track';
      } else {
        debtData.trajectory = 'behind';
        debtScore = Math.max(10, debtScore - 20);
      }

      debtData.total_balance = showDollarAmounts ? parseFloat(totalBalance.toFixed(2)) : null;
      debtData.total_monthly_payment = showDollarAmounts ? parseFloat(totalCurrentPayment.toFixed(2)) : null;

      // Determine strategy from payment sizes (highest interest first = avalanche)
      const sortedByRate = [...debtRows.rows].sort((a, b) => parseFloat(b.interest_rate) - parseFloat(a.interest_rate));
      const sortedByBalance = [...debtRows.rows].sort((a, b) => parseFloat(a.balance) - parseFloat(b.balance));
      if (sortedByBalance[0]?.current_payment > sortedByBalance[0]?.minimum_payment) {
        debtData.strategy = 'snowball';
      } else if (sortedByRate[0]?.current_payment > sortedByRate[0]?.minimum_payment) {
        debtData.strategy = 'avalanche';
      } else {
        debtData.strategy = 'minimum_payments';
      }
    }
  } catch (e) { console.error('[Scorecard] debtScore error:', e.message); }

  // ── 4. Income vs Expense Ratio ─────────────────────────────────────────────
  let incomeExpenseScore = 50;
  let incomeExpenseData = { months_living_within_means: 0, total_months_tracked: 0, avg_ratio: null };
  try {
    const monthlyFlow = await pool.query(`
      SELECT
        DATE_TRUNC('month', transaction_date) as month,
        SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END) as income,
        SUM(CASE WHEN type != 'income' THEN amount ELSE 0 END) as expenses
      FROM transactions
      WHERE user_id = $1 AND transaction_date >= $2
      GROUP BY DATE_TRUNC('month', transaction_date)
      ORDER BY month ASC
    `, [userId, twelveMonthsAgo]);

    if (monthlyFlow.rows.length > 0) {
      let monthsWithinMeans = 0;
      let totalRatio = 0;
      let validMonths = 0;

      for (const row of monthlyFlow.rows) {
        const income = parseFloat(row.income || 0);
        const expenses = parseFloat(row.expenses || 0);
        if (income > 0) {
          if (expenses <= income) monthsWithinMeans++;
          totalRatio += income > 0 ? (expenses / income) : 1;
          validMonths++;
        }
      }

      incomeExpenseData.months_living_within_means = monthsWithinMeans;
      incomeExpenseData.total_months_tracked = monthlyFlow.rows.length;
      if (validMonths > 0) {
        const avgRatio = totalRatio / validMonths;
        incomeExpenseData.avg_expense_to_income_pct = parseFloat((avgRatio * 100).toFixed(1));
        // Score: 100 if avg ratio < 0.8, scale down to 0 at ratio >= 1.3
        incomeExpenseScore = Math.max(0, Math.min(100, Math.round((1.3 - avgRatio) / 0.5 * 100)));
      }
    }
  } catch (e) { console.error('[Scorecard] incomeExpenseScore error:', e.message); }

  // ── 5. Financial Freedom Progress ─────────────────────────────────────────
  let ffScore = 0;
  let ffData = { has_ff_activity: false, trend: 'none', months_active: 0 };
  try {
    const ffCategory = (await pool.query("SELECT id FROM categories WHERE slug IN ('growth','ff','financial-freedom','financial_freedom') OR name ILIKE '%financial freedom%' LIMIT 1")).rows[0];
    if (ffCategory) {
      const ffRows = await pool.query(`
        SELECT DATE_TRUNC('month', transaction_date) as month,
               SUM(amount) as total
        FROM transactions
        WHERE user_id = $1 AND category_id = $2 AND transaction_date >= $3
        GROUP BY DATE_TRUNC('month', transaction_date)
        ORDER BY month ASC
      `, [userId, ffCategory.id, twelveMonthsAgo]);

      if (ffRows.rows.length > 0) {
        ffData.has_ff_activity = true;
        ffData.months_active = ffRows.rows.length;
        ffScore = Math.round((ffRows.rows.length / 12) * 80); // up to 80 for just activity

        // Trend check
        const recent3 = ffRows.rows.filter(r => new Date(r.month) >= new Date(now - 90 * 24 * 60 * 60 * 1000));
        if (recent3.length === 3) {
          ffScore = Math.min(100, ffScore + 20);
          ffData.trend = 'consistent';
        } else if (recent3.length > 0) {
          ffData.trend = 'active';
        }

        if (showDollarAmounts) {
          ffData.total_12m = parseFloat(ffRows.rows.reduce((s, r) => s + parseFloat(r.total || 0), 0).toFixed(2));
        }
      }
    }
  } catch (e) { console.error('[Scorecard] ffScore error:', e.message); }

  // ── 6. App Engagement Streak ───────────────────────────────────────────────
  let engagementScore = 0;
  let engagementData = { streak_days: 0, level: 1, xp: 0, total_transactions: 0 };
  try {
    const [tfrRows, txCountRows] = await Promise.all([
      pool.query('SELECT streak_days, level, xp, total_points FROM tfr_user_stats WHERE user_id = $1', [userId]),
      pool.query('SELECT COUNT(*) as total FROM transactions WHERE user_id = $1', [userId])
    ]);

    if (tfrRows.rows.length > 0) {
      const tfr = tfrRows.rows[0];
      engagementData.streak_days = parseInt(tfr.streak_days || 0);
      engagementData.level = parseInt(tfr.level || 1);
      engagementData.xp = parseInt(tfr.xp || 0);

      // Score: streak (0-50) + level bonus (0-30) + XP (0-20)
      const streakPoints = Math.min(50, engagementData.streak_days * 2);
      const levelPoints = Math.min(30, (engagementData.level - 1) * 5);
      const xpPoints = Math.min(20, Math.floor(engagementData.xp / 500));
      engagementScore = streakPoints + levelPoints + xpPoints;
    }

    engagementData.total_transactions = parseInt(txCountRows.rows[0]?.total || 0);
    // Bonus for lots of transactions
    if (engagementData.total_transactions > 100) engagementScore = Math.min(100, engagementScore + 10);
    if (engagementData.total_transactions > 500) engagementScore = Math.min(100, engagementScore + 10);
  } catch (e) { console.error('[Scorecard] engagementScore error:', e.message); }

  // ── 7. Composite Score ────────────────────────────────────────────────────
  const weights = {
    allocation: 0.25,
    savings: 0.20,
    debt: 0.20,
    incomeExpense: 0.15,
    ff: 0.10,
    engagement: 0.10
  };

  const rawCompositeScore = Math.round(
    allocationScore * weights.allocation +
    savingsScore * weights.savings +
    debtScore * weights.debt +
    incomeExpenseScore * weights.incomeExpense +
    ffScore * weights.ff +
    engagementScore * weights.engagement
  );

  // ── 8. Integrity Multiplier (Plaid verification status) ──────────────────
  // 1.0 = all Plaid-verified within 7 days
  // 0.85 = mixed (some verified, some manual)
  // 0.70 = all manual / stale (> 7 days or never synced)
  let integrityMultiplier = 0.70;
  let integrityLabel = 'Unverified';
  try {
    const bankResult = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE is_verified = true AND last_sync_at >= NOW() - INTERVAL '7 days') AS fresh,
        COUNT(*) FILTER (WHERE is_verified = true AND (last_sync_at IS NULL OR last_sync_at < NOW() - INTERVAL '7 days')) AS stale,
        COUNT(*) FILTER (WHERE is_verified = false) AS unverified,
        COUNT(*) AS total
      FROM bank_accounts
      WHERE user_id = $1 AND is_archived = false
    `, [userId]);
    const s = bankResult.rows[0];
    const total = parseInt(s.total || 0, 10);
    const fresh = parseInt(s.fresh || 0, 10);
    const stale = parseInt(s.stale || 0, 10);
    if (total === 0) {
      integrityMultiplier = 0.70; integrityLabel = 'No data';
    } else if (fresh === total) {
      integrityMultiplier = 1.0; integrityLabel = 'Fully verified';
    } else if (fresh > 0) {
      integrityMultiplier = 0.85; integrityLabel = 'Partially verified';
    } else if (stale > 0) {
      integrityMultiplier = 0.70; integrityLabel = 'Stale data';
    } else {
      integrityMultiplier = 0.70; integrityLabel = 'Manual only';
    }
  } catch (e) { /* non-fatal — integrity check failed, use 0.70 */ }

  const compositeScore = Math.min(100, Math.round(rawCompositeScore * integrityMultiplier));

  function getTier(score) {
    if (score >= 81) return { tier: 'Legacy-Ready', color: '#7C3AED', emoji: '🏆', description: 'Exceptional financial discipline — a true model for generational wealth.' };
    if (score >= 61) return { tier: 'Exceptional', color: '#059669', emoji: '⭐', description: 'Strong financial habits consistently applied. In the top tier.' };
    if (score >= 41) return { tier: 'Strong', color: '#0891B2', emoji: '💪', description: 'Solid foundation with good financial discipline.' };
    if (score >= 21) return { tier: 'Building', color: '#D97706', emoji: '📈', description: 'Making progress. Keep consistent and results compound.' };
    return { tier: 'Emerging', color: '#DC2626', emoji: '🌱', description: 'Early stage. Every positive habit you build now matters.' };
  }

  const tier = getTier(compositeScore);

  return {
    composite_score: compositeScore,
    tier: tier.tier,
    tier_color: tier.color,
    tier_emoji: tier.emoji,
    tier_description: tier.description,
    metrics: {
      allocation_adherence: {
        score: allocationScore,
        label: 'Allocation Adherence',
        description: 'How consistently you stay within your set FACTS percentages',
        data: allocationData
      },
      savings_consistency: {
        score: savingsScore,
        label: 'Savings Consistency',
        description: 'Regular savings deposits over the past 12 months',
        data: savingsData
      },
      debt_reduction: {
        score: debtScore,
        label: 'Debt Reduction Progress',
        description: 'Debt payoff trajectory and strategy effectiveness',
        data: debtData
      },
      income_expense_ratio: {
        score: incomeExpenseScore,
        label: 'Income vs. Expense Ratio',
        description: 'How consistently you live within your means',
        data: incomeExpenseData
      },
      financial_freedom: {
        score: ffScore,
        label: 'Financial Freedom Progress',
        description: 'Consistent investment toward your Financial Freedom Number',
        data: ffData
      },
      app_engagement: {
        score: engagementScore,
        label: 'App Engagement Streak',
        description: 'Consecutive days of active financial tracking',
        data: engagementData
      }
    },
    show_dollar_amounts: showDollarAmounts,
    calculated_at: new Date().toISOString(),
    integrity: {
      multiplier: integrityMultiplier,
      label: integrityLabel,
      raw_score: rawCompositeScore
    }
  };
}

// ── GET /api/scorecard/me ─────────────────────────────────────────────────────
app.get('/api/scorecard/me', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const showDollars = req.query.show_dollars === 'true';
    const scorecard = await calculateScorecard(userId, showDollars);

    // Get user's share links
    const links = (await pool.query(
      'SELECT id, token, show_dollar_amounts, is_active, view_count, created_at, expires_at FROM scorecard_share_links WHERE user_id = $1 ORDER BY created_at DESC',
      [userId]
    )).rows;

    // Get incoming access requests
    const requests = (await pool.query(`
      SELECT sar.id, sar.status, sar.message, sar.created_at, sar.expires_type,
             u.name as requester_name, u.email as requester_email
      FROM scorecard_access_requests sar
      JOIN users u ON u.id = sar.requester_id
      WHERE sar.target_user_id = $1
      ORDER BY sar.created_at DESC
      LIMIT 50
    `, [userId])).rows;

    // Get who currently has approved access
    const sharedWith = (await pool.query(`
      SELECT sar.id, sar.expires_type, sar.expires_at, sar.updated_at,
             u.name as viewer_name, u.email as viewer_email
      FROM scorecard_access_requests sar
      JOIN users u ON u.id = sar.requester_id
      WHERE sar.target_user_id = $1 AND sar.status = 'approved'
        AND (sar.expires_at IS NULL OR sar.expires_at > NOW())
      ORDER BY sar.updated_at DESC
    `, [userId])).rows;

    res.json({ success: true, scorecard, share_links: links, access_requests: requests, shared_with: sharedWith });
  } catch (err) {
    console.error('[Scorecard] GET /api/scorecard/me error:', err);
    res.status(500).json({ error: 'Failed to load scorecard' });
  }
});

// ── POST /api/scorecard/share-links ───────────────────────────────────────────
app.post('/api/scorecard/share-links', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { show_dollar_amounts = false } = req.body;

    // Generate unique token
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const result = await pool.query(
      'INSERT INTO scorecard_share_links (user_id, token, show_dollar_amounts, expires_at) VALUES ($1, $2, $3, $4) RETURNING *',
      [userId, token, show_dollar_amounts, expiresAt]
    );

    res.json({ success: true, link: result.rows[0] });
  } catch (err) {
    console.error('[Scorecard] POST share-links error:', err);
    res.status(500).json({ error: 'Failed to generate share link' });
  }
});

// ── PATCH /api/scorecard/share-links/:id ──────────────────────────────────────
app.patch('/api/scorecard/share-links/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { id } = req.params;
    const { is_active, show_dollar_amounts } = req.body;

    const updates = [];
    const values = [userId, id];
    if (is_active !== undefined) { updates.push(`is_active = $${values.length + 1}`); values.push(is_active); }
    if (show_dollar_amounts !== undefined) { updates.push(`show_dollar_amounts = $${values.length + 1}`); values.push(show_dollar_amounts); }

    if (updates.length === 0) return res.json({ success: true });

    await pool.query(
      `UPDATE scorecard_share_links SET ${updates.join(', ')} WHERE user_id = $1 AND id = $2`,
      values
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update link' });
  }
});

// ── DELETE /api/scorecard/share-links/:id ─────────────────────────────────────
app.delete('/api/scorecard/share-links/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { id } = req.params;
    await pool.query('UPDATE scorecard_share_links SET is_active = false WHERE user_id = $1 AND id = $2', [userId, id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke link' });
  }
});

// ── GET /api/scorecard/view/:token ────────────────────────────────────────────
// Public endpoint — no auth required (link-based sharing)
app.get('/api/scorecard/view/:token', optionalAuth, async (req, res) => {
  try {
    const { token } = req.params;
    const link = (await pool.query(
      'SELECT * FROM scorecard_share_links WHERE token = $1 AND is_active = true AND expires_at > NOW()',
      [token]
    )).rows[0];

    if (!link) return res.status(404).json({ error: 'Link not found or expired' });

    // Update view count
    await pool.query(
      'UPDATE scorecard_share_links SET view_count = view_count + 1, last_viewed_at = NOW() WHERE id = $1',
      [link.id]
    );

    const scorecard = await calculateScorecard(link.user_id, link.show_dollar_amounts);

    // Get display name for the shared user
    const owner = (await pool.query('SELECT name, created_at FROM users WHERE id = $1', [link.user_id])).rows[0];

    res.json({
      success: true,
      scorecard,
      owner_name: owner?.name || 'FACTS Member',
      member_since: owner?.created_at,
      link_expires_at: link.expires_at
    });
  } catch (err) {
    console.error('[Scorecard] view by token error:', err);
    res.status(500).json({ error: 'Failed to load scorecard' });
  }
});

// ── POST /api/scorecard/request-access ───────────────────────────────────────
// Request access to another user's scorecard (by email)
app.post('/api/scorecard/request-access', requireAuth, async (req, res) => {
  try {
    const requesterId = req.userId;
    const { target_email, message, expires_type = '30days' } = req.body;

    if (!target_email) return res.status(400).json({ error: 'target_email is required' });

    const target = (await pool.query('SELECT id, name FROM users WHERE LOWER(email) = LOWER($1)', [target_email])).rows[0];
    if (!target) return res.status(404).json({ error: 'No FACTS member found with that email' });
    if (target.id === requesterId) return res.status(400).json({ error: 'You cannot request access to your own scorecard' });

    const validExpiry = ['30days', '90days', 'permanent'];
    const expiresType = validExpiry.includes(expires_type) ? expires_type : '30days';

    // Upsert — if already exists, update message and reset to pending
    const existing = (await pool.query(
      'SELECT id, status FROM scorecard_access_requests WHERE requester_id = $1 AND target_user_id = $2',
      [requesterId, target.id]
    )).rows[0];

    if (existing) {
      if (existing.status === 'approved') {
        return res.json({ success: true, already_approved: true, message: 'You already have access to this scorecard.' });
      }
      await pool.query(
        'UPDATE scorecard_access_requests SET status = $1, message = $2, expires_type = $3, updated_at = NOW() WHERE id = $4',
        ['pending', message || null, expiresType, existing.id]
      );
    } else {
      await pool.query(
        'INSERT INTO scorecard_access_requests (requester_id, target_user_id, status, message, expires_type) VALUES ($1, $2, $3, $4, $5)',
        [requesterId, target.id, 'pending', message || null, expiresType]
      );
    }

    res.json({ success: true, message: `Access request sent to ${target.name || target_email}` });
  } catch (err) {
    console.error('[Scorecard] request-access error:', err);
    res.status(500).json({ error: 'Failed to send access request' });
  }
});

// ── GET /api/scorecard/access-requests ───────────────────────────────────────
app.get('/api/scorecard/access-requests', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const [incoming, outgoing] = await Promise.all([
      pool.query(`
        SELECT sar.id, sar.status, sar.message, sar.expires_type, sar.created_at, sar.updated_at,
               u.name as requester_name, u.email as requester_email
        FROM scorecard_access_requests sar
        JOIN users u ON u.id = sar.requester_id
        WHERE sar.target_user_id = $1
        ORDER BY sar.created_at DESC
      `, [userId]),
      pool.query(`
        SELECT sar.id, sar.target_user_id, sar.status, sar.message, sar.expires_type, sar.created_at, sar.updated_at,
               u.name as target_name, u.email as target_email
        FROM scorecard_access_requests sar
        JOIN users u ON u.id = sar.target_user_id
        WHERE sar.requester_id = $1
        ORDER BY sar.created_at DESC
      `, [userId])
    ]);

    res.json({ success: true, incoming: incoming.rows, outgoing: outgoing.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load access requests' });
  }
});

// ── PUT /api/scorecard/access-requests/:id/approve ───────────────────────────
app.put('/api/scorecard/access-requests/:id/approve', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { id } = req.params;

    const request = (await pool.query(
      'SELECT * FROM scorecard_access_requests WHERE id = $1 AND target_user_id = $2',
      [id, userId]
    )).rows[0];
    if (!request) return res.status(404).json({ error: 'Request not found' });

    let expiresAt = null;
    if (request.expires_type === '30days') expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    else if (request.expires_type === '90days') expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

    await pool.query(
      'UPDATE scorecard_access_requests SET status = $1, expires_at = $2, updated_at = NOW() WHERE id = $3',
      ['approved', expiresAt, id]
    );

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to approve request' });
  }
});

// ── PUT /api/scorecard/access-requests/:id/deny ──────────────────────────────
app.put('/api/scorecard/access-requests/:id/deny', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { id } = req.params;
    await pool.query(
      'UPDATE scorecard_access_requests SET status = $1, updated_at = NOW() WHERE id = $2 AND target_user_id = $3',
      ['denied', id, userId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to deny request' });
  }
});

// ── DELETE /api/scorecard/access-requests/:id/revoke ─────────────────────────
// Target user revokes previously-approved access
app.delete('/api/scorecard/access-requests/:id/revoke', requireAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const { id } = req.params;
    await pool.query(
      'UPDATE scorecard_access_requests SET status = $1, updated_at = NOW() WHERE id = $2 AND (target_user_id = $3 OR requester_id = $3)',
      ['revoked', id, userId]
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke access' });
  }
});

// ── GET /api/scorecard/user/:targetUserId ─────────────────────────────────────
// View another user's scorecard (only if you have approved access)
app.get('/api/scorecard/user/:targetUserId', requireAuth, async (req, res) => {
  try {
    const requesterId = req.userId;
    const targetId = parseInt(req.params.targetUserId);

    // Check admin bypass
    const isAdmin = (await pool.query('SELECT is_creator FROM users WHERE id = $1', [requesterId])).rows[0]?.is_creator;

    if (!isAdmin) {
      const access = (await pool.query(`
        SELECT id FROM scorecard_access_requests
        WHERE requester_id = $1 AND target_user_id = $2
          AND status = 'approved'
          AND (expires_at IS NULL OR expires_at > NOW())
      `, [requesterId, targetId])).rows[0];

      if (!access) return res.status(403).json({ error: 'You do not have access to this scorecard' });
    }

    // Admin always sees dollar amounts; regular users see what was approved (default: no dollars)
    const showDollars = isAdmin ? true : false;
    const scorecard = await calculateScorecard(targetId, showDollars);
    const owner = (await pool.query('SELECT name, created_at FROM users WHERE id = $1', [targetId])).rows[0];

    res.json({
      success: true,
      scorecard,
      owner_name: owner?.name || 'FACTS Member',
      member_since: owner?.created_at
    });
  } catch (err) {
    console.error('[Scorecard] user view error:', err);
    res.status(500).json({ error: 'Failed to load scorecard' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

// ═══════════════════════════════════════════════════════════
// ─── DOCUMENT VAULT ──────────────────────────────────────
// ═══════════════════════════════════════════════════════════

// [Phase4] document vault → routes/vault.js

























































































































































































































































































































// ════════════════════════════════════════════════════════════════════════════
// SOVEREIGN EXECUTIVE — Heir Designation, Vantage Point, Sovereign Flags
// ════════════════════════════════════════════════════════════════════════════

// ── Helper: check if user has sovereign_executive tier ──────────────────────
function isSovereignExecutive(user) {
  return (
    user.pricing_tier === 'sovereign_executive' ||
    user.p2p_lending_visible === true ||
    user.mastermind_access === true
  );
}

// ── GET /api/sovereign/flags — Get sovereign feature flags for current user ──
app.get('/api/sovereign/flags', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT pricing_tier, p2p_lending_visible, mastermind_access, summit_invite
         FROM users WHERE id = $1`,
      [req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
    const u = result.rows[0];
    res.json({
      success: true,
      is_sovereign: u.pricing_tier === 'sovereign_executive',
      p2p_lending_visible: !!u.p2p_lending_visible,
      mastermind_access: !!u.mastermind_access,
      summit_invite: !!u.summit_invite
    });
  } catch (err) {
    console.error('[Sovereign] GET /api/sovereign/flags error:', err.message);
    res.status(500).json({ error: 'Failed to load sovereign flags' });
  }
});

// ── POST /api/admin/sovereign/flags/:userId — Admin sets sovereign flags ─────


// ════════════════════════════════════════════════════════════════════════════
// HEIR DESIGNATION (Succession Key)
// ════════════════════════════════════════════════════════════════════════════

// ── GET /api/profile/heir-designation — Get current heir designation ─────────
app.get('/api/profile/heir-designation', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT hd.*,
              hu.email AS heir_email,
              hu.name  AS heir_name,
              u.pricing_tier AS heir_pricing_tier,
              u.plan         AS heir_plan
         FROM heir_designation hd
         JOIN users hu ON hu.id = hd.heir_user_id
         LEFT JOIN users u ON u.id = hd.heir_user_id
        WHERE hd.user_id = $1
          AND hd.activation_status IN ('pending', 'activated')
        ORDER BY hd.created_at DESC
        LIMIT 1`,
      [req.userId]
    );

    const log = await pool.query(
      `SELECT sal.*, au.email AS admin_email
         FROM succession_activation_log sal
         LEFT JOIN users au ON au.id = sal.admin_id
        WHERE sal.original_user_id = $1
        ORDER BY sal.created_at DESC
        LIMIT 10`,
      [req.userId]
    );

    res.json({
      success: true,
      designation: result.rows[0] || null,
      activity_log: log.rows
    });
  } catch (err) {
    console.error('[HeirDesignation] GET error:', err.message);
    res.status(500).json({ error: 'Failed to load heir designation' });
  }
});

// ── POST /api/profile/heir-designation — Save / update heir designation ──────
app.post('/api/profile/heir-designation', requireAuth, async (req, res) => {
  const { heir_email, relationship } = req.body;
  if (!heir_email) return res.status(400).json({ error: 'heir_email is required' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Look up the heir account
    const heirResult = await client.query(
      `SELECT id, email, name, pricing_tier, plan FROM users WHERE LOWER(email) = LOWER($1)`,
      [heir_email.trim()]
    );
    if (!heirResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No TFR account found for that email. Your heir must have an active TFR account.' });
    }
    const heir = heirResult.rows[0];

    if (heir.id === req.userId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'You cannot designate yourself as heir.' });
    }

    // Revoke any existing active designation first
    await client.query(
      `UPDATE heir_designation
         SET activation_status = 'revoked', revoked_at = NOW(), revoked_reason = 'Replaced by new designation', updated_at = NOW()
       WHERE user_id = $1 AND activation_status IN ('pending', 'activated')`,
      [req.userId]
    );

    // Check heir subscription status
    const heirHasPro = heir.plan === 'paid' ||
      ['tfr_pro','individual_pro','business_core','business_bundle','tfr_elite','sovereign_executive'].includes(heir.pricing_tier);

    // Insert new designation
    const insert = await client.query(
      `INSERT INTO heir_designation
         (user_id, heir_user_id, relationship, designated_date, activation_status, heir_subscription_active, heir_subscription_last_checked)
       VALUES ($1, $2, $3, CURRENT_DATE, 'pending', $4, NOW())
       RETURNING *`,
      [req.userId, heir.id, relationship || null, heirHasPro]
    );

    const designation = insert.rows[0];

    // Log the action
    await client.query(
      `INSERT INTO succession_activation_log
         (designation_id, original_user_id, heir_user_id, action, notes, metadata)
       VALUES ($1, $2, $3, 'designated', $4, $5)`,
      [designation.id, req.userId, heir.id,
       `Heir designated: ${heir.email}${relationship ? ` (${relationship})` : ''}`,
       JSON.stringify({ heir_email: heir.email, heir_name: heir.name, heir_subscription_active: heirHasPro })]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      designation: { ...designation, heir_email: heir.email, heir_name: heir.name },
      message: `Heir designated: ${heir.name || heir.email}. They must maintain an active TFR Pro subscription to keep the commission engine live.`
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[HeirDesignation] POST error:', err.message);
    res.status(500).json({ error: 'Failed to save heir designation' });
  } finally {
    client.release();
  }
});

// ── DELETE /api/profile/heir-designation — Revoke designation ─────────────────
app.delete('/api/profile/heir-designation', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query(
      `UPDATE heir_designation
         SET activation_status = 'revoked', revoked_at = NOW(), revoked_reason = 'Revoked by account holder', updated_at = NOW()
       WHERE user_id = $1 AND activation_status IN ('pending', 'activated')
       RETURNING *`,
      [req.userId]
    );

    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No active designation found' });
    }

    const d = result.rows[0];
    await client.query(
      `INSERT INTO succession_activation_log
         (designation_id, original_user_id, heir_user_id, action, notes)
       VALUES ($1, $2, $3, 'designation_revoked', 'Revoked by account holder')`,
      [d.id, req.userId, d.heir_user_id]
    );

    await client.query('COMMIT');
    res.json({ success: true, message: 'Heir designation revoked.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[HeirDesignation] DELETE error:', err.message);
    res.status(500).json({ error: 'Failed to revoke designation' });
  } finally {
    client.release();
  }
});

// ── POST /api/admin/succession/activate-heir/:designationId — Admin activates ─


// ── GET /api/admin/succession/heir-designations — Admin list ─────────────────


// ════════════════════════════════════════════════════════════════════════════
// THE VANTAGE POINT — Read-Only Data Shares
// ════════════════════════════════════════════════════════════════════════════

// ── GET /api/vantage-point/shares — List current user's active shares ─────────
app.get('/api/vantage-point/shares', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, viewer_email, viewer_id, label, permissions, expires_at,
              revoked, last_accessed_at, access_count, created_at,
              vu.name AS viewer_name
         FROM vantage_point_shares vps
         LEFT JOIN users vu ON vu.id = vps.viewer_id
        WHERE vps.owner_id = $1
        ORDER BY vps.created_at DESC`,
      [req.userId]
    );
    res.json({ success: true, shares: result.rows });
  } catch (err) {
    console.error('[VantagePoint] GET shares error:', err.message);
    res.status(500).json({ error: 'Failed to load vantage point shares' });
  }
});

// ── POST /api/vantage-point/shares — Create a new share link ─────────────────
app.post('/api/vantage-point/shares', requireAuth, async (req, res) => {
  const { viewer_email, label, permissions, expires_days } = req.body;
  if (!viewer_email) return res.status(400).json({ error: 'viewer_email is required' });

  try {
    const token = require('crypto').randomBytes(32).toString('hex');
    const expiresAt = expires_days
      ? new Date(Date.now() + parseInt(expires_days) * 24 * 60 * 60 * 1000)
      : null;

    const defaultPerms = {
      facts_ledger: true,
      debt_position: true,
      allocation_percentages: true,
      net_worth: true,
      affiliate_tree: true
    };

    const finalPerms = permissions ? { ...defaultPerms, ...permissions } : defaultPerms;

    // Look up viewer if they have a TFR account
    const viewerResult = await pool.query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
      [viewer_email.trim()]
    );
    const viewerId = viewerResult.rows.length ? viewerResult.rows[0].id : null;

    const result = await pool.query(
      `INSERT INTO vantage_point_shares
         (owner_id, viewer_email, viewer_id, token, permissions, label, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [req.userId, viewer_email.trim(), viewerId, token,
       JSON.stringify(finalPerms), label || viewer_email.trim(), expiresAt]
    );

    const share = result.rows[0];
    const shareUrl = `${process.env.APP_URL || ''}/vantage-point.html?token=${token}`;

    res.json({
      success: true,
      share,
      share_url: shareUrl,
      message: `Vantage Point share created for ${viewer_email}. Share the link — it expires ${expiresAt ? expiresAt.toLocaleDateString() : 'never'}.`
    });
  } catch (err) {
    console.error('[VantagePoint] POST share error:', err.message);
    res.status(500).json({ error: 'Failed to create share' });
  }
});

// ── DELETE /api/vantage-point/shares/:id — Revoke a share ────────────────────
app.delete('/api/vantage-point/shares/:id', requireAuth, async (req, res) => {
  const shareId = parseInt(req.params.id);
  try {
    const result = await pool.query(
      `UPDATE vantage_point_shares
         SET revoked = TRUE, revoked_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND owner_id = $2 AND revoked = FALSE
       RETURNING id`,
      [shareId, req.userId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Share not found or already revoked' });
    res.json({ success: true, message: 'Vantage Point access revoked.' });
  } catch (err) {
    console.error('[VantagePoint] DELETE share error:', err.message);
    res.status(500).json({ error: 'Failed to revoke share' });
  }
});

// ── GET /api/vantage/:token — Public shared view (validates token) ────────────
app.get('/api/vantage/:token', async (req, res) => {
  const { token } = req.params;
  try {
    // Look up the share
    const shareResult = await pool.query(
      `SELECT vps.*, u.name AS owner_name
         FROM vantage_point_shares vps
         JOIN users u ON u.id = vps.owner_id
        WHERE vps.token = $1 AND vps.revoked = FALSE`,
      [token]
    );

    if (!shareResult.rows.length) {
      return res.status(404).json({ error: 'This Vantage Point link is invalid or has been revoked.' });
    }

    const share = shareResult.rows[0];

    // Check expiry
    if (share.expires_at && new Date(share.expires_at) < new Date()) {
      return res.status(410).json({ error: 'This Vantage Point link has expired.' });
    }

    const ownerId = share.owner_id;
    const perms = share.permissions || {};

    // Assemble the shared data
    const data = { owner_name: share.owner_name };

    // FACTS ledger summary
    if (perms.facts_ledger) {
      const ledger = await pool.query(
        `SELECT SUM(CASE WHEN type='income' THEN amount_cents ELSE 0 END) AS total_income_cents,
                SUM(CASE WHEN type='expense' THEN amount_cents ELSE 0 END) AS total_expense_cents,
                COUNT(*) AS transaction_count,
                MAX(date) AS last_transaction_date
           FROM transactions WHERE user_id = $1`,
        [ownerId]
      );
      data.facts_ledger = ledger.rows[0] || null;
    }

    // Debt position
    if (perms.debt_position) {
      const debts = await pool.query(
        `SELECT account_name, balance_cents, interest_rate, minimum_payment_cents, status
           FROM debts WHERE user_id = $1 AND status NOT IN ('paid_off')
          ORDER BY balance_cents DESC`,
        [ownerId]
      );
      data.debt_position = {
        debts: debts.rows,
        total_debt_cents: debts.rows.reduce((s, d) => s + (d.balance_cents || 0), 0)
      };
    }

    // Allocation percentages
    if (perms.allocation_percentages) {
      const alloc = await pool.query(
        `SELECT allocation_config FROM users WHERE id = $1`,
        [ownerId]
      );
      data.allocation_percentages = alloc.rows[0]?.allocation_config || null;
    }

    // Net worth snapshot
    if (perms.net_worth) {
      const nw = await pool.query(
        `SELECT total_assets_cents, total_liabilities_cents, net_worth_cents, snapshot_date
           FROM net_worth_entries WHERE user_id = $1
          ORDER BY snapshot_date DESC LIMIT 1`,
        [ownerId]
      );
      data.net_worth = nw.rows[0] || null;
    }

    // Affiliate tree (read-only structure)
    if (perms.affiliate_tree) {
      const aff = await pool.query(
        `SELECT a.referral_code, a.affiliate_level, a.status, a.total_earned_cents,
                a.total_personal_recruits, a.personal_recruits_count,
                u.name AS holder_name
           FROM affiliates a
           JOIN users u ON u.id = a.user_id
          WHERE a.user_id = $1`,
        [ownerId]
      );
      data.affiliate_tree = aff.rows[0] || null;
    }

    // Update access tracking
    await pool.query(
      `UPDATE vantage_point_shares
         SET last_accessed_at = NOW(), access_count = access_count + 1, updated_at = NOW()
       WHERE id = $1`,
      [share.id]
    );

    res.json({
      success: true,
      share_label: share.label,
      owner_name: share.owner_name,
      permissions: perms,
      expires_at: share.expires_at,
      data
    });
  } catch (err) {
    console.error('[VantagePoint] GET /api/vantage/:token error:', err.message);
    res.status(500).json({ error: 'Failed to load Vantage Point data' });
  }
});

// ── GET /vantage-point — Serve the Vantage Point read-only view page ──────────
app.get('/vantage-point', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'vantage-point.html'));
});

// ─────────────────────────────────────────────────────────────────────────────

// ─── RECEIPT SCANNER (L7-9 Business Pro Part 3) ──────────────────────────────
// In-memory temp store for scanned receipt images (expires in 10 minutes)
const receiptScanCache = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of receiptScanCache) {
    if (now - val.createdAt > 10 * 60 * 1000) receiptScanCache.delete(key);
  }
}, 60_000);

const receiptScanUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const mime = file.mimetype.toLowerCase();
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
    if (allowed.includes(mime)) {
      cb(null, true);
    } else {
      const err = new Error(
        'Only JPG, PNG, WEBP, or HEIC images are supported for receipt scanning (PDF is not supported here).'
      );
      err.status = 400;
      cb(err);
    }
  }
});

/** Catch multer/fileFilter errors as clear 400 JSON instead of generic "Server error". */
function receiptScanUploadMiddleware(req, res, next) {
  receiptScanUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 400 : 400);
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'Receipt image must be 20 MB or smaller.'
        : (err.message || 'Invalid receipt upload');
    if (res.headersSent) return next(err);
    return res.status(status).json({ error: message });
  });
}

// FACTS category slug → 5-Bucket pillar mapping
// Updated to use current FACTS slugs (post-Give→Legacy merge + bucket renames)
const CATEGORY_PILLAR_MAP = {
  'necessities':  'operating_reserve',
  'legacy':       'tax_shield',      // Education merged with Give → Legacy
  'reserve':      'wealth_bridge',   // The Reserve
  'lifestyle':    'clearing',        // Lifestyle
  'growth':       'growth_innovation',
  'velocity':      'growth_innovation',
};
const PILLAR_LABELS = {
  clearing:           'Clearing',
  tax_shield:         'Tax Shield',
  operating_reserve:  'Operating Reserve',
  growth_innovation:  'Growth & Innovation',
  wealth_bridge:      'Wealth Bridge',
};
const VALID_PILLARS = Object.keys(PILLAR_LABELS);

// POST /api/receipts/scan — upload receipt image, OCR via AI vision, return extracted fields
app.post('/api/receipts/scan', requireAuth, receiptScanUploadMiddleware, async (req, res) => {
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({
        error: 'Receipt scanning requires a paid plan or active trial.',
        upgrade_required: true
      });
    }

    if (!req.file) return res.status(400).json({ error: 'No image uploaded' });

    // Load FACTS categories for category suggestion
    const catsResult = await pool.query('SELECT id, name, slug, color, icon FROM categories ORDER BY sort_order');
    const categories = catsResult.rows;
    const categoryList = categories.map(c => `${c.id}:${c.name}`).join(', ');

    // Determine if user is on Full Business Bundle (required for AI Receipt Scanning)
    const userTierRow = await pool.query('SELECT pricing_tier FROM users WHERE id = $1', [req.userId]);
    const pricing_tier = userTierRow.rows[0]?.pricing_tier || 'none';
    const isBusinessPro = pricing_tier === 'business_bundle';

    // Call AI vision to extract receipt data
    const aiClient = getOpenAI();
    const mimeType = ['image/heic', 'image/heif'].includes(req.file.mimetype) ? 'image/jpeg' : req.file.mimetype;
    const b64 = req.file.buffer.toString('base64');
    const today = new Date().toISOString().split('T')[0];

    let completion;
    try {
      completion = await aiClient.chat.completions.create({
        model: 'gpt-4o',
        task: 'receipt-ocr',
        max_tokens: 512,
        response_format: { type: 'json_object' },
        messages: [{
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: { url: `data:${mimeType};base64,${b64}`, detail: 'low' }
            },
            {
              type: 'text',
              text: `You are a receipt OCR assistant. Extract data from this receipt image and return ONLY a JSON object with these exact fields:
{
  "vendor": "merchant or store name as a string",
  "amount": total amount as a number (e.g. 42.50),
  "date": "YYYY-MM-DD format, use ${today} if not visible",
  "description": "brief 3-6 word description of the purchase",
  "suggested_category_id": one of these category IDs as a number: ${categoryList}
}

Category selection rules:
- Necessities: rent, mortgage, groceries, gas, utilities, insurance, transportation
- Education: courses, books, workshops, certifications, tuition
- Give: donations, charity, tithing, gifts
- Save: savings account, emergency fund, retirement contributions
- Fun: restaurants, dining, entertainment, hobbies, travel, subscriptions
- Financial Freedom: business expenses, investments, debt payments

If the image is not a receipt or is unreadable, return: {"error": "Could not read receipt"}
Return ONLY the JSON object, no other text.`
            }
          ]
        }]
      });
    } catch (aiErr) {
      console.error('[ReceiptScanner] scan error:', aiErr.message);
      return res.status(503).json({ error: 'Receipt scan service unavailable. Please try again shortly.' });
    }

    let extracted;
    try {
      extracted = JSON.parse(completion.choices[0].message.content);
    } catch (e) {
      return res.status(422).json({ error: 'Could not parse receipt. Try a clearer photo.' });
    }
    if (extracted.error) {
      return res.status(422).json({ error: extracted.error });
    }

    // Suggest pillar based on matched category
    const matchedCat = categories.find(c => c.id === parseInt(extracted.suggested_category_id));
    const pillarKey = matchedCat ? (CATEGORY_PILLAR_MAP[matchedCat.slug] || 'clearing') : 'clearing';

    // Cache file buffer for the confirm step (10-minute TTL)
    const scanId = crypto.randomUUID();
    receiptScanCache.set(scanId, {
      buffer: req.file.buffer,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      userId: req.userId,
      createdAt: Date.now()
    });

    res.json({
      success: true,
      scan_id: scanId,
      extracted: {
        vendor:               extracted.vendor || '',
        amount:               parseFloat(extracted.amount) || 0,
        date:                 extracted.date || today,
        description:          extracted.description || '',
        suggested_category_id: parseInt(extracted.suggested_category_id) || null,
      },
      pillar_suggestion:       pillarKey,
      pillar_suggestion_label: PILLAR_LABELS[pillarKey],
      is_business_pro:         isBusinessPro,
      categories,
    });
  } catch (err) {
    console.error('[ReceiptScanner] scan error:', err.message);
    res.status(500).json({ error: 'Receipt scan failed. Please try again.' });
  }
});

// POST /api/receipts/save — confirm extracted data → save to vault + FACTS ledger atomically
app.post('/api/receipts/save', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    const hasPro = await hasProAccess(req.userId);
    if (!hasPro) return res.status(403).json({ error: 'Paid plan required', upgrade_required: true });

    const { scan_id, amount, description, category_id, transaction_date, pillar_tag } = req.body;

    if (!scan_id)                            return res.status(400).json({ error: 'scan_id required' });
    if (!amount || parseFloat(amount) <= 0)  return res.status(400).json({ error: 'amount must be positive' });
    if (!category_id)                        return res.status(400).json({ error: 'category_id required' });
    if (pillar_tag && !VALID_PILLARS.includes(pillar_tag)) {
      return res.status(400).json({ error: 'Invalid pillar_tag' });
    }

    // Retrieve cached file
    const cached = receiptScanCache.get(scan_id);
    if (!cached || cached.userId !== req.userId) {
      return res.status(400).json({ error: 'Scan session expired. Please scan the receipt again.' });
    }

    // For Full Business Bundle: validate pillar tag if provided (AI receipt scanning is bundle-only)
    const userTierRow = await pool.query('SELECT pricing_tier FROM users WHERE id = $1', [req.userId]);
    const pricing_tier = userTierRow.rows[0]?.pricing_tier || 'none';
    const isBusinessPro = pricing_tier === 'business_bundle';
    const finalPillarTag = isBusinessPro ? (pillar_tag || null) : null;

    await client.query('BEGIN');

    // 1. Save receipt image to Document Vault
    const txDate = transaction_date || new Date().toISOString().split('T')[0];
    const vendorSlug = (description || 'receipt').replace(/[^a-zA-Z0-9]/g, '_').substring(0, 40);
    const ext = cached.originalName.split('.').pop() || 'jpg';
    const fileName = `receipt_${txDate}_${vendorSlug}.${ext}`;

    const docResult = await client.query(
      `INSERT INTO user_documents (user_id, category, file_name, file_mime_type, file_size_bytes, file_data, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [req.userId, 'receipts', fileName, cached.mimeType, cached.buffer.length, cached.buffer,
       `Scanned receipt: ${description || 'Receipt'}`]
    );
    const documentId = docResult.rows[0].id;

    // 2. Create FACTS ledger entry (expense) with receipt link
    const txResult = await client.query(
      `INSERT INTO transactions
         (user_id, type, amount, description, category_id, transaction_date, receipt_document_id, pillar_tag, is_split)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE) RETURNING *`,
      [req.userId, 'expense', parseFloat(amount), description || null,
       parseInt(category_id), txDate, documentId, finalPillarTag]
    );
    const transaction = txResult.rows[0];

    await client.query('COMMIT');

    // Clean up cache entry
    receiptScanCache.delete(scan_id);

    // Fire-and-forget challenge updates
    setImmediate(async () => {
      try {
        await tryAutoCompleteChallenge(req.userId, 'log_transaction');
        await tryAutoCompleteChallenge(req.userId, 'log_3_transactions');
        await tryAutoCompleteChallenge(req.userId, 'log_bill');
        await tryAutoCompleteChallenge(req.userId, 'log_15_weekly');
        await tryAutoCompleteChallenge(req.userId, 'monthly_50_logs');
      } catch (e) { /* ignore */ }
    });

    res.json({
      success: true,
      transaction,
      document_id: documentId,
      pillar_tag:   finalPillarTag,
      pillar_label: finalPillarTag ? PILLAR_LABELS[finalPillarTag] : null,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[ReceiptScanner] save error:', err.message);
    res.status(500).json({ error: 'Failed to save receipt. Please try again.' });
  } finally {
    client.release();
  }
});

// GET /api/receipts/categories — list FACTS categories (used by receipt scanner UI)
app.get('/api/receipts/categories', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, name, slug, color, icon FROM categories ORDER BY sort_order');
    const userTierRow = await pool.query('SELECT pricing_tier FROM users WHERE id = $1', [req.userId]);
    const pricing_tier = userTierRow.rows[0]?.pricing_tier || 'none';
    const isBusinessPro = pricing_tier === 'business_bundle'; // AI Receipt Scanner is bundle-only
    res.json({ success: true, categories: result.rows, is_business_pro: isBusinessPro, pillar_labels: PILLAR_LABELS });
  } catch (err) {
    console.error('[ReceiptScanner] categories error:', err.message);
    res.status(500).json({ error: 'Failed to load categories' });
  }
});

// GET /receipt-scanner — serve the Receipt Scanner page
app.get('/receipt-scanner', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'receipt-scanner.html'));
});

// ── Shopping Calculator Ecosystem ─────────────────────────────────────────────
// GET /shopping-calculator — Ultimate Calculator (public lead magnet)
app.get('/shopping-calculator', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'shopping-calculator.html'));
});

// GET /ssc — Sovereign Shopping Calculator (Sovereignty tier)
app.get('/ssc', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ssc.html'));
});

// GET /rate-radar — Rate Radar standalone page (Tier 2+)
app.get('/rate-radar', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'rate-radar.html'));
});

// ═══════════════════════════════════════════════════════════════════════════════
// LEVEL 1 — GROUND ZERO INTELLIGENCE GATE
// ═══════════════════════════════════════════════════════════════════════════════

// Helper: ensure a level1_intake_status row exists for user
async function ensureLevel1Status(userId) {
  await pool.query(`
    INSERT INTO level1_intake_status (user_id)
    VALUES ($1)
    ON CONFLICT (user_id) DO NOTHING
  `, [userId]);
}

// Helper: recompute + persist daily interest leak and unlock Level 2 if ready
async function refreshLevel1Status(userId) {
  // Sum daily interest across credit intake creditors
  const creditRow = await pool.query(
    'SELECT creditors FROM level1_credit_intake WHERE user_id = $1',
    [userId]
  );
  const liabilityRows = await pool.query(
    'SELECT balance_cents, apr FROM level1_liability_items WHERE user_id = $1',
    [userId]
  );

  let dailyLeakCents = 0;

  // From credit intake creditors
  if (creditRow.rows.length > 0) {
    const creditors = creditRow.rows[0].creditors || [];
    for (const c of creditors) {
      const bal = parseFloat(c.balance_cents || 0);
      const apr = parseFloat(c.apr || 0);
      if (bal > 0 && apr > 0) {
        dailyLeakCents += (bal * (apr / 100)) / 365;
      }
    }
  }

  // From liability sync items
  for (const row of liabilityRows.rows) {
    const bal = parseFloat(row.balance_cents || 0);
    const apr = parseFloat(row.apr || 0);
    if (bal > 0 && apr > 0) {
      dailyLeakCents += (bal * (apr / 100)) / 365;
    }
  }

  const dailyLeakDollars = dailyLeakCents / 100;

  const statusRow = await pool.query(
    'SELECT credit_completed, cashflow_completed, liability_completed, asset_completed FROM level1_intake_status WHERE user_id = $1',
    [userId]
  );
  const s = statusRow.rows[0];
  const allDone = s && s.credit_completed && s.cashflow_completed && s.liability_completed && s.asset_completed;

  await pool.query(`
    UPDATE level1_intake_status
    SET daily_interest_leak = $2,
        level2_unlocked     = $3,
        completed_at        = CASE WHEN $3 AND completed_at IS NULL THEN NOW() ELSE completed_at END,
        updated_at          = NOW()
    WHERE user_id = $1
  `, [userId, dailyLeakDollars, allDone]);

  return { dailyLeakDollars, allDone };
}

// GET /api/level1/status — full intake progress for current user
app.get('/api/level1/status', requireAuth, async (req, res) => {
  try {
    await ensureLevel1Status(req.userId);

    const [statusResult, creditResult, cashflowResult, liabilityResult, assetResult] = await Promise.all([
      pool.query('SELECT * FROM level1_intake_status WHERE user_id = $1', [req.userId]),
      pool.query('SELECT id, credit_score, total_debt_cents, creditors, source_type FROM level1_credit_intake WHERE user_id = $1', [req.userId]),
      pool.query('SELECT id, monthly_income_cents, income_sources, monthly_expenses FROM level1_cashflow_intake WHERE user_id = $1', [req.userId]),
      pool.query('SELECT id, liability_type, creditor_name, balance_cents, apr, min_payment_cents, due_day FROM level1_liability_items WHERE user_id = $1 ORDER BY sort_order, id', [req.userId]),
      pool.query('SELECT id, asset_type, label, value_cents FROM level1_asset_items WHERE user_id = $1 ORDER BY sort_order, id', [req.userId]),
    ]);

    const status = statusResult.rows[0];
    res.json({
      success: true,
      status: {
        credit_completed:    status.credit_completed,
        cashflow_completed:  status.cashflow_completed,
        liability_completed: status.liability_completed,
        asset_completed:     status.asset_completed,
        reality_check_shown: status.reality_check_shown,
        level2_unlocked:     status.level2_unlocked,
        daily_interest_leak: parseFloat(status.daily_interest_leak || 0),
        completed_at:        status.completed_at,
      },
      credit:    creditResult.rows[0] || null,
      cashflow:  cashflowResult.rows[0] || null,
      liabilities: liabilityResult.rows,
      assets:    assetResult.rows,
    });
  } catch (err) {
    console.error('[Level1] status error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to load Level 1 status.' });
  }
});

// POST /api/level1/credit-intake — save credit data
// Body: { credit_score, total_debt_cents, creditors: [{name, balance_cents, apr, account_type, min_payment_cents}], source_type, notes }
app.post('/api/level1/credit-intake', requireAuth, async (req, res) => {
  try {
    await ensureLevel1Status(req.userId);

    const { credit_score, total_debt_cents, creditors = [], source_type = 'manual', notes } = req.body;

    if (!Array.isArray(creditors) || creditors.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one creditor is required.' });
    }

    // Upsert
    await pool.query(`
      INSERT INTO level1_credit_intake (user_id, credit_score, total_debt_cents, creditors, source_type, notes, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        credit_score     = EXCLUDED.credit_score,
        total_debt_cents = EXCLUDED.total_debt_cents,
        creditors        = EXCLUDED.creditors,
        source_type      = EXCLUDED.source_type,
        notes            = EXCLUDED.notes,
        updated_at       = NOW()
    `, [req.userId, credit_score || null, total_debt_cents || null, JSON.stringify(creditors), source_type, notes || null]);

    // Mark credit step complete
    await pool.query(`
      UPDATE level1_intake_status
      SET credit_completed = TRUE, updated_at = NOW()
      WHERE user_id = $1
    `, [req.userId]);

    const { dailyLeakDollars, allDone } = await refreshLevel1Status(req.userId);

    res.json({ success: true, message: 'Credit intake saved.', daily_interest_leak: dailyLeakDollars, all_complete: allDone });
  } catch (err) {
    console.error('[Level1] credit-intake error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save credit intake.' });
  }
});

// POST /api/level1/cashflow-intake — save income + spending data
// Body: { monthly_income_cents, income_sources: [{label, amount_cents, frequency}], monthly_expenses: [{category, label, amount_cents}], notes }
app.post('/api/level1/cashflow-intake', requireAuth, async (req, res) => {
  try {
    await ensureLevel1Status(req.userId);

    const { monthly_income_cents, income_sources = [], monthly_expenses = [], notes } = req.body;

    if (!monthly_income_cents || monthly_income_cents <= 0) {
      return res.status(400).json({ success: false, message: 'Monthly income is required.' });
    }

    await pool.query(`
      INSERT INTO level1_cashflow_intake (user_id, monthly_income_cents, income_sources, monthly_expenses, notes, updated_at)
      VALUES ($1, $2, $3, $4, $5, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        monthly_income_cents = EXCLUDED.monthly_income_cents,
        income_sources       = EXCLUDED.income_sources,
        monthly_expenses     = EXCLUDED.monthly_expenses,
        notes                = EXCLUDED.notes,
        updated_at           = NOW()
    `, [req.userId, monthly_income_cents, JSON.stringify(income_sources), JSON.stringify(monthly_expenses), notes || null]);

    await pool.query(`
      UPDATE level1_intake_status
      SET cashflow_completed = TRUE, updated_at = NOW()
      WHERE user_id = $1
    `, [req.userId]);

    const { dailyLeakDollars, allDone } = await refreshLevel1Status(req.userId);

    res.json({ success: true, message: 'Cash flow intake saved.', daily_interest_leak: dailyLeakDollars, all_complete: allDone });
  } catch (err) {
    console.error('[Level1] cashflow-intake error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save cash flow intake.' });
  }
});

// POST /api/level1/liability-sync — save bill/liability items
// Body: { items: [{liability_type, creditor_name, balance_cents, apr, min_payment_cents, due_day}] }
app.post('/api/level1/liability-sync', requireAuth, async (req, res) => {
  try {
    await ensureLevel1Status(req.userId);

    const { items = [] } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one liability is required.' });
    }

    const VALID_TYPES = ['credit_card','auto_loan','student_loan','personal_loan','medical','mortgage','other'];

    // Replace all existing items for this user
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM level1_liability_items WHERE user_id = $1', [req.userId]);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const lType = VALID_TYPES.includes(item.liability_type) ? item.liability_type : 'other';
        await client.query(`
          INSERT INTO level1_liability_items
            (user_id, liability_type, creditor_name, balance_cents, apr, min_payment_cents, due_day, sort_order)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        `, [
          req.userId, lType,
          item.creditor_name || 'Unknown',
          Math.round(parseFloat(item.balance_cents || 0)),
          parseFloat(item.apr || 0),
          Math.round(parseFloat(item.min_payment_cents || 0)),
          item.due_day || null,
          i
        ]);
      }
      await client.query(`
        UPDATE level1_intake_status
        SET liability_completed = TRUE, updated_at = NOW()
        WHERE user_id = $1
      `, [req.userId]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const { dailyLeakDollars, allDone } = await refreshLevel1Status(req.userId);

    res.json({ success: true, message: 'Liability sync saved.', daily_interest_leak: dailyLeakDollars, all_complete: allDone });
  } catch (err) {
    console.error('[Level1] liability-sync error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save liabilities.' });
  }
});

// POST /api/level1/asset-audit — save manual asset entries
// Body: { items: [{asset_type, label, value_cents}] }
app.post('/api/level1/asset-audit', requireAuth, async (req, res) => {
  try {
    await ensureLevel1Status(req.userId);

    const { items = [] } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one asset is required.' });
    }

    const VALID_ASSET_TYPES = ['checking','savings','investment','retirement_401k','retirement_ira','hsa','real_estate','vehicle','crypto','other'];

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM level1_asset_items WHERE user_id = $1', [req.userId]);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const aType = VALID_ASSET_TYPES.includes(item.asset_type) ? item.asset_type : 'other';
        await client.query(`
          INSERT INTO level1_asset_items (user_id, asset_type, label, value_cents, sort_order)
          VALUES ($1,$2,$3,$4,$5)
        `, [
          req.userId, aType,
          item.label || 'Asset',
          Math.round(parseFloat(item.value_cents || 0)),
          i
        ]);
      }
      await client.query(`
        UPDATE level1_intake_status
        SET asset_completed = TRUE, updated_at = NOW()
        WHERE user_id = $1
      `, [req.userId]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const { dailyLeakDollars, allDone } = await refreshLevel1Status(req.userId);

    res.json({ success: true, message: 'Asset audit saved.', daily_interest_leak: dailyLeakDollars, all_complete: allDone });
  } catch (err) {
    console.error('[Level1] asset-audit error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to save assets.' });
  }
});

// POST /api/level1/reality-check-seen — mark the interest leak screen as acknowledged
app.post('/api/level1/reality-check-seen', requireAuth, async (req, res) => {
  try {
    await ensureLevel1Status(req.userId);

    // Only unlock if all 4 intakes are complete
    const statusRow = await pool.query(
      'SELECT credit_completed, cashflow_completed, liability_completed, asset_completed FROM level1_intake_status WHERE user_id = $1',
      [req.userId]
    );
    const s = statusRow.rows[0];
    if (!s || !(s.credit_completed && s.cashflow_completed && s.liability_completed && s.asset_completed)) {
      return res.status(400).json({ success: false, message: 'All 4 intakes must be completed first.' });
    }

    await pool.query(`
      UPDATE level1_intake_status
      SET reality_check_shown = TRUE,
          level2_unlocked     = TRUE,
          completed_at        = COALESCE(completed_at, NOW()),
          updated_at          = NOW()
      WHERE user_id = $1
    `, [req.userId]);

    res.json({ success: true, level2_unlocked: true });
  } catch (err) {
    console.error('[Level1] reality-check-seen error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to update status.' });
  }
});

// GET /level1 — serve the Level 1 Ground Zero intake page
app.get('/level1', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'level1-intake.html'));
});

// ─── Feature Waitlist ───────────────────────────────────────────────────────
// POST /api/waitlist/feature — capture email interest for upcoming features
// Deduplicates by (feature_name, email) — returns success either way
app.post('/api/waitlist/feature', async (req, res) => {
  try {
    const { feature_name, email } = req.body;

    if (!feature_name || typeof feature_name !== 'string') {
      return res.status(400).json({ success: false, message: 'feature_name is required.' });
    }
    if (!email || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ success: false, message: 'A valid email is required.' });
    }

    const cleanEmail  = email.trim().toLowerCase();
    const cleanFeature = feature_name.trim().substring(0, 100);

    // Resolve user_id if authenticated
    let userId = null;
    try {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const jwt = require('jsonwebtoken');
        const decoded = jwt.verify(authHeader.slice(7), process.env.JWT_SECRET);
        userId = decoded.userId || decoded.id || null;
      }
    } catch (_) { /* non-fatal — anonymous sign-up is fine */ }

    await pool.query(
      `INSERT INTO feature_waitlist (feature_name, email, user_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (feature_name, LOWER(email)) DO NOTHING`,
      [cleanFeature, cleanEmail, userId]
    );

    console.log(`[Waitlist] ${cleanFeature} — ${cleanEmail}`);
    res.json({ success: true, message: "You're on the list!" });
  } catch (err) {
    console.error('[Waitlist] error:', err.message);
    res.status(500).json({ success: false, message: 'Could not save your request. Please try again.' });
  }
});

// GET /api/admin/waitlist


// ── GET /api/admin/launch-waitlist — View factsmoney.com launch waitlist signups ──


// ── GET /api/admin/phase-zero — Overview of all users' Phase Zero status ──────


// ── POST /api/admin/phase-zero/reset — Admin reset a user's Phase Zero audit ──


// ── POST /api/admin/phase-zero/complete — Admin mark a user's Phase Zero as complete ──


// GET /terms-of-service — Terms of Service page
app.get('/terms-of-service', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terms-of-service.html'));
});

// ═══════════════════════════════════════════════════════════════════════════════
// ─── COMPLIANCE DISCLAIMER & ONBOARDING TOUR ─────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

// Current TOS version — bump this string to re-trigger acknowledgment for all users
const FACTS_TOS_VERSION = process.env.FACTS_TOS_VERSION || 'v1';
const EDUCATIONAL_DISCLAIMER_VERSION = process.env.EDUCATIONAL_DISCLAIMER_VERSION || 'edu-v1';

/**
 * GET /api/user/compliance-status
 * Returns whether the user needs to see the disclaimer and/or the onboarding tour.
 */
app.get('/api/user/compliance-status', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT facts_tos_acknowledged_at, facts_tos_version, onboarding_tour_completed_at FROM users WHERE id = $1',
      [req.userId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const user = result.rows[0];

    // Needs disclaimer if never acknowledged, or acknowledged an older TOS version
    const needsDisclaimer = !user.facts_tos_acknowledged_at || user.facts_tos_version !== FACTS_TOS_VERSION;

    // Needs tour if never completed (even if skipped, we store a completion timestamp)
    const needsTour = !user.onboarding_tour_completed_at;

    res.json({
      needs_disclaimer: needsDisclaimer,
      needs_tour: needsTour,
      tos_version: FACTS_TOS_VERSION
    });
  } catch (err) {
    console.error('GET /api/user/compliance-status error:', err.message);
    res.status(500).json({ error: 'Could not fetch compliance status' });
  }
});

/**
 * POST /api/user/tos-acknowledge
 * Records that the user acknowledged the FACTS financial disclaimer.
 */
app.post('/api/user/tos-acknowledge', requireAuth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE users SET facts_tos_acknowledged_at = NOW(), facts_tos_version = $1 WHERE id = $2',
      [FACTS_TOS_VERSION, req.userId]
    );
    res.json({ success: true, acknowledged_at: new Date().toISOString(), tos_version: FACTS_TOS_VERSION });
  } catch (err) {
    console.error('POST /api/user/tos-acknowledge error:', err.message);
    res.status(500).json({ error: 'Could not record acknowledgment' });
  }
});

// ─── Educational Disclaimer (Timed Recurrence) ──────────────────────────────

/**
 * GET /api/user/educational-disclaimer-status
 * Returns whether the educational disclaimer needs to be shown.
 *
 * Logic — show if ANY of:
 *   1. Never shown before
 *   2. EDUCATIONAL_DISCLAIMER_VERSION changed (deploy trigger)
 *   3. Elapsed time since last shown > user's chosen interval
 */
app.get('/api/user/educational-disclaimer-status', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT educational_disclaimer_shown_at,
              educational_disclaimer_interval_days,
              educational_disclaimer_version
       FROM users WHERE id = $1`,
      [req.userId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const user = result.rows[0];

    const intervalDays = user.educational_disclaimer_interval_days || 30;
    let needsDisclaimer = false;

    if (!user.educational_disclaimer_shown_at) {
      // Never shown
      needsDisclaimer = true;
    } else if (user.educational_disclaimer_version !== EDUCATIONAL_DISCLAIMER_VERSION) {
      // Platform deploy triggered re-show
      needsDisclaimer = true;
    } else {
      // Check elapsed time against user's interval
      const shownAt = new Date(user.educational_disclaimer_shown_at);
      const msPerDay = 24 * 60 * 60 * 1000;
      const daysSince = (Date.now() - shownAt.getTime()) / msPerDay;
      if (daysSince >= intervalDays) needsDisclaimer = true;
    }

    res.json({
      needs_disclaimer: needsDisclaimer,
      interval_days: intervalDays,
      edu_version: EDUCATIONAL_DISCLAIMER_VERSION
    });
  } catch (err) {
    console.error('GET /api/user/educational-disclaimer-status error:', err.message);
    res.status(500).json({ error: 'Could not fetch educational disclaimer status' });
  }
});

/**
 * POST /api/user/educational-disclaimer-acknowledge
 * Records that the user acknowledged the educational disclaimer.
 * Resets the 30-day (or user-chosen) timer from now.
 */
app.post('/api/user/educational-disclaimer-acknowledge', requireAuth, async (req, res) => {
  try {
    await pool.query(
      `UPDATE users
       SET educational_disclaimer_shown_at = NOW(),
           educational_disclaimer_version  = $1
       WHERE id = $2`,
      [EDUCATIONAL_DISCLAIMER_VERSION, req.userId]
    );
    res.json({ success: true, acknowledged_at: new Date().toISOString(), edu_version: EDUCATIONAL_DISCLAIMER_VERSION });
  } catch (err) {
    console.error('POST /api/user/educational-disclaimer-acknowledge error:', err.message);
    res.status(500).json({ error: 'Could not record acknowledgment' });
  }
});

/**
 * PATCH /api/user/educational-disclaimer-interval
 * Updates the user's preferred recurrence interval (30–180 days).
 * Body: { interval_days: number }
 */
app.patch('/api/user/educational-disclaimer-interval', requireAuth, async (req, res) => {
  try {
    const raw = parseInt(req.body && req.body.interval_days, 10);
    if (isNaN(raw) || raw < 30 || raw > 180) {
      return res.status(400).json({ error: 'interval_days must be between 30 and 180' });
    }
    await pool.query(
      'UPDATE users SET educational_disclaimer_interval_days = $1 WHERE id = $2',
      [raw, req.userId]
    );
    res.json({ success: true, interval_days: raw });
  } catch (err) {
    console.error('PATCH /api/user/educational-disclaimer-interval error:', err.message);
    res.status(500).json({ error: 'Could not update interval' });
  }
});

// ────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/user/onboarding-complete
 * Records that the user completed (or skipped) the guided onboarding tour.
 * Body: { skipped: boolean } — informational only, both complete the tour flag.
 */
app.post('/api/user/onboarding-complete', requireAuth, async (req, res) => {
  try {
    const skipped = req.body && req.body.skipped === true;
    await pool.query(
      'UPDATE users SET onboarding_tour_completed_at = NOW() WHERE id = $1',
      [req.userId]
    );
    res.json({ success: true, skipped, completed_at: new Date().toISOString() });
  } catch (err) {
    console.error('POST /api/user/onboarding-complete error:', err.message);
    res.status(500).json({ error: 'Could not record tour completion' });
  }
});

/**
 * POST /api/user/restart-tour
 * Resets the onboarding tour so it fires again on the user's next /app visit.
 * Called from Settings → "Restart Walkthrough".
 */
app.post('/api/user/restart-tour', requireAuth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE users SET onboarding_tour_completed_at = NULL WHERE id = $1',
      [req.userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('POST /api/user/restart-tour error:', err.message);
    res.status(500).json({ error: 'Could not reset tour' });
  }
});

// [Phase5] rewards → routes/gamification.js


































































































































































































































































































































































































































































































































// ═══════════════════════════════════════════════════════════════════════════════
// ██████╗ ██████╗  ██████╗ ██╗  ██╗███████╗██████╗  █████╗  ██████╗ ███████╗
// ██╔══██╗██╔══██╗██╔═══██╗██║ ██╔╝██╔════╝██╔══██╗██╔══██╗██╔════╝ ██╔════╝
// ██████╔╝██████╔╝██║   ██║█████╔╝ █████╗  ██████╔╝███████║██║  ███╗█████╗
// ██╔══██╗██╔══██╗██║   ██║██╔═██╗ ██╔══╝  ██╔══██╗██╔══██║██║   ██║██╔══╝
// ██████╔╝██║  ██║╚██████╔╝██║  ██╗███████╗██║  ██║██║  ██║╚██████╔╝███████╗
// ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚═╝  ╚═╝ ╚═════╝ ╚══════╝
//  TRACKER — Road to Zero (Project Net Zero)
// ═══════════════════════════════════════════════════════════════════════════════

// ── FACTS Brokerage Formulas ──────────────────────────────────────────────────
// [Phase4] brokerage tracker → routes/investments.js
app.get('/brokerage-tracker', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'brokerage-tracker.html'));
});























































































































































































































































































































































































































































































































































































































// ═══════════════════════════════════════════════════════════════════════════════
// FACTS CORE — NEW FEATURE ENDPOINTS
// §0 User Profile · §3 Deposit Directive · §7 Sovereignty Baseline
// §9 EOM Sweep · §10 Central State API
// ═══════════════════════════════════════════════════════════════════════════════

// (crypto already required at top of file)

// ── STARTUP: Load category cache (used by autoCategorizeFACTS) ────────────────
loadCategoryCache();

// ─────────────────────────────────────────────────────────────────────────────
// §0 + §7: User Profile Settings (ZIP, dependents, business_switch)
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/profile/settings — fetch user profile settings
app.get('/api/profile/settings', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT zip_code, num_dependents, business_switch,
              sovereignty_baseline, sovereignty_baseline_breakdown, sovereignty_calculated_at
       FROM users WHERE id=$1`,
      [req.userId]
    );
    res.json(result.rows[0] || {});
  } catch (err) {
    console.error('GET /api/profile/settings error:', err.message);
    res.status(500).json({ error: 'Failed to fetch profile settings' });
  }
});

// PATCH /api/profile/settings — update ZIP, dependents, business_switch
app.patch('/api/profile/settings', requireAuth, async (req, res) => {
  try {
    const { zip_code, num_dependents, business_switch } = req.body;
    const updates = [];
    const params = [];
    let idx = 1;

    if (zip_code !== undefined) { updates.push(`zip_code=$${idx++}`); params.push(zip_code?.slice(0,10) || null); }
    if (num_dependents !== undefined) { updates.push(`num_dependents=$${idx++}`); params.push(Math.max(0, parseInt(num_dependents) || 0)); }
    if (business_switch !== undefined) { updates.push(`business_switch=$${idx++}`); params.push(!!business_switch); }
    // Clear cached baseline when inputs change
    if (zip_code !== undefined || num_dependents !== undefined || business_switch !== undefined) {
      updates.push(`sovereignty_calculated_at=NULL`);
    }

    if (updates.length === 0) return res.status(400).json({ error: 'Nothing to update' });

    params.push(req.userId);
    const result = await pool.query(
      `UPDATE users SET ${updates.join(', ')}, updated_at=NOW() WHERE id=$${idx} RETURNING zip_code, num_dependents, business_switch`,
      params
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('PATCH /api/profile/settings error:', err.message);
    res.status(500).json({ error: 'Failed to update profile settings' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §7: Sovereignty Baseline — CPI-based monthly necessity floor
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Estimate regional cost-of-living multiplier from ZIP code prefix.
 * Based on BLS CPI-U metro area data and HUD Fair Market Rents (2026 est.).
 */
function getRegionalMultiplier(zipCode) {
  if (!zipCode) return 1.0;
  const prefix3 = parseInt(zipCode.toString().slice(0, 3), 10);

  // High cost metros (1.7–2.2×)
  if (prefix3 >= 100 && prefix3 <= 104) return 2.2; // NYC
  if ((prefix3 >= 900 && prefix3 <= 902) || (prefix3 >= 940 && prefix3 <= 949)) return 1.95; // LA/SF/Bay
  if (prefix3 >= 980 && prefix3 <= 984) return 1.8;  // Seattle
  if (prefix3 >= 200 && prefix3 <= 205) return 1.85; // DC
  if (prefix3 >= 21 && prefix3 <= 24) return 1.6;    // Boston
  if (prefix3 >= 941 && prefix3 <= 943) return 2.0;  // SF Bay Area
  // Medium-high cost (1.3–1.5×)
  if (prefix3 >= 606 && prefix3 <= 608) return 1.4;  // Chicago
  if (prefix3 >= 800 && prefix3 <= 802) return 1.45; // Denver
  if (prefix3 >= 331 && prefix3 <= 334) return 1.35; // Miami
  if (prefix3 >= 970 && prefix3 <= 972) return 1.55; // Portland
  if (prefix3 >= 960 && prefix3 <= 962) return 1.9;  // Honolulu
  if (prefix3 >= 995 && prefix3 <= 999) return 1.5;  // Alaska
  // Medium cost (1.05–1.2×)
  if (prefix3 >= 750 && prefix3 <= 752) return 1.1;  // Dallas
  if (prefix3 >= 303 && prefix3 <= 304) return 1.15; // Atlanta
  if (prefix3 >= 850 && prefix3 <= 852) return 1.1;  // Phoenix
  if (prefix3 >= 770 && prefix3 <= 772) return 1.1;  // Houston
  if (prefix3 >= 191 && prefix3 <= 195) return 1.3;  // Philadelphia
  if (prefix3 >= 481 && prefix3 <= 483) return 1.05; // Detroit
  if (prefix3 >= 430 && prefix3 <= 432) return 1.0;  // Columbus
  // Low cost rural/midwest/south (0.80–0.95×)
  if ((prefix3 >= 385 && prefix3 <= 399) || (prefix3 >= 700 && prefix3 <= 714)) return 0.82; // MS/LA
  if (prefix3 >= 570 && prefix3 <= 577) return 0.82; // SD/ND
  if (prefix3 >= 680 && prefix3 <= 692) return 0.85; // Nebraska
  if (prefix3 >= 650 && prefix3 <= 658) return 0.87; // Missouri rural
  if (prefix3 >= 730 && prefix3 <= 749) return 0.88; // Oklahoma
  return 1.0; // National average default
}

/**
 * Calculate Sovereignty Baseline for a user.
 * Returns { total, breakdown, regional_multiplier }
 */
function calculateSovereigntyBaseline(zipCode, numDependents, businessSwitch) {
  const multiplier = getRegionalMultiplier(zipCode);
  const dependentScale = 1 + (Math.max(0, numDependents) * 0.22); // 22% more per dependent

  // 2026 national median baseline costs per category (monthly)
  const base = {
    shelter:            1350,
    utilities:           380,
    sustenance:          480,
    health:              320,
    personal_defense:    160
  };

  // Business switch: exclude Structural Maintenance (business entity costs) from personal floor
  const structuralMaintenance = businessSwitch ? 0 : 85;

  const breakdown = {};
  for (const [key, amount] of Object.entries(base)) {
    breakdown[key] = Math.round(amount * multiplier * dependentScale);
  }
  breakdown.structural_maintenance = Math.round(structuralMaintenance * multiplier);

  const total = Object.values(breakdown).reduce((s, v) => s + v, 0);

  return {
    total,
    breakdown,
    regional_multiplier: Math.round(multiplier * 100) / 100,
    dependent_scale: Math.round(dependentScale * 100) / 100,
    zip_code: zipCode || null,
    num_dependents: numDependents,
    business_switch: businessSwitch,
    note: zipCode ? `Estimated for ZIP ${zipCode} metro area (2026 BLS/HUD data)` : 'National average (set your ZIP for local estimate)'
  };
}

// GET /api/sovereignty-baseline — fetch/recalculate baseline for authenticated user
app.get('/api/sovereignty-baseline', requireAuth, async (req, res) => {
  try {
    const userRow = await pool.query(
      `SELECT zip_code, num_dependents, business_switch, sovereignty_baseline,
              sovereignty_baseline_breakdown, sovereignty_calculated_at
       FROM users WHERE id=$1`,
      [req.userId]
    );
    const u = userRow.rows[0];
    if (!u) return res.status(404).json({ error: 'User not found' });

    // Use cached if fresh (< 90 days)
    const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    if (u.sovereignty_calculated_at && new Date(u.sovereignty_calculated_at) > ninetyDaysAgo && u.sovereignty_baseline) {
      return res.json({
        total: parseFloat(u.sovereignty_baseline),
        breakdown: u.sovereignty_baseline_breakdown,
        cached: true
      });
    }

    // Recalculate
    const result = calculateSovereigntyBaseline(u.zip_code, u.num_dependents || 0, u.business_switch || false);

    // Cache it
    await pool.query(
      `UPDATE users SET sovereignty_baseline=$1, sovereignty_baseline_breakdown=$2, sovereignty_calculated_at=NOW() WHERE id=$3`,
      [result.total, JSON.stringify(result.breakdown), req.userId]
    );

    res.json({ ...result, cached: false });
  } catch (err) {
    console.error('GET /api/sovereignty-baseline error:', err.message);
    res.status(500).json({ error: 'Failed to calculate Sovereignty Baseline' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §3: Deposit Directive — Income Allocation Flow
// ─────────────────────────────────────────────────────────────────────────────

// [Phase2] income → routes/transactions.js (incomeRouter)


















































































































































































// ─────────────────────────────────────────────────────────────────────────────
// §9: EOM Sweep — End-of-Month cascading rebalance
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run EOM sweep for a single user.
 * Evaluates gate conditions and cascades remaining Necessities balance.
 */
async function runEomSweepForUser(userId) {
  const client = await pool.connect();
  try {
    // Get month being swept (first day of CURRENT month for logging)
    const now = new Date();
    const sweepMonth = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];

    // Check if already swept this month
    const already = await client.query(
      `SELECT id FROM eom_sweep_runs WHERE user_id=$1 AND sweep_month=$2`,
      [userId, sweepMonth]
    );
    if (already.rows.length > 0) return { skipped: true, reason: 'already_swept' };

    // Get category IDs (support both old and new slugs during migration transition)
    const cats = await client.query(
      `SELECT slug, id FROM categories WHERE slug IN ('necessities','reserve','save','velocity','growth','ff','financial-freedom') AND is_active IS DISTINCT FROM FALSE`,
      []
    );
    const catMap = {};
    for (const r of cats.rows) catMap[r.slug] = r.id;

    // Normalize old slugs to new ones
    if (!catMap.reserve && catMap.save) catMap.reserve = catMap.save;
    if (!catMap.growth && catMap['ff']) catMap.growth = catMap['ff'];
    if (!catMap.growth && catMap['financial-freedom']) catMap.growth = catMap['financial-freedom'];

    if (!catMap.necessities) return { skipped: true, reason: 'categories_not_found' };

    // If velocity or growth don't exist yet, fall back to reserve
    if (!catMap.velocity) catMap.velocity = catMap.reserve;
    if (!catMap.growth) catMap.growth = catMap.reserve;

    // Calculate remaining Necessities balance this month
    // = income allocated to Necessities - expenses from Necessities
    const monthStart = sweepMonth;
    const balRes = await client.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type='income' THEN amount ELSE 0 END), 0) -
         COALESCE(SUM(CASE WHEN type='expense' THEN amount ELSE 0 END), 0) as balance
       FROM transactions
       WHERE user_id=$1
         AND category_id=$2
         AND transaction_date >= $3::date
         AND transaction_date < ($3::date + INTERVAL '1 month')`,
      [userId, catMap.necessities, monthStart]
    );
    const necRemaining = parseFloat(balRes.rows[0]?.balance || 0);

    if (necRemaining <= 0) {
      // Nothing to sweep
      await client.query(
        `INSERT INTO eom_sweep_runs (user_id, sweep_month, necessities_remaining, total_swept, gate_path, notified)
         VALUES ($1, $2, $3, 0, 'no_remaining', FALSE)
         ON CONFLICT (user_id, sweep_month) DO NOTHING`,
        [userId, sweepMonth, necRemaining]
      );
      return { swept: false, reason: 'no_remaining_balance', necRemaining };
    }

    // Get sovereignty baseline (6-month reserve target)
    const userRow = await client.query(
      `SELECT sovereignty_baseline, num_dependents, business_switch, zip_code FROM users WHERE id=$1`,
      [userId]
    );
    const u = userRow.rows[0];
    const monthlyFloor = u.sovereignty_baseline || 2000; // fallback
    const reserveTarget = monthlyFloor * 6;

    // Get current Reserve balance
    const reserveBalRes = await client.query(
      `SELECT COALESCE(SUM(CASE WHEN type='income' THEN amount ELSE 0 END) - SUM(CASE WHEN type='expense' THEN amount ELSE 0 END), 0) as balance
       FROM transactions WHERE user_id=$1 AND category_id=$2`,
      [userId, catMap.reserve]
    );
    const reserveBalance = parseFloat(reserveBalRes.rows[0]?.balance || 0);

    // Get Velocity balance (to check if there's active debt)
    const velocityBalRes = await client.query(
      `SELECT COALESCE(SUM(CASE WHEN type='income' THEN amount ELSE 0 END) - SUM(CASE WHEN type='expense' THEN amount ELSE 0 END), 0) as balance
       FROM transactions WHERE user_id=$1 AND category_id=$2`,
      [userId, catMap.velocity]
    );
    const velocityBalance = parseFloat(velocityBalRes.rows[0]?.balance || 0);

    // ── Gate logic ────────────────────────────────────────────────────────────
    let sweepAmounts = {};
    let gatePath = '';

    if (catMap.velocity && velocityBalance <= 0) {
      // Gate 3: No active debts — split Reserve + Growth
      sweepAmounts[catMap.reserve] = parseFloat((necRemaining * 0.50).toFixed(2));
      sweepAmounts[catMap.growth] = parseFloat((necRemaining * 0.50).toFixed(2));
      gatePath = 'no_debt';
    } else if (reserveBalance < reserveTarget) {
      // Gate 1: Reserve underfunded — split Reserve + Velocity
      sweepAmounts[catMap.reserve] = parseFloat((necRemaining * 0.50).toFixed(2));
      sweepAmounts[catMap.velocity] = parseFloat((necRemaining * 0.50).toFixed(2));
      gatePath = 'reserve_underfunded';
    } else {
      // Gate 2: Reserve fully funded — mostly Velocity
      sweepAmounts[catMap.reserve] = parseFloat((necRemaining * 0.30).toFixed(2));
      sweepAmounts[catMap.velocity] = parseFloat((necRemaining * 0.70).toFixed(2));
      gatePath = 'reserve_funded';
    }

    // Fix rounding: ensure sweep total matches necRemaining
    const sweepTotal = Object.values(sweepAmounts).reduce((s, v) => s + v, 0);
    const rounding = parseFloat((necRemaining - sweepTotal).toFixed(2));
    if (rounding !== 0) {
      const firstKey = Object.keys(sweepAmounts)[0];
      sweepAmounts[firstKey] = parseFloat((sweepAmounts[firstKey] + rounding).toFixed(2));
    }

    await client.query('BEGIN');

    // Create sweep transactions (income to destination, expense from Necessities)
    const today = now.toISOString().split('T')[0];
    for (const [toCatId, sweepAmt] of Object.entries(sweepAmounts)) {
      if (sweepAmt <= 0) continue;

      // Deduct from Necessities
      await client.query(
        `INSERT INTO transactions (user_id, type, amount, description, category_id, transaction_date, payment_method)
         VALUES ($1, 'expense', $2, 'EOM Sweep — outgoing', $3, $4, 'EOM Sweep')`,
        [userId, sweepAmt, catMap.necessities, today]
      );
      // Add to destination bucket
      await client.query(
        `INSERT INTO transactions (user_id, type, amount, description, category_id, transaction_date, payment_method)
         VALUES ($1, 'income', $2, 'EOM Sweep — incoming', $3, $4, 'EOM Sweep')`,
        [userId, sweepAmt, parseInt(toCatId), today]
      );
      // Record sweep detail
      await client.query(
        `INSERT INTO eom_sweeps (user_id, sweep_month, from_category_id, to_category_id, amount, rule_applied, gate_context)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT DO NOTHING`,
        [userId, sweepMonth, catMap.necessities, parseInt(toCatId), sweepAmt, gatePath,
          JSON.stringify({ reserve_balance: reserveBalance, reserve_target: reserveTarget, velocity_balance: velocityBalance })]
      );
    }

    // Record sweep run
    await client.query(
      `INSERT INTO eom_sweep_runs (user_id, sweep_month, necessities_remaining, total_swept, gate_path, notified)
       VALUES ($1, $2, $3, $4, $5, FALSE)
       ON CONFLICT (user_id, sweep_month) DO NOTHING`,
      [userId, sweepMonth, necRemaining, necRemaining, gatePath]
    );

    await client.query('COMMIT');
    return { swept: true, gatePath, necRemaining, sweepAmounts };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error(`[EOM Sweep] Error for user ${userId}:`, err.message);
    return { error: err.message };
  } finally {
    client.release();
  }
}

// GET /api/eom-sweep/history — fetch sweep history for authenticated user
app.get('/api/eom-sweep/history', requireAuth, async (req, res) => {
  try {
    const runs = await pool.query(
      `SELECT r.*,
              json_agg(json_build_object(
                'from_bucket', fc.name, 'to_bucket', tc.name,
                'amount', s.amount, 'rule', s.rule_applied
              ) ORDER BY s.id) FILTER (WHERE s.id IS NOT NULL) as sweeps
       FROM eom_sweep_runs r
       LEFT JOIN eom_sweeps s ON s.user_id=r.user_id AND s.sweep_month=r.sweep_month
       LEFT JOIN categories fc ON fc.id = s.from_category_id
       LEFT JOIN categories tc ON tc.id = s.to_category_id
       WHERE r.user_id=$1
       GROUP BY r.id
       ORDER BY r.sweep_month DESC
       LIMIT 24`,
      [req.userId]
    );
    res.json({ history: runs.rows });
  } catch (err) {
    console.error('GET /api/eom-sweep/history error:', err.message);
    res.status(500).json({ error: 'Failed to fetch sweep history' });
  }
});

// EOM Sweep scheduler — runs daily at 11 PM UTC, fires sweep on last day of month
(function initEomSweepScheduler() {
  try {
    const schedule = '0 23 * * *'; // 11 PM UTC daily
    if (!cron.validate(schedule)) return;
    cron.schedule(schedule, async () => {
      const now = new Date();
      const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      if (now.getDate() !== lastDay) return; // Only run on last day of month

      console.log('[EOM Sweep] Running end-of-month sweep for all personal users');
      try {
        // Get all personal-tier users (not business sweep)
        const users = await pool.query(
          `SELECT id FROM users WHERE subscription_status NOT IN ('cancelled','deleted') OR subscription_status IS NULL`
        );
        for (const u of users.rows) {
          await runEomSweepForUser(u.id).catch(e =>
            console.error(`[EOM Sweep] Failed for user ${u.id}:`, e.message)
          );
        }
        console.log(`[EOM Sweep] Completed for ${users.rows.length} users`);
      } catch (e) {
        console.error('[EOM Sweep] Scheduler error:', e.message);
      }
    }, { scheduled: true, timezone: 'UTC' });
    console.log('[EOM Sweep] Scheduler initialized (daily 11 PM UTC, fires on last day of month)');
  } catch (e) {
    console.error('[EOM Sweep] Failed to initialize scheduler:', e.message);
  }
})();

// POST /api/eom-sweep/run — manually trigger sweep for authenticated user (admin/testing)
app.post('/api/eom-sweep/run', requireAuth, async (req, res) => {
  try {
    const result = await runEomSweepForUser(req.userId);
    res.json(result);
  } catch (err) {
    console.error('POST /api/eom-sweep/run error:', err.message);
    res.status(500).json({ error: 'Failed to run sweep' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §10: Central State API — Token-scoped read/write for external modules
// ─────────────────────────────────────────────────────────────────────────────

/** Middleware: verify module API key (Bearer token in Authorization header) */
async function requireModuleToken(req, res, next) {
  try {
    const authHeader = req.headers['authorization'] || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) return res.status(401).json({ error: 'Bearer token required' });

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const keyRow = await pool.query(
      `SELECT * FROM module_api_keys WHERE token_hash=$1 AND revoked_at IS NULL`,
      [tokenHash]
    );
    if (keyRow.rows.length === 0) return res.status(401).json({ error: 'Invalid or revoked token' });

    const key = keyRow.rows[0];
    // Update last_used_at
    pool.query(`UPDATE module_api_keys SET last_used_at=NOW() WHERE id=$1`, [key.id]).catch(() => {});
    // Log access
    pool.query(
      `INSERT INTO module_audit_log (api_key_id, user_id, action, endpoint, ip_address) VALUES ($1,$2,$3,$4,$5)`,
      [key.id, key.user_id, 'api_access', req.path, req.ip]
    ).catch(() => {});

    req.moduleKey = key;
    req.userId = key.user_id;
    next();
  } catch (err) {
    console.error('[ModuleToken] Auth error:', err.message);
    res.status(500).json({ error: 'Token verification failed' });
  }
}

// POST /api/module-tokens — create a module API key (requires session auth)
app.post('/api/module-tokens', requireAuth, async (req, res) => {
  try {
    const { module_name, read_buckets, can_push_events } = req.body;
    if (!module_name) return res.status(400).json({ error: 'module_name required' });

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const result = await pool.query(
      `INSERT INTO module_api_keys (user_id, module_name, token_hash, read_buckets, can_push_events)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, module_name, read_buckets, can_push_events, created_at`,
      [req.userId, module_name, tokenHash, read_buckets || null, !!can_push_events]
    );
    res.json({ ...result.rows[0], token: rawToken, warning: 'Save this token — it will not be shown again' });
  } catch (err) {
    console.error('POST /api/module-tokens error:', err.message);
    res.status(500).json({ error: 'Failed to create module token' });
  }
});

// DELETE /api/module-tokens/:id — revoke a module API key
app.delete('/api/module-tokens/:id', requireAuth, async (req, res) => {
  try {
    await pool.query(
      `UPDATE module_api_keys SET revoked_at=NOW() WHERE id=$1 AND user_id=$2`,
      [req.params.id, req.userId]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('DELETE /api/module-tokens error:', err.message);
    res.status(500).json({ error: 'Failed to revoke token' });
  }
});

// ── Central State API v1 ─────────────────────────────────────────────────────

// GET /api/v1/state/buckets — current balances for all 6 buckets
app.get('/api/v1/state/buckets', requireModuleToken, async (req, res) => {
  try {
    const key = req.moduleKey;
    const buckets = await pool.query(
      `SELECT c.id, c.name, c.slug, c.color, c.icon,
              COALESCE(pa.percentage, ac.percentage) as allocation_pct,
              COALESCE(
                SUM(CASE WHEN t.type='income' THEN t.amount ELSE 0 END) -
                SUM(CASE WHEN t.type='expense' THEN t.amount ELSE 0 END), 0
              ) as balance
       FROM categories c
       JOIN allocation_config ac ON ac.category_id=c.id
       LEFT JOIN permanent_allocations pa ON pa.category_id=c.id AND pa.user_id=$1
       LEFT JOIN transactions t ON t.category_id=c.id AND t.user_id=$1
       WHERE c.is_active IS DISTINCT FROM FALSE
         AND ($2::text[] IS NULL OR c.slug = ANY($2::text[]))
       GROUP BY c.id, c.name, c.slug, c.color, c.icon, pa.percentage, ac.percentage
       ORDER BY c.sort_order`,
      [key.user_id, key.read_buckets || null]
    );
    res.json({ buckets: buckets.rows, module: key.module_name });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch bucket state' });
  }
});

// GET /api/v1/state/allocation — current allocation percentages
app.get('/api/v1/state/allocation', requireModuleToken, async (req, res) => {
  try {
    const key = req.moduleKey;
    const allocs = await pool.query(
      `SELECT c.slug, c.name, COALESCE(pa.percentage, ac.percentage) as percentage
       FROM categories c
       JOIN allocation_config ac ON ac.category_id=c.id
       LEFT JOIN permanent_allocations pa ON pa.category_id=c.id AND pa.user_id=$1
       WHERE c.is_active IS DISTINCT FROM FALSE
       ORDER BY c.sort_order`,
      [key.user_id]
    );
    res.json({ allocations: allocs.rows, module: key.module_name });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch allocation state' });
  }
});

// GET /api/v1/state/sovereignty — Sovereignty Baseline amount + breakdown
app.get('/api/v1/state/sovereignty', requireModuleToken, async (req, res) => {
  try {
    const key = req.moduleKey;
    const userRow = await pool.query(
      `SELECT zip_code, num_dependents, business_switch, sovereignty_baseline, sovereignty_baseline_breakdown
       FROM users WHERE id=$1`,
      [key.user_id]
    );
    const u = userRow.rows[0];
    if (!u.sovereignty_baseline) {
      const calc = calculateSovereigntyBaseline(u.zip_code, u.num_dependents || 0, u.business_switch || false);
      return res.json({ ...calc, module: key.module_name, cached: false });
    }
    res.json({
      total: parseFloat(u.sovereignty_baseline),
      breakdown: u.sovereignty_baseline_breakdown,
      module: key.module_name,
      cached: true
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch sovereignty baseline' });
  }
});

// GET /api/v1/state/eom-history — EOM sweep history
app.get('/api/v1/state/eom-history', requireModuleToken, async (req, res) => {
  try {
    const key = req.moduleKey;
    const rows = await pool.query(
      `SELECT sweep_month, total_swept, gate_path, created_at
       FROM eom_sweep_runs WHERE user_id=$1 ORDER BY sweep_month DESC LIMIT 12`,
      [key.user_id]
    );
    res.json({ history: rows.rows, module: key.module_name });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch EOM history' });
  }
});

// POST /api/v1/state/events — push event from external module
app.post('/api/v1/state/events', requireModuleToken, async (req, res) => {
  try {
    const key = req.moduleKey;
    if (!key.can_push_events) {
      return res.status(403).json({ error: 'This token does not have push_events permission' });
    }
    const { event_type, payload } = req.body;
    if (!event_type) return res.status(400).json({ error: 'event_type required' });

    const result = await pool.query(
      `INSERT INTO module_events (user_id, module_name, event_type, payload)
       VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
      [key.user_id, key.module_name, event_type, payload ? JSON.stringify(payload) : null]
    );
    res.json({ success: true, event_id: result.rows[0].id, created_at: result.rows[0].created_at });
  } catch (err) {
    res.status(500).json({ error: 'Failed to push event' });
  }
});

// GET /api/v1/state/events — fetch pending module events for current user (session auth)
app.get('/api/v1/state/events', requireAuth, async (req, res) => {
  try {
    const rows = await pool.query(
      `SELECT * FROM module_events WHERE user_id=$1 AND read_at IS NULL ORDER BY created_at DESC LIMIT 50`,
      [req.userId]
    );
    // Mark as read
    if (rows.rows.length > 0) {
      const ids = rows.rows.map(r => r.id);
      pool.query(`UPDATE module_events SET read_at=NOW() WHERE id=ANY($1)`, [ids]).catch(() => {});
    }
    res.json({ events: rows.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch module events' });
  }
});

// ── §8: Diagnostic Upload — Spending vs. Sovereignty Baseline ─────────────────
// POST /api/diagnostic/analyze — compare uploaded spending against baseline
app.post('/api/diagnostic/analyze', requireAuth, async (req, res) => {
  try {
    const { spending } = req.body;
    // spending: array of { category_slug, subcategory, amount }

    if (!Array.isArray(spending)) {
      return res.status(400).json({ error: 'spending array required' });
    }

    // Get user sovereignty baseline
    const userRow = await pool.query(
      `SELECT zip_code, num_dependents, business_switch, sovereignty_baseline, sovereignty_baseline_breakdown
       FROM users WHERE id=$1`,
      [req.userId]
    );
    const u = userRow.rows[0];
    const baseline = u.sovereignty_baseline
      ? { total: parseFloat(u.sovereignty_baseline), breakdown: u.sovereignty_baseline_breakdown }
      : calculateSovereigntyBaseline(u.zip_code, u.num_dependents || 0, u.business_switch || false);

    // Aggregate spending by bucket
    const actualByBucket = {};
    let totalActual = 0;
    for (const item of spending) {
      const slug = item.category_slug || 'necessities';
      actualByBucket[slug] = (actualByBucket[slug] || 0) + parseFloat(item.amount || 0);
      totalActual += parseFloat(item.amount || 0);
    }

    // Build comparison for Necessities subcategories
    const baselineBreakdown = baseline.breakdown || {};
    const comparison = [];
    for (const [key, baselineAmt] of Object.entries(baselineBreakdown)) {
      const actualAmt = actualByBucket[key] || 0;
      const delta = actualAmt - baselineAmt;
      const deltaPercent = baselineAmt > 0 ? (delta / baselineAmt) * 100 : 0;
      let status = 'on_track';
      if (deltaPercent > 20) status = 'overspending';
      else if (deltaPercent > 10) status = 'warning';
      else if (delta < 0) status = 'under_baseline';

      comparison.push({
        subcategory: key,
        actual: Math.round(actualAmt),
        baseline: Math.round(baselineAmt),
        delta: Math.round(delta),
        delta_percent: Math.round(deltaPercent),
        status
      });
    }

    const leakage = comparison.filter(c => c.status === 'overspending')
      .sort((a, b) => b.delta - a.delta)
      .slice(0, 3);

    res.json({
      total_actual: Math.round(totalActual),
      total_baseline: Math.round(baseline.total),
      total_delta: Math.round(totalActual - baseline.total),
      comparison,
      leakage,
      summary: leakage.length > 0
        ? `You're spending $${Math.round(totalActual - baseline.total)} above your Sovereignty Baseline. Top ${leakage.length} leak${leakage.length > 1 ? 's' : ''}: ${leakage.map(l => `${l.subcategory} $${l.delta}`).join(', ')}`
        : `You're within your Sovereignty Baseline. Keep going.`
    });
  } catch (err) {
    console.error('POST /api/diagnostic/analyze error:', err.message);
    res.status(500).json({ error: 'Failed to analyze spending' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
// ─── MODULE ARCHITECTURE INITIALIZATION ──────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

async function initializeModuleArchitecture() {
  try {
    // Create core API contract
    const coreAPI = createCoreAPI(pool);

    // Initialize module loader
    const moduleLoader = new ModuleLoader(pool, coreAPI);
    await moduleLoader.discoverModules();

    console.log('[Modules] Discovery complete');

    // Mount modules onto Express app
    await moduleLoader.mountModules(app);

    // Mount preview environment (requires moduleLoader)
    if (typeof createPreviewRouter === 'function') {
      const previewRouter = createPreviewRouter(pool, moduleLoader);
      app.use('/preview', previewRouter);
      console.log('[Modules] Preview environment mounted at /preview');
    }

    // Global module error handler (catches all module errors)
    app.use(moduleErrorHandler);
    const requestErrorLogger = require('./middleware/requestErrorLogger');
    app.use(requestErrorLogger);

    // Make moduleLoader available to routes if needed
    app.locals.moduleLoader = moduleLoader;

    console.log('[Modules] Architecture ready');
    return true;
  } catch (err) {
    console.error('[Modules] Initialization failed:', err);
    return false;
  }
}

// ─── Plaid Nightly Sovereign Audit (Sovereignty tier only, 2:00 AM UTC) ────────
(function initPlaidNightlyAudit() {
  try {
    const schedule = '0 2 * * *'; // 2:00 AM UTC
    if (!cron.validate(schedule)) return;

    cron.schedule(schedule, async () => {
      console.log('[Plaid Nightly] Starting sovereignty audit');
      const clientId = process.env.PLAID_CLIENT_ID;
      const secret = process.env.PLAID_SECRET;
      if (!clientId || !secret) {
        console.log('[Plaid Nightly] Plaid not configured — skipping');
        return;
      }

      let plaidNightlyClient;
      try {
        const { Configuration, PlaidApi, PlaidEnvironments } = require('plaid');
        const plaidEnv = process.env.PLAID_ENV || 'sandbox';
        const config = new Configuration({
          basePath: PlaidEnvironments[plaidEnv] || PlaidEnvironments.sandbox,
          baseOptions: { headers: { 'PLAID-CLIENT-ID': clientId, 'PLAID-SECRET': secret } }
        });
        plaidNightlyClient = new PlaidApi(config);
      } catch (e) {
        console.error('[Plaid Nightly] Client init failed:', e.message);
        return;
      }

      // Encryption helpers (must match mod_plaid's logic)
      const nightlyCrypto = require('crypto');
      function nightlyDecrypt(payload) {
        const [ivHex, encHex, tagHex] = payload.split(':');
        const raw = process.env.SESSION_SECRET || process.env.PLAID_SECRET || 'fallback-key-change-me';
        const key = nightlyCrypto.createHash('sha256').update(raw).digest();
        const iv = Buffer.from(ivHex, 'hex');
        const enc = Buffer.from(encHex, 'hex');
        const tag = Buffer.from(tagHex, 'hex');
        const decipher = nightlyCrypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
      }

      // Get all active Sovereignty users with Plaid connections
      let sovereigntyUsers;
      try {
        sovereigntyUsers = await pool.query(`
          SELECT DISTINCT pc.user_id
          FROM plaid_connections pc
          JOIN users u ON u.id = pc.user_id
          WHERE pc.status = 'active'
            AND LOWER(COALESCE(u.subscription_tier, '')) = 'sovereignty'
        `);
      } catch (e) {
        console.error('[Plaid Nightly] User query failed:', e.message);
        return;
      }

      console.log(`[Plaid Nightly] Processing ${sovereigntyUsers.rows.length} Sovereignty users`);

      for (const row of sovereigntyUsers.rows) {
        const userId = row.user_id;
        try {
          const connections = await pool.query(
            `SELECT * FROM plaid_connections WHERE user_id = $1 AND status = 'active'`,
            [userId]
          );

          let discrepancyDetected = false;
          const discrepancyDetails = {};

          for (const conn of connections.rows) {
            let accessToken;
            try { accessToken = nightlyDecrypt(conn.access_token); } catch (e) { continue; }

            // Pull balances
            const balResp = await plaidNightlyClient.accountsBalanceGet({ access_token: accessToken });
            const accounts = balResp.data.accounts;

            // Update bank_accounts
            await pool.query(
              `UPDATE bank_accounts SET is_verified = true, last_sync_at = NOW(), updated_at = NOW()
               WHERE user_id = $1 AND is_archived = false`,
              [userId]
            );

            // Cross-reference Necessities bucket
            const factsResult = await pool.query(
              `SELECT COALESCE(SUM(current_balance), 0) AS total_balance
               FROM bank_accounts WHERE user_id = $1 AND is_archived = false`,
              [userId]
            );
            const factsTotalBal = parseFloat(factsResult.rows[0]?.total_balance || 0);

            let plaidTotalBal = 0;
            for (const acct of accounts) {
              if (acct.type === 'depository') plaidTotalBal += parseFloat(acct.balances.current || 0);
            }

            if (factsTotalBal > 0 && plaidTotalBal > 0) {
              const discPct = Math.abs(factsTotalBal - plaidTotalBal) / plaidTotalBal;
              if (discPct > 0.05) {
                discrepancyDetected = true;
                discrepancyDetails[conn.institution_name || conn.id] = {
                  facts_total: factsTotalBal,
                  plaid_total: plaidTotalBal,
                  discrepancy_pct: Math.round(discPct * 1000) / 10
                };
              }
            }

            // Log sync
            await pool.query(`
              INSERT INTO plaid_sync_logs
                (user_id, plaid_connection_id, sync_type, accounts_synced,
                 balances_updated, discrepancy_detected, discrepancy_details, created_at)
              VALUES ($1, $2, 'nightly', $3, true, $4, $5, NOW())
            `, [
              userId, conn.id, accounts.length,
              discrepancyDetected,
              discrepancyDetected ? JSON.stringify(discrepancyDetails) : null
            ]);
          }

          // Integrity Alert if discrepancy detected
          if (discrepancyDetected) {
            const firstKey = Object.keys(discrepancyDetails)[0];
            const detail = discrepancyDetails[firstKey];
            const msg = `⚠️ Integrity Alert — Necessities bucket shows ${detail.discrepancy_pct}% discrepancy between FACTS allocation ($${detail.facts_total.toFixed(0)}) and Plaid balance ($${detail.plaid_total.toFixed(0)}). Verify your entries.`;
            // Store in notifications if available
            await pool.query(`
              INSERT INTO notifications (user_id, type, message, is_read, created_at)
              VALUES ($1, 'integrity_alert', $2, false, NOW())
              ON CONFLICT DO NOTHING
            `, [userId, msg]).catch(() => {}); // Non-fatal — notifications table may not exist
          }

        } catch (e) {
          console.error(`[Plaid Nightly] Failed for user ${userId}:`, e.message);
        }
      }

      console.log('[Plaid Nightly] Sovereignty audit complete');
    }, { scheduled: true, timezone: 'UTC' });

    console.log('[Plaid Nightly] Sovereignty audit scheduled at 2:00 AM UTC');
  } catch (e) {
    console.error('[Plaid Nightly] Failed to initialize scheduler:', e.message);
  }
})();

// Phase Zero helpers: routes/phaseZero.js (pzAwardXp / pzAwardWalletPoints / pzLogReward)

// ── FACTS Marketing Site Routes (extensionless clean URLs) ──────────
app.get('/products', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'products.html'));
});
app.get('/pricing', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'pricing.html'));
});
app.get('/partners', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'partners.html'));
});
app.get('/about', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'about.html'));
});




// Phase Zero pages/API/email/SMS verify live in routes/phaseZero.js

// ─── AUDIT STATUS API ─────────────────────────────────────────────────────────

// GET /api/audit/status  (Time Asset widget data)
app.get('/api/audit/status', requireAuth, async (req, res) => {
  try {
    var userId = req.userId;
    var user = (await pool.query(
      `SELECT audit_status, audit_start_date, audit_day_count, audit_last_activity_date,
              audit_completed_at, audit_attempts, audit_lockout_until
       FROM users WHERE id = $1`, [userId]
    )).rows[0];

    if (!user) return res.status(404).json({ error: 'User not found.' });
    if (!user.audit_status || user.audit_status === 'not_started') {
      return res.json({ audit_status: 'not_started' });
    }

    // Check if today has a logged transaction
    var today = new Date().toISOString().split('T')[0];
    var txCheck = await pool.query(
      'SELECT 1 FROM transactions WHERE user_id = $1 AND DATE(transaction_date) = $2 LIMIT 1',
      [userId, today]
    );
    var todayLogged = txCheck.rows.length > 0;

    res.json({
      audit_status: user.audit_status,
      audit_start_date: user.audit_start_date,
      audit_day_count: user.audit_day_count || 0,
      audit_last_activity_date: user.audit_last_activity_date,
      audit_completed_at: user.audit_completed_at,
      audit_attempts: user.audit_attempts || 0,
      audit_lockout_until: user.audit_lockout_until,
      today_logged: todayLogged
    });
  } catch(e) {
    console.error('[PhaseZero] audit-status error:', e.message);
    res.status(500).json({ error: 'Server error.' });
  }
});

// ─── AUDIT MIDNIGHT CRON ──────────────────────────────────────────────────────
// Runs at 00:05 UTC each day. Evaluates all users in audit.

async function runAuditSweep() {
  console.log('[AuditSweep] Starting daily sweep');
  var yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  var today = new Date().toISOString().split('T')[0];

  try {
    // Get all users in active audit
    var users = (await pool.query(
      "SELECT id, audit_day_count, audit_last_activity_date, audit_attempts FROM users WHERE audit_status = 'in_progress'"
    )).rows;

    console.log('[AuditSweep] Evaluating', users.length, 'users in audit');

    for (var i = 0; i < users.length; i++) {
      var user = users[i];
      var userId = user.id;
      try {
        // Check if user logged a transaction yesterday
        var txCheck = await pool.query(
          'SELECT 1 FROM transactions WHERE user_id = $1 AND DATE(transaction_date) = $2 LIMIT 1',
          [userId, yesterday]
        );
        var loggedYesterday = txCheck.rows.length > 0;

        if (!loggedYesterday) {
          // Missed a day — fail the audit
          var attempts = (user.audit_attempts || 0) + 1;
          var lockoutMs = 0;
          if (attempts === 2) lockoutMs = 48 * 60 * 60 * 1000;      // 48 hours
          else if (attempts >= 3) lockoutMs = 7 * 24 * 60 * 60 * 1000; // 7 days
          var lockoutUntil = lockoutMs > 0 ? new Date(Date.now() + lockoutMs) : null;
          var newStatus = lockoutMs > 0 ? 'locked' : 'not_started';

          await pool.query(
            `UPDATE users SET
                audit_status = $2,
                audit_day_count = 0,
                audit_start_date = CASE WHEN $2 = 'not_started' THEN NULL ELSE audit_start_date END,
                audit_lockout_until = $3,
                audit_attempts = $4,
                updated_at = NOW()
             WHERE id = $1`,
            [userId, newStatus, lockoutUntil, attempts]
          );
          console.log('[AuditSweep] User', userId, 'failed audit (attempt', attempts + ') — status:', newStatus);
        } else {
          // Logged yesterday — increment day count
          var newDayCount = (user.audit_day_count || 0) + 1;
          if (newDayCount >= 7) {
            // AUDIT COMPLETE
            await pool.query(
              `UPDATE users SET
                  audit_status = 'completed',
                  audit_day_count = 7,
                  audit_completed_at = NOW(),
                  updated_at = NOW()
               WHERE id = $1`, [userId]
            );
            // Award 500 XP + 100 Wallet points
            await pzAwardXp(userId, 'audit_complete', '168-Hour Audit Complete — 500 XP', 500);
            await pzAwardWalletPoints(userId, 100, 'audit_complete', '168-Hour Audit Complete — 100 Points');
            await pzLogReward(userId, 'audit_complete', 500, 100, { day_count: 7 });
            console.log('[AuditSweep] User', userId, 'COMPLETED audit — rewards awarded');
          } else {
            await pool.query(
              `UPDATE users SET
                  audit_day_count = $2,
                  audit_last_activity_date = $3,
                  updated_at = NOW()
               WHERE id = $1`,
              [userId, newDayCount, yesterday]
            );
            console.log('[AuditSweep] User', userId, 'day', newDayCount, 'of 7');
          }
        }
      } catch(userErr) {
        console.error('[AuditSweep] Failed for user', userId + ':', userErr.message);
      }
    }

    // Also unlock expired lockouts
    await pool.query(
      "UPDATE users SET audit_status = 'not_started', audit_lockout_until = NULL, updated_at = NOW() WHERE audit_status = 'locked' AND audit_lockout_until <= NOW()"
    );

    console.log('[AuditSweep] Sweep complete');
  } catch(sweepErr) {
    console.error('[AuditSweep] Sweep error:', sweepErr.message);
  }
}

// Internal cron endpoint (for external cron triggers + testing)
app.post('/api/internal/audit-sweep', function(req, res) {
  var secret = req.headers['x-internal-secret'];
  var expected = process.env.INTERNAL_SECRET || '';
  if (expected && secret !== expected) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  runAuditSweep().catch(function(e) { console.error('[AuditSweep] manual trigger error:', e.message); });
  res.json({ ok: true, message: 'Audit sweep triggered.' });
});

// Schedule midnight audit sweep at 00:05 UTC
(function initAuditCron() {
  try {
    var auditSchedule = '5 0 * * *'; // 12:05 AM UTC
    if (!cron.validate(auditSchedule)) return;
    cron.schedule(auditSchedule, function() {
      runAuditSweep().catch(function(e) { console.error('[AuditSweep] cron error:', e.message); });
    }, { scheduled: true, timezone: 'UTC' });
    console.log('[AuditSweep] Midnight audit cron scheduled at 00:05 UTC');
  } catch(e) {
    console.error('[AuditSweep] Failed to register cron:', e.message);
  }
}());

// Schedule Phase Zero 7-day deadline sweep at 00:10 UTC (runs after audit sweep)
(function initPZDeadlineCron() {
  try {
    var pzSchedule = '10 0 * * *'; // 12:10 AM UTC
    if (!cron.validate(pzSchedule)) return;
    cron.schedule(pzSchedule, function() {
      pzDeadlineModule.runDeadlineSweep(pool).catch(function(e) {
        console.error('[PZDeadline] cron error:', e.message);
      });
    }, { scheduled: true, timezone: 'UTC' });
    console.log('[PZDeadline] Deadline sweep cron scheduled at 00:10 UTC');
  } catch(e) {
    console.error('[PZDeadline] Failed to register cron:', e.message);
  }
}());

// ═══════════════════════════════════════════════════════════════════════════
// ─── END PHASE ZERO ENGINE ───────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// ─── ADMIN AGGREGATE DASHBOARD ──────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
//
// PRIVACY RULE: Admin can NEVER see individual user data. All queries return
// aggregate counts and statistics only.
//
// Admin allowlist: config/adminAccess.js plus users.is_admin.
// Personal owner accounts stay out unless they are on that admin allowlist.

// ─── SUPPORT TICKETS ─────────────────────────────────────────────────────────

const supportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB screenshots
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are accepted for screenshots'));
    }
  }
});

async function ensureSupportTicketsTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS support_tickets (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      subject TEXT,
      description TEXT,
      screenshot_url TEXT,
      page_url TEXT,
      status VARCHAR(32) DEFAULT 'open',
      admin_notes TEXT,
      operating_system VARCHAR(64),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      resolved_at TIMESTAMPTZ
    )
  `);
  await db.query(`ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS operating_system VARCHAR(64)`);
}

// POST /api/issues — Report Issue widget (public/report-issue.js)
app.post('/api/issues', optionalAuth, async (req, res) => {
  try {
    await ensureSupportTicketsTable(pool);
    const summary = String((req.body && (req.body.summary || req.body.description)) || '').trim();
    const operatingSystem = String((req.body && (req.body.operating_system || req.body.os)) || '').trim().slice(0, 64);
    const pageUrl = String((req.body && (req.body.page_url || req.body.url)) || '').trim().slice(0, 2000);
    if (!summary) return res.status(400).json({ error: 'Please enter a brief description of the issue.' });
    if (summary.length > 4000) return res.status(400).json({ error: 'Summary too long (max 4,000 chars)' });

    const subject = summary.length > 120 ? `${summary.slice(0, 117)}...` : summary;
    const result = await pool.query(
      `INSERT INTO support_tickets (user_id, subject, description, page_url, operating_system, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'open', NOW(), NOW())
       RETURNING id, subject, status, created_at`,
      [req.userId || null, subject, summary, pageUrl || null, operatingSystem || null]
    );
    return res.json({ success: true, ticket: result.rows[0] });
  } catch (err) {
    console.error('[Issues] submit error:', err.message);
    return res.status(500).json({ error: 'Failed to submit issue report' });
  }
});

// POST /api/support/tickets — submit a support ticket (authenticated or anonymous)
// optionalAuth: anonymous users can report issues from public routes (e.g. /credit-analysis); user_id nullable in DB
app.post('/api/support/tickets', optionalAuth, supportUpload.single('screenshot'), async (req, res) => {
  try {
    await ensureSupportTicketsTable(pool);
    const { subject, description, page_url } = req.body;
    if (!subject || !description) {
      return res.status(400).json({ error: 'Subject and description are required' });
    }
    if (subject.length > 255) return res.status(400).json({ error: 'Subject too long (max 255 chars)' });
    if (description.length > 10000) return res.status(400).json({ error: 'Description too long (max 10,000 chars)' });

    let screenshot_url = null;

    // Upload screenshot to R2 if provided
    if (req.file) {
      try {
        const filename = `support-${Date.now()}-${req.file.originalname}`;
        const uploadedUrl = await uploadFile(req.file.buffer, filename, req.file.mimetype, { folder: 'support-screenshots' });
        if (uploadedUrl) {
          screenshot_url = uploadedUrl;
        }
      } catch (uploadErr) {
        console.error('[SupportTickets] screenshot upload failed:', uploadErr.message);
        // Non-fatal — proceed without screenshot
      }
    }

    const result = await pool.query(
      `INSERT INTO support_tickets (user_id, subject, description, screenshot_url, page_url, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'open', NOW(), NOW())
       RETURNING id, subject, status, created_at`,
      [req.userId, subject.trim(), description.trim(), screenshot_url, page_url || null]
    );

    res.json({ success: true, ticket: result.rows[0] });
  } catch (err) {
    console.error('[SupportTickets] submit error:', err.message);
    res.status(500).json({ error: 'Failed to submit support ticket' });
  }
});

// GET /api/admin/support-tickets — admin view of all tickets


// PATCH /api/admin/support-tickets/:id — update ticket status/notes


// ─── ADVISORY SWITCH (Schema deployed; API stubs) ────────────────────────────
//
// PRIVACY RULES:
// 1. No user can see another user's data without explicit invite
// 2. CO-PRESENCE REQUIRED: both parties must be online simultaneously
// 3. When either disconnects (2 missed heartbeats = 60s), session auto-expires
// 4. Pro feature gate: Individual Pro and above

async function requireAdvisoryAccess(userId) {
  const user = await pool.query(
    `SELECT plan, paid_until, is_creator, promo_code_used, promo_grace_expired, trial_expires_at
     FROM users WHERE id = $1`,
    [userId]
  );
  if (!user.rows.length) return false;
  return hasProAccess(user.rows[0]);
}

// POST /api/advisory/invite — owner generates a session invite
app.post('/api/advisory/invite', requireAuth, async (req, res) => {
  try {
    const hasPro = await requireAdvisoryAccess(req.userId);
    if (!hasPro) {
      return res.status(403).json({ error: 'Advisory Switch requires a paid subscription', upgrade_required: true });
    }

    // Revoke any existing pending/active sessions for this owner
    await pool.query(
      `UPDATE advisory_sessions SET status = 'revoked', expired_at = NOW()
       WHERE owner_user_id = $1 AND status IN ('pending', 'active')`,
      [req.userId]
    );

    const token = crypto.randomBytes(32).toString('hex');
    const result = await pool.query(
      `INSERT INTO advisory_sessions (owner_user_id, session_token, status, created_at, last_heartbeat_owner)
       VALUES ($1, $2, 'pending', NOW(), NOW())
       RETURNING id, session_token, status, created_at`,
      [req.userId, token]
    );

    const session = result.rows[0];
    const shareLink = `${process.env.APP_URL || 'https://app.factsmoney.com'}/advisory-join?token=${token}`;

    res.json({
      success: true,
      session_id: session.id,
      session_token: session.session_token,
      share_link: shareLink,
      expires_in: '10 minutes — both parties must be online for session to activate'
    });
  } catch (err) {
    console.error('[Advisory] invite error:', err.message);
    res.status(500).json({ error: 'Failed to create advisory session' });
  }
});

// POST /api/advisory/join/:token — viewer joins with token
app.post('/api/advisory/join/:token', requireAuth, async (req, res) => {
  try {
    const { token } = req.params;

    const sessionRes = await pool.query(
      `SELECT id, owner_user_id, viewer_user_id, status, created_at
       FROM advisory_sessions WHERE session_token = $1`,
      [token]
    );

    if (!sessionRes.rows.length) {
      return res.status(404).json({ error: 'Session not found or has expired' });
    }

    const advisorySession = sessionRes.rows[0];

    // Privacy check: cannot join your own session
    if (advisorySession.owner_user_id === req.userId) {
      return res.status(400).json({ error: 'You cannot join your own advisory session' });
    }

    if (advisorySession.status !== 'pending') {
      return res.status(400).json({ error: `Session is ${advisorySession.status}` });
    }

    // Check session hasn't expired (10 min invite window)
    const ageMs = Date.now() - new Date(advisorySession.created_at).getTime();
    if (ageMs > 10 * 60 * 1000) {
      await pool.query(
        `UPDATE advisory_sessions SET status = 'expired', expired_at = NOW() WHERE id = $1`,
        [advisorySession.id]
      );
      return res.status(410).json({ error: 'Session invite has expired. Ask the owner to generate a new one.' });
    }

    // Activate the session
    const updated = await pool.query(
      `UPDATE advisory_sessions
       SET viewer_user_id = $1, status = 'active', activated_at = NOW(), last_heartbeat_viewer = NOW()
       WHERE id = $2 AND status = 'pending'
       RETURNING id, status, activated_at`,
      [req.userId, advisorySession.id]
    );

    if (!updated.rows.length) {
      return res.status(409).json({ error: 'Session no longer available' });
    }

    res.json({
      success: true,
      session_id: advisorySession.id,
      status: 'active',
      message: 'Advisory session active. Both parties must remain connected. Session ends if either party disconnects for 60+ seconds.'
    });
  } catch (err) {
    console.error('[Advisory] join error:', err.message);
    res.status(500).json({ error: 'Failed to join advisory session' });
  }
});

// POST /api/advisory/heartbeat — both parties ping every 30s
// If either misses 2 consecutive heartbeats (60s), session auto-expires
app.post('/api/advisory/heartbeat', requireAuth, async (req, res) => {
  try {
    // Find active session for this user (as owner or viewer)
    const sessionRes = await pool.query(
      `SELECT id, owner_user_id, viewer_user_id, status,
              last_heartbeat_owner, last_heartbeat_viewer
       FROM advisory_sessions
       WHERE (owner_user_id = $1 OR viewer_user_id = $1) AND status = 'active'
       ORDER BY activated_at DESC LIMIT 1`,
      [req.userId]
    );

    if (!sessionRes.rows.length) {
      return res.status(404).json({ error: 'No active advisory session found' });
    }

    const advisorySession = sessionRes.rows[0];
    const isOwner = advisorySession.owner_user_id === req.userId;
    const now = new Date();

    // Update the correct heartbeat field
    const updateField = isOwner ? 'last_heartbeat_owner' : 'last_heartbeat_viewer';
    await pool.query(
      `UPDATE advisory_sessions SET ${updateField} = $1 WHERE id = $2`,
      [now, advisorySession.id]
    );

    // Check if the OTHER party has gone stale (>60s without heartbeat)
    const otherHeartbeat = isOwner
      ? advisorySession.last_heartbeat_viewer
      : advisorySession.last_heartbeat_owner;

    let otherPartyStatus = 'connected';
    if (otherHeartbeat) {
      const staleSecs = (now - new Date(otherHeartbeat)) / 1000;
      if (staleSecs > 60) {
        // Other party disconnected — expire the session
        await pool.query(
          `UPDATE advisory_sessions SET status = 'expired', expired_at = NOW() WHERE id = $1`,
          [advisorySession.id]
        );
        return res.json({
          success: true,
          session_id: advisorySession.id,
          status: 'expired',
          reason: 'Other party disconnected (no heartbeat for 60+ seconds). Session ended.'
        });
      } else if (staleSecs > 30) {
        otherPartyStatus = 'delayed';
      }
    } else {
      otherPartyStatus = 'waiting'; // viewer hasn't sent first heartbeat yet
    }

    res.json({
      success: true,
      session_id: advisorySession.id,
      status: 'active',
      role: isOwner ? 'owner' : 'viewer',
      other_party: otherPartyStatus
    });
  } catch (err) {
    console.error('[Advisory] heartbeat error:', err.message);
    res.status(500).json({ error: 'Heartbeat failed' });
  }
});

// POST /api/advisory/revoke/:sessionId — owner manually ends session
app.post('/api/advisory/revoke/:sessionId', requireAuth, async (req, res) => {
  try {
    const sessionId = parseInt(req.params.sessionId);

    const result = await pool.query(
      `UPDATE advisory_sessions
       SET status = 'revoked', expired_at = NOW()
       WHERE id = $1 AND owner_user_id = $2 AND status IN ('pending', 'active')
       RETURNING id, status`,
      [sessionId, req.userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: 'Session not found or you are not the owner' });
    }

    res.json({ success: true, message: 'Advisory session revoked' });
  } catch (err) {
    console.error('[Advisory] revoke error:', err.message);
    res.status(500).json({ error: 'Failed to revoke session' });
  }
});

// GET /api/advisory/active — check if user has an active advisory session
app.get('/api/advisory/active', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, owner_user_id, viewer_user_id, status, activated_at,
              last_heartbeat_owner, last_heartbeat_viewer
       FROM advisory_sessions
       WHERE (owner_user_id = $1 OR viewer_user_id = $1) AND status IN ('pending', 'active')
       ORDER BY created_at DESC LIMIT 1`,
      [req.userId]
    );

    if (!result.rows.length) {
      return res.json({ success: true, has_active: false });
    }

    const advisorySession = result.rows[0];
    res.json({
      success: true,
      has_active: true,
      session: {
        id: advisorySession.id,
        status: advisorySession.status,
        role: advisorySession.owner_user_id === req.userId ? 'owner' : 'viewer',
        activated_at: advisorySession.activated_at
      }
    });
  } catch (err) {
    console.error('[Advisory] active check error:', err.message);
    res.status(500).json({ error: 'Failed to check advisory status' });
  }
});

// ─── Cron: expire stale advisory sessions every 5 minutes ───────────────────
(function initAdvisoryCron() {
  // Guard: only start in-process schedulers when Blaxel shadow is not active
  if (process.env.IN_PROCESS_CRONS_ENABLED !== 'true') {
    console.log('[Advisory] Cleanup cron skipped: IN_PROCESS_CRONS_ENABLED != true');
    return;
  }
  try {
    const cron = require('node-cron');
    cron.schedule('*/5 * * * *', async () => {
      try {
        const p = getPool();
        if (!p) {
          console.error('[Advisory] stale cleanup skipped: pool unavailable');
          return;
        }
        const cutoff = new Date(Date.now() - 60 * 1000); // 60s heartbeat window
        await p.query(
          `UPDATE advisory_sessions
           SET status = 'expired', expired_at = NOW()
           WHERE status = 'active'
             AND (last_heartbeat_owner < $1 OR last_heartbeat_viewer < $1
                  OR last_heartbeat_owner IS NULL OR last_heartbeat_viewer IS NULL)`,
          [cutoff]
        );
        // Also expire pending invites older than 10 minutes
        const inviteCutoff = new Date(Date.now() - 10 * 60 * 1000);
        await p.query(
          `UPDATE advisory_sessions SET status = 'expired', expired_at = NOW()
           WHERE status = 'pending' AND created_at < $1`,
          [inviteCutoff]
        );
      } catch (err) {
        console.error('[Advisory] stale cleanup error:', err.message);
      }
    }, { scheduled: true, timezone: 'UTC' });
    console.log('[Advisory] Heartbeat cleanup cron scheduled (*/5 * * * *)');
  } catch (e) {
    console.error('[Advisory] Failed to schedule cleanup cron:', e.message);
  }
}());

// ═══════════════════════════════════════════════════════════════════════════
// ─── END ADMIN + ADVISORY FEATURES ──────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════

// ─── Elite Bundles & Sanitized Importer UI ───────────────────────────────────
// Serve the bundle pricing page
app.get('/elite-bundles', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'elite-bundles.html'));
});
// Alias: /add-ons
app.get('/add-ons', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'elite-bundles.html'));
});

// ─── Tier Upgrade / Plan Change UI ───────────────────────────────────────────
app.get('/tier-upgrade', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'tier-upgrade.html'));
});
app.get('/change-plan', (req, res) => {
  res.redirect('/tier-upgrade');
});

// Ensure PWA icons exist BEFORE accepting requests (eliminates race condition)
ensurePWAIconsSync();

bindFamilyRuntime({
  hasProAccess
});

bindGamificationRuntime({
  hasProAccess,
  hasBusinessAccess,
  getUserProductTier,
  checkCreditGate,
  ensureFgBalance,
  tfrEnsureStats,
  tfrAwardXp,
  tfrCalcLevel,
  tfrXpToNext,
  getUserLocalDate,
  getUserLocalYesterday,
  isValidTimezone,
  TFR_RANKS,
  TFR_PHASE_NAMES,
  TFR_PHASE_THEMES
});

bindVaultRuntime({
  hasProAccess,
  getSovereignLensLastCycle: function () { return sovereignLensLastCycle; }
});

bindInvestmentsRuntime({
  hasProAccess
});

bindDebtRuntime({
  hasProAccess
});

bindTransactionsRuntime({
  hasProAccess,
  ensureFgBalance,
  tryAutoCompleteChallenge
});

bindAuthRuntime({
  validatePassword,
  hasProAccess,
  buildProResponse,
  calculatePromoGraceStatus,
  calculateTrialStatus,
  isCreator,
  hasIncubatorSubAccess,
  ensureFgBalance,
  generateUniqueReferralCode,
  startVerification: sendVerification,
  checkVerification,
  addToOrphanPool,
  createGhostSlotForReferral
});

bindPhaseZeroRuntime({
  ensureFgBalance,
  tfrEnsureStats,
  tfrAwardXp
});

bindAdminRuntime({
  isCreator,
  hasProAccess,
  processOrphanUpgrade,
  processCommission,
  generatePromoCode,
  generateReferralCode,
  ensureLaunchWaitlistNameColumn,
  requestIsAdmin,
  scheduler,
  priceScheduler,
  promoGraceScheduler
});

// Vercel invokes the exported app. listen() is for a normal Node host.
// Requests must wait until module routes (including the dashboard API) are mounted.
let markReady = function () {};
app.ready = new Promise(function (resolve) {
  markReady = resolve;
});
module.exports = app;

// Initialize module architecture, then start server
(async () => {
  let modulesReady = false;
  try {
    modulesReady = await initializeModuleArchitecture();

    // Production: serve the compiled Next.js static export when present.
    // /api/* routes are already mounted above and are never overridden here.
    if (isProduction) {
      const nextOutDir = path.join(__dirname, 'web', 'out');
      if (fs.existsSync(nextOutDir)) {
        app.use(express.static(nextOutDir, { fallthrough: true, index: false }));
        console.log('[Next] Serving static export from web/out');
      } else {
        console.warn('[Next] web/out not found — skipping Next static mount');
      }
    }

    // Under node --test / NODE_ENV=test: export app without listen (webhook suite boots the app).
    const underNodeTest =
      process.env.NODE_ENV === 'test' ||
      process.env.FACTS_DISABLE_LISTEN === '1' ||
      process.execArgv.some(function (arg) {
        return arg === '--test' || arg.indexOf('--test=') === 0 || arg === '--test-reporter';
      });

    if (!process.env.VERCEL && !underNodeTest) {
      app.listen(port, () => {
        console.log(`Financial Revolution (FACTS) running on port ${port}`);
        console.log('[PWA] Icons verified — install prompt criteria met');
        if (modulesReady) {
          console.log('[Modules] Architecture initialized successfully');
        } else {
          console.warn('[Modules] Architecture initialization had issues, but server is running');
        }
      });
    } else if (underNodeTest) {
      console.log('[boot] test mode — app exported without listen()');
      if (modulesReady) {
        console.log('[Modules] Architecture initialized successfully');
      }
    } else if (modulesReady) {
      console.log('[Modules] Architecture initialized successfully');
    } else {
      console.warn('[Modules] Architecture initialization had issues, but server is running');
    }
  } catch (err) {
    console.error('[boot] startup failed:', err && err.message ? err.message : err);
  } finally {
    markReady();
  }
})();
