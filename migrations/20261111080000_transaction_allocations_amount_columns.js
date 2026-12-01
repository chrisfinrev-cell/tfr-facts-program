/**
 * Ensure transaction_allocations can store split dollar amounts.
 * Lean Neon schemas only had amount_cents; older route code wrote `amount`.
 * Also backfills amount <-> amount_cents and optional bucket_slug.
 */
module.exports = {
  name: 'transaction_allocations_amount_columns',
  up: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS transaction_allocations (
        id SERIAL PRIMARY KEY,
        transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
        category_id INTEGER REFERENCES categories(id),
        percentage NUMERIC(8, 2),
        amount_cents INTEGER,
        amount NUMERIC(12, 2),
        bucket_slug TEXT
      )
    `);

    await client.query(`
      ALTER TABLE transaction_allocations
        ADD COLUMN IF NOT EXISTS transaction_id INTEGER,
        ADD COLUMN IF NOT EXISTS category_id INTEGER,
        ADD COLUMN IF NOT EXISTS percentage NUMERIC(8, 2),
        ADD COLUMN IF NOT EXISTS amount_cents INTEGER,
        ADD COLUMN IF NOT EXISTS amount NUMERIC(12, 2),
        ADD COLUMN IF NOT EXISTS bucket_slug TEXT
    `);

    // Keep both money representations in sync when one side is missing
    await client.query(`
      UPDATE transaction_allocations
         SET amount = ROUND(amount_cents / 100.0, 2)
       WHERE amount IS NULL
         AND amount_cents IS NOT NULL
    `);

    await client.query(`
      UPDATE transaction_allocations
         SET amount_cents = ROUND(amount * 100)::INTEGER
       WHERE amount_cents IS NULL
         AND amount IS NOT NULL
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS transaction_allocations_txn_idx
        ON transaction_allocations (transaction_id)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS transaction_allocations_category_idx
        ON transaction_allocations (category_id)
    `);
  }
};
