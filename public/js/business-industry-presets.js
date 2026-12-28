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

  var previewSequence = 0;
  var mountSequence = 0;
  var selectedWorkspace = null;

  function numberInput(id) {
    var value = el(id).value.trim();
    return value === '' ? null : Number(value);
  }

  function currentConfig() {
    var code = el('fip-code').value;
    if (code === 'franchisor') {
      return {
        royalty_pct: numberInput('fip-fee'),
        marketing_pct: numberInput('fip-mkt'),
        innovation_pct: numberInput('fip-inn')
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
    el('fip-basis-wrap').className = code === 'franchisor' ? '' : 'fip-hidden';
    var gross = code === 'franchisor' && el('fip-basis').value === 'gross';
    el('fip-sample-label').textContent = gross ? 'Sample gross sales ($)' : 'Sample deposit ($)';
    if (code === 'franchisor') {
      var cfg = currentConfig();
      var values = [cfg.royalty_pct, cfg.marketing_pct, cfg.innovation_pct];
      var valid = values.every(function (v) { return v !== null && Number.isFinite(v); });
      el('fip-total').textContent = valid
        ? formatPct(values.reduce(function (a, b) { return a + b; }, 0)) + '%'
        : '—';
    }
  }

  function formatPct(value) {
    var rounded = Math.round(Number(value) * 1000) / 1000;
    return rounded.toFixed(Math.round(rounded * 1000) % 10 === 0 ? 2 : 3);
  }

  function syncCombined() {
    var m = numberInput('fip-mkt');
    var i = numberInput('fip-inn');
    el('fip-combined').value = m !== null && i !== null && Number.isFinite(m) && Number.isFinite(i)
      ? String((Math.round(m * 1000) + Math.round(i * 1000)) / 1000)
      : '';
  }

  function row(label, value) {
    return '<div class="fip-row"><span>' + label + '</span><strong>' + value + '</strong></div>';
  }

  function renderPreview(preview) {
    var box = el('fip-preview');
    var rows = ['NEC', 'VEL', 'RES', 'GRO', 'LIF'].map(function (key) {
      return '<div class="fip-row"><span>' + LABELS[key] + ' <span style="color:#64748b;">(' + key + ')</span></span><strong>' +
        money(preview.allocations[key]) + '</strong></div>';
    }).join('');

    var extra = '';
    if (preview.franchisor) {
      var f = preview.franchisor;
      extra = row('Total franchise fee (% of gross sales)', formatPct(f.total_franchise_fee_pct) + '%') +
        row('Combined Marketing and Innovation (% of gross sales)', formatPct(f.marketing_innovation_pct) + '%') +
        row('Royalty share of deposit', (f.royaltyShareOfDeposit * 100).toFixed(2) + '%') +
        row('Marketing share of deposit', (f.marketingShareOfDeposit * 100).toFixed(2) + '%') +
        row('Innovation share of deposit', (f.innovationShareOfDeposit * 100).toFixed(2) + '%');
    }
    if (preview.health) {
      extra = row('Claims / quality floor (Operations)', preview.health.floorPct + '%') +
        row('Remainder cap', preview.health.restCapPct + '%');
    }
    if (preview.foundation) {
      extra = row('IRC 4942 annual distribution floor', money(preview.foundation.distributionFloorCents));
    }
    if (preview.statutory) {
      extra = row('Statutory carve-out', preview.statutory.carveOutPct + '%') +
        row('Tax reserve', preview.statutory.taxReservePct + '%');
    }
    var rounding = preview.audit && preview.audit.rounding
      ? row('Rounding adjustment to Operations', money(preview.audit.rounding.adjustment_cents))
      : '';

    box.innerHTML = '<div class="fip-sub">Sample deposit ' + money(preview.depositCents) +
      '. Live business keys stay NEC / VEL / RES / GRO / LIF.</div>' + extra + rows + rounding;
  }

  function refreshPreview() {
    toggleFields();
    var sequence = ++previewSequence;
    var cents = Math.round(Number(el('fip-sample').value) * 100);
    var body = {
      industry_preset_code: el('fip-code').value,
      preset_config: currentConfig()
    };
    if (body.industry_preset_code === 'franchisor' && el('fip-basis').value === 'gross') {
      body.grossCents = cents;
    } else {
      body.depositCents = cents;
    }
    return api('/api/mod_workspaces/industry-preset/preview', {
      method: 'POST',
      body: body
    }).then(function (data) {
      if (sequence !== previewSequence) return;
      renderPreview(data.preview);
      el('fip-status').textContent = '';
    }).catch(function (err) {
      if (sequence !== previewSequence) return;
      if (el('fip-preview')) el('fip-preview').innerHTML = '';
      if (el('fip-status')) el('fip-status').textContent = err.message;
    });
  }

  function announce(workspace) {
    selectedWorkspace = workspace;
    window.dispatchEvent(new CustomEvent('facts:business-allocation-changed', {
      detail: { workspace: workspace }
    }));
  }

  function savePreset(workspaceId) {
    var workspace = selectedWorkspace;
    var cfg = workspace && (workspace.presetConfig || workspace.preset_config || {});
    if (cfg && cfg.custom_allocation &&
        !window.confirm('Replace the custom allocation saved on this Business workspace with this preset?')) {
      return Promise.resolve();
    }
    var button = el('fip-save');
    button.disabled = true;
    el('fip-status').textContent = 'Saving…';
    return api('/api/mod_workspaces/' + encodeURIComponent(workspaceId) + '/industry-preset', {
      method: 'PATCH',
      body: {
        industry_preset_code: el('fip-code').value,
        preset_config: currentConfig()
      }
    }).then(function (data) {
      announce(data.workspace);
      if (!selectedWorkspace || selectedWorkspace.id !== workspaceId) return;
      return refreshPreview().then(function () {
        if (selectedWorkspace && selectedWorkspace.id === workspaceId && el('fip-status')) {
          el('fip-status').textContent = 'Preset saved on this Business workspace.';
        }
      });
    }).catch(function (err) {
      if (selectedWorkspace && selectedWorkspace.id === workspaceId && el('fip-status')) {
        el('fip-status').textContent = err.message;
      }
    }).then(function () {
      button.disabled = false;
    });
  }

  function render(root, workspace, businesses) {
    selectedWorkspace = workspace;
    var cfg = workspace.presetConfig || workspace.preset_config || {};
    root.innerHTML =
      '<div class="fip-card">' +
        '<div class="fip-title">Industry and Allocation Preset</div>' +
        '<div class="fip-sub" id="fip-workspace-name"></div>' +
        '<div id="fip-workspace-wrap" class="fip-hidden"><label for="fip-workspace">Business workspace</label><select id="fip-workspace"></select></div>' +
        '<div class="fip-sub">Business workspaces only. Personal workspaces stay on the personal 6-bucket standard. Live buckets stay Operations, Taxes, Reserves, Marketing, and Innovation on NEC, VEL, RES, GRO, and LIF.</div>' +
        '<div class="fip-grid">' +
          '<div><label for="fip-code">Industry preset</label><select id="fip-code"></select></div>' +
          '<div id="fip-basis-wrap" class="fip-hidden"><label for="fip-basis">Preview basis</label><select id="fip-basis"><option value="deposit">Franchise fee deposit</option><option value="gross">Gross sales</option></select></div>' +
          '<div><label id="fip-sample-label" for="fip-sample">Sample deposit ($)</label><input id="fip-sample" type="number" min="0.01" step="0.01" value="1000.00"></div>' +
        '</div>' +
        '<div id="fip-franchisor" class="fip-grid fip-hidden" style="margin-top:12px;">' +
          '<div><label for="fip-fee">Gross Royalty %</label><input id="fip-fee" type="number" min="0" max="100" step="0.01" value="6"></div>' +
          '<div><label for="fip-combined">Combined Gross Marketing and Innovation %</label><input id="fip-combined" type="number" min="0" max="100" step="0.01" value="1"></div>' +
          '<div><label for="fip-mkt">Gross Marketing %</label><input id="fip-mkt" type="number" min="0" max="100" step="0.001" value="0.5"></div>' +
          '<div><label for="fip-inn">Gross Innovation %</label><input id="fip-inn" type="number" min="0" max="100" step="0.001" value="0.5"></div>' +
          '<div><label>Total franchise fee</label><div id="fip-total" class="fip-row">7.00%</div></div>' +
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
        '<div class="fip-status" id="fip-status" role="status"></div>' +
      '</div>';

    el('fip-workspace-name').textContent = 'Workspace: ' + (workspace.name || 'Business Workspace');
    if (businesses && businesses.length > 1) {
      el('fip-workspace-wrap').className = '';
      businesses.forEach(function (item) {
        var opt = document.createElement('option');
        opt.value = item.id;
        opt.textContent = item.name || 'Business Workspace';
        el('fip-workspace').appendChild(opt);
      });
      el('fip-workspace').value = workspace.id;
      el('fip-workspace').addEventListener('change', function () {
        var id = el('fip-workspace').value;
        var chosen = businesses.find(function (item) { return item.id === id; });
        if (chosen) {
          if (window.FactsWorkspaceSwitcher && window.FactsWorkspaceSwitcher.switchTo) {
            window.FactsWorkspaceSwitcher.switchTo(chosen.id).catch(function (err) {
              window.alert(err.message || 'Could not switch workspace');
              mount(window.FactsWorkspaceSwitcher.state.activeId);
            });
          } else {
            render(root, chosen, businesses);
            announce(chosen);
          }
        }
      });
    }

    var select = el('fip-code');
    CODES.forEach(function (item) {
      var opt = document.createElement('option');
      opt.value = item.code;
      opt.textContent = item.label;
      select.appendChild(opt);
    });
    select.value = workspace.industryPresetCode || workspace.industry_preset_code || 'standard_business';
    if (cfg.royalty_pct != null) {
      el('fip-fee').value = String(cfg.royalty_pct);
      el('fip-mkt').value = String(cfg.marketing_pct);
      el('fip-inn').value = String(cfg.innovation_pct);
    } else if (select.value === 'franchisor') {
      var legacyFee = cfg.franchise_fee_pct != null ? Number(cfg.franchise_fee_pct) : 6;
      var legacyMkt = cfg.gross_marketing_pct != null ? Number(cfg.gross_marketing_pct) : 1;
      var legacyInn = cfg.gross_innovation_pct != null ? Number(cfg.gross_innovation_pct) : 0;
      el('fip-fee').value = String(Math.round((legacyFee - legacyMkt - legacyInn) * 100) / 100);
      el('fip-mkt').value = String(legacyMkt);
      el('fip-inn').value = String(legacyInn);
    }
    if (cfg.group_size) el('fip-group').value = cfg.group_size;
    if (cfg.annual_base_cents) el('fip-annual').value = String(cfg.annual_base_cents / 100);
    if (cfg.statutory_carve_out_pct != null) {
      el('fip-stat').value = String(cfg.statutory_carve_out_pct);
      el('fip-stat').dataset.touched = '1';
    }

    syncCombined();
    el('fip-combined').addEventListener('input', function () {
      var combined = numberInput('fip-combined');
      var half = combined !== null && Number.isFinite(combined) ? String(combined / 2) : '';
      el('fip-mkt').value = half;
      el('fip-inn').value = half;
      refreshPreview();
    });
    el('fip-combined').addEventListener('change', refreshPreview);
    ['fip-mkt', 'fip-inn'].forEach(function (id) {
      el(id).addEventListener('input', syncCombined);
      el(id).addEventListener('change', syncCombined);
    });

    ['fip-code', 'fip-sample', 'fip-basis', 'fip-fee', 'fip-mkt', 'fip-inn', 'fip-group', 'fip-annual', 'fip-stat'].forEach(function (id) {
      el(id).addEventListener('input', refreshPreview);
      el(id).addEventListener('change', refreshPreview);
    });
    el('fip-stat').addEventListener('input', function () { el('fip-stat').dataset.touched = '1'; });
    el('fip-save').addEventListener('click', function () { savePreset(workspace.id); });
    refreshPreview();
  }

  function mount(changedId) {
    var root = document.getElementById(ROOT_ID);
    if (!root) return;
    injectStyles();
    var sequence = ++mountSequence;
    api('/api/mod_workspaces').then(function (data) {
      if (sequence !== mountSequence) return;
      var workspaces = data.workspaces || [];
      var businesses = workspaces.filter(function (w) { return w.kind === 'BUSINESS'; });
      var activeId = changedId || data.activeWorkspaceId;
      var active = workspaces.find(function (w) { return w.id === activeId; });
      var hierarchical = workspaces.some(function (w) { return w.holdingTier || w.isSubsidiary; });
      if ((changedId || hierarchical) && active && active.kind !== 'BUSINESS') {
        previewSequence++;
        selectedWorkspace = null;
        root.innerHTML = '<div class="fip-card"><div class="fip-title">Industry and Allocation Preset</div><div class="fip-sub">Personal workspaces use the personal 6-bucket standard. Switch to a Business workspace to edit its preset.</div></div>';
        announce(active);
        return;
      }
      var business = active && active.kind === 'BUSINESS' ? active : businesses[0];
      if (!business) {
        selectedWorkspace = null;
        root.innerHTML = '<div class="fip-card"><div class="fip-title">Industry and Allocation Preset</div><div class="fip-sub">A Business workspace is required before a preset can be saved. The sample preview still uses the Business bucket keys.</div></div>';
        return;
      }
      render(root, business, businesses);
      announce(business);
    }).catch(function () {
      if (sequence === mountSequence) root.innerHTML = '';
    });
  }

  window.FactsBusinessPresets = {
    getWorkspace: function () { return selectedWorkspace; },
    updateWorkspace: function (workspace) {
      if (selectedWorkspace && workspace && selectedWorkspace.id === workspace.id) {
        announce(workspace);
      }
    }
  };

  window.addEventListener('facts:workspace-changed', function (event) {
    if (event.detail && event.detail.workspaceId) mount(event.detail.workspaceId);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { mount(); });
  } else {
    mount();
  }
})();
