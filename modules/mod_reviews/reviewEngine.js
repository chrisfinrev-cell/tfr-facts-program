'use strict';

/**
 * Tiered review engine for FACTS.
 * Behavior follows the user's pasted reviewEngine.js.
 * BUSINESS_TARGETS use the confirmed 40/30/10/10/10 split.
 */

const BLOCKED_AFFILIATE_DOMAINS = [
  '@factsmoney.com',
  '@thefinancialrevolution.net',
];

const PERSONAL_TARGETS = { NEC: 50, VEL: 10, RES: 10, GRO: 10, LIF: 10, LEG: 10 };
const BUSINESS_TARGETS = { NEC: 40, VEL: 30, RES: 10, GRO: 10, LIF: 10 };

const STEP_DOWN_LADDER = [
  { minMonths: 12, resPct: 0, shiftedToVelPct: 10, minRunwayRequired: 12, label: '12+ Months (Steady-State Overflow)' },
  { minMonths: 9, resPct: 5, shiftedToVelPct: 5, minRunwayRequired: 9, label: '9 Months Runway' },
  { minMonths: 6, resPct: 6, shiftedToVelPct: 4, minRunwayRequired: 6, label: '6 Months Runway' },
  { minMonths: 3, resPct: 8, shiftedToVelPct: 2, minRunwayRequired: 3, label: '3 Months Runway' },
  { minMonths: 0, resPct: 10, shiftedToVelPct: 0, minRunwayRequired: 0, label: 'Initial Reserve Shield (<3 Months)' },
];

const FACTS_PAID_TIERS = [
  'individual_pro',
  'tfr_pro',
  'business_core',
  'business_bundle',
  'tfr_elite',
  'sovereign_executive',
];

function normalizeReviewUser(user) {
  if (!user) return user;
  const pricing = String(user.pricing_tier || user.tier || user.plan_tier || 'free').toLowerCase();
  let tier = String(user.tier || user.plan_tier || pricing || 'free').toLowerCase();
  if (FACTS_PAID_TIERS.includes(pricing)) tier = 'paid';
  if (!user.tier && !user.plan_tier && (pricing === 'free' || pricing === '')) tier = 'free';

  let cohortName = user.cohort_name;
  const cohort = String(user.cohort || '').toUpperCase();
  if (!cohortName) {
    if (cohort === 'FOUNDER' || cohort === 'FOUNDERS' || cohort === 'FORGERS') cohortName = 'founders';
    else if (cohort === 'PRIME100' || cohort === 'PRIME_100') cohortName = 'prime_100';
    else if (user.is_beta_tester === true) cohortName = 'beta';
  }

  const cohortActive = user.cohort_active != null
    ? Boolean(user.cohort_active)
    : Boolean(user.subscription_waived) || (cohort && cohort !== 'STANDARD') || user.is_beta_tester === true;

  const pricingTier = String(user.pricing_tier || '').toLowerCase();
  const isBusiness = String(user.account_type || '').toLowerCase() === 'business'
    || Boolean(user.business_path_type)
    || pricingTier.startsWith('business');

  return Object.assign({}, user, {
    id: user.id,
    email: user.email,
    tier,
    cohort_name: cohortName,
    cohort_active: cohortActive,
    account_type: isBusiness ? 'business' : (user.account_type || 'personal'),
    real_rate_of_pay: user.real_rate_of_pay,
  });
}

function canAutoRunReview(user) {
  const normalized = normalizeReviewUser(user);
  if (!normalized) return false;
  const tier = String(normalized.tier || normalized.plan_tier || 'free').toLowerCase();
  const isPaidTier = ['paid', 'pro', 'builder', 'architect', 'plus', 'premium'].includes(tier);
  const isEligibleCohort =
    Boolean(normalized.cohort_active) &&
    ['forgers', 'prime_100', 'founders', 'beta'].includes(String(normalized.cohort_name || '').toLowerCase());
  if (tier === 'free' && !isEligibleCohort) return false;
  return isPaidTier || isEligibleCohort;
}

function getTierForRunway(runwayMonths) {
  const months = Number(runwayMonths || 0);
  return STEP_DOWN_LADDER.find((entry) => months >= entry.minMonths) || STEP_DOWN_LADDER[STEP_DOWN_LADDER.length - 1];
}

function getReserveStepDownState(runwayMonths, priorActiveState = null, tractionLost = false) {
  const currentMonths = Number(runwayMonths || 0);
  const currentEarnedTier = getTierForRunway(currentMonths);
  let effectiveTier = currentEarnedTier;
  let regressionDetected = false;
  let regressionReason = null;

  if (priorActiveState && typeof priorActiveState.resPct === 'number') {
    const priorTier =
      STEP_DOWN_LADDER.find((entry) => entry.resPct === Number(priorActiveState.resPct)) ||
      getTierForRunway(priorActiveState.runwayMonths || 0);

    if (priorTier.resPct < currentEarnedTier.resPct) {
      if (tractionLost || currentMonths < priorTier.minRunwayRequired) {
        effectiveTier = currentEarnedTier;
        regressionDetected = true;
        regressionReason = `Actual runway (${currentMonths.toFixed(1)} mo) or cash-flow traction slipped below the ${priorTier.minRunwayRequired}-month tier, so Reserves adjusted back to ${currentEarnedTier.resPct}%.`;
      } else {
        effectiveTier = priorTier;
      }
    } else {
      effectiveTier = currentEarnedTier;
    }
  }

  return {
    tierLabel: effectiveTier.label,
    resPct: effectiveTier.resPct,
    shiftedToVelPct: effectiveTier.shiftedToVelPct,
    suggestedVelPct: 10 + effectiveTier.shiftedToVelPct,
    lifestyleCelebrationPct: currentMonths >= 12 ? 10 : currentMonths >= 6 ? 5 : 0,
    overflowSplit: currentMonths >= 12 ? { VEL: 5.0, GRO: 2.5, LEG: 1.5, LIF: 1.0 } : null,
    continuousRollForward: true,
    regressionDetected,
    regressionReason,
  };
}

function isInternalDomainExcluded(email = '') {
  const lower = String(email).toLowerCase().trim();
  return BLOCKED_AFFILIATE_DOMAINS.some((domain) => lower.endsWith(domain));
}

function toHoursOfLifeEnergy(dollars, realRateOfPay) {
  const rate = Number(realRateOfPay);
  if (!rate || rate <= 0) return 0;
  return Number((Number(dollars || 0) / rate).toFixed(1));
}

function buildMonthlyPulsePayload({ user, ledger, bucketActuals = {}, freedomStats = null }) {
  const normalized = normalizeReviewUser(user);
  const isBusiness = String(normalized.account_type || 'personal').toLowerCase() === 'business';
  const targets = isBusiness ? BUSINESS_TARGETS : PERSONAL_TARGETS;
  const closedBySeventh = Boolean(ledger?.closed_by_7th_utc);
  const necActualPct = Number(bucketActuals.NEC ?? targets.NEC);
  const necDrift = Number((necActualPct - targets.NEC).toFixed(1));
  const velDollars = Number(bucketActuals.VEL_dollars ?? 0);
  const rateOfPay = Number(normalized.real_rate_of_pay ?? 25);
  const freedomEligible = !isInternalDomainExcluded(normalized.email);

  return {
    cadence: 'monthly',
    periodKey: ledger?.period_key || 'current-month',
    coachHeader: 'FACTS Allocation Coach — 7th-of-the-Month Pulse',
    closedBySeventh,
    ledgerStreakMonths: Number(ledger?.streak_months ?? 0),
    necActualPct,
    necTargetPct: targets.NEC,
    necDriftPct: necDrift,
    necDriftFlag: necDrift > 0,
    velocityDollarsRouted: velDollars,
    velocityLifeEnergyHours: toHoursOfLifeEnergy(velDollars, rateOfPay),
    targets,
    freedomSummary: freedomEligible && freedomStats
      ? {
          activeMatrixNodes: freedomStats.active_nodes ?? 0,
          monthlyCommissions: Number(freedomStats.monthly_commissions ?? 0),
          nitroBoostEligible: Boolean(closedBySeventh && (freedomStats.strikes ?? 0) < 3),
          strikesUsed: Number(freedomStats.strikes ?? 0),
          maxStrikes: 3,
        }
      : null,
  };
}

function buildQuarterlyCalibrationPayload({ user, quarterKey, reserveRunwayMonths, priorActiveState = null, tractionLost = false, leaks = [], debtCountdownMonths }) {
  const normalized = normalizeReviewUser(user);
  const stepDown = getReserveStepDownState(Number(reserveRunwayMonths || 0), priorActiveState, Boolean(tractionLost));
  const rateOfPay = Number(normalized.real_rate_of_pay ?? 25);
  const leakTotal = leaks.reduce((sum, item) => sum + Number(item.amount || 0), 0);

  return {
    cadence: 'quarterly',
    periodKey: quarterKey,
    coachHeader: 'FACTS Allocation Coach — 90-Day Calibration Brief',
    reserveRunwayMonths: Number(reserveRunwayMonths || 0),
    stepDown,
    expenseLeaks: leaks,
    leaksLifeEnergyHours: toHoursOfLifeEnergy(leakTotal, rateOfPay),
    debtCountdownMonths: Number(debtCountdownMonths ?? 0),
  };
}

function buildAnnualAuditPayload({
  user,
  year,
  totalCapitalRouted = 0,
  bucketBreakdown = {},
  precisionScore = 0,
  perfectMonthsCount = 0,
  bucketDeltas = { RES: 0, GRO: 0, LEG: 0 },
  runwayJan1 = 0,
  runwayDec31 = 0,
  priorActiveState = null,
  tractionLost = false,
  suggestedNecBaseline = 3000,
  milestonesUnlocked = [],
  debtExtinguished = 0,
  interestSaved = 0,
  monthsShaved = 0,
  closedSnowballs = [],
  leaksPluggedDollars = 0,
  streakMonths = 0,
  firewallClean = true,
  freedomStats = null,
  juniorSandboxStats = null,
}) {
  const normalized = normalizeReviewUser(user);
  const isBusiness = String(normalized.account_type || 'personal').toLowerCase() === 'business';
  const rateOfPay = Number(normalized.real_rate_of_pay ?? 25);
  const lifeEnergyReclaimedHours = toHoursOfLifeEnergy(
    Number(debtExtinguished) + Number(interestSaved) + Number(leaksPluggedDollars),
    rateOfPay
  );
  const normalizedBuckets = { ...bucketBreakdown };
  const normalizedDeltas = { ...bucketDeltas };
  if (isBusiness) {
    delete normalizedBuckets.LEG;
    delete normalizedDeltas.LEG;
  }
  const stepDownState = getReserveStepDownState(Number(runwayDec31), priorActiveState, Boolean(tractionLost));
  const freedomEligible = !isInternalDomainExcluded(normalized.email);

  return {
    cadence: 'annual',
    periodKey: String(year),
    coachHeader: 'FACTS Allocation Coach — Year-End Architecture Audit',
    heroSummary: {
      totalCapitalRouted: Number(totalCapitalRouted),
      debtExtinguished: Number(debtExtinguished),
      lifeEnergyReclaimedHours,
      headline: `You routed $${Number(totalCapitalRouted).toLocaleString()} through your ${
        isBusiness ? '5-Bucket Business Matrix' : '6-Bucket Matrix'
      }, wiped out $${Number(debtExtinguished).toLocaleString()} in debt, and bought back ${lifeEnergyReclaimedHours} Hours of Life Energy.`,
    },
    pillars: {
      allocationScorecard: { isBusiness, totalCapitalRouted: Number(totalCapitalRouted), buckets: normalizedBuckets, precisionScore: Number(precisionScore), perfectMonthsCount: Number(perfectMonthsCount), bucketDeltas: normalizedDeltas },
      reserveShield: { runwayJan1: Number(runwayJan1), runwayDec31: Number(runwayDec31), stepDownState, milestonesUnlocked },
      velocityDebtElimination: { debtExtinguished: Number(debtExtinguished), interestSaved: Number(interestSaved), monthsShaved: Number(monthsShaved), closedSnowballs },
      lifeEnergyInsights: { lifeEnergyReclaimedHours, realRateOfPay: rateOfPay, leaksPluggedDollars: Number(leaksPluggedDollars) },
      operationalDiscipline: { streakMonths: Number(streakMonths), firewallClean: Boolean(firewallClean) },
      ecosystemImpact: { freedomEngine: freedomEligible ? freedomStats : null, juniorCreditSandbox: juniorSandboxStats },
    },
    calibrationPrompt: {
      targetYear: Number(year) + 1,
      suggestedNecBaseline: Number(suggestedNecBaseline),
      suggestedResPct: stepDownState.resPct,
      suggestedVelPct: stepDownState.suggestedVelPct,
      continuousRollForward: true,
      regressionDetected: stepDownState.regressionDetected,
      regressionReason: stepDownState.regressionReason,
    },
  };
}

function toPrivacyPayload(fullPayload) {
  if (!fullPayload) return {};
  if (fullPayload.cadence === 'annual') {
    return {
      cadence: 'annual',
      periodKey: fullPayload.periodKey,
      privacyMode: true,
      coachHeader: fullPayload.coachHeader,
      heroHeadline: `You maintained a ${fullPayload.pillars.operationalDiscipline.streakMonths}-month ledger cadence, hit ${fullPayload.pillars.allocationScorecard.precisionScore}% matrix precision, and bought back ${fullPayload.pillars.lifeEnergyInsights.lifeEnergyReclaimedHours} Hours of Life Energy.`,
      precisionScore: fullPayload.pillars.allocationScorecard.precisionScore,
      perfectMonthsCount: fullPayload.pillars.allocationScorecard.perfectMonthsCount,
      runwayDeltaMonths: Number((fullPayload.pillars.reserveShield.runwayDec31 - fullPayload.pillars.reserveShield.runwayJan1).toFixed(1)),
      monthsShaved: fullPayload.pillars.velocityDebtElimination.monthsShaved,
      closedSnowballsCount: (fullPayload.pillars.velocityDebtElimination.closedSnowballs || []).length,
      lifeEnergyReclaimedHours: fullPayload.pillars.lifeEnergyInsights.lifeEnergyReclaimedHours,
      streakMonths: fullPayload.pillars.operationalDiscipline.streakMonths,
      firewallClean: fullPayload.pillars.operationalDiscipline.firewallClean,
      milestonesUnlocked: fullPayload.pillars.reserveShield.milestonesUnlocked,
      regressionDetected: fullPayload.pillars.reserveShield.stepDownState?.regressionDetected ?? false,
    };
  }
  return {
    cadence: fullPayload.cadence,
    periodKey: fullPayload.periodKey,
    privacyMode: true,
    coachHeader: fullPayload.coachHeader,
    streakMonths: fullPayload.ledgerStreakMonths ?? null,
    necDriftPct: fullPayload.necDriftPct ?? null,
    reserveRunwayMonths: fullPayload.reserveRunwayMonths ?? null,
    debtCountdownMonths: fullPayload.debtCountdownMonths ?? null,
  };
}

module.exports = {
  PERSONAL_TARGETS,
  BUSINESS_TARGETS,
  STEP_DOWN_LADDER,
  normalizeReviewUser,
  canAutoRunReview,
  getTierForRunway,
  getReserveStepDownState,
  isInternalDomainExcluded,
  toHoursOfLifeEnergy,
  buildMonthlyPulsePayload,
  buildQuarterlyCalibrationPayload,
  buildAnnualAuditPayload,
  toPrivacyPayload,
};
