'use strict';

const SQL = `
CREATE SCHEMA IF NOT EXISTS mod_cron;

CREATE TABLE IF NOT EXISTS mod_cron.leases (
  lease_name TEXT PRIMARY KEY,
  owner_token UUID,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mod_cron.runs (
  id BIGSERIAL PRIMARY KEY,
  job TEXT NOT NULL,
  period TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'partial', 'abandoned')),
  owner_token UUID NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS cron_runs_job_period_idx ON mod_cron.runs (job, period);

CREATE TABLE IF NOT EXISTS mod_cron.items (
  item_key TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  period TEXT NOT NULL,
  user_id BIGINT,
  status TEXT NOT NULL,
  run_id BIGINT REFERENCES mod_cron.runs(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mod_cron.email_outbox (
  item_key TEXT PRIMARY KEY REFERENCES mod_cron.items(item_key),
  job TEXT NOT NULL,
  user_id BIGINT NOT NULL,
  reminder_type TEXT NOT NULL,
  month_year VARCHAR(7) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'uncertain', 'review', 'cancelled')),
  payload JSONB,
  attempts INTEGER NOT NULL DEFAULT 0,
  uncertain_since TIMESTAMPTZ,
  provider_id TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS cron_email_outbox_month_idx ON mod_cron.email_outbox (job, month_year);
`;

module.exports = {
  name: 'cron_runs',
  sql: SQL,
  up: async (client) => {
    await client.query('BEGIN');
    try {
      await client.query(SQL);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
};
