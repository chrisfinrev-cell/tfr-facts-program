'use strict';

const assert = require('assert');
const {
  generateInviteCodes,
  formatInviteCode,
  findInviteCode,
  findActiveInviteCode,
  redeemInviteCode,
  listActiveInviteCodes,
  ensureSharedInvitePool,
  createMasterAdminCode,
  inviteIsClaimed,
  inviteStatus,
  INVITE_CODE_PREFIX,
  INVALID_INVITE_ERROR
} = require('../lib/inviteCodes');

function memoryDb() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async query(sql, params) {
      const text = String(sql);
      if (/CREATE TABLE IF NOT EXISTS invite_codes/i.test(text) || /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(text)) {
        return { rows: [] };
      }
      if (/INSERT INTO invite_codes/i.test(text)) {
        const code = params[0];
        const createdBy = params[1];
        if (rows.some((row) => String(row.code).toUpperCase() === String(code).toUpperCase())) {
          const err = new Error('duplicate');
          err.code = '23505';
          throw err;
        }
        const row = {
          id: nextId++,
          code,
          status: 'ACTIVE',
          created_by: createdBy,
          used_by: null,
          created_at: new Date(),
          used_at: null
        };
        rows.push(row);
        return { rows: [row] };
      }
      if (/SELECT COUNT\(\*\)::int AS n FROM invite_codes WHERE status = 'ACTIVE'/i.test(text)) {
        return { rows: [{ n: rows.filter((row) => row.status === 'ACTIVE' && (!text.includes("LIKE 'P100-%'") || row.code.startsWith('P100-'))).length }] };
      }
      if (/FROM invite_codes[\s\S]*WHERE UPPER\(code\) = \$1/i.test(text) && /UPDATE/i.test(text) === false) {
        const match = rows.find((row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase());
        return { rows: match ? [match] : [] };
      }
      if (/UPDATE invite_codes/i.test(text)) {
        const match = rows.find(
          (row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase() && row.status === 'ACTIVE'
        );
        if (!match) return { rows: [] };
        match.status = 'USED';
        match.used_by = params[1];
        match.used_at = new Date();
        return { rows: [match] };
      }
      if (/FROM invite_codes/i.test(text) && /(?:WHERE|AND) status = \$1/i.test(text)) {
        return { rows: rows.filter((row) => row.status === params[0] && (!text.includes("LIKE 'P100-%'") || row.code.startsWith('P100-'))) };
      }
      if (/FROM invite_codes/i.test(text)) {
        return { rows: rows.filter((row) => !text.includes("LIKE 'P100-%'") || row.code.startsWith('P100-')) };
      }
      return { rows: [] };
    }
  };
}

async function main() {
  const sample = formatInviteCode();
  assert.strictEqual(INVITE_CODE_PREFIX, 'P100');
  assert.ok(new RegExp(`^${INVITE_CODE_PREFIX}-[A-Z0-9]{4}-[A-Z0-9]{4}$`).test(sample), sample);

  assert.strictEqual(inviteIsClaimed({ claimed_by_user_id: null, uses_count: 0, max_uses: 1 }), false);
  assert.strictEqual(inviteIsClaimed({ claimed_by_user_id: 12, uses_count: 0, max_uses: 1 }), true);
  assert.strictEqual(inviteIsClaimed({ claimed_by_user_id: null, uses_count: 1, max_uses: 1 }), true);
  assert.strictEqual(inviteStatus({ claimed_by_user_id: null, uses_count: 1, max_uses: 1, sent_to_email: 'ada@example.com' }), 'signed_up');
  assert.strictEqual(inviteStatus({ claimed_by_user_id: null, uses_count: 0, max_uses: 1, sent_to_email: 'ada@example.com' }), 'assigned');
  assert.strictEqual(inviteStatus({ claimed_by_user_id: null, uses_count: 0, max_uses: 1 }), 'available');

  const db = memoryDb();
  await assert.rejects(generateInviteCodes(db, 1, 'FIN-REV', 'admin@factsmoney.com'), /reserved for the official launch/);
  assert.strictEqual(db.rows.length, 0);
  const batch = await generateInviteCodes(db, 100, undefined, 'admin@factsmoney.com');
  assert.strictEqual(batch.length, 100);
  const unique = new Set(batch.map((row) => row.code));
  assert.strictEqual(unique.size, 100);
  batch.forEach((row) => {
    assert.ok(/^P100-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(row.code), row.code);
    assert.strictEqual(row.status, 'ACTIVE');
    assert.strictEqual(row.createdBy, 'admin@factsmoney.com');
    assert.strictEqual(row.usedBy, null);
  });

  const secondAdmin = await ensureSharedInvitePool(db, 'other-admin@factsmoney.com');
  assert.strictEqual(secondAdmin.created.length, 0);
  assert.strictEqual(secondAdmin.codes.filter((row) => row.status === 'ACTIVE').length, 100);

  const code = batch[0].code;
  const found = await findActiveInviteCode(db, code.toLowerCase());
  assert.ok(found);
  assert.strictEqual(found.code, code);

  const redeemed = await redeemInviteCode(db, code, '42');
  assert.strictEqual(redeemed.status, 'USED');
  assert.strictEqual(redeemed.usedBy, '42');
  assert.ok(redeemed.usedAt);

  const reused = await findActiveInviteCode(db, code);
  assert.strictEqual(reused, null);
  const usedRow = await findInviteCode(db, code);
  assert.strictEqual(usedRow.status, 'USED');
  assert.strictEqual(INVALID_INVITE_ERROR, 'Invalid or already used invite code.');

  const twice = await redeemInviteCode(db, code, '99');
  assert.strictEqual(twice, null);

  const active = await listActiveInviteCodes(db);
  assert.strictEqual(active.length, 99);
  assert.ok(active.every((row) => row.status === 'ACTIVE'));

  const topped = await ensureSharedInvitePool(db, 'admin@factsmoney.com');
  assert.strictEqual(topped.created.length, 1);
  assert.strictEqual(topped.codes.filter((row) => row.status === 'ACTIVE').length, 100);

  db.rows.push({
    id: 1000,
    code: 'FIN-REV-ABCD-2345',
    status: 'ACTIVE',
    created_by: 'admin',
    used_by: null,
    created_at: new Date(),
    used_at: null
  });
  const launchRow = db.rows[db.rows.length - 1];
  const launchBefore = { ...launchRow };
  assert.strictEqual(await findInviteCode(db, 'fin-rev-abcd-2345'), null);
  assert.strictEqual(await findActiveInviteCode(db, 'fin-rev-abcd-2345'), null);
  assert.strictEqual(await redeemInviteCode(db, launchRow.code, '43'), null);
  assert.ok((await listActiveInviteCodes(db)).every((row) => row.code.startsWith('P100-')));
  await redeemInviteCode(db, batch[1].code, '44');
  const separated = await ensureSharedInvitePool(db, 'admin@factsmoney.com');
  assert.strictEqual(separated.created.length, 1);
  assert.ok(separated.created[0].code.startsWith('P100-'));
  assert.ok(separated.codes.every((row) => row.code.startsWith('P100-')));
  assert.deepStrictEqual(launchRow, launchBefore);

  db.rows.find((row) => row.code === batch[2].code).assigned_name = 'Name Only';
  db.rows.find((row) => row.code === batch[3].code).assigned_email = 'assigned@example.com';
  const assignedPool = await ensureSharedInvitePool(db, 'admin@factsmoney.com');
  assert.strictEqual(assignedPool.codes.find((row) => row.code === batch[2].code).assignedName, 'Name Only');
  assert.strictEqual(assignedPool.codes.find((row) => row.code === batch[2].code).assignedEmail, null);
  assert.strictEqual(assignedPool.codes.find((row) => row.code === batch[3].code).assignedEmail, 'assigned@example.com');
  assert.ok(assignedPool.codes.every((row) => row.code.startsWith('P100-')));

  const masterRows = [];
  const masterDb = {
    async query(sql, params) {
      if (/CREATE TABLE|CREATE UNIQUE INDEX|ALTER TABLE|beta_invites|beta_referral|invite_codes/i.test(sql) && !/INSERT INTO beta_codes|UPDATE beta_codes|FROM beta_codes/i.test(sql)) {
        return { rows: [] };
      }
      if (/FROM beta_codes/i.test(sql) && /WHERE UPPER\(code\)/i.test(sql)) {
        const hit = masterRows.find((row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase());
        return { rows: hit ? [hit] : [] };
      }
      if (/UPDATE beta_codes/i.test(sql)) {
        const row = masterRows.find((item) => item.id === params[0]);
        row.max_uses += params[1];
        return { rows: [row] };
      }
      if (/INSERT INTO beta_codes/i.test(sql)) {
        const row = {
          id: masterRows.length + 1,
          code: params[0],
          max_uses: params[1],
          uses_count: 0,
          created_at: new Date(),
          created_by: params[2],
          created_by_user_id: params[3],
          name: params[4]
        };
        masterRows.push(row);
        return { rows: [row] };
      }
      return { rows: [] };
    }
  };
  const master = await createMasterAdminCode(masterDb, {
    code: 'vip-founder-2026',
    maxUses: 5,
    createdBy: 'admin@factsmoney.com',
    createdByUserId: 1
  });
  assert.strictEqual(master.code, 'VIP-FOUNDER-2026');
  assert.strictEqual(master.max_uses, 5);
  assert.strictEqual(master.created, true);
  const again = await createMasterAdminCode(masterDb, { codeName: 'VIP-FOUNDER-2026', maxUses: 3 });
  assert.strictEqual(again.created, false);
  assert.strictEqual(again.max_uses, 8);

  console.log('invite code checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
