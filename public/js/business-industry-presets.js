/**
 * Industry and Allocation Preset selector for Business workspace setup/settings.
 * Personal workspaces stay on the personal standard and never show this control.
 */
(function () {
  'use strict';

  var ROOT_ID = 'facts-industry-preset-root';
  var SAMPLE_DEPOSIT_CENTS = 100000;
  var LABELS = {
    NEC: 'Operations',
    VEL: 'Taxes',
    RES: 'Reserves',
    GRO: 'Marketing',
    LIF: 'Innovation'
  };
  var CODES = [
    { code: 'standard_business', label: 'Standard Business' },
    { code: 'franchisor', label: 'Franchisor' },
    { code: 'health_insurance', label: 'Health Insurance' },
    { code: 'private_foundation', label: 'Private Foundation' },
    { code: 'telecom', label: 'Telecom' },
    { code: 'utilities', label: 'Utilities' },
    { code: 'gaming', label: 'Gaming' },
    { code: 'cannabis', label: 'Cannabis' }
  ];

  function token() {
    try { return localStorage.getItem('token'); } catch (e) { return null; }
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = { Accept: 'application/json' };
    if (opts.body) headers['Content-Type'] = 'application/json';
    var t = token();
    if (t) headers.Authorization = 'Bearer ' + t;
    return fetch(path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error((data && (data.error || data.message)) || res.statusText);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function money(cents) {
    return '$' + (Number(cents || 0) / 100).toFixed(2);
  }

  function el(id) {
    return document.getElementById(id);
  }

  function injectStyles() {
    if (document.getElementById('facts-industry-preset-style')) return;
    var style = document.createElement('style');
    style.id = 'facts-industry-preset-style';
    style.textContent = [
      '#' + ROOT_ID + ' { margin: 0 0 28px; }',
      '#' + ROOT_ID + ' .fip-card { background: #141c2e; border: 1px solid rgba(255,255,255,0.08); border-radius: 14px; padding: 20px; }',
      '#' + ROOT_ID + ' .fip-title { font-size: 1.05rem; font-weight: 800; color: #f5c542; margin-bottom: 6px; }',
      '#' + ROOT_ID + ' .fip-sub { color: #94a3b8; font-size: 0.85rem; margin-bottom: 16px; line-height: 1.45; }',
      '#' + ROOT_ID + ' .fip-grid { display: grid; grid-template-columns: 1fr; gap: 12px; }',
      '@media (min-width: 768px) { #' + ROOT_ID + ' .fip-grid { grid-template-columns: 1fr 1fr; } }',
      '#' + ROOT_ID + ' label { display: block; font-size: 0.78rem; color: #94a3b8; font-weight: 700; margin-bottom: 6px; }',
      '#' + ROOT_ID + ' select, #' + ROOT_ID + ' input, #' + ROOT_ID + ' button { min-height: 44px; min-width: 44px; font-size: 16px; }',
      '#' + ROOT_ID + ' select, #' + ROOT_ID + ' input { width: 100%; border-radius: 10px; border: 1px solid rgba(255,255,255,0.12); background: #0f1629; color: #e2e8f0; padding: 10px 12px; }',
      '#' + ROOT_ID + ' .fip-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; }',
      '#' + ROOT_ID + ' button { border: 0; border-radius: 10px; padding: 10px 16px; font-weight: 700; cursor: pointer; }',
      '#' + ROOT_ID + ' .fip-save { background: #f5c542; color: #111; }',
      '#' + ROOT_ID + ' .fip-preview { margin-top: 16px; }',
      '#' + ROOT_ID + ' .fip-row { display: flex; justify-content: space-between; gap: 12px; padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.06); min-height: 44px; align-items: center; }',
      '#' + ROOT_ID + ' .fip-status { margin-top: 10px; font-size: 0.85rem; color: #94a3b8; }',
      '#' + ROOT_ID + ' .fip-hidden { display: none; }'
    ].join('\n');
    document.head.appendChild(style);
  }

  function currentConfig() {
    var code = el('fip-code').value;
    if (code === 'franchisor') {
      return {
        franchise_fee_pct: Number(el('fip-fee').value),
        gross_marketing_pct: Number(el('fip-mkt').value),
        gross_innovation_pct: Number(el('fip-inn').value)
      };
    }
    if (code === 'health_insurance') {
      return { group_size: el('fip-group').value };
    }
    if (code === 'private_foundation') {
      return { annual_base_cents: Math.round(Number(el('fip-annual').value || 100000) * 100) };
    }
    if (code === 'telecom' || code === 'utilities' || code === 'gaming' || code === 'cannabis') {
      return { statutory_carve_out_pct: Number(el('fip-stat').value) };
    }
    return {};
  }

  function toggleFields() {
    var code = el('fip-code').value;
    el('fip-franchisor').className = code === 'franchisor' ? 'fip-grid' : 'fip-grid fip-hidden';
    el('fip-health').className = code === 'health_insurance' ? 'fip-grid' : 'fip-grid fip-hidden';
    el('fip-foundation').className = code === 'private_foundation' ? 'fip-grid' : 'fip-grid fip-hidden';
    var statutory = code === 'telecom' || code === 'utilities' || code === 'gaming' || code === 'cannabis';
    el('fip-statutory').className = statutory ? 'fip-grid' : 'fip-grid fip-hidden';
    if (code === 'cannabis' && !el('fip-stat').dataset.touched) el('fip-stat').value = '15';
    if (code === 'gaming' && !el('fip-stat').dataset.touched) el('fip-stat').value = '10';
    if ((code === 'telecom' || code === 'utilities') && !el('fip-stat').dataset.touched) el('fip-stat').value = '5';
  }

  function renderPreview(preview) {
    var box = el('fip-preview');
    var rows = ['NEC', 'VEL', 'RES', 'GRO', 'LIF'].map(function (key) {
      return '<div class="fip-row"><span>' + LABELS[key] + ' <span style="color:#64748b;">(' + key + ')</span></span><strong>' +
        money(preview.allocations[key]) + '</strong></div>';
    }).join('');

    var extra = '';
    if (preview.franchisor) {
      extra = '<div class="fip-row"><span>Marketing share of deposit</span><strong>' +
        (preview.franchisor.marketingShareOfDeposit * 100).toFixed(2) + '%</strong></div>' +
        '<div class="fip-row"><span>Innovation share of deposit</span><strong>' +
        (preview.franchisor.innovationShareOfDeposit * 100).toFixed(2) + '%</strong></div>';
    }
    if (preview.health) {
      extra = '<div class="fip-row"><span>Claims / quality floor (Operations)</span><strong>' +
        preview.health.floorPct + '%</strong></div>' +
        '<div class="fip-row"><span>Remainder cap</span><strong>' + preview.health.restCapPct + '%</strong></div>';
    }
    if (preview.foundation) {
      extra = '<div class="fip-row"><span>IRC 4942 annual distribution floor</span><strong>' +
        money(preview.foundation.distributionFloorCents) + '</strong></div>';
    }
    if (preview.statutory) {
      extra = '<div class="fip-row"><span>Statutory carve-out</span><strong>' +
        preview.statutory.carveOutPct + '%</strong></div>' +
        '<div class="fip-row"><span>Tax reserve</span><strong>' + preview.statutory.taxReservePct + '%</strong></div>';
    }

    box.innerHTML = '<div class="fip-sub">Sample deposit ' + money(preview.depositCents) +
      '. Live business keys stay NEC / VEL / RES / GRO / LIF.</div>' + extra + rows;
  }

  function refreshPreview() {
    toggleFields();
    var depositCents = Math.round(Number(el('fip-sample').value || 1000) * 100);
    return api('/api/mod_workspaces/industry-preset/preview', {
      method: 'POST',
      body: {
        industry_preset_code: el('fip-code').value,
        preset_config: currentConfig(),
        depositCents: depositCents
      }
    }).then(function (data) {
      renderPreview(data.preview);
      el('fip-status').textContent = '';
    }).catch(function (err) {
      el('fip-status').textContent = err.message;
    });
  }

  function savePreset(workspaceId) {
    el('fip-status').textContent = 'Saving…';
    return api('/api/mod_workspaces/' + encodeURIComponent(workspaceId) + '/industry-preset', {
      method: 'PATCH',
      body: {
        industry_preset_code: el('fip-code').value,
        preset_config: currentConfig()
      }
    }).then(function () {
      return refreshPreview().then(function () {
        el('fip-status').textContent = 'Preset saved on this Business workspace.';
      });
    }).catch(function (err) {
      el('fip-status').textContent = err.message;
    });
  }

  function render(root, workspace) {
    var cfg = workspace.presetConfig || workspace.preset_config || {};
    root.innerHTML =
      '<div class="fip-card">' +
        '<div class="fip-title">Industry and Allocation Preset</div>' +
        '<div class="fip-sub">Business workspaces only. Personal workspaces stay on the personal 6-bucket standard. Live buckets stay Operations, Taxes, Reserves, Marketing, and Innovation on NEC, VEL, RES, GRO, and LIF.</div>' +
        '<div class="fip-grid">' +
          '<div><label for="fip-code">Industry preset</label><select id="fip-code"></select></div>' +
          '<div><label for="fip-sample">Sample deposit ($)</label><input id="fip-sample" type="number" min="0.01" step="0.01" value="1000.00"></div>' +
        '</div>' +
        '<div id="fip-franchisor" class="fip-grid fip-hidden" style="margin-top:12px;">' +
          '<div><label for="fip-fee">Franchise Fee %</label><select id="fip-fee"><option>6</option><option>5</option><option>4</option><option>3</option></select></div>' +
          '<div><label for="fip-mkt">Gross Marketing %</label><input id="fip-mkt" type="number" min="0" step="0.01" value="1"></div>' +
          '<div><label for="fip-inn">Gross Innovation %</label><input id="fip-inn" type="number" min="0" step="0.01" value="0"></div>' +
        '</div>' +
        '<div id="fip-health" class="fip-grid fip-hidden" style="margin-top:12px;">' +
          '<div><label for="fip-group">Group size</label><select id="fip-group"><option value="individual">Individual</option><option value="small_group">Small group</option><option value="large_group">Large group</option></select></div>' +
        '</div>' +
        '<div id="fip-foundation" class="fip-grid fip-hidden" style="margin-top:12px;">' +
          '<div><label for="fip-annual">Annual base for 5% floor ($)</label><input id="fip-annual" type="number" min="1" step="1" value="100000"></div>' +
        '</div>' +
        '<div id="fip-statutory" class="fip-grid fip-hidden" style="margin-top:12px;">' +
          '<div><label for="fip-stat">Statutory fee or tax carve-out %</label><input id="fip-stat" type="number" min="0" max="99" step="0.01" value="5"></div>' +
        '</div>' +
        '<div class="fip-actions"><button type="button" class="fip-save" id="fip-save">Save preset</button></div>' +
        '<div class="fip-preview" id="fip-preview"></div>' +
        '<div class="fip-status" id="fip-status"></div>' +
      '</div>';

    var select = el('fip-code');
    CODES.forEach(function (item) {
      var opt = document.createElement('option');
      opt.value = item.code;
      opt.textContent = item.label;
      select.appendChild(opt);
    });
    select.value = workspace.industryPresetCode || workspace.industry_preset_code || 'standard_business';
    if (cfg.franchise_fee_pct) el('fip-fee').value = String(cfg.franchise_fee_pct);
    if (cfg.gross_marketing_pct != null) el('fip-mkt').value = String(cfg.gross_marketing_pct);
    if (cfg.gross_innovation_pct != null) el('fip-inn').value = String(cfg.gross_innovation_pct);
    if (cfg.group_size) el('fip-group').value = cfg.group_size;
    if (cfg.annual_base_cents) el('fip-annual').value = String(cfg.annual_base_cents / 100);
    if (cfg.statutory_carve_out_pct != null) {
      el('fip-stat').value = String(cfg.statutory_carve_out_pct);
      el('fip-stat').dataset.touched = '1';
    }

    ['fip-code', 'fip-sample', 'fip-fee', 'fip-mkt', 'fip-inn', 'fip-group', 'fip-annual', 'fip-stat'].forEach(function (id) {
      el(id).addEventListener('input', refreshPreview);
      el(id).addEventListener('change', refreshPreview);
    });
    el('fip-stat').addEventListener('input', function () { el('fip-stat').dataset.touched = '1'; });
    el('fip-save').addEventListener('click', function () { savePreset(workspace.id); });
    refreshPreview();
  }

  function mount() {
    var root = document.getElementById(ROOT_ID);
    if (!root) return;
    injectStyles();
    api('/api/mod_workspaces').then(function (data) {
      var workspaces = data.workspaces || [];
      var business = null;
      for (var i = 0; i < workspaces.length; i++) {
        if (workspaces[i].kind === 'BUSINESS') business = workspaces[i];
      }
      if (!business) {
        root.innerHTML = '<div class="fip-card"><div class="fip-title">Industry and Allocation Preset</div><div class="fip-sub">A Business workspace is required before a preset can be saved. The sample preview still uses the Business bucket keys.</div></div>';
        return;
      }
      render(root, business);
    }).catch(function () {
      root.innerHTML = '';
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
