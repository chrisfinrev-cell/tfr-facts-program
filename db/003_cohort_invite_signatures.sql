-- Founder (10) and Prime 100 (100) invite codes and signed agreements.
-- Signing is required before seat lock, onboarding completion, and referral links.

CREATE TABLE IF NOT EXISTS cohort_invites (
  id BIGSERIAL PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  cohort_type VARCHAR(16) NOT NULL CHECK (cohort_type IN ('FOUNDER', 'PRIME100')),
  invited_name VARCHAR(255),
  invited_email VARCHAR(255) NOT NULL,
  invited_by_user_id BIGINT REFERENCES users(id),
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CLAIMED', 'SIGNED', 'EXPIRED', 'REVOKED')),
  welcome_letter_version VARCHAR(32) NOT NULL DEFAULT '2026-12-v4',
  agreement_version VARCHAR(32) NOT NULL DEFAULT '2026-12-v4',
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  signed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_cohort_invites_cohort_status
  ON cohort_invites (cohort_type, status);

CREATE INDEX IF NOT EXISTS idx_cohort_invites_email_pending
  ON cohort_invites (LOWER(invited_email), cohort_type)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS cohort_agreements_signed (
  id BIGSERIAL PRIMARY KEY,
  invite_id BIGINT NOT NULL REFERENCES cohort_invites(id),
  user_id BIGINT REFERENCES users(id),
  cohort_type VARCHAR(16) NOT NULL CHECK (cohort_type IN ('FOUNDER', 'PRIME100')),
  full_legal_name VARCHAR(255) NOT NULL,
  signer_email VARCHAR(255) NOT NULL,
  matrix_or_wallet_ref VARCHAR(255),
  agreement_version VARCHAR(32) NOT NULL,
  agreement_text TEXT NOT NULL,
  signature_text VARCHAR(255) NOT NULL,
  accepted_terms BOOLEAN NOT NULL DEFAULT TRUE,
  accepted_audit_forfeiture BOOLEAN NOT NULL DEFAULT TRUE,
  accepted_team_retention BOOLEAN NOT NULL DEFAULT TRUE,
  accepted_automode_fee_carveout BOOLEAN NOT NULL DEFAULT TRUE,
  ip_address VARCHAR(64),
  user_agent TEXT,
  owner_copy_sent_at TIMESTAMPTZ,
  signer_copy_sent_at TIMESTAMPTZ,
  signed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cohort_signed_email
  ON cohort_agreements_signed (signer_email, cohort_type);

CREATE INDEX IF NOT EXISTS idx_cohort_signed_user_id
  ON cohort_agreements_signed (user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cohort_signed_invite_uidx
  ON cohort_agreements_signed (invite_id);
