-- Read-only Owner's Draw personal 6-bucket allocation check (PR #59).
-- From store verify_owner_draw_personal_allocations_v2.sql, FACTS-adapted:
--   * ledger_transactions.transaction_id (not id)
--   * entry cents via ROUND(amount * 100) (not amount_cents column)
--   * allocations as object map {NEC:n,…} OR legacy array [{bucket_code, amount_cents}]
-- Edge cases: string/number parse; null → unparseable; UPPER keys; CENT_ROUNDING_DRIFT on sum≠entry
-- Usage:
--   psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_owner_draw_personal_allocations.sql

WITH personal_draw_entries AS (
  SELECT
    odt.id AS transfer_id,
    odt.executed_at,
    odt.business_workspace_id,
    odt.personal_workspace_id,
    odt.amount_cents AS transfer_amount_cents,
    lt.transaction_id AS personal_tx_id,
    lt.workspace_id AS entry_workspace_id,
    ROUND(lt.amount * 100)::bigint AS entry_amount_cents,
    jsonb_typeof(lt.metadata -> 'allocations') AS allocations_json_type,
    lt.metadata -> 'allocations' AS allocations_obj
  FROM owner_draw_transfers odt
  LEFT JOIN ledger_transactions lt
    ON lt.transaction_id = odt.personal_ledger_entry_id
),
parsed_allocations AS (
  SELECT
    pde.transfer_id,
    UPPER(BTRIM(kv.key)) AS bucket_key,
    CASE
      WHEN jsonb_typeof(kv.value) = 'null' THEN NULL
      WHEN jsonb_typeof(kv.value) = 'number'
        THEN ROUND((kv.value::text)::numeric)::bigint
      WHEN jsonb_typeof(kv.value) = 'string'
           AND BTRIM(kv.value #>> '{}') ~ '^[+-]?(\d+(\.\d+)?|\.\d+)$'
        THEN ROUND((BTRIM(kv.value #>> '{}'))::numeric)::bigint
      ELSE NULL
    END AS parsed_cents
  FROM personal_draw_entries pde
  CROSS JOIN LATERAL jsonb_each(
    CASE
      WHEN pde.allocations_json_type = 'object'
        THEN pde.allocations_obj
      ELSE '{}'::jsonb
    END
  ) AS kv(key, value)
  WHERE pde.allocations_json_type = 'object'

  UNION ALL

  SELECT
    pde.transfer_id,
    UPPER(BTRIM(COALESCE(elem->>'bucket_code', elem->>'bucket', ''))) AS bucket_key,
    CASE
      WHEN COALESCE(elem->'amount_cents', elem->'amount') IS NULL
        OR jsonb_typeof(COALESCE(elem->'amount_cents', elem->'amount')) = 'null'
        THEN NULL
      WHEN jsonb_typeof(COALESCE(elem->'amount_cents', elem->'amount')) = 'number'
        THEN ROUND((COALESCE(elem->'amount_cents', elem->'amount')::text)::numeric)::bigint
      WHEN jsonb_typeof(COALESCE(elem->'amount_cents', elem->'amount')) = 'string'
           AND BTRIM(COALESCE(elem->>'amount_cents', elem->>'amount', ''))
             ~ '^[+-]?(\d+(\.\d+)?|\.\d+)$'
        THEN ROUND(
          (BTRIM(COALESCE(elem->>'amount_cents', elem->>'amount', '')))::numeric
        )::bigint
      ELSE NULL
    END AS parsed_cents
  FROM personal_draw_entries pde
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE
      WHEN pde.allocations_json_type = 'array'
        THEN pde.allocations_obj
      ELSE '[]'::jsonb
    END
  ) AS elem
  WHERE pde.allocations_json_type = 'array'
    AND UPPER(BTRIM(COALESCE(elem->>'bucket_code', elem->>'bucket', ''))) <> ''
),
allocation_rollup AS (
  SELECT
    pde.transfer_id,
    pde.executed_at,
    pde.business_workspace_id,
    pde.personal_workspace_id,
    pde.personal_tx_id,
    pde.entry_workspace_id,
    pde.transfer_amount_cents,
    pde.entry_amount_cents,
    pde.allocations_json_type,
    COUNT(pa.bucket_key) AS total_key_count,
    COUNT(pa.bucket_key) FILTER (
      WHERE pa.bucket_key IN ('NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG')
    ) AS valid_bucket_key_count,
    COUNT(DISTINCT pa.bucket_key) FILTER (
      WHERE pa.bucket_key IN ('NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG')
    ) AS distinct_required_bucket_count,
    COUNT(pa.bucket_key) FILTER (
      WHERE pa.bucket_key NOT IN ('NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG')
    ) AS unexpected_key_count,
    COUNT(pa.bucket_key) FILTER (
      WHERE pa.parsed_cents IS NULL
    ) AS unparseable_value_count,
    COALESCE(SUM(pa.parsed_cents), 0) AS allocated_sum_cents,
    STRING_AGG(
      DISTINCT pa.bucket_key,
      ',' ORDER BY pa.bucket_key
    ) AS buckets_present
  FROM personal_draw_entries pde
  LEFT JOIN parsed_allocations pa
    ON pa.transfer_id = pde.transfer_id
  GROUP BY
    pde.transfer_id,
    pde.executed_at,
    pde.business_workspace_id,
    pde.personal_workspace_id,
    pde.personal_tx_id,
    pde.entry_workspace_id,
    pde.transfer_amount_cents,
    pde.entry_amount_cents,
    pde.allocations_json_type
)
SELECT
  transfer_id,
  executed_at,
  business_workspace_id,
  personal_workspace_id,
  personal_tx_id,
  transfer_amount_cents,
  entry_amount_cents,
  allocated_sum_cents,
  (entry_amount_cents - allocated_sum_cents) AS unallocated_delta_cents,
  valid_bucket_key_count,
  distinct_required_bucket_count,
  unexpected_key_count,
  unparseable_value_count,
  allocations_json_type,
  buckets_present,
  CASE
    WHEN personal_tx_id IS NULL THEN 'MISSING_PERSONAL_LEDGER_TX'
    WHEN entry_workspace_id IS DISTINCT FROM personal_workspace_id THEN 'WORKSPACE_MISMATCH'
    WHEN entry_amount_cents IS DISTINCT FROM transfer_amount_cents THEN 'INFLOW_AMOUNT_MISMATCH'
    WHEN allocations_json_type IS NULL
      OR allocations_json_type NOT IN ('object', 'array') THEN 'NON_OBJECT_ALLOCATIONS'
    WHEN unparseable_value_count > 0 THEN 'UNPARSEABLE_BUCKET_AMOUNT'
    WHEN unexpected_key_count > 0 THEN 'UNEXPECTED_BUCKET_KEYS'
    WHEN distinct_required_bucket_count < 6
      OR valid_bucket_key_count < 6 THEN 'MISSING_PERSONAL_BUCKET_KEYS'
    WHEN allocated_sum_cents IS DISTINCT FROM entry_amount_cents THEN 'CENT_ROUNDING_DRIFT'
    ELSE 'OK'
  END AS allocation_status
FROM allocation_rollup
ORDER BY
  CASE
    WHEN personal_tx_id IS NULL
      OR entry_workspace_id IS DISTINCT FROM personal_workspace_id
      OR entry_amount_cents IS DISTINCT FROM transfer_amount_cents
      OR allocations_json_type IS NULL
      OR allocations_json_type NOT IN ('object', 'array')
      OR unparseable_value_count > 0
      OR unexpected_key_count > 0
      OR distinct_required_bucket_count < 6
      OR allocated_sum_cents IS DISTINCT FROM entry_amount_cents
    THEN 0
    ELSE 1
  END,
  executed_at DESC;
