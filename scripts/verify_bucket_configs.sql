-- Read-only bucket-config health for linked workspaces (PR #59).
-- Flags: MISSING_CONFIG | INVALID_SUM | BUSINESS_HAS_LEG | OK
-- Usage: psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_bucket_configs.sql

SELECT
  w.id AS workspace_id,
  w.name AS workspace_name,
  w.kind AS workspace_kind,
  w.tier_code,
  (c.workspace_id IS NOT NULL) AS has_bucket_config,
  COALESCE(c.nec_pct, 0) AS nec_pct,
  COALESCE(c.vel_pct, 0) AS vel_pct,
  COALESCE(c.res_pct, 0) AS res_pct,
  COALESCE(c.gro_pct, 0) AS gro_pct,
  COALESCE(c.lif_pct, 0) AS lif_pct,
  COALESCE(c.leg_pct, 0) AS leg_pct,
  COALESCE(
    c.nec_pct + c.vel_pct + c.res_pct + c.gro_pct + c.lif_pct + c.leg_pct,
    0
  ) AS total_pct,
  CASE
    WHEN c.workspace_id IS NULL THEN 'MISSING_CONFIG'
    WHEN ABS(
      (c.nec_pct + c.vel_pct + c.res_pct + c.gro_pct + c.lif_pct + c.leg_pct) - 100.00
    ) > 0.001 THEN 'INVALID_SUM'
    WHEN w.kind = 'BUSINESS' AND COALESCE(c.leg_pct, 0) > 0 THEN 'BUSINESS_HAS_LEG'
    ELSE 'OK'
  END AS health_status
FROM workspaces w
LEFT JOIN workspace_bucket_configs c ON c.workspace_id = w.id
ORDER BY
  CASE
    WHEN c.workspace_id IS NULL
      OR ABS((c.nec_pct + c.vel_pct + c.res_pct + c.gro_pct + c.lif_pct + c.leg_pct) - 100.00) > 0.001
      OR (w.kind = 'BUSINESS' AND COALESCE(c.leg_pct, 0) > 0)
    THEN 0
    ELSE 1
  END,
  w.created_at DESC;
