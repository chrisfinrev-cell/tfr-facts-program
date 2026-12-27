'use strict';

// Additive columns and unique indexes for Business deposits, Owner's Draw, and reversals.
const SQL = `
ALTER TABLE public.ledger_transactions
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128),
  ADD COLUMN IF NOT EXISTS idempotency_request JSONB,
  ADD COLUMN IF NOT EXISTS reverses_transaction_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_user_idempotency_key
  ON public.ledger_transactions (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_reverses_transaction
  ON public.ledger_transactions (reverses_transaction_id)
  WHERE reverses_transaction_id IS NOT NULL;
`;

module.exports = {
  name: 'workspace_deposit_and_draw_idempotency',
  up: async (client) => {
    await client.query(SQL);
  }
};
