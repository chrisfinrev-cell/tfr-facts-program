/**
 * FACTS Money — 12-Month Full-Scale Operational Simulation (2,000 Accounts)
 * + Optional Live PostgreSQL Transaction & Guaranteed ROLLBACK against FACTS dev
 *
 * Usage:
 *   node scripts/simulate-2000-accounts-year.mjs
 *   WITH_DB=1 node scripts/simulate-2000-accounts-year.mjs
 *   node scripts/simulate-2000-accounts-year.mjs --db
 *   node scripts/simulate-2000-accounts-year.mjs --detail
 *   DETAIL=1 node scripts/simulate-2000-accounts-year.mjs
 *   node scripts/simulate-2000-accounts-year.mjs --db --detail
 */
import assert from 'node:assert/strict';
import pg from 'pg';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../config/loadEnv')();
const { Pool } = pg;
const RUN_DB_TRANSACTION =
  process.argv.includes('--db') || process.env.WITH_DB === '1';
const SHOW_DETAIL =
  process.argv.includes('--detail') || process.env.DETAIL === '1';
function createRng(seed = 20261127) {
  let state = seed >>> 0;
  return function next() {
    state += 0x6d2b79f5;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = createRng(2026);
const randInt = (min, max) => Math.floor(rng() * (max - min + 1)) + min;
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const TOTAL_USERS = 2000;
const SIMULATED_MONTHS = 12;
const SUBSCRIPTION_PRICE = 29.0;
const AUTO_MODE_FEE = 10.0;
const WATERFALL_RATES = [0.16, 0.08, 0.04, 0.02, 0.01]; // 31% total
const DEFAULT_TARGETS = {
  NECESSITIES: 0.50,
  VELOCITY: 0.10,
  RESERVES: 0.10,
  GROWTH: 0.10,
  LIFESTYLE: 0.10,
  LEGACY: 0.10,
};
function evaluateSovereignKey(user) {
  const hasBusinessKey = user.completedModules.has('BUSINESS');
  const hasEliteStatus = user.completedModules.has('ELITE');
  if (!hasBusinessKey) {
    return {
      canEnterSovereign: false,
      reason: hasEliteStatus ? 'ELITE_REQUIRES_BUSINESS_KEY' : 'BUSINESS_PREREQUISITE_REQUIRED',
    };
  }
  return { canEnterSovereign: true, reason: 'SOVEREIGN_UNLOCKED' };
}
function buildPopulation() {
  const users = new Map();
  users.set(1, {
    id: 1,
    sponsorId: null,
    cohort: 'ROOT',
    subscriptionWaived: true,
    waiverRevoked: false,
    autoModeEnabled: false,
    tier: 'SOVEREIGN',
    completedModules: new Set(['FOUNDATION', 'ELITE', 'BUSINESS', 'SOVEREIGN']),
    incomeType: 'MULTI_STREAM',
    savvy: 'DISCIPLINED',
    baseMonthlyIncome: 25000,
    strikes: 0,
    consecutiveAlignedMonths: 3,
    hiatusMonth: null,
    canceledAtMonth: null,
    clearingCommissions: 0,
    paidCommissions: 0,
    forfeitedCommissions: 0,
    buckets: { NECESSITIES: 0, VELOCITY: 0, RESERVES: 0, GROWTH: 0, LIFESTYLE: 0, LEGACY: 0 },
  });
  const incomeProfiles = [
    { type: 'W2_BIWEEKLY', min: 3400, max: 8500 },
    { type: 'FREELANCE_IRREGULAR', min: 2200, max: 11000 },
    { type: 'BUSINESS_OWNER', min: 5500, max: 22000 },
    { type: 'MULTI_STREAM', min: 7000, max: 30000 },
  ];
  for (let id = 2; id <= TOTAL_USERS + 1; id++) {
    let cohort = 'STANDARD';
    if (id <= 101) cohort = 'FORGER';
    else if (id <= 201) cohort = 'PRIME_100';
    const sponsorId = id <= 25 ? 1 : randInt(1, Math.max(1, id - 1));
    const incomeProfile = pick(incomeProfiles);
    const baseMonthlyIncome = randInt(incomeProfile.min, incomeProfile.max);
    const r = rng();
    const savvy =
      r < 0.35 ? 'DISCIPLINED' :
      r < 0.70 ? 'LEARNING' :
      r < 0.90 ? 'DRIFTING' : 'HIGH_CHURN';
    const completedModules = new Set(['FOUNDATION']);
    let tier = 'FOUNDATION';
    const tierRoll = rng();
    if (tierRoll < 0.20) {
      completedModules.add('ELITE');
      tier = 'ELITE';
    } else if (tierRoll < 0.42) {
      completedModules.add('BUSINESS');
      tier = 'BUSINESS';
    }
    users.set(id, {
      id,
      sponsorId,
      cohort,
      subscriptionWaived: cohort === 'FORGER' || cohort === 'PRIME_100',
      waiverRevoked: false,
      autoModeEnabled: rng() < 0.78,
      tier,
      completedModules,
      incomeType: incomeProfile.type,
      savvy,
      baseMonthlyIncome,
      strikes: 0,
      consecutiveAlignedMonths: 0,
      hiatusMonth: rng() < 0.12 ? randInt(3, 10) : null,
      canceledAtMonth: savvy === 'HIGH_CHURN' && rng() < 0.45 ? randInt(2, 11) : null,
      clearingCommissions: 0,
      paidCommissions: 0,
      forfeitedCommissions: 0,
      buckets: { NECESSITIES: 0, VELOCITY: 0, RESERVES: 0, GROWTH: 0, LIFESTYLE: 0, LEGACY: 0 },
    });
  }
  return users;
}
function runFullYearSimulation() {
  const users = buildPopulation();
  const ledger = {
    grossSubscriptionRevenue: 0,
    grossAutoModeRevenue: 0,
    commissionsGeneratedClearing: 0,
    commissionsPaidOut: 0,
    commissionsForfeitedIncompleteAudit: 0,
    totalIncomeAllocated: 0,
    totalTransitionedToVelocity: 0,
    auditsCompleted: 0,
    auditsMissed: 0,
    waiversRevokedStrike3: 0,
    ninetyDayAlignmentsAwarded: 0,
    sovereignPromotionsViaBusiness: 0,
    eliteBlockedFromSovereignChecks: 0,
    hiatusMonthsDeferred: 0,
    eomCancellations: 0,
  };
  for (let month = 1; month <= SIMULATED_MONTHS; month++) {
    // Phase 1: 1st-of-Month (00:05 UTC) payouts & billing
    for (const user of users.values()) {
      if (user.id === 1) continue;
      if (user.canceledAtMonth !== null && month > user.canceledAtMonth) continue;
      if (user.clearingCommissions > 0) {
        user.paidCommissions += user.clearingCommissions;
        ledger.commissionsPaidOut += user.clearingCommissions;
        user.clearingCommissions = 0;
      }
      if (user.hiatusMonth === month) {
        ledger.hiatusMonthsDeferred += 1;
        continue;
      }
      const isWaivedActive = user.subscriptionWaived && !user.waiverRevoked;
      if (!isWaivedActive) {
        ledger.grossSubscriptionRevenue += SUBSCRIPTION_PRICE;
        let currentSponsorId = user.sponsorId;
        for (let tierIdx = 0; tierIdx < WATERFALL_RATES.length; tierIdx++) {
          if (!currentSponsorId) break;
          const sponsor = users.get(currentSponsorId);
          if (!sponsor) break;
          const rate = WATERFALL_RATES[tierIdx];
          if (sponsor.id !== 1 && tierIdx === 0) {
            assert.ok(rate <= 0.16, 'Regular user direct invite share exceeded 16% cap');
          }
          const share = Number((SUBSCRIPTION_PRICE * rate).toFixed(4));
          sponsor.clearingCommissions += share;
          ledger.commissionsGeneratedClearing += share;
          currentSponsorId = sponsor.sponsorId;
        }
      }
      if (user.autoModeEnabled) {
        ledger.grossAutoModeRevenue += AUTO_MODE_FEE;
      }
    }
    // Phase 2: Money loop (income -> 6 buckets -> expense -> Velocity) & tier gates
    for (const user of users.values()) {
      if (user.id === 1) continue;
      if (user.canceledAtMonth !== null && month > user.canceledAtMonth) continue;
      let variance = 1.0;
      if (user.incomeType === 'FREELANCE_IRREGULAR') variance = 0.65 + rng() * 0.85;
      else if (user.incomeType === 'BUSINESS_OWNER') variance = 0.80 + rng() * 0.55;
      else if (user.incomeType === 'MULTI_STREAM') variance = 0.90 + rng() * 0.40;
      const monthlyIncome = Number((user.baseMonthlyIncome * variance).toFixed(2));
      ledger.totalIncomeAllocated += monthlyIncome;
      for (const [bucket, pct] of Object.entries(DEFAULT_TARGETS)) {
        user.buckets[bucket] += monthlyIncome * pct;
      }
      const spendRatio =
        user.savvy === 'DISCIPLINED' ? 0.42 + rng() * 0.08 :
        user.savvy === 'LEARNING'    ? 0.47 + rng() * 0.08 :
        user.savvy === 'DRIFTING'    ? 0.52 + rng() * 0.12 :
                                       0.58 + rng() * 0.15;
      const actualNecessitiesSpend = monthlyIncome * spendRatio;
      const budgetedNecessities = monthlyIncome * DEFAULT_TARGETS.NECESSITIES;
      user.buckets.NECESSITIES -= actualNecessitiesSpend;
      if (actualNecessitiesSpend < budgetedNecessities) {
        const freedUp = budgetedNecessities - actualNecessitiesSpend;
        user.buckets.VELOCITY += freedUp;
        ledger.totalTransitionedToVelocity += freedUp;
      }
      if (user.tier === 'FOUNDATION' && user.savvy === 'DISCIPLINED' && month === 4) {
        if (rng() < 0.5) {
          user.completedModules.add('ELITE');
          user.tier = 'ELITE';
        } else {
          user.completedModules.add('BUSINESS');
          user.tier = 'BUSINESS';
        }
      }
      if (user.tier === 'ELITE') {
        const gateCheck = evaluateSovereignKey(user);
        assert.equal(gateCheck.canEnterSovereign, false, 'Elite must not unlock Sovereign directly');
        ledger.eliteBlockedFromSovereignChecks += 1;
      } else if (user.tier === 'BUSINESS' && month >= 8 && user.savvy === 'DISCIPLINED') {
        const gateCheck = evaluateSovereignKey(user);
        assert.equal(gateCheck.canEnterSovereign, true, 'Business must unlock Sovereign');
        user.completedModules.add('SOVEREIGN');
        user.tier = 'SOVEREIGN';
        ledger.sovereignPromotionsViaBusiness += 1;
      }
    }
    // Phase 3: 1st-7th UTC audit window & Strike 3 lock
    for (const user of users.values()) {
      if (user.id === 1) continue;
      if (user.canceledAtMonth !== null && month > user.canceledAtMonth) {
        if (user.canceledAtMonth === month - 1) ledger.eomCancellations += 1;
        continue;
      }
      if (user.hiatusMonth === month) continue;
      const completionProbability =
        user.savvy === 'DISCIPLINED' ? 0.98 :
        user.savvy === 'LEARNING'    ? 0.86 :
        user.savvy === 'DRIFTING'    ? 0.55 : 0.25;
      if (rng() < completionProbability) {
        ledger.auditsCompleted += 1;
        if (user.savvy === 'DISCIPLINED' || user.savvy === 'LEARNING') {
          user.consecutiveAlignedMonths += 1;
          if (user.consecutiveAlignedMonths === 3) {
            ledger.ninetyDayAlignmentsAwarded += 1;
          }
        } else {
          user.consecutiveAlignedMonths = 0;
        }
      } else {
        ledger.auditsMissed += 1;
        user.consecutiveAlignedMonths = 0;
        if (user.clearingCommissions > 0) {
          user.forfeitedCommissions += user.clearingCommissions;
          ledger.commissionsForfeitedIncompleteAudit += user.clearingCommissions;
          user.clearingCommissions = 0;
        }
        user.strikes += 1;
        if (user.strikes === 3 && user.subscriptionWaived && !user.waiverRevoked) {
          user.waiverRevoked = true;
          ledger.waiversRevokedStrike3 += 1;
        }
      }
    }
  }
  const maxPossibleWaterfall = ledger.grossSubscriptionRevenue * 0.31;
  assert.ok(
    ledger.commissionsGeneratedClearing <= maxPossibleWaterfall + 0.01,
    `Waterfall exceeded 31% ceiling: ${ledger.commissionsGeneratedClearing} > ${maxPossibleWaterfall}`
  );
  const fmt = (n) =>
    `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  console.log('=================================================================');
  console.log('FACTS MONEY — 12-MONTH FULL-OPERATION SIMULATION (2,000 ACCOUNTS)');
  console.log('=================================================================');
  console.log(`Accounts Simulated:             ${TOTAL_USERS.toLocaleString()} (+ Master Root Node #1)`);
  console.log(`Gross Subscription Revenue:     ${fmt(ledger.grossSubscriptionRevenue)}`);
  console.log(`Gross Auto Mode Fee ($10/mo):   ${fmt(ledger.grossAutoModeRevenue)} (Excluded from commissions)`);
  console.log(`Total Gross Platform Revenue:   ${fmt(ledger.grossSubscriptionRevenue + ledger.grossAutoModeRevenue)}`);
  console.log('-----------------------------------------------------------------');
  console.log(`Commissions Generated (<=31%):  ${fmt(ledger.commissionsGeneratedClearing)}`);
  console.log(`Commissions Paid Out (1st UTC): ${fmt(ledger.commissionsPaidOut)}`);
  console.log(`Commissions Forfeited (Audits): ${fmt(ledger.commissionsForfeitedIncompleteAudit)}`);
  console.log(`Root Company Node (#1) Earned:  ${fmt(users.get(1).paidCommissions + users.get(1).clearingCommissions)}`);
  console.log('-----------------------------------------------------------------');
  console.log(`Total Member Income Allocated:  ${fmt(ledger.totalIncomeAllocated)}`);
  console.log(`Transitioned Cash -> Velocity:  ${fmt(ledger.totalTransitionedToVelocity)}`);
  console.log(`Monthly Audits Passed / Missed: ${ledger.auditsCompleted.toLocaleString()} / ${ledger.auditsMissed.toLocaleString()}`);
  console.log(`90-Day Alignment Milestones:    ${ledger.ninetyDayAlignmentsAwarded.toLocaleString()}`);
  console.log(`Strike 3 Waivers Revoked:       ${ledger.waiversRevokedStrike3.toLocaleString()}`);
  console.log(`Hiatus Months Deferred:         ${ledger.hiatusMonthsDeferred.toLocaleString()}`);
  console.log(`Elite Blocked From Sovereign:   ${ledger.eliteBlockedFromSovereignChecks.toLocaleString()} checks enforced`);
  console.log(`Sovereign Unlocked via Business:${ledger.sovereignPromotionsViaBusiness.toLocaleString()} members`);
  console.log('=================================================================');
  return { users, ledger };
}
function printSampleAccountStories(users) {
  console.log('\n--- SAMPLE ACCOUNT JOURNEYS (SPECIFIC PROFILES) ---');
  const candidates = [
    [...users.values()].find((u) => u.id !== 1 && (u.cohort === 'FORGER' || u.cohort === 'PRIME_100') && u.waiverRevoked),
    [...users.values()].find((u) => u.id !== 1 && u.cohort === 'FORGER' && !u.waiverRevoked && u.autoModeEnabled),
    [...users.values()].find((u) => u.id !== 1 && u.tier === 'ELITE'),
    [...users.values()].find((u) => u.id !== 1 && u.tier === 'SOVEREIGN'),
    [...users.values()].find((u) => u.id !== 1 && u.forfeitedCommissions > 0),
  ].filter(Boolean);
  for (const u of candidates) {
    const gate = evaluateSovereignKey(u);
    console.log(
      `User #${u.id} | Cohort: ${u.cohort} | Final Tier: ${u.tier} | Savvy: ${u.savvy} | IncomeType: ${u.incomeType}\n` +
      `  Sponsor: #${u.sponsorId} | AutoMode($10): ${u.autoModeEnabled ? 'ON' : 'OFF'} | WaiverRevoked(Strike3): ${u.waiverRevoked} | Strikes: ${u.strikes}\n` +
      `  Velocity Bucket: $${u.buckets.VELOCITY.toFixed(2)} | Paid Comm: $${u.paidCommissions.toFixed(2)} | Forfeited Comm: $${u.forfeitedCommissions.toFixed(2)}\n` +
      `  Sovereign Gate Check: canEnter=${gate.canEnterSovereign} (${gate.reason})`
    );
  }
}
async function runDbTransactionWithRollback(simResult) {
  const connString = process.env.FACTS_DATABASE_URL || process.env.DATABASE_URL;
  if (!connString) {
    throw new Error('Missing FACTS_DATABASE_URL or DATABASE_URL for --db transaction test.');
  }
  const pool = new Pool({ connectionString: connString });
  const client = await pool.connect();
  try {
    console.log('\nStarting live SQL transaction against target Neon DB (will ALWAYS ROLLBACK)...');
    await client.query('BEGIN');
    // Inspect available tables & columns safely
    const tablesRes = await client.query(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'`
    );
    const existingTables = new Set(tablesRes.rows.map((r) => r.table_name));
    console.log('Detected public tables:', [...existingTables].sort().join(', '));
    // Create a temporary test scratch table inside the transaction to verify 2,000-row bulk insert + query latency
    await client.query(`
      CREATE TEMP TABLE tmp_sim_2000_accounts (
        sim_user_id INTEGER PRIMARY KEY,
        cohort VARCHAR(24) NOT NULL,
        tier VARCHAR(24) NOT NULL,
        savvy VARCHAR(24) NOT NULL,
        velocity_balance NUMERIC(14, 2) NOT NULL,
        strikes INTEGER NOT NULL,
        waiver_revoked BOOLEAN NOT NULL,
        paid_commissions NUMERIC(14, 2) NOT NULL
      ) ON COMMIT DROP
    `);
    const batchSize = 500;
    const sampleUsers = [...simResult.users.values()].filter((u) => u.id !== 1);
    for (let i = 0; i < sampleUsers.length; i += batchSize) {
      const chunk = sampleUsers.slice(i, i + batchSize);
      const values = [];
      const placeholders = chunk.map((u, idx) => {
        const base = idx * 8;
        values.push(
          u.id,
          u.cohort,
          u.tier,
          u.savvy,
          Number(u.buckets.VELOCITY.toFixed(2)),
          u.strikes,
          u.waiverRevoked,
          Number(u.paidCommissions.toFixed(2))
        );
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`;
      });
      await client.query(
        `INSERT INTO tmp_sim_2000_accounts
           (sim_user_id, cohort, tier, savvy, velocity_balance, strikes, waiver_revoked, paid_commissions)
         VALUES ${placeholders.join(', ')}`,
        values
      );
    }
    const aggRes = await client.query(`
      SELECT
        COUNT(*)::text AS total_rows,
        COUNT(*) FILTER (WHERE tier = 'ELITE')::text AS elite_count,
        COUNT(*) FILTER (WHERE tier = 'SOVEREIGN')::text AS sovereign_count,
        COUNT(*) FILTER (WHERE waiver_revoked = TRUE)::text AS revoked_count,
        COALESCE(SUM(velocity_balance), 0)::text AS total_velocity
      FROM tmp_sim_2000_accounts
    `);
    const row = aggRes.rows[0];
    assert.equal(Number(row.total_rows), TOTAL_USERS, 'Expected all 2,000 simulated rows in DB transaction');
    console.log('SQL Transaction Aggregate Check (2,000 rows):', {
      rowsInserted: Number(row.total_rows),
      eliteFinalCount: Number(row.elite_count),
      sovereignFinalCount: Number(row.sovereign_count),
      strike3WaiversRevoked: Number(row.revoked_count),
      totalVelocityBalance: Number(row.total_velocity).toFixed(2),
    });
    if (SHOW_DETAIL) {
      const sampleSqlRows = await client.query(`
        SELECT sim_user_id, cohort, tier, savvy, velocity_balance, strikes, waiver_revoked, paid_commissions
          FROM tmp_sim_2000_accounts
         ORDER BY paid_commissions DESC, sim_user_id ASC
         LIMIT 8
      `);
      console.log('\nSample rows returned by Postgres inside rolled-back transaction:');
      console.table(sampleSqlRows.rows);
    }
    await client.query('ROLLBACK');
    console.log('✓ Transaction ROLLED BACK cleanly — zero simulated rows persisted to database.');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
      console.error('Rolled back transaction after error.');
    } catch {
      // Ignore rollback error if connection dropped
    }
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}
async function main() {
  const simResult = runFullYearSimulation();
  if (SHOW_DETAIL) {
    printSampleAccountStories(simResult.users);
  }
  if (RUN_DB_TRANSACTION) {
    await runDbTransactionWithRollback(simResult);
  } else {
    console.log('\nTip: Run with `--db` or `WITH_DB=1` against your isolated FACTS dev DB to execute live SQL inserts inside a rolled-back transaction.');
  }
}
main().catch((err) => {
  console.error('\nSimulation failed:', err.message);
  process.exit(1);
});
