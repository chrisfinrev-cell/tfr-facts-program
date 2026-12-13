-- Read-only Owner's Draw personal 6-bucket allocation check (PR #59).
-- FACTS-adapted: allocations live in ledger_transactions.metadata.allocations
-- (JSONB array of {bucket_code, amount_cents}) — not a bucket_allocations table.
-- entry_type INCOME_INFLOW is metadata.entry_type; row type is OWNER_DRAW_IN.
-- Usage:
--   psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_owner_draw_personal_allocations.sql

WITH personal_draw_entries AS (
  SELECT
    odt.id AS transfer_id,
    odt.executed_at,
    odt.business_workspace_id,
    odt.personal_workspace_id,
    odt.amount_cents AS transfer_amount_cents,
    pers_le.transaction_id AS personal_ledger_entry_id,
    pers_le.workspace_id AS entry_workspace_id,
    pers_le.transaction_type,
    COALESCE(pers_le.metadata->>'entry_type', pers_le.transaction_type) AS entry_type,
    ROUND(pers_le.amount * 100)::bigint AS entry_amount_cents,
    pers_le.metadata -> 'allocations' AS allocations_json
  FROM owner_draw_transfers odt
  LEFT JOIN ledger_transactions pers_le
    ON pers_le.transaction_id = odt.personal_ledger_entry_id
),
allocation_rows AS (
  SELECT
    pde.transfer_id,
    elem->>'bucket_code' AS bucket_code,
    COALESCE((elem->>'amount_cents')::bigint, 0) AS amount_cents
  FROM personal_draw_entries pde
  LEFT JOIN LATERAL jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(pde.allocations_json) = 'array' THEN pde.allocations_json
      ELSE '[]'::jsonb
    END
  ) AS elem ON TRUE
),
allocation_rollup AS (
  SELECT
    pde.transfer_id,
    pde.executed_at,
    pde.business_workspace_id,
    pde.personal_workspace_id,
    pde.personal_ledger_entry_id,
    pde.entry_workspace_id,
    pde.entry_type,
    pde.transaction_type,
    pde.transfer_amount_cents,
    pde.entry_amount_cents,
    COUNT(ar.bucket_code) FILTER (WHERE ar.bucket_code IS NOT NULL) AS allocation_row_count,
    COUNT(DISTINCT ar.bucket_code) FILTER (WHERE ar.bucket_code IS NOT NULL) AS distinct_bucket_count,
    COALESCE(SUM(ar.amount_cents), 0) AS allocated_sum_cents,
    STRING_AGG(DISTINCT ar.bucket_code, ',' ORDER BY ar.bucket_code)
      FILTER (WHERE ar.bucket_code IS NOT NULL) AS buckets_present
  FROM personal_draw_entries pde
  LEFT JOIN allocation_rows ar ON ar.transfer_id = pde.transfer_id
  GROUP BY
    pde.transfer_id,
    pde.executed_at,
    pde.business_workspace_id,
    pde.personal_workspace_id,
    pde.personal_ledger_entry_id,
    pde.entry_workspace_id,
    pde.entry_type,
    pde.transaction_type,
    pde.transfer_amount_cents,
    pde.entry_amount_cents
)
SELECT
  transfer_id,
  executed_at,
  business_workspace_id,
  personal_workspace_id,
  personal_ledger_entry_id,
  transfer_amount_cents,
  entry_amount_cents,
  allocated_sum_cents,
  (entry_amount_cents - allocated_sum_cents) AS unallocated_delta_cents,
  allocation_row_count,
  distinct_bucket_count,
  buckets_present,
  CASE
    WHEN personal_ledger_entry_id IS NULL THEN 'MISSING_PERSONAL_LEDGER_ENTRY'
    WHEN entry_workspace_id IS DISTINCT FROM personal_workspace_id THEN 'WORKSPACE_MISMATCH'
    WHEN transaction_type IS DISTINCT FROM 'OWNER_DRAW_IN' THEN 'UNEXPECTED_ENTRY_TYPE'
    WHEN entry_type IS DISTINCT FROM 'INCOME_INFLOW'
      AND entry_type IS DISTINCT FROM 'OWNER_DRAW_IN' THEN 'UNEXPECTED_ENTRY_TYPE'
    WHEN entry_amount_cents IS DISTINCT FROM transfer_amount_cents THEN 'INFLOW_AMOUNT_MISMATCH'
    WHEN allocation_row_count = 0 THEN 'MISSING_BUCKET_ALLOCATIONS'
    WHEN allocated_sum_cents IS DISTINCT FROM entry_amount_cents THEN 'BUCKET_SUM_MISMATCH'
    WHEN distinct_bucket_count < 6 THEN 'INCOMPLETE_6_BUCKET_SPLIT'
    ELSE 'OK'
  END AS allocation_status
FROM allocation_rollup
ORDER BY
  CASE
    WHEN personal_ledger_entry_id IS NULL
      OR entry_workspace_id IS DISTINCT FROM personal_workspace_id
      OR transaction_type IS DISTINCT FROM 'OWNER_DRAW_IN'
      OR entry_amount_cents IS DISTINCT FROM transfer_amount_cents
      OR allocation_row_count = 0
      OR allocated_sum_cents IS DISTINCT FROM entry_amount_cents
      OR distinct_bucket_count < 6
    THEN 0
    ELSE 1
  END,
  executed_at DESC;
