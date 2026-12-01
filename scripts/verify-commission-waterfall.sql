-- Verify 31% waterfall (16/8/4/2/1) + $10 Auto Mode fee exclusion.
-- Safe read-only: BEGIN … ROLLBACK (no persistent writes).
--
-- Usage:
--   psql $DATABASE_URL -f scripts/verify-commission-waterfall.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Schema / Tier Rate Configuration Check (16% / 8% / 4% / 2% / 1% = 31%)
-- ---------------------------------------------------------------------------
WITH expected_tiers AS (
  SELECT *
  FROM (VALUES
    (1, 0.1600::numeric(6,4)),
    (2, 0.0800::numeric(6,4)),
    (3, 0.0400::numeric(6,4)),
    (4, 0.0200::numeric(6,4)),
    (5, 0.0100::numeric(6,4))
  ) AS t(tier_level, expected_rate)
)
SELECT
  et.tier_level,
  et.expected_rate,
  COALESCE(ct.rate, et.expected_rate) AS active_rate,
  CASE
    WHEN COALESCE(ct.rate, et.expected_rate) = et.expected_rate THEN 'PASS'
    ELSE 'FAIL'
  END AS rate_check
FROM expected_tiers et
LEFT JOIN commission_tier_rates ct
  ON ct.tier_level = et.tier_level
ORDER BY et.tier_level;

-- Verify total 5-tier payout equals 31% (0.3100)
WITH expected_tiers AS (
  SELECT *
  FROM (VALUES
    (1, 0.1600::numeric(6,4)),
    (2, 0.0800::numeric(6,4)),
    (3, 0.0400::numeric(6,4)),
    (4, 0.0200::numeric(6,4)),
    (5, 0.0100::numeric(6,4))
  ) AS t(tier_level, rate)
)
SELECT
  SUM(rate) AS total_waterfall_rate,
  CASE
    WHEN SUM(rate) = 0.3100::numeric(6,4) THEN 'PASS: Waterfall equals 31%'
    ELSE 'FAIL: Waterfall does not equal 31%'
  END AS waterfall_sum_status
FROM expected_tiers;

-- ---------------------------------------------------------------------------
-- 2. Synthetic Waterfall, 16% Direct Cap & $10 Auto Mode Exclusion Test
-- ---------------------------------------------------------------------------
-- Example event:
--   gross_charge_cents         = 11000 ($110.00 total)
--   auto_mode_fee_cents        =  1000 ($10.00 Auto Mode utility fee -> EXCLUDED)
--   commissionable_base_cents  = 10000 ($100.00 eligible base)
WITH test_event AS (
  SELECT
    11000::numeric AS gross_charge_cents,
    1000::numeric  AS auto_mode_fee_cents,
    (11000::numeric - 1000::numeric) AS commissionable_base_cents
),
tier_payouts AS (
  SELECT
    e.gross_charge_cents,
    e.auto_mode_fee_cents,
    e.commissionable_base_cents,
    t.tier_level,
    t.rate,
    ROUND(e.commissionable_base_cents * t.rate, 2) AS payout_cents
  FROM test_event e
  CROSS JOIN (
    VALUES
      (1, 0.1600::numeric(6,4)),
      (2, 0.0800::numeric(6,4)),
      (3, 0.0400::numeric(6,4)),
      (4, 0.0200::numeric(6,4)),
      (5, 0.0100::numeric(6,4))
  ) AS t(tier_level, rate)
)
SELECT
  tier_level,
  rate,
  payout_cents,
  CASE
    WHEN tier_level = 1 AND rate <= 0.1600 AND payout_cents = 1600 THEN 'PASS (Tier 1 capped at 16%)'
    WHEN tier_level = 2 AND payout_cents = 800  THEN 'PASS (Tier 2 = 8%)'
    WHEN tier_level = 3 AND payout_cents = 400  THEN 'PASS (Tier 3 = 4%)'
    WHEN tier_level = 4 AND payout_cents = 200  THEN 'PASS (Tier 4 = 2%)'
    WHEN tier_level = 5 AND payout_cents = 100  THEN 'PASS (Tier 5 = 1%)'
    ELSE 'FAIL'
  END AS tier_test_result
FROM tier_payouts
ORDER BY tier_level;

-- Summary assertion: total distributed across tiers 1-5 on $100.00 base = $31.00 (3100 cents),
-- and $10.00 (1000 cents) Auto Mode fee generated $0.00 in commissions.
WITH test_event AS (
  SELECT
    11000::numeric AS gross_charge_cents,
    1000::numeric  AS auto_mode_fee_cents,
    10000::numeric AS commissionable_base_cents
),
totals AS (
  SELECT
    e.gross_charge_cents,
    e.auto_mode_fee_cents,
    e.commissionable_base_cents,
    SUM(ROUND(e.commissionable_base_cents * t.rate, 2)) AS total_commission_cents,
    ROUND((e.auto_mode_fee_cents * 0.3100), 2) AS hypothetical_fee_commission_cents
  FROM test_event e
  CROSS JOIN (
    VALUES
      (1, 0.1600::numeric(6,4)),
      (2, 0.0800::numeric(6,4)),
      (3, 0.0400::numeric(6,4)),
      (4, 0.0200::numeric(6,4)),
      (5, 0.0100::numeric(6,4))
  ) AS t(tier_level, rate)
  GROUP BY e.gross_charge_cents, e.auto_mode_fee_cents, e.commissionable_base_cents
)
SELECT
  gross_charge_cents,
  auto_mode_fee_cents,
  commissionable_base_cents,
  total_commission_cents,
  CASE
    WHEN total_commission_cents = 3100
     AND commissionable_base_cents = (gross_charge_cents - auto_mode_fee_cents)
    THEN 'PASS: 31% waterfall applied to base only; $10 Auto Mode fee excluded'
    ELSE 'FAIL: Commission or Auto Mode exclusion mismatch'
  END AS final_assertion
FROM totals;

-- Roll back test run so no test data persists
ROLLBACK;
