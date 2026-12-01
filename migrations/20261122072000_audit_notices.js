/**
 * Tracks when monthly audit notices were dispatched (starts 24h hiatus grace window).
 */
module.exports = {
  name: 'audit_notices',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS audit_notices (
        id BIGSERIAL PRIMARY KEY,
        target_audit_month CHAR(7) NOT NULL,
        sent_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        channel TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_audit_notices_month_sent
        ON audit_notices (target_audit_month, sent_at_utc DESC)
    `);
  }
};
