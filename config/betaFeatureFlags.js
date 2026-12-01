'use strict';

/**
 * Beta feature configuration helpers.
 * Wired into module-loader so BETA_DISABLED_MODULES actually take effect.
 *
 * Env:
 *   BETA_MODE=true
 *   BETA_DISABLED_MODULES=mod_lending_desk,mod_affiliate
 *   REQUIRE_BETA_NDA=true|false
 *
 * Do NOT put money-critical modules in BETA_DISABLED_MODULES for basic FACTS beta.
 * Dashboard feedback depends on mod_sweep (/api/mod_sweep/bucket-dashboard).
 */

function isBetaMode(env = process.env) {
  return String(env.BETA_MODE || '').toLowerCase() === 'true'
    || String(env.NODE_ENV || '').trim().toLowerCase() === 'staging';
}

function disabledModules(env = process.env) {
  return String(env.BETA_DISABLED_MODULES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Modules required for basic FACTS money loop (input → allocations → feedback). */
const MONEY_CRITICAL_MODULES = Object.freeze([
  'mod_sweep',
  'mod_income',
  'mod_ledger'
]);

function isMoneyCriticalModule(moduleId) {
  return MONEY_CRITICAL_MODULES.includes(moduleId);
}

function isModuleDisabledForBeta(moduleId, env = process.env) {
  if (!isBetaMode(env)) return false;
  if (isMoneyCriticalModule(moduleId)) return false;
  return disabledModules(env).includes(moduleId);
}

/**
 * Effective disable list after stripping money-critical modules.
 * Logs a warning when operators try to disable a protected module.
 */
function effectiveDisabledModules(env = process.env) {
  const requested = disabledModules(env);
  const blocked = [];
  const effective = [];
  for (const id of requested) {
    if (isMoneyCriticalModule(id)) {
      blocked.push(id);
    } else {
      effective.push(id);
    }
  }
  if (blocked.length) {
    console.warn(
      `[betaFeatureFlags] Ignoring BETA_DISABLED_MODULES for money-critical modules: ${blocked.join(', ')} ` +
      '(required for allocations / bucket-dashboard feedback).'
    );
  }
  return effective;
}

function requireBetaNda(env = process.env) {
  return String(env.REQUIRE_BETA_NDA || 'true').toLowerCase() !== 'false';
}

/** High-risk surfaces that should usually stay off for first beta cohorts. */
const DEFAULT_BETA_HIGH_RISK = [
  'mod_lending_desk',
  'mod_affiliate',
  'mod_rewards'
];

module.exports = {
  isBetaMode,
  disabledModules,
  effectiveDisabledModules,
  isModuleDisabledForBeta,
  isMoneyCriticalModule,
  requireBetaNda,
  MONEY_CRITICAL_MODULES,
  DEFAULT_BETA_HIGH_RISK
};
