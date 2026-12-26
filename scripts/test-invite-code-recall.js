'use strict';

const assert = require('assert');
const {
  generateInviteCodes,
  assignInviteCodeRecipient,
  recallAssignedInviteCode,
  recallAssignedFounderCode,
  redeemInviteCode,
  findInviteCode
} = require('../lib/inviteCodes');

function inviteMemoryDb() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    async query(sql, params) {
      const text = String(sql);
      if (/CREATE TABLE IF NOT EXISTS invite_codes/i.test(text) || /CREATE (UNIQUE )?INDEX IF NOT EXISTS/i.test(text) || /ALTER TABLE invite_codes/i.test(text)) {
        return { rows: [] };
      }
      if (/INSERT INTO invite_codes/i.test(text)) {
        const row = {
          id: nextId++,
          code: params[0],
          status: 'ACTIVE',
          created_by: params[1],
          used_by: null,
          created_at: new Date(),
          used_at: null,
          assigned_name: null,
          assigned_email: null,
          assigned_at: null
        };
        rows.push(row);
        return { rows: [row] };
      }
      if (/FROM invite_codes/i.test(text) && /WHERE UPPER\(code\) = \$1/i.test(text) && !/UPDATE/i.test(text)) {
        const match = rows.find((row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase());
        return { rows: match ? [match] : [] };
      }
      if (/UPDATE invite_codes/i.test(text) && /assigned_email = \$3/i.test(text)) {
        const match = rows.find((row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase() && row.status === 'ACTIVE');
        if (!match) return { rows: [] };
        if (match.assigned_email && String(match.assigned_email).toLowerCase() !== String(params[2]).toLowerCase()) {
          return { rows: [] };
        }
        match.assigned_name = params[1] || match.assigned_name;
        match.assigned_email = params[2];
        match.assigned_at = match.assigned_at || new Date();
        return { rows: [match] };
      }
      if (/UPDATE invite_codes/i.test(text) && /assigned_email = NULL/i.test(text)) {
        const match = rows.find((row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase() && row.status === 'ACTIVE');
        if (!match) return { rows: [] };
        match.assigned_name = null;
        match.assigned_email = null;
        match.assigned_at = null;
        return { rows: [match] };
      }
      if (/UPDATE invite_codes/i.test(text) && /status = 'USED'/i.test(text)) {
        const match = rows.find((row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase() && row.status === 'ACTIVE');
        if (!match) return { rows: [] };
        match.status = 'USED';
        match.used_by = params[1];
        match.used_at = new Date();
        return { rows: [match] };
      }
      return { rows: [] };
    }
  };
}

function founderMemoryDb(seed) {
  const rows = seed.map((row) => ({ ...row }));
  return {
    rows,
    async query(sql, params) {
      const text = String(sql);
      if (/CREATE TABLE|ALTER TABLE|CREATE (UNIQUE )?INDEX/i.test(text)) return { rows: [] };
      if (/FROM beta_invites/i.test(text) && /WHERE UPPER\(code\) = \$1/i.test(text) && !/UPDATE/i.test(text)) {
        const match = rows.find((row) => String(row.code).toUpperCase() === String(params[0]).toUpperCase());
        return { rows: match ? [match] : [] };
      }
      if (/UPDATE beta_invites/i.test(text) && /sent_to_email = NULL/i.test(text)) {
        const match = rows.find((row) => Number(row.id) === Number(params[0]) && !row.claimed_by_user_id && Number(row.uses_count) < Number(row.max_uses));
        if (!match) return { rows: [] };
        match.sent_to_name = null;
        match.sent_to_email = null;
        return { rows: [match] };
      }
      return { rows: [] };
    }
  };
}

async function main() {
  const db = inviteMemoryDb();
  const batch = await generateInviteCodes(db, 2, undefined, 'admin@factsmoney.com');
  batch.forEach((row) => assert.ok(/^P100-/.test(row.code), row.code));
  const code = batch[0].code;

  db.rows.push({
    id: 1000,
    code: 'FIN-REV-ABCD-2345',
    status: 'ACTIVE',
    created_by: 'admin',
    used_by: null,
    created_at: new Date(),
    used_at: null,
    assigned_name: null,
    assigned_email: null,
    assigned_at: null
  });
  const launch = 'FIN-REV-ABCD-2345';
  const launchRow = db.rows[db.rows.length - 1];
  let launchBefore = { ...launchRow };
  assert.strictEqual((await assignInviteCodeRecipient(db, launch, { name: 'Launch', email: 'launch@example.com' })).ok, false);
  assert.strictEqual((await recallAssignedInviteCode(db, launch)).ok, false);
  assert.strictEqual(await redeemInviteCode(db, launch, '30'), null);
  assert.deepStrictEqual(launchRow, launchBefore);
  launchRow.assigned_email = 'launch@example.com';
  launchBefore = { ...launchRow };
  assert.strictEqual((await recallAssignedInviteCode(db, launch)).ok, false);
  assert.deepStrictEqual(launchRow, launchBefore);

  const assigned = await assignInviteCodeRecipient(db, code, { name: 'Ada', email: 'ada@example.com' });
  assert.strictEqual(assigned.ok, true);
  assert.strictEqual(assigned.invite.assignedEmail, 'ada@example.com');

  const recalled = await recallAssignedInviteCode(db, code);
  assert.strictEqual(recalled.ok, true);
  assert.strictEqual(recalled.previousEmail, 'ada@example.com');
  const after = await findInviteCode(db, code);
  assert.strictEqual(after.status, 'ACTIVE');
  assert.strictEqual(after.assignedEmail, null);
  assert.strictEqual(after.usedBy, null);

  const reassigned = await assignInviteCodeRecipient(db, code, { name: 'Bea', email: 'bea@example.com' });
  assert.strictEqual(reassigned.ok, true);
  assert.strictEqual(reassigned.invite.assignedEmail, 'bea@example.com');

  const redeemed = await redeemInviteCode(db, code, '31');
  assert.strictEqual(redeemed.status, 'USED');
  const usedRecall = await recallAssignedInviteCode(db, code);
  assert.strictEqual(usedRecall.ok, false);
  assert.strictEqual(usedRecall.used, true);
  const stillUsed = await findInviteCode(db, code);
  assert.strictEqual(stillUsed.status, 'USED');
  assert.strictEqual(stillUsed.usedBy, '31');
  assert.strictEqual(stillUsed.assignedEmail, 'bea@example.com');

  const founderDb = founderMemoryDb([
    {
      id: 1,
      code: 'FOUNDER-TEST-AAAA',
      sent_to_name: 'Cara',
      sent_to_email: 'cara@example.com',
      claimed_by_user_id: null,
      uses_count: 0,
      max_uses: 1,
      recipient_metadata: { pool: 'founder', letter: 'founder' }
    },
    {
      id: 2,
      code: 'FOUNDER-USED-BBBB',
      sent_to_name: 'Drew',
      sent_to_email: 'drew@example.com',
      claimed_by_user_id: 44,
      uses_count: 1,
      max_uses: 1,
      recipient_metadata: { pool: 'founder', letter: 'founder' }
    }
  ]);

  const founderRecall = await recallAssignedFounderCode(founderDb, 'FOUNDER-TEST-AAAA');
  assert.strictEqual(founderRecall.ok, true);
  assert.strictEqual(founderRecall.previousEmail, 'cara@example.com');
  assert.strictEqual(founderDb.rows[0].sent_to_email, null);
  assert.strictEqual(founderDb.rows[0].claimed_by_user_id, null);

  const usedFounder = await recallAssignedFounderCode(founderDb, 'FOUNDER-USED-BBBB');
  assert.strictEqual(usedFounder.ok, false);
  assert.strictEqual(usedFounder.used, true);
  assert.strictEqual(founderDb.rows[1].claimed_by_user_id, 44);
  assert.strictEqual(founderDb.rows[1].sent_to_email, 'drew@example.com');

  console.log('invite code recall checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
