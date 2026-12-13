-- Read-only Owner's Draw parity check (PR #59).
-- FACTS-adapted: ledger_transactions (not ledger_entries);
-- amounts are dollars on txn rows; transfer row keeps amount_cents.
-- Business outflow is positive amount + transaction_type OWNER_DRAW_OUT
-- (draft used negative amount_cents on ledger_entries).
-- Usage: psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_owner_draw_parity.sql

SELECT
  odt.id AS transfer_id,
  odt.executed_at,
  odt.amount_cents AS transfer_amount_cents,
  odt.source_business_bucket,
  odt.business_workspace_id,
  biz_le.transaction_id AS business_ledger_entry_id,
  biz_le.workspace_id AS business_entry_workspace_id,
  biz_le.transaction_type AS business_entry_type,
  biz_le.allocation_bucket AS business_entry_bucket,
  ROUND(biz_le.amount * 100)::bigint AS business_entry_amount_cents,
  odt.personal_workspace_id,
  pers_le.transaction_id AS personal_ledger_entry_id,
  pers_le.workspace_id AS personal_entry_workspace_id,
  pers_le.transaction_type AS personal_entry_type,
  ROUND(pers_le.amount * 100)::bigint AS personal_entry_amount_cents,
  CASE
    WHEN biz_le.transaction_id IS NULL THEN 'MISSING_BUSINESS_DEBIT'
    WHEN pers_le.transaction_id IS NULL THEN 'MISSING_PERSONAL_INFLOW'
    WHEN biz_le.workspace_id IS DISTINCT FROM odt.business_workspace_id THEN 'BUSINESS_WORKSPACE_MISMATCH'
    WHEN pers_le.workspace_id IS DISTINCT FROM odt.personal_workspace_id THEN 'PERSONAL_WORKSPACE_MISMATCH'
    WHEN biz_le.transaction_type IS DISTINCT FROM 'OWNER_DRAW_OUT' THEN 'BUSINESS_TYPE_MISMATCH'
    WHEN pers_le.transaction_type IS DISTINCT FROM 'OWNER_DRAW_IN' THEN 'PERSONAL_TYPE_MISMATCH'
    WHEN ROUND(biz_le.amount * 100)::bigint IS DISTINCT FROM odt.amount_cents THEN 'BUSINESS_DEBIT_MISMATCH'
    WHEN ROUND(pers_le.amount * 100)::bigint IS DISTINCT FROM odt.amount_cents THEN 'PERSONAL_INFLOW_MISMATCH'
    WHEN biz_le.allocation_bucket IS DISTINCT FROM odt.source_business_bucket THEN 'SOURCE_BUCKET_MISMATCH'
    ELSE 'OK'
  END AS parity_status
FROM owner_draw_transfers odt
LEFT JOIN ledger_transactions biz_le
  ON biz_le.transaction_id = odt.business_ledger_entry_id
LEFT JOIN ledger_transactions pers_le
  ON pers_le.transaction_id = odt.personal_ledger_entry_id
ORDER BY
  CASE
    WHEN biz_le.transaction_id IS NULL
      OR pers_le.transaction_id IS NULL
      OR biz_le.workspace_id IS DISTINCT FROM odt.business_workspace_id
      OR pers_le.workspace_id IS DISTINCT FROM odt.personal_workspace_id
      OR biz_le.transaction_type IS DISTINCT FROM 'OWNER_DRAW_OUT'
      OR pers_le.transaction_type IS DISTINCT FROM 'OWNER_DRAW_IN'
      OR ROUND(biz_le.amount * 100)::bigint IS DISTINCT FROM odt.amount_cents
      OR ROUND(pers_le.amount * 100)::bigint IS DISTINCT FROM odt.amount_cents
      OR biz_le.allocation_bucket IS DISTINCT FROM odt.source_business_bucket
    THEN 0
    ELSE 1
  END,
  odt.executed_at DESC;
