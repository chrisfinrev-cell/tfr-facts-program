/**
 * Add affiliates.name and seed T-Dagsis LLC as the master-node affiliate.
 * Empty-DB safe: create thin affiliates table if schema.sql was never applied.
 */
module.exports = {
  name: 'affiliates_name_and_tdagsis_master_node',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS affiliates (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        is_master_node BOOLEAN NOT NULL DEFAULT FALSE,
        orphans_assigned_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      ALTER TABLE affiliates
        ADD COLUMN IF NOT EXISTS name VARCHAR(255)
    `);

    await client.query(`
      INSERT INTO affiliates (id, name, is_master_node, created_at)
      VALUES (1, 'T-Dagsis LLC', true, NOW())
      ON CONFLICT (id) DO UPDATE
      SET is_master_node = true, name = 'T-Dagsis LLC'
    `);
  }
};
