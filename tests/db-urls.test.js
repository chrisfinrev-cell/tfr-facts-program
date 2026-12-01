'use strict';

const {
  applyDatabaseUrlAliases,
  applyTfrJobDatabaseUrl,
  resolveAppSurface,
  resolveFactsDatabaseUrl,
  resolveFinancialRevolutionDatabaseUrl,
  shouldForceFactsUrl,
  FACTS_SURFACE,
  TFR_SURFACE,
  _resetAppliedForTests
} = require('../config/dbUrls');

describe('config/dbUrls seamless dual-project binding', () => {
  beforeEach(() => {
    _resetAppliedForTests();
  });

  test('defaults to facts_money surface', () => {
    expect(resolveAppSurface({})).toBe(FACTS_SURFACE);
  });

  test('legacy DATABASE_URL alone keeps working (zero interrupt)', () => {
    const env = {
      DATABASE_URL: 'postgresql://u:p@ep-bitter-cake.neon.tech/neondb'
    };
    const resolved = applyDatabaseUrlAliases(env, { quiet: true });
    expect(resolved).toContain('ep-bitter-cake');
    expect(env.DATABASE_URL).toContain('ep-bitter-cake');
  });

  test('staging FACTS_DATABASE_URL does not flip traffic until opt-in', () => {
    const env = {
      DATABASE_URL: 'postgresql://u:p@ep-bitter-cake.neon.tech/neondb',
      FACTS_DATABASE_URL: 'postgresql://u:p@ep-misty-recipe.neon.tech/neondb'
    };
    const resolved = applyDatabaseUrlAliases(env, { quiet: true });
    expect(resolved).toContain('ep-bitter-cake');
    expect(shouldForceFactsUrl(env)).toBe(false);
  });

  test('USE_FACTS_DATABASE_URL=1 cuts over to FACTS URL', () => {
    const env = {
      DATABASE_URL: 'postgresql://u:p@ep-bitter-cake.neon.tech/neondb',
      FACTS_DATABASE_URL: 'postgresql://u:p@ep-misty-recipe.neon.tech/neondb',
      USE_FACTS_DATABASE_URL: '1'
    };
    const resolved = applyDatabaseUrlAliases(env, { quiet: true });
    expect(resolved).toContain('ep-misty-recipe');
  });

  test('TFR job prefers FINANCIAL_REVOLUTION_DATABASE_URL, else legacy', () => {
    const withTfr = {
      DATABASE_URL: 'postgresql://u:p@ep-facts.neon.tech/neondb',
      FINANCIAL_REVOLUTION_DATABASE_URL: 'postgresql://u:p@ep-tfr-prod.neon.tech/neondb'
    };
    expect(applyTfrJobDatabaseUrl(withTfr, { quiet: true })).toContain('ep-tfr-prod');
    expect(resolveAppSurface(withTfr)).toBe(TFR_SURFACE);

    _resetAppliedForTests();
    const legacyOnly = {
      DATABASE_URL: 'postgresql://u:p@ep-bitter-cake.neon.tech/neondb'
    };
    expect(applyTfrJobDatabaseUrl(legacyOnly, { quiet: true })).toContain('ep-bitter-cake');
  });

  test('empty DATABASE_URL falls back to FACTS_DATABASE_URL', () => {
    const env = {
      FACTS_DATABASE_URL: 'postgresql://u:p@ep-facts-staging.neon.tech/neondb'
    };
    expect(applyDatabaseUrlAliases(env, { quiet: true })).toContain('ep-facts-staging');
    expect(resolveFactsDatabaseUrl(env)).toContain('ep-facts-staging');
  });

  test('resolveFinancialRevolutionDatabaseUrl reads explicit alias', () => {
    expect(
      resolveFinancialRevolutionDatabaseUrl({
        FINANCIAL_REVOLUTION_DATABASE_URL: 'postgresql://u:p@ep-tfr.neon.tech/neondb'
      })
    ).toContain('ep-tfr');
  });
});
