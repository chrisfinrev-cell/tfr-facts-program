-- SMS opt-in / E.164 / active subscription-waiver audit flags.
-- Surfaces users who are SMS opted-in, missing phone_e164, or hold an active waiver.

SELECT
  u.id AS user_id,
  u.email,
  u.phone_e164,
  COALESCE(u.sms_courtesy_opt_in, FALSE) AS sms_courtesy_opt_in,
  u.sms_courtesy_opted_in_at_utc,
  u.terms_accepted_at_utc,
  COALESCE(gp.cohort_code, 'NONE') AS cohort_code,
  COALESCE(gp.has_subscription_waiver, FALSE) AS has_subscription_waiver,
  COALESCE(gp.waiver_revoked_permanently, FALSE) AS waiver_revoked_permanently,
  COALESCE(gp.strike_count, 0) AS strike_count,
  COALESCE(gp.auto_mode_utility_fee_cents, 1000) AS auto_mode_utility_fee_cents,
  COALESCE(gp.auto_mode_fee_waived, FALSE) AS auto_mode_fee_waived,
  ARRAY_REMOVE(
    ARRAY[
      CASE WHEN COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE THEN 'SMS_OPT_IN_ENABLED' END,
      CASE WHEN NULLIF(TRIM(COALESCE(u.phone_e164, '')), '') IS NULL THEN 'MISSING_E164_PHONE' END,
      CASE
        WHEN COALESCE(gp.has_subscription_waiver, FALSE) = TRUE
         AND COALESCE(gp.waiver_revoked_permanently, FALSE) = FALSE
        THEN 'ACTIVE_SUBSCRIPTION_WAIVER'
      END
    ],
    NULL
  ) AS audit_flags
FROM users u
LEFT JOIN user_governance_profiles gp
  ON gp.user_id = u.id
WHERE
  COALESCE(u.sms_courtesy_opt_in, FALSE) = TRUE
  OR NULLIF(TRIM(COALESCE(u.phone_e164, '')), '') IS NULL
  OR (
    COALESCE(gp.has_subscription_waiver, FALSE) = TRUE
    AND COALESCE(gp.waiver_revoked_permanently, FALSE) = FALSE
  )
ORDER BY
  u.id ASC;
