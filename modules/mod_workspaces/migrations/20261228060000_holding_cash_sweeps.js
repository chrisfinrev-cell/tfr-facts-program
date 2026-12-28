'use strict';

// Manual holding company cash sweep rules and runs. Each swept amount is an
// existing intercompany transfer, so balances and rollups count it once.
const SQL = `
CREATE TABLE IF NOT EXISTS public.holding_sweep_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id INTEGER NOT NULL REFERENCES public.users(id),
  holding_workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  subsidiary_workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  bucket VARCHAR(10) NOT NULL DEFAULT 'RES' CHECK (bucket IN ('RES', 'NEC')),
  retain_cents BIGINT NOT NULL DEFAULT 0 CHECK (retain_cents >= 0 AND retain_cents <= 999999999999),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT holding_sweep_rules_distinct_workspaces CHECK (holding_workspace_id <> subsidiary_workspace_id),
  CONSTRAINT holding_sweep_rules_subsidiary_key UNIQUE (holding_workspace_id, subsidiary_workspace_id)
);

CREATE INDEX IF NOT EXISTS idx_holding_sweep_rules_owner
  ON public.holding_sweep_rules (owner_user_id);

CREATE INDEX IF NOT EXISTS idx_holding_sweep_rules_subsidiary
  ON public.holding_sweep_rules (subsidiary_workspace_id);

CREATE TABLE IF NOT EXISTS public.holding_sweep_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id INTEGER NOT NULL REFERENCES public.users(id),
  holding_workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  total_cents BIGINT NOT NULL CHECK (total_cents > 0),
  item_count INTEGER NOT NULL CHECK (item_count > 0 AND item_count <= 25),
  idempotency_key VARCHAR(128) NOT NULL,
  memo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT holding_sweep_runs_owner_key UNIQUE (owner_user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_holding_sweep_runs_holding
  ON public.holding_sweep_runs (holding_workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.holding_sweep_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sweep_id UUID NOT NULL REFERENCES public.holding_sweep_runs(id),
  owner_user_id INTEGER NOT NULL REFERENCES public.users(id),
  subsidiary_workspace_id UUID NOT NULL REFERENCES public.workspaces(id),
  transfer_id UUID NOT NULL UNIQUE REFERENCES public.intercompany_transfers(id),
  bucket VARCHAR(10) NOT NULL CHECK (bucket IN ('RES', 'NEC')),
  available_cents BIGINT NOT NULL CHECK (available_cents > 0),
  retain_cents BIGINT NOT NULL CHECK (retain_cents >= 0 AND retain_cents <= 999999999999),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 999999999999),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT holding_sweep_items_within_available CHECK (amount_cents <= available_cents - retain_cents),
  CONSTRAINT holding_sweep_items_subsidiary_key UNIQUE (sweep_id, subsidiary_workspace_id)
);

CREATE INDEX IF NOT EXISTS idx_holding_sweep_items_owner
  ON public.holding_sweep_items (owner_user_id);

CREATE INDEX IF NOT EXISTS idx_holding_sweep_items_subsidiary
  ON public.holding_sweep_items (subsidiary_workspace_id);
`;

module.exports = {
  name: 'holding_cash_sweeps',
  up: async (client) => {
    await client.query(SQL);
  }
};
