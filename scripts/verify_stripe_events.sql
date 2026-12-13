-- Read-only Stripe webhook idempotency audit (PR #59).
-- FACTS: processed_stripe_events(event_id PK, event_type, status, processed_at).
-- Duplicate check is defensive (PK should already prevent duplicates).
-- Usage:
--   psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_stripe_events.sql

WITH duplicate_check AS (
  SELECT
    event_id,
    COUNT(*) AS occurrence_count
  FROM processed_stripe_events
  GROUP BY event_id
  HAVING COUNT(*) > 1
)
SELECT
  (SELECT COUNT(*) FROM processed_stripe_events) AS total_processed_events,
  (SELECT COUNT(*) FROM duplicate_check) AS duplicate_event_id_count,
  COALESCE(
    (
      SELECT json_agg(
        json_build_object(
          'event_type', event_type,
          'event_count', event_count,
          'latest_processed_at', latest_processed_at
        )
        ORDER BY event_count DESC, event_type ASC
      )
      FROM (
        SELECT
          event_type,
          COUNT(*) AS event_count,
          MAX(processed_at) AS latest_processed_at
        FROM processed_stripe_events
        GROUP BY event_type
      ) grouped_types
    ),
    '[]'::json
  ) AS summary_by_event_type;

SELECT
  event_id,
  event_type,
  status,
  processed_at,
  CASE
    WHEN event_id IN (SELECT event_id FROM duplicate_check) THEN 'DUPLICATE_EVENT_ID'
    ELSE 'OK'
  END AS idempotency_status
FROM processed_stripe_events
ORDER BY processed_at DESC
LIMIT 50;
