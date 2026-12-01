'use strict';

const {
  isModuleDisabledForBeta,
  effectiveDisabledModules,
  isMoneyCriticalModule,
  MONEY_CRITICAL_MODULES
} = require('../config/betaFeatureFlags');

describe('betaFeatureFlags — money-critical protection', () => {
  const betaEnv = {
    BETA_MODE: 'true',
    BETA_DISABLED_MODULES: 'mod_lending_desk,mod_sweep,mod_affiliate,mod_income'
  };

  test('mod_sweep / mod_income / mod_ledger are money-critical', () => {
    expect(MONEY_CRITICAL_MODULES).toEqual(
      expect.arrayContaining(['mod_sweep', 'mod_income', 'mod_ledger'])
    );
    expect(isMoneyCriticalModule('mod_sweep')).toBe(true);
    expect(isMoneyCriticalModule('mod_lending_desk')).toBe(false);
  });

  test('BETA_DISABLED_MODULES cannot disable mod_sweep', () => {
    expect(isModuleDisabledForBeta('mod_sweep', betaEnv)).toBe(false);
    expect(isModuleDisabledForBeta('mod_income', betaEnv)).toBe(false);
    expect(isModuleDisabledForBeta('mod_lending_desk', betaEnv)).toBe(true);
    expect(isModuleDisabledForBeta('mod_affiliate', betaEnv)).toBe(true);
  });

  test('effectiveDisabledModules strips money-critical ids', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const effective = effectiveDisabledModules(betaEnv);
    expect(effective).toEqual(['mod_lending_desk', 'mod_affiliate']);
    expect(effective).not.toContain('mod_sweep');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test('non-beta mode never disables modules via flag', () => {
    expect(
      isModuleDisabledForBeta('mod_lending_desk', {
        BETA_MODE: 'false',
        BETA_DISABLED_MODULES: 'mod_lending_desk'
      })
    ).toBe(false);
  });
});
