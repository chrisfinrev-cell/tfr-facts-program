-- Read-only Owner's Draw personal 6-bucket allocation check (PR #59).
-- FACTS: allocations in ledger_transactions.metadata.allocations
--   - preferred: JSON array of {bucket_code, amount_cents}
--   - also accepts: JSON object map { "NEC": 12500, ... }
-- Hardened edge cases (see store verify_owner_draw_allocations_hardened.sql):
--   1) String vs numeric JSON values → ROUND(...::numeric)::bigint
--   2) Cent drift → CENT_ROUNDING_DRIFT when |delta| IN (1..5)
--   3) Keys UPPER(BTRIM(...)); require NEC,VEL,RES,GRO,LIF,LEG; flag extras
--   4) JSON null amount invalid; numeric/string 0 valid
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
-- Normalize array-of-objects and object-map shapes into (bucket_key, raw_json_val).
raw_allocation_kv AS (
  -- Array: [{ "bucket_code": "nec", "amount_cents": 12500 }, ...]
  SELECT
    pde.transfer_id,
    UPPER(BTRIM(COALESCE(elem->>'bucket_code', elem->>'bucket', ''))) AS bucket_key,
    COALESCE(elem->'amount_cents', elem->'amount', elem->'cents') AS raw_json_val
  FROM personal_draw_entries pde
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(pde.allocations_json) = 'array' THEN pde.allocations_json
      ELSE '[]'::jsonb
    END
  ) AS elem
  WHERE jsonb_typeof(pde.allocations_json) = 'array'

  UNION ALL

  -- Object: { "NEC": 12500, "vel": "2500", ... }
  SELECT
    pde.transfer_id,
    UPPER(BTRIM(kv.key)) AS bucket_key,
    kv.value AS raw_json_val
  FROM personal_draw_entries pde
  CROSS JOIN LATERAL jsonb_each(
    CASE
      WHEN jsonb_typeof(pde.allocations_json) = 'object' THEN pde.allocations_json
      ELSE '{}'::jsonb
    END
  ) AS kv(key, value)
  WHERE jsonb_typeof(pde.allocations_json) = 'object'
),
parsed_allocations AS (
  SELECT
    transfer_id,
    bucket_key,
    raw_json_val,
    jsonb_typeof(raw_json_val) AS json_val_type,
    CASE
      WHEN raw_json_val IS NULL OR jsonb_typeof(raw_json_val) = 'null' THEN NULL
      WHEN jsonb_typeof(raw_json_val) = 'number'
        THEN ROUND((raw_json_val::text)::numeric)::bigint
      WHEN jsonb_typeof(raw_json_val) = 'string'
           AND BTRIM(raw_json_val #>> '{}') ~ '^[+-]?(\d+(\.\d+)?|\.\d+)$'
        THEN ROUND((BTRIM(raw_json_val #>> '{}'))::numeric)::bigint
      ELSE NULL
    END AS parsed_cents,
    CASE
      WHEN raw_json_val IS NULL OR jsonb_typeof(raw_json_val) = 'null' THEN TRUE
      ELSE FALSE
    END AS is_null_amount
  FROM raw_allocation_kv
  WHERE bucket_key <> ''
),
required_buckets AS (
  SELECT UNNEST(ARRAY['NEC','VEL','RES','GRO','LIF','LEG']) AS bucket_key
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
    jsonb_typeof(pde.allocations_json) AS allocations_json_type,
    COUNT(pa.bucket_key) AS allocation_row_count,
    COUNT(DISTINCT pa.bucket_key) AS distinct_bucket_count,
    COUNT(*) FILTER (
      WHERE pa.bucket_key IN ('NEC','VEL','RES','GRO','LIF','LEG')
    ) AS valid_bucket_key_count,
    COUNT(DISTINCT pa.bucket_key) FILTER (
      WHERE pa.bucket_key IN ('NEC','VEL','RES','GRO','LIF','LEG')
    ) AS distinct_required_bucket_count,
    COUNT(*) FILTER (
      WHERE pa.bucket_key NOT IN ('NEC','VEL','RES','GRO','LIF','LEG')
    ) AS extra_bucket_key_count,
    COUNT(*) FILTER (WHERE pa.parsed_cents IS NULL) AS unparseable_value_count,
    COUNT(*) FILTER (WHERE pa.is_null_amount) AS null_amount_count,
    COALESCE(SUM(pa.parsed_cents), 0) AS allocated_sum_cents,
    STRING_AGG(DISTINCT pa.bucket_key, ',' ORDER BY pa.bucket_key) AS buckets_present,
    (
      SELECT STRING_AGG(rb.bucket_key, ',' ORDER BY rb.bucket_key)
      FROM required_buckets rb
      WHERE NOT EXISTS (
        SELECT 1 FROM parsed_allocations x
        WHERE x.transfer_id = pde.transfer_id
          AND x.bucket_key = rb.bucket_key
          AND x.parsed_cents IS NOT NULL
      )
    ) AS missing_required_buckets
  FROM personal_draw_entries pde
  LEFT JOIN parsed_allocations pa ON pa.transfer_id = pde.transfer_id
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
    pde.entry_amount_cents,
    pde.allocations_json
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
  (COALESCE(entry_amount_cents, 0) - allocated_sum_cents) AS unallocated_delta_cents,
  allocation_row_count,
  distinct_bucket_count,
  distinct_required_bucket_count,
  valid_bucket_key_count,
  extra_bucket_key_count,
  unparseable_value_count,
  null_amount_count,
  allocations_json_type,
  buckets_present,
  missing_required_buckets,
  CASE
    WHEN personal_ledger_entry_id IS NULL THEN 'MISSING_PERSONAL_LEDGER_ENTRY'
    WHEN entry_workspace_id IS DISTINCT FROM personal_workspace_id THEN 'WORKSPACE_MISMATCH'
    WHEN transaction_type IS DISTINCT FROM 'OWNER_DRAW_IN' THEN 'UNEXPECTED_ENTRY_TYPE'
    WHEN entry_type IS DISTINCT FROM 'INCOME_INFLOW'
      AND entry_type IS DISTINCT FROM 'OWNER_DRAW_IN' THEN 'UNEXPECTED_ENTRY_TYPE'
    WHEN entry_amount_cents IS DISTINCT FROM transfer_amount_cents THEN 'INFLOW_AMOUNT_MISMATCH'
    WHEN allocations_json_type IS NULL
      OR allocations_json_type NOT IN ('array', 'object') THEN 'MISSING_BUCKET_ALLOCATIONS'
    WHEN allocation_row_count = 0 THEN 'MISSING_BUCKET_ALLOCATIONS'
    WHEN null_amount_count > 0 THEN 'NULL_AMOUNT_INVALID'
    WHEN unparseable_value_count > 0 THEN 'UNPARSEABLE_AMOUNT'
    WHEN extra_bucket_key_count > 0 THEN 'EXTRA_BUCKET_KEYS'
    WHEN distinct_required_bucket_count < 6
      OR missing_required_buckets IS NOT NULL THEN 'INCOMPLETE_6_BUCKET_SPLIT'
    WHEN ABS(COALESCE(entry_amount_cents, 0) - allocated_sum_cents) BETWEEN 1 AND 5
      THEN 'CENT_ROUNDING_DRIFT'
    WHEN allocated_sum_cents IS DISTINCT FROM entry_amount_cents THEN 'BUCKET_SUM_MISMATCH'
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
      OR null_amount_count > 0
      OR unparseable_value_count > 0
      OR extra_bucket_key_count > 0
      OR distinct_required_bucket_count < 6
      OR allocated_sum_cents IS DISTINCT FROM entry_amount_cents
    THEN 0
    ELSE 1
  END,
  executed_at DESC;
