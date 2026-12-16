/**
 * Client loader for GET /api/mod_subscription/admin/tier-catalog
 * (single source of truth — see lib/pricingTierCatalog.js)
 */
(function (global) {
  'use strict';

  var cache = null;
  var loadPromise = null;

  function fetchCatalog() {
    if (cache) return Promise.resolve(cache);
    if (loadPromise) return loadPromise;
    loadPromise = fetch('/api/mod_subscription/admin/tier-catalog', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; });
      })
      .then(function (data) {
        if (!data || !Array.isArray(data.admin_switch_tiers)) {
          throw new Error(data && data.error ? data.error : 'Tier catalog unavailable');
        }
        cache = data;
        return cache;
      })
      .catch(function (err) {
        loadPromise = null;
        throw err;
      });
    return loadPromise;
  }

  function canonicalForUiKey(catalog, uiKey) {
    var key = String(uiKey || '').toLowerCase();
    var tiers = (catalog && catalog.admin_switch_tiers) || [];
    for (var i = 0; i < tiers.length; i++) {
      if (tiers[i].uiKey === key) return tiers[i].canonical;
    }
    return key;
  }

  function uiKeyForCanonical(catalog, canonical) {
    var c = String(canonical || '').toLowerCase();
    var tiers = (catalog && catalog.admin_switch_tiers) || [];
    for (var i = 0; i < tiers.length; i++) {
      if (tiers[i].canonical === c) return tiers[i].uiKey;
    }
    return c;
  }

  function normalizeTierName(catalog, tier) {
    if (!tier) return 'free';
    var map = {
      tfr_pro: 'family',
      tfr_elite: 'elite',
      individual_pro: 'individual',
      business_core: 'business_core',
      business_bundle: 'business',
      sovereign_executive: 'sovereign',
      pro: 'individual',
      premium: 'elite',
      household: 'family',
      household_pro: 'family',
      individual: 'individual',
      family: 'family',
      free: 'free',
      business: 'business',
      elite: 'elite',
      sovereign: 'sovereign',
    };
    var lower = String(tier).toLowerCase().replace(/[^a-z_]/g, '');
    if (map[lower]) return map[lower];
    return uiKeyForCanonical(catalog, lower);
  }

  global.FactsTierCatalog = {
    fetch: fetchCatalog,
    canonicalForUiKey: canonicalForUiKey,
    uiKeyForCanonical: uiKeyForCanonical,
    normalizeTierName: normalizeTierName,
    clearCache: function () {
      cache = null;
      loadPromise = null;
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);