'use strict';

// Runs against a disposable local PostgreSQL database only. Never reads DATABASE_URL.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

jest.mock('../modules/mod_cohort_invites/emailService', () => ({
  dispatchCohortInviteEmail: jest.fn(async () => ({ sent: true })),
  dispatchSignedAgreementCopies: jest.fn(async () => ({ sent: true }))
}));

const { handleSignCohortInvite } = require('../modules/mod_cohort_invites/handlers');
const { grantWaiver, signBenefitLetter } = require('../lib/cohortBenefitSign');
const { createMasterCronPgRepository } = require('../jobs/master-cron-pg-repository');
const { resolveUserPlaid } = require('../modules/mod_plaid/index');

function findPostgresBin() {
  const candidates = [];
  if (fs.existsSync('/usr/lib/postgresql')) {
    for (const version of fs.readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) {
      candidates.push(path.join('/usr/lib/postgresql', version, 'bin'));
    }
  }
  candidates.push(...String(process.env.PATH || '').split(path.delimiter));
  return candidates.find((dir) => dir && fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'pg_ctl'))) || null;
}

const externalUrl = process.env.GOVERNANCE_WAIVER_TEST_DATABASE_URL || '';
const pgBin = findPostgresBin();
const canStartLocal = Boolean(pgBin) && (typeof process.getuid !== 'function' || process.getuid() !== 0);
const describeDb = externalUrl || canStartLocal ? describe : describe.skip;

const acks = {
  accepted_terms: true,
  accepted_audit_forfeiture: true,
  accepted_team_retention: true,
  accepted_automode_fee_carveout: true
};

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

describeDb('governance waiver synchronization', () => {
  jest.setTimeout(60000);

  let admin;
  let pool;
  let dbName;
  let tempDir;
  let started = false;
  let seq = 0;
  let cron;
  let adminSnapshot;

  async function userRow(id) {
    return (await pool.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
  }

  async function state(id) {
    const user = await userRow(id);
    const governance = (await pool.query('SELECT * FROM user_governance_profiles WHERE user_id = $1', [id])).rows[0] || null;
    return { user, governance };
  }

  async function plaid(id) {
    const { entitlement } = await resolveUserPlaid(pool, await userRow(id));
    return entitlement;
  }

  async function createMember(cohort = 'FOUNDER') {
    seq += 1;
    const email = `member${seq}@example.test`;
    const code = `${cohort === 'FOUNDER' ? 'FND' : 'P100'}-T${String(seq).padStart(5, '0')}`;
    const user = (await pool.query(
      `INSERT INTO users (email, name, invite_metadata) VALUES ($1, 'Test Member', $2) RETURNING *`,
      [email, JSON.stringify({ cohort })]
    )).rows[0];
    await pool.query(
      `INSERT INTO cohort_invites (code, cohort_type, invited_email, status) VALUES ($1, $2, $3, 'PENDING')`,
      [code, cohort, email]
    );
    return { id: user.id, email, code, cohort };
  }

  function sign(member, overrides = {}) {
    return handleSignCohortInvite(pool, {
      params: { code: member.code },
      body: {
        userId: member.id,
        fullLegalName: 'Test Member',
        signerEmail: member.email,
        signatureText: 'Test Member',
        acknowledgments: acks,
        ...overrides
      },
      headers: {}
    });
  }

  function strike(id, count) {
    return cron.recordStrikeAndForfeitCommissions({
      userId: String(id),
      collectionMonth: `2027-0${count}`,
      newStrikeCount: count,
      revokeWaiverPermanently: count >= 3
    });
  }

  async function failUserWaiverUpdates(value) {
    await pool.query(`
      CREATE OR REPLACE FUNCTION fail_waiver_sync() RETURNS trigger AS $$
      BEGIN
        IF NEW.subscription_waived IS DISTINCT FROM OLD.subscription_waived
           AND NEW.subscription_waived = ${value ? 'TRUE' : 'FALSE'} THEN
          RAISE EXCEPTION 'simulated waiver sync failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await pool.query('CREATE TRIGGER fail_waiver_sync BEFORE UPDATE ON users FOR EACH ROW EXECUTE PROCEDURE fail_waiver_sync()');
  }

  async function restoreUserWaiverUpdates() {
    await pool.query('DROP TRIGGER IF EXISTS fail_waiver_sync ON users');
  }

  beforeAll(async () => {
    let baseUrl = externalUrl;
    if (!baseUrl) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waiver-pg-'));
      const port = await freePort();
      execFileSync(path.join(pgBin, 'initdb'), ['-D', path.join(tempDir, 'data'), '-U', 'postgres', '--auth=trust', '-E', 'UTF8'], { stdio: 'ignore' });
      execFileSync(path.join(pgBin, 'pg_ctl'), [
        '-D', path.join(tempDir, 'data'),
        '-o', `-h 127.0.0.1 -p ${port} -k ${tempDir}`,
        '-l', path.join(tempDir, 'log'), '-w', 'start'
      ], { stdio: 'ignore' });
      started = true;
      baseUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;
    }
    const parsed = new URL(baseUrl);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
      throw new Error('Governance waiver tests require a local PostgreSQL database.');
    }
    admin = new Pool({ connectionString: baseUrl });
    dbName = `governance_waiver_${crypto.randomBytes(6).toString('hex')}`;
    await admin.query(`CREATE DATABASE ${dbName}`);
    parsed.pathname = `/${dbName}`;
    pool = new Pool({ connectionString: parsed.toString() });

    await pool.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        name TEXT,
        is_admin BOOLEAN NOT NULL DEFAULT FALSE,
        is_creator BOOLEAN NOT NULL DEFAULT FALSE,
        is_beta_tester BOOLEAN DEFAULT TRUE,
        invite_metadata JSONB,
        cohort TEXT NOT NULL DEFAULT 'STANDARD',
        pricing_tier VARCHAR(64) DEFAULT 'free',
        plaid_addon_active BOOLEAN NOT NULL DEFAULT FALSE,
        plaid_access_level INTEGER NOT NULL DEFAULT 0,
        plaid_max_items INTEGER NOT NULL DEFAULT 0,
        plaid_addon_price_cents INTEGER NOT NULL DEFAULT 500
      )
    `);
    await pool.query(fs.readFileSync(path.join(__dirname, '..', 'db', '004_users_cohort_attributes.sql'), 'utf8'));
    await require('../modules/mod_cohort_invites/store').ensureTables(pool);
    await require('../migrations/20261122070000_governance_hiatus_commission_ledger').up(pool);
    await require('../lib/cohortBenefitSign').ensureSignatureTable(pool);

    await pool.query(
      `INSERT INTO users (email, name, is_admin, is_creator, subscription_waived)
       VALUES ('admin@example.test', 'Admin', TRUE, FALSE, FALSE),
              ('owner@example.test', 'Owner', TRUE, TRUE, TRUE)`
    );
    adminSnapshot = (await pool.query('SELECT * FROM users WHERE is_admin = TRUE ORDER BY id')).rows;
    cron = createMasterCronPgRepository(pool, {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (admin) {
      if (dbName) await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await admin.end();
    }
    if (started) {
      execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', path.join(tempDir, 'data'), '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  test.each(['FOUNDER', 'PRIME100'])('%s signing syncs the waiver and enables Plaid access', async (cohort) => {
    const member = await createMember(cohort);
    const before = await plaid(member.id);
    expect(before.accessSource.waiverActive).toBe(false);
    expect(before.canConnectPlaid).toBe(false);

    const result = await sign(member);
    expect(result.status).toBe(200);

    const { user, governance } = await state(member.id);
    expect(governance.has_subscription_waiver).toBe(true);
    expect(governance.waiver_is_lifetime).toBe(true);
    expect(governance.cohort).toBe(cohort === 'FOUNDER' ? 'forger' : 'prime_100');
    expect(user.subscription_waived).toBe(true);

    const after = await plaid(member.id);
    expect(after.accessSource.waiverActive).toBe(true);
    expect(after.canConnectPlaid).toBe(true);
    expect(after.subscriptionTier).toBe('INDIVIDUAL');

    expect(governance.auto_mode_utility_fee_cents).toBe(1000);
    expect(governance.auto_mode_fee_waived).toBe(false);
    expect(user.auto_mode_fee_cents).toBe(1000);
    expect(user.auto_mode_enabled).toBe(false);
    expect(user.plaid_addon_active).toBe(false);
    expect(user.plaid_addon_price_cents).toBe(500);
    expect(after.plaidAddonActive).toBe(false);
    expect(after.plaidAddonPriceCents).toBe(500);
  });

  test.each(['FOUNDER', 'PRIME100'])('%s benefit-letter signing also syncs the waiver', async (cohort) => {
    const member = await createMember(cohort);
    await pool.query(
      `UPDATE users SET plaid_addon_active = TRUE, plaid_access_level = 2, plaid_max_items = 5 WHERE id = $1`,
      [member.id]
    );
    const result = await signBenefitLetter(pool, {
      userId: member.id,
      signature: 'Test Member',
      acknowledgments: acks
    });
    expect(result.signed).toBe(true);
    const { user, governance } = await state(member.id);
    expect(governance.has_subscription_waiver).toBe(true);
    expect(user.subscription_waived).toBe(true);
    const entitlement = await plaid(member.id);
    expect(entitlement.accessSource.waiverActive).toBe(true);
    expect(entitlement.plaidAddonActive).toBe(true);
    expect(entitlement.plaidAddonPriceCents).toBe(500);
    expect(user.plaid_max_items).toBe(5);
  });

  test('invalid or anonymous signing does not waive any account', async () => {
    const member = await createMember('PRIME100');
    const invalid = await sign(member, { acknowledgments: {} });
    expect(invalid.status).toBe(400);
    expect((await state(member.id)).user.subscription_waived).toBe(false);
    expect((await state(member.id)).governance).toBeNull();

    const anonymous = await sign(member, { userId: null });
    expect(anonymous.status).toBe(200);
    expect((await state(member.id)).user.subscription_waived).toBe(false);
    expect((await state(member.id)).governance).toBeNull();
  });

  test('monthly audit strikes 1 and 2 keep the waiver; strike 3 revokes both flags', async () => {
    const member = await createMember('FOUNDER');
    expect((await sign(member)).status).toBe(200);

    for (const count of [1, 2]) {
      await strike(member.id, count);
      const current = await state(member.id);
      expect(current.governance.strike_count).toBe(count);
      expect(current.governance.has_subscription_waiver).toBe(true);
      expect(current.user.subscription_waived).toBe(true);
      expect((await plaid(member.id)).accessSource.waiverActive).toBe(true);
    }

    await strike(member.id, 3);
    const revoked = await state(member.id);
    expect(revoked.governance.has_subscription_waiver).toBe(false);
    expect(revoked.governance.waiver_revoked_permanently).toBe(true);
    expect(revoked.user.subscription_waived).toBe(false);
    expect((await plaid(member.id)).accessSource.waiverActive).toBe(false);

    await grantWaiver(pool, member.id, 'founder');
    const resigned = await state(member.id);
    expect(resigned.governance.has_subscription_waiver).toBe(false);
    expect(resigned.user.subscription_waived).toBe(false);
  });

  test('missed hiatus cutoff revokes both flags at the third strike', async () => {
    const member = await createMember('PRIME100');
    expect((await sign(member)).status).toBe(200);
    await pool.query('UPDATE user_governance_profiles SET strike_count = 1 WHERE user_id = $1', [member.id]);

    for (const [index, month] of ['2027-01', '2027-02'].entries()) {
      await pool.query(
        `INSERT INTO user_hiatus_periods (
           user_id, target_audit_month, audit_notice_sent_at_utc, requested_at_utc,
           hiatus_start_utc, hiatus_end_utc, reconciliation_deadline_utc
         ) VALUES ($1, $2, NOW() - INTERVAL '40 days', NOW() - INTERVAL '40 days',
                   NOW() - INTERVAL '40 days', NOW() - INTERVAL '10 days', NOW() - INTERVAL '1 day')`,
        [member.id, month]
      );
      await cron.enforceHiatusFirstOfMonthDeadlines(month);
      const current = await state(member.id);
      const expected = index === 0;
      expect(current.governance.has_subscription_waiver).toBe(expected);
      expect(current.user.subscription_waived).toBe(expected);
      expect((await plaid(member.id)).accessSource.waiverActive).toBe(expected);
    }
  });

  test('a failed user update rolls back the governance grant', async () => {
    const member = await createMember('PRIME100');
    await failUserWaiverUpdates(true);
    try {
      await grantWaiver(pool, member.id, 'prime_100');
    } finally {
      await restoreUserWaiverUpdates();
    }
    const current = await state(member.id);
    expect(current.governance).toBeNull();
    expect(current.user.subscription_waived).toBe(false);
  });

  test('a failed user update rolls back revocation', async () => {
    const member = await createMember('PRIME100');
    expect((await sign(member)).status).toBe(200);
    await pool.query('UPDATE user_governance_profiles SET strike_count = 2 WHERE user_id = $1', [member.id]);
    await failUserWaiverUpdates(false);
    try {
      await expect(strike(member.id, 3)).rejects.toThrow('simulated waiver sync failure');
    } finally {
      await restoreUserWaiverUpdates();
    }
    const current = await state(member.id);
    expect(current.governance.has_subscription_waiver).toBe(true);
    expect(current.governance.strike_count).toBe(2);
    expect(current.user.subscription_waived).toBe(true);
  });

  test('signing creates the users waiver column if an older database lacks it', async () => {
    const member = await createMember('PRIME100');
    await pool.query('ALTER TABLE users RENAME COLUMN subscription_waived TO subscription_waived_saved');
    try {
      await grantWaiver(pool, member.id, 'prime_100');
      expect((await userRow(member.id)).subscription_waived).toBe(true);
    } finally {
      await pool.query('ALTER TABLE users DROP COLUMN IF EXISTS subscription_waived');
      await pool.query('ALTER TABLE users RENAME COLUMN subscription_waived_saved TO subscription_waived');
      await pool.query('UPDATE users SET subscription_waived = TRUE WHERE id = $1', [member.id]);
    }
  });

  test('admin and internal accounts that did not sign remain unchanged', async () => {
    const current = (await pool.query('SELECT * FROM users WHERE is_admin = TRUE ORDER BY id')).rows;
    expect(current).toEqual(adminSnapshot);
  });
});
