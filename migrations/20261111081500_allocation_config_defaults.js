/**
 * Create allocation_config (and related tables if missing) and seed FACTS defaults.
 * Fixes income POST: relation "allocation_config" does not exist.
 */
module.exports = {
  name: 'allocation_config_defaults',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS allocation_config (
        category_id INTEGER PRIMARY KEY REFERENCES categories(id) ON DELETE CASCADE,
        percentage NUMERIC(6, 2) NOT NULL DEFAULT 0
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS permanent_allocations (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
        percentage NUMERIC(6, 2) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, category_id)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS user_allocations (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
        percentage NUMERIC(6, 2) NOT NULL DEFAULT 0,
        is_temporary BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, category_id, is_temporary)
      )
    `);

    const defaults = [
      ['necessities', 50],
      ['reserve', 10],
      ['velocity', 10],
      ['lifestyle', 10],
      ['growth', 10],
      ['legacy', 10]
    ];

    for (const [slug, pct] of defaults) {
      await client.query(
        `INSERT INTO allocation_config (category_id, percentage)
         SELECT id, $2 FROM categories WHERE LOWER(slug) = $1
         ON CONFLICT (category_id) DO NOTHING`,
        [slug, pct]
      );
    }
  }
};
