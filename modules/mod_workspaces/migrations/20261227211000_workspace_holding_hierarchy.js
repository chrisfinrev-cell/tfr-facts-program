'use strict';

// Adds a one-level Business holding hierarchy. All new columns are nullable.
const SQL = `
DO $migration$
BEGIN
  ALTER TABLE public.workspaces
    ADD COLUMN IF NOT EXISTS holding_tier VARCHAR(32),
    ADD COLUMN IF NOT EXISTS holding_status VARCHAR(16),
    ADD COLUMN IF NOT EXISTS parent_workspace_id UUID,
    ADD COLUMN IF NOT EXISTS max_child_workspaces INTEGER,
    ADD COLUMN IF NOT EXISTS is_subsidiary BOOLEAN;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.workspaces'::regclass
       AND conname = 'workspaces_parent_workspace_fk'
  ) THEN
    ALTER TABLE public.workspaces
      ADD CONSTRAINT workspaces_parent_workspace_fk
      FOREIGN KEY (parent_workspace_id) REFERENCES public.workspaces(id) ON DELETE NO ACTION;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.workspaces'::regclass
       AND conname = 'workspaces_holding_hierarchy_check'
  ) THEN
    ALTER TABLE public.workspaces
      ADD CONSTRAINT workspaces_holding_hierarchy_check CHECK (
        (holding_tier IS NULL OR (holding_tier = 'business_holding' AND kind = 'BUSINESS'))
        AND (
          (holding_tier IS NULL AND holding_status IS NULL AND max_child_workspaces IS NULL)
          OR
          (holding_tier IS NOT NULL AND holding_status IS NOT NULL
           AND holding_status IN ('ACTIVE', 'CANCELLED')
           AND max_child_workspaces IS NOT NULL
           AND max_child_workspaces BETWEEN 0 AND 25)
        )
        AND (is_subsidiary IS NOT TRUE OR (kind = 'BUSINESS' AND holding_tier IS NULL))
        AND (
          parent_workspace_id IS NULL
          OR (parent_workspace_id <> id AND is_subsidiary IS TRUE)
        )
      );
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_owner_personal_unique
    ON public.workspaces (owner_user_id)
    WHERE kind = 'PERSONAL';

  CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_owner_primary_business_unique
    ON public.workspaces (owner_user_id)
    WHERE kind = 'BUSINESS' AND is_subsidiary IS NOT TRUE;

  CREATE INDEX IF NOT EXISTS idx_workspaces_parent_workspace
    ON public.workspaces (parent_workspace_id)
    WHERE parent_workspace_id IS NOT NULL;

  DROP INDEX IF EXISTS public.idx_workspaces_owner_kind_unique;
END
$migration$;
`;

module.exports = {
  name: 'workspace_holding_hierarchy',
  up: async (client) => {
    await client.query(SQL);
  }
};
