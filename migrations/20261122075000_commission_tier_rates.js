/**
 * Canonical 5-tier commission rates: 16% / 8% / 4% / 2% / 1% = 31%.
 * Auto Mode $10 utility fee is never commissionable (enforced in app logic, not this table).
 */
module.exports = {
  name: 'commission_tier_rates',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS commission_tier_rates (
        tier_level SMALLINT PRIMARY KEY CHECK (tier_level BETWEEN 1 AND 5),
        rate NUMERIC(6, 4) NOT NULL CHECK (rate > 0 AND rate <= 0.3100),
        label TEXT,
        updated_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      INSERT INTO commission_tier_rates (tier_level, rate, label)
      VALUES
        (1, 0.1600, 'Tier 1 — Direct'),
        (2, 0.0800, 'Tier 2'),
        (3, 0.0400, 'Tier 3'),
        (4, 0.0200, 'Tier 4'),
        (5, 0.0100, 'Tier 5')
      ON CONFLICT (tier_level) DO UPDATE
      SET
        rate = EXCLUDED.rate,
        label = EXCLUDED.label,
        updated_at_utc = NOW()
    `);

    const sumRes = await client.query(`
      SELECT SUM(rate)::numeric(6,4) AS total FROM commission_tier_rates
    `);
    const total = Number(sumRes.rows[0]?.total);
    if (total !== 0.31) {
      throw new Error(
        `commission_tier_rates sum must be 0.3100, got ${sumRes.rows[0]?.total}`
      );
    }
  }
};
