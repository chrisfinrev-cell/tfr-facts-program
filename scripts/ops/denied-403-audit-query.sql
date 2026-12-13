-- Ops: recent cross-workspace DENIED_403 events (FACTS-adapted).
-- Source draft used outcome/target_workspace_id; FACTS stores action + attempted_workspace_id.
-- actor_user_id / workspace_owner_user_id are INTEGER (users.id).

SELECT
  a.created_at,
  a.action AS outcome,
  a.request_path,
  a.metadata ->> 'http_method' AS http_method,
  actor.id AS actor_user_id,
  actor.email AS actor_email,
  w.id AS target_workspace_id,
  w.name AS target_workspace_name,
  w.kind AS target_workspace_kind,
  owner.id AS workspace_owner_user_id,
  owner.email AS workspace_owner_email,
  a.ip_address
FROM workspace_access_audit_logs a
JOIN users actor ON actor.id = a.actor_user_id
LEFT JOIN workspaces w ON w.id = a.attempted_workspace_id
LEFT JOIN users owner ON owner.id = a.workspace_owner_user_id
WHERE a.action = 'DENIED_403'
ORDER BY a.created_at DESC
LIMIT 100;
