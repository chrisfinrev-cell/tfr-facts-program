-- Verify 1st–7th UTC audit window + synthetic 3-strike forfeiture / waiver revocation.
-- Safe read-only: BEGIN … ROLLBACK (no persistent writes).
--
-- Usage:
--   psql $DATABASE_URL -f scripts/verify-audit-window-strikes.sql

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. UTC Audit Window Check (1st through 7th of month in UTC)
-- ---------------------------------------------------------------------------
WITH window_samples(label, ts_utc) AS (
  VALUES
    ('1st 00:05 UTC (Inside)',        '2026-11-01 00:05:00+00'::timestamptz),
    ('7th 23:59 UTC (Inside)',        '2026-11-07 23:59:00+00'::timestamptz),
    ('8th 00:00 UTC (Outside/Locked)','2026-11-08 00:00:00+00'::timestamptz),
    ('22nd 16:29 UTC (Mid-month)',    '2026-11-22 16:29:00+00'::timestamptz)
)
SELECT
  label,
  ts_utc,
  (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) AS is_inside_audit_window,
  CASE
    WHEN label LIKE '%(Inside)%' AND (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) THEN 'PASS'
    WHEN label LIKE '%(Outside/Locked)%' AND NOT (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) THEN 'PASS'
    WHEN label LIKE '%(Mid-month)%' AND NOT (EXTRACT(DAY FROM ts_utc AT TIME ZONE 'UTC')::int BETWEEN 1 AND 7) THEN 'PASS'
    ELSE 'FAIL'
  END AS window_check
FROM window_samples
ORDER BY ts_utc;

-- ---------------------------------------------------------------------------
-- 2. Synthetic 3-Strike Increment, CLEARING Forfeiture & Strike-3 Revocation
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE tmp_strike_sim (
  strike_step int PRIMARY KEY,
  audit_month date NOT NULL,
  audit_completed boolean NOT NULL,
  clearing_commission_cents bigint NOT NULL
) ON COMMIT DROP;

INSERT INTO tmp_strike_sim (strike_step, audit_month, audit_completed, clearing_commission_cents)
VALUES
  (1, DATE '2026-08-01', FALSE, 1600),
  (2, DATE '2026-09-01', FALSE, 2400),
  (3, DATE '2026-10-01', FALSE, 1200);

WITH RECURSIVE sim AS (
  SELECT
    0 AS step,
    0 AS strike_count,
    TRUE AS has_subscription_waiver,
    FALSE AS waiver_revoked_permanently,
    0::bigint AS forfeited_clearing_cents,
    1600::bigint AS active_clearing_cents
  UNION ALL
  SELECT
    s.step + 1,
    CASE
      WHEN NOT m.audit_completed THEN s.strike_count + 1
      ELSE s.strike_count
    END,
    CASE
      WHEN NOT m.audit_completed AND (s.strike_count + 1) >= 3 THEN FALSE
      ELSE s.has_subscription_waiver
    END,
    CASE
      WHEN NOT m.audit_completed AND (s.strike_count + 1) >= 3 THEN TRUE
      ELSE s.waiver_revoked_permanently
    END,
    CASE
      WHEN NOT m.audit_completed THEN s.forfeited_clearing_cents + m.clearing_commission_cents
      ELSE s.forfeited_clearing_cents
    END,
    CASE
      WHEN NOT m.audit_completed THEN 0::bigint
      ELSE m.clearing_commission_cents
    END
  FROM sim s
  JOIN tmp_strike_sim m
    ON m.strike_step = s.step + 1
)
SELECT
  step AS strike_number,
  strike_count,
  has_subscription_waiver,
  waiver_revoked_permanently,
  active_clearing_cents,
  forfeited_clearing_cents,
  CASE
    WHEN step = 1 AND strike_count = 1 AND has_subscription_waiver = TRUE  AND waiver_revoked_permanently = FALSE AND forfeited_clearing_cents = 1600 THEN 'PASS (Strike 1: waiver active, 1600 forfeited)'
    WHEN step = 2 AND strike_count = 2 AND has_subscription_waiver = TRUE  AND waiver_revoked_permanently = FALSE AND forfeited_clearing_cents = 4000 THEN 'PASS (Strike 2: waiver active, 4000 cumulative forfeited)'
    WHEN step = 3 AND strike_count = 3 AND has_subscription_waiver = FALSE AND waiver_revoked_permanently = TRUE  AND forfeited_clearing_cents = 5200 THEN 'PASS (Strike 3: waiver permanently revoked, 5200 forfeited)'
    ELSE 'FAIL'
  END AS strike_assertion
FROM sim
WHERE step > 0
ORDER BY step;

-- Roll back simulation so no test rows or state changes persist
ROLLBACK;
