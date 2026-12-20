'use strict';

module.exports = {
  name: 'missed_payment_warning_columns',
  up: async (client) => {
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_due_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_warning_1_sent_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_warning_2_sent_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS missed_payment_warning_3_sent_at TIMESTAMPTZ`);
  }
};
