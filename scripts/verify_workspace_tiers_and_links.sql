-- Read-only workspace entitlement / sponsorship link audit (PR #59).
-- FACTS columns match draft (kind, tier_code, status, sponsored_by_*, elite_unlocked).
-- Usage:
--   psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_workspace_tiers_and_links.sql

SELECT
  w.id AS workspace_id,
  w.owner_user_id,
  u.email AS owner_email,
  w.name AS workspace_name,
  w.kind,
  w.tier_code,
  w.status,
  w.sponsored_by_workspace_id,
  sponsor.name AS sponsor_business_name,
  sponsor.status AS sponsor_business_status,
  w.stripe_subscription_id,
  w.auto_mode_unlocked,
  w.plaid_unlocked,
  w.elite_unlocked,
  CASE
    WHEN w.kind = 'BUSINESS' AND w.elite_unlocked = TRUE
      THEN 'INVALID_ELITE_ON_BUSINESS'
    WHEN w.kind = 'BUSINESS' AND w.sponsored_by_workspace_id IS NOT NULL
      THEN 'INVALID_SPONSOR_ON_BUSINESS'
    WHEN w.kind = 'PERSONAL' AND w.tier_code = 'BUSINESS'
      THEN 'INVALID_TIER_ON_PERSONAL'
    WHEN w.kind = 'PERSONAL' AND w.tier_code = 'ELITE' AND w.elite_unlocked = FALSE
      THEN 'ELITE_TIER_FLAG_MISMATCH'
    WHEN w.kind = 'PERSONAL' AND w.tier_code <> 'ELITE' AND w.elite_unlocked = TRUE
      THEN 'ELITE_UNLOCKED_WITHOUT_ELITE_TIER'
    WHEN w.sponsored_by_workspace_id IS NOT NULL AND sponsor.id IS NULL
      THEN 'ORPHAN_SPONSOR_REFERENCE'
    WHEN w.sponsored_by_workspace_id IS NOT NULL
      AND sponsor.kind IS DISTINCT FROM 'BUSINESS'
      THEN 'SPONSOR_NOT_BUSINESS'
    WHEN w.sponsored_by_workspace_id IS NOT NULL
      AND sponsor.status = 'DOWNGRADED_FREE'
      AND w.tier_code = 'INDIVIDUAL'
      THEN 'STALE_SPONSORED_INDIVIDUAL'
    ELSE 'OK'
  END AS entitlement_audit_status
FROM workspaces w
JOIN users u
  ON u.id = w.owner_user_id
LEFT JOIN workspaces sponsor
  ON sponsor.id = w.sponsored_by_workspace_id
ORDER BY
  CASE
    WHEN (w.kind = 'BUSINESS' AND w.elite_unlocked = TRUE)
      OR (w.kind = 'BUSINESS' AND w.sponsored_by_workspace_id IS NOT NULL)
      OR (w.kind = 'PERSONAL' AND w.tier_code = 'BUSINESS')
      OR (w.kind = 'PERSONAL' AND w.tier_code = 'ELITE' AND w.elite_unlocked = FALSE)
      OR (w.kind = 'PERSONAL' AND w.tier_code <> 'ELITE' AND w.elite_unlocked = TRUE)
      OR (w.sponsored_by_workspace_id IS NOT NULL AND sponsor.id IS NULL)
      OR (w.sponsored_by_workspace_id IS NOT NULL AND sponsor.kind IS DISTINCT FROM 'BUSINESS')
      OR (w.sponsored_by_workspace_id IS NOT NULL AND sponsor.status = 'DOWNGRADED_FREE' AND w.tier_code = 'INDIVIDUAL')
    THEN 0
    ELSE 1
  END,
  w.owner_user_id,
  w.kind;
