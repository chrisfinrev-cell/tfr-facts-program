/**
 * Mark people who already claimed a shared "100" code so the affiliate
 * tree can show The 100 badge after they activate.
 */
module.exports = {
  name: 'disclosure_badge_backfill',
  up: async (client) => {
    const invites = await client.query(`SELECT to_regclass('public.beta_invites') AS t`);
    if (invites.rows[0] && invites.rows[0].t) {
      await client.query(`
        UPDATE users u
        SET invite_metadata = COALESCE(u.invite_metadata, '{}'::jsonb)
          || jsonb_build_object('pool', 'admin', 'letter', 'hundred')
        FROM beta_invites b
        WHERE b.claimed_by_user_id = u.id
          AND COALESCE(b.recipient_metadata->>'pool', '') = 'admin'
          AND COALESCE(u.invite_metadata->>'pool', '') <> 'admin'
      `);
    }
    const codes = await client.query(`SELECT to_regclass('public.invite_codes') AS t`);
    if (codes.rows[0] && codes.rows[0].t) {
      await client.query(`
        UPDATE users u
        SET invite_metadata = COALESCE(u.invite_metadata, '{}'::jsonb)
          || jsonb_build_object('pool', 'admin', 'letter', 'hundred')
        FROM invite_codes c
        WHERE c.status = 'USED'
          AND c.used_by = u.id::text
          AND COALESCE(u.invite_metadata->>'pool', '') <> 'admin'
      `);
    }
  }
};
