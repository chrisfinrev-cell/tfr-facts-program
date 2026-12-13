'use strict';

const assert = require('assert');
const {
  accountTypeFromUser,
  accountTypeFromResolvedUsers
} = require('../lib/accountType');

assert.strictEqual(accountTypeFromUser(null), null);
assert.strictEqual(accountTypeFromUser({}), null);
assert.strictEqual(accountTypeFromUser({ id: 1, is_beta_tester: true }), 'Beta');
assert.strictEqual(accountTypeFromUser({ id: 2, is_beta_tester: false }), 'ongoing');
assert.strictEqual(accountTypeFromUser({ id: 3, is_beta_tester: null }), 'ongoing');
assert.strictEqual(accountTypeFromResolvedUsers({ id: 1, is_beta_tester: true }, null), 'Beta');
assert.strictEqual(accountTypeFromResolvedUsers(null, { id: 9, is_beta_tester: false }), 'ongoing');
assert.strictEqual(accountTypeFromResolvedUsers(null, null), null);

console.log('test-account-type: ok');
