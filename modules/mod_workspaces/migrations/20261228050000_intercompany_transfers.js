'use strict';

// Records paired intercompany transfers between Business workspaces in one holding group.
const SQL = `
CREATE TABLE IF NOT EXISTS public.intercompany_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id INTEGER NOT NULL REFERENCES public.users(id),
  holding_workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  from_workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  to_workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 999999999999),
  bucket VARCHAR(10) NOT NULL DEFAULT 'NEC' CHECK (bucket IN ('NEC', 'VEL', 'RES', 'GRO', 'LIF')),
  from_ledger_entry_id UUID NOT NULL UNIQUE,
  to_ledger_entry_id UUID NOT NULL UNIQUE,
  idempotency_key VARCHAR(128) NOT NULL,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT intercompany_transfers_distinct_workspaces CHECK (from_workspace_id <> to_workspace_id),
  CONSTRAINT intercompany_transfers_distinct_entries CHECK (from_ledger_entry_id <> to_ledger_entry_id),
  CONSTRAINT intercompany_transfers_owner_key UNIQUE (owner_user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_intercompany_transfers_holding
  ON public.intercompany_transfers (holding_workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_intercompany_transfers_from
  ON public.intercompany_transfers (from_workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_intercompany_transfers_to
  ON public.intercompany_transfers (to_workspace_id, created_at DESC);
`;

module.exports = {
  name: 'intercompany_transfers',
  up: async (client) => {
    await client.query(SQL);
  }
};
