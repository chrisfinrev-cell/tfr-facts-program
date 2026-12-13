'use strict';

/**
 * Unit smoke for linked Business + Personal workspace helpers (no DB required).
 */

const assert = require('assert');
const path = require('path');

const provisioner = require(path.join(__dirname, '../lib/workspaceProvisioner'));
const eliteMw = require(path.join(__dirname, '../middleware/requireEliteTier'));
const eliteWh = require(path.join(__dirname, '../lib/handleLinkedPersonalEliteWebhook'));
const linkedStripe = require(path.join(__dirname, '../lib/linkedPersonalEliteStripe'));

assert.strictEqual(typeof provisioner.provisionBusinessWithLinkedIndividual, 'function');
assert.strictEqual(typeof provisioner.activatePersonalEliteUpgrade, 'function');
assert.strictEqual(typeof provisioner.handleBusinessTierCancellation, 'function');
assert.strictEqual(typeof provisioner.handleBusinessCancellationForUser, 'function');
assert.strictEqual(provisioner.BUSINESS_BUCKETS.leg_pct, 0);
assert.strictEqual(
  provisioner.BUSINESS_BUCKETS.nec_pct +
    provisioner.BUSINESS_BUCKETS.vel_pct +
    provisioner.BUSINESS_BUCKETS.res_pct +
    provisioner.BUSINESS_BUCKETS.gro_pct +
    provisioner.BUSINESS_BUCKETS.lif_pct +
    provisioner.BUSINESS_BUCKETS.leg_pct,
  100
);
assert.strictEqual(
  provisioner.PERSONAL_BUCKETS.nec_pct +
    provisioner.PERSONAL_BUCKETS.vel_pct +
    provisioner.PERSONAL_BUCKETS.res_pct +
    provisioner.PERSONAL_BUCKETS.gro_pct +
    provisioner.PERSONAL_BUCKETS.lif_pct +
    provisioner.PERSONAL_BUCKETS.leg_pct,
  100
);

assert.strictEqual(typeof eliteMw.requirePersonalEliteAccess, 'function');
assert.strictEqual(typeof eliteMw.assertPersonalEliteAccess, 'function');
assert.strictEqual(eliteMw.MIN_ELITE_LEVEL, 7);

assert.strictEqual(typeof eliteWh.processLinkedPersonalEliteWebhookEvent, 'function');
assert.strictEqual(eliteWh.subIdFrom({ subscription: 'sub_x' }), 'sub_x');
assert.strictEqual(eliteWh.subIdFrom({ subscription: { id: 'sub_y' } }), 'sub_y');

assert.strictEqual(linkedStripe.UPGRADE_TYPE, 'LINKED_PERSONAL_ELITE');
assert.strictEqual(
  linkedStripe.extractLinkedEliteMeta({
    metadata: { upgrade_type: 'LINKED_PERSONAL_ELITE', personal_workspace_id: 'abc', user_id: '9' }
  }).personalWorkspaceId,
  'abc'
);
assert.strictEqual(
  linkedStripe.extractLinkedEliteMeta({ metadata: { upgrade_type: 'OTHER' } }),
  null
);

const stripeRouter = require(path.join(__dirname, '../routes/stripeWebhook'));
assert.strictEqual(typeof stripeRouter, 'function');
assert.strictEqual(typeof stripeRouter.setLegacyStripeWebhookHandler, 'function');

const billingElite = require(path.join(__dirname, '../routes/billingEliteUpgrade'));
assert.strictEqual(typeof billingElite, 'function');

console.log('test-workspace-provisioner: ok');
