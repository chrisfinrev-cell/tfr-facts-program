/**
 * Create subcategories pick-list and seed system defaults (Rent, Electric, Water, …).
 */
const {
  ensureSubcategoriesSchema
} = require('../lib/subcategories');

module.exports = {
  name: 'subcategories_defaults',
  async up(client) {
    await ensureSubcategoriesSchema(client);
  },
  async down(client) {
    await client.query('DROP TABLE IF EXISTS subcategories CASCADE');
  }
};
