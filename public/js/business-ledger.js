/**
 * Business deposits, opening balances, and Owner's Draw history.
 * Records educational ledger entries only.
 */
(function () {
  'use strict';

  var BUSINESS = ['NEC', 'VEL', 'RES', 'GRO', 'LIF'];
  var LABELS = { NEC: 'Operations', VEL: 'Taxes', RES: 'Reserves', GRO: 'Marketing', LIF: 'Innovation', LEG: 'Legacy' };
  var PERSONAL = { NEC: 'Necessities', VEL: 'Velocity', RES: 'Reserve', GRO: 'Growth', LIF: 'Lifestyle', LEG: 'Legacy' };
  var TYPES = {
    BUSINESS_DEPOSIT: 'Deposit',
    BUSINESS_OPENING_BALANCE: 'Opening balance',
    BUSINESS_DEPOSIT_REVERSAL: 'Deposit reversal',
    BUSINESS_OPENING_BALANCE_REVERSAL: 'Opening balance reversal'
  };

  var root = null;
  var workspace = null;
  var workspaces = [];
  var loadSeq = 0;
  var previewSeq = 0;
  var preview = null;
  var busy = false;
  var pending = {};

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(c) {
    return (Number(c || 0) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  }
  function el(id) { return document.getElementById(id); }
  function parseCents(value, allowZero) {
    var s = String(value == null ? '' : value).trim();
    if (allowZero && s === '') return 0;
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    var parts = s.split('.');
    var c = Number(parts[0]) * 100 + Number(((parts[1] || '') + '00').slice(0, 2));
    if (!Number.isSafeInteger(c) || c < 0 || (!allowZero && c === 0)) return null;
    return c;
  }
  function newKey() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'k-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
  }

  function storageRead() {
    try { return JSON.parse(sessionStorage.getItem('facts_ledger_pending') || '{}') || {}; }
    catch (_) { return {}; }
  }
  function storageWrite(data) {
    try { sessionStorage.setItem('facts_ledger_pending', JSON.stringify(data)); } catch (_) { /* keep in memory */ }
  }

  function api(path, body) {
    var headers = { Accept: 'application/json' };
    try {
      var token = localStorage.getItem('token');
      if (token) headers.Authorization = 'Bearer ' + token;
    } catch (_) { /* session cookie */ }
    if (body) headers['Content-Type'] = 'application/json';
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      headers: headers,
      body: body ? JSON.stringify(body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error(data.error || data.message || res.statusText || 'Request failed.');
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  // Reuse the same key when an identical request is retried after an uncertain result.
  function submit(path, body) {
    var signature = path + ' ' + JSON.stringify(body);
    var saved = storageRead();
    var key = pending[signature] || saved[signature] || newKey();
    pending[signature] = key;
    saved[signature] = key;
    storageWrite(saved);
    var payload = Object.assign({}, body, { idempotencyKey: key });
    function clear() {
      delete pending[signature];
      var current = storageRead();
      delete current[signature];
      storageWrite(current);
    }
    return api(path, payload).then(function (data) {
      clear();
      window.dispatchEvent(new CustomEvent('facts:business-ledger-changed'));
      return data;
    }, function (err) {
      // A definite client error means nothing was recorded.
      if (err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) clear();
      throw err;
    });
  }

  window.FactsLedgerRequests = { submit: submit, parseCents: parseCents, api: api, money: money };

  function styles() {
    var s = document.createElement('style');
    s.textContent = [
      '#facts-business-ledger { margin: 0 0 28px; padding: 20px; background: #141c2e; color: #e8eef6; border: 1px solid rgba(255,255,255,.1); border-radius: 12px; font-family: ui-sans-serif, system-ui, sans-serif; }',
      '#facts-business-ledger[hidden], #facts-business-ledger [hidden] { display: none !important; }',
      '#facts-business-ledger h2 { color: #f5c542; font-size: 1.1rem; margin: 0 0 8px; }',
      '#facts-business-ledger h3 { font-size: 1rem; margin: 22px 0 10px; color: #e8eef6; }',
      '#facts-business-ledger p { color: #b8c0cf; font-size: .88rem; line-height: 1.5; }',
      '#facts-business-ledger .fbl-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 12px 0; }',
      '#facts-business-ledger label { display: flex; flex-direction: column; gap: 5px; font-size: .85rem; }',
      '#facts-business-ledger input, #facts-business-ledger select, #facts-business-ledger button { min-height: 44px; box-sizing: border-box; border-radius: 6px; font-size: 16px; padding: 8px 10px; }',
      '#facts-business-ledger input, #facts-business-ledger select { width: 100%; background: #0b1220; color: #fff; border: 1px solid #475569; }',
      '#facts-business-ledger button { background: #f5c542; color: #111; border: 1px solid #f5c542; cursor: pointer; font-weight: 600; margin: 4px 6px 4px 0; }',
      '#facts-business-ledger button.fbl-secondary { background: transparent; color: #e8eef6; border-color: #64748b; }',
      '#facts-business-ledger button:disabled { opacity: .5; cursor: default; }',
      '#facts-business-ledger .fbl-balance, #facts-business-ledger .fbl-entry { padding: 10px 12px; border: 1px solid rgba(255,255,255,.12); border-radius: 8px; }',
      '#facts-business-ledger .fbl-entry { margin-bottom: 10px; overflow-wrap: anywhere; }',
      '#facts-business-ledger .fbl-balance strong { display: block; margin-top: 4px; }',
      '#facts-business-ledger summary { cursor: pointer; min-height: 32px; padding-top: 6px; }',
      '#facts-business-ledger .fbl-error { color: #fecaca; }',
      '#facts-business-ledger .fbl-ok { color: #a7f3d0; }'
    ].join('\n');
    document.head.appendChild(s);
  }

  function status(message, error) {
    var s = el('fbl-status');
    if (!s) return;
    s.textContent = message || '';
    s.className = error ? 'fbl-error' : 'fbl-ok';
  }

  function allocationText(allocations, personal) {
    if (!allocations) return '';
    var labels = personal ? PERSONAL : LABELS;
    return Object.keys(labels).filter(function (k) {
      return allocations[k] != null && (personal || k !== 'LEG');
    }).map(function (k) {
      return labels[k] + ' ' + money(allocations[k]);
    }).join(' · ');
  }

  function date(v) {
    var d = new Date(v);
    return isNaN(d.getTime()) ? '' : d.toLocaleString();
  }

  function isFranchise(w) {
    var cfg = (w && (w.presetConfig || w.preset_config)) || {};
    return w && (w.industryPresetCode || w.industry_preset_code) === 'franchisor' && !cfg.custom_allocation;
  }

  function render() {
    if (!root) return;
    preview = null;
    previewSeq++;
    var hasBusiness = workspaces.some(function (w) { return w.kind === 'BUSINESS'; });
    if (!workspace || (!hasBusiness && workspace.kind !== 'BUSINESS')) {
      root.hidden = true;
      root.innerHTML = '';
      return;
    }
    root.hidden = false;
    var business = workspace.kind === 'BUSINESS';
    var html = '<h2>' + (business ? 'Business Deposits and Balances' : 'Personal Workspace Transfers') + '</h2>' +
      '<p>Workspace: ' + esc(workspace.name) + '. These entries are bookkeeping records and do not move bank funds.</p>' +
      '<div id="fbl-status" role="status"></div><div id="fbl-balances" class="fbl-grid"></div>';
    if (business) {
      html += '<form id="fbl-deposit-form"><h3>Record a deposit</h3>' +
        '<p>The deposit uses the allocation saved on this workspace.</p><div class="fbl-grid">' +
        '<label>Amount type<select id="fbl-basis"><option value="amount">Deposit amount</option>' +
        (isFranchise(workspace) ? '<option value="gross">Gross sales (calculate franchise fee)</option>' : '') +
        '</select></label>' +
        '<label>Amount ($)<input id="fbl-amount" type="number" inputmode="decimal" min="0.01" step="0.01" required></label>' +
        '<label>Memo (optional)<input id="fbl-memo" type="text" maxlength="500"></label></div>' +
        '<button type="button" id="fbl-preview-btn" class="fbl-secondary">Preview deposit</button>' +
        '<button type="submit" id="fbl-record-btn">Record deposit</button>' +
        '<div id="fbl-preview"></div></form>' +
        '<details id="fbl-opening"><summary>Record an opening balance</summary>' +
        '<form id="fbl-opening-form"><p>Enter money already held in each bucket. Only one opening balance can be active at a time.</p><div class="fbl-grid">' +
        BUSINESS.map(function (k) {
          return '<label>' + LABELS[k] + ' ($)<input type="number" inputmode="decimal" min="0" step="0.01" id="fbl-open-' + k + '" value="0"></label>';
        }).join('') +
        '</div><button type="submit" id="fbl-opening-btn">Record opening balance</button></form></details>' +
        '<h3>Deposit history</h3><div id="fbl-deposits"></div>';
    }
    html += '<h3>Owner\'s Draw history</h3><div id="fbl-transfers"></div>';
    if (workspace.holdingTier || workspace.isSubsidiary) {
      html += '<h3>Intercompany transfer entries</h3><div id="fbl-intercompany"></div>';
    }
    root.innerHTML = html;

    if (business) {
      el('fbl-deposit-form').addEventListener('submit', recordDeposit);
      el('fbl-preview-btn').addEventListener('click', function () { showPreview().catch(function (e) { status(e.message, true); }); });
      ['fbl-amount', 'fbl-basis'].forEach(function (id) {
        el(id).addEventListener('input', function () {
          preview = null;
          previewSeq++;
          el('fbl-preview').textContent = '';
        });
      });
      el('fbl-opening-form').addEventListener('submit', recordOpening);
    }
    refresh();
  }

  function depositBody() {
    var c = parseCents(el('fbl-amount').value, false);
    if (c === null) throw new Error('Enter a positive amount with at most two decimal places.');
    return el('fbl-basis').value === 'gross' ? { grossCents: c } : { amountCents: c };
  }

  function showPreview() {
    var w = workspace;
    var seq = ++previewSeq;
    var body;
    try { body = depositBody(); } catch (e) { return Promise.reject(e); }
    return api('/api/mod_workspaces/' + encodeURIComponent(w.id) + '/deposits/preview', body).then(function (data) {
      if (seq !== previewSeq || !workspace || workspace.id !== w.id) return null;
      preview = data;
      var calc = data.snapshot.calculation || {};
      var rounding = calc.rounding || {};
      el('fbl-preview').innerHTML = '<div class="fbl-entry"><strong>Deposit ' + money(data.amountCents) + '</strong><br>' +
        esc(allocationText(data.allocations, false)) + '<br>Rounding adjustment to Operations: ' +
        money(rounding.adjustment_cents) + '</div>';
      status('');
      return data;
    });
  }

  function setBusy(value) {
    busy = value;
    if (!root) return;
    Array.prototype.forEach.call(root.querySelectorAll('button'), function (b) {
      if (value) b.disabled = true;
      else b.disabled = b.getAttribute('data-disabled') === '1';
    });
  }

  function run(action, successMessage, onSuccess) {
    if (busy) return;
    var id = workspace && workspace.id;
    setBusy(true);
    status('Saving…');
    action().then(function () {
      setBusy(false);
      if (workspace && workspace.id === id) {
        if (onSuccess) onSuccess();
        status(successMessage);
      }
    }).catch(function (err) {
      setBusy(false);
      if (workspace && workspace.id === id) status(err.message || 'The entry could not be saved.', true);
    });
  }

  function recordDeposit(event) {
    event.preventDefault();
    var w = workspace;
    run(function () {
      var body = depositBody();
      var note = el('fbl-memo').value.trim();
      // If retrying an uncertain submission, preserve the original preview version.
      var p = preview ? Promise.resolve(preview) : showPreview();
      return p.then(function (data) {
        if (!data) throw new Error('The deposit changed. Preview it again.');
        var payload = Object.assign({}, body, { memo: note || null, allocationVersion: data.version });
        return submit('/api/mod_workspaces/' + encodeURIComponent(w.id) + '/deposits', payload).catch(function (err) {
          if (err.status === 409) {
            preview = null;
            if (el('fbl-preview')) el('fbl-preview').textContent = '';
          }
          throw err;
        });
      });
    }, 'Deposit recorded.', function () {
      el('fbl-amount').value = '';
      el('fbl-memo').value = '';
      el('fbl-preview').textContent = '';
      preview = null;
    });
  }

  function recordOpening(event) {
    event.preventDefault();
    var w = workspace;
    run(function () {
      var allocations = {};
      var total = 0;
      BUSINESS.forEach(function (k) {
        var c = parseCents(el('fbl-open-' + k).value, true);
        if (c === null) throw new Error('Enter opening balances with at most two decimal places.');
        allocations[k] = c;
        total += c;
      });
      if (total <= 0) throw new Error('Enter an opening balance greater than zero.');
      return submit('/api/mod_workspaces/' + encodeURIComponent(w.id) + '/opening-balance', { allocations: allocations });
    }, 'Opening balance recorded.', function () {
      BUSINESS.forEach(function (k) { el('fbl-open-' + k).value = '0'; });
      el('fbl-opening').open = false;
    });
  }

  function reverseButton(kind, id, enabled) {
    return '<button type="button" class="fbl-secondary" data-fbl-reverse="' + kind + '" data-id="' + esc(id) + '"' +
      (enabled ? '' : ' disabled data-disabled="1"') + '>Reverse</button>';
  }

  function refresh() {
    if (!root || !workspace) return Promise.resolve();
    var w = workspace;
    var seq = ++loadSeq;
    return api('/api/mod_workspaces/' + encodeURIComponent(w.id) + '/business-ledger').then(function (data) {
      if (seq !== loadSeq || !workspace || workspace.id !== w.id) return;
      var personal = w.kind !== 'BUSINESS';
      var labels = personal ? PERSONAL : LABELS;
      el('fbl-balances').innerHTML = Object.keys(labels).filter(function (k) {
        return personal || k !== 'LEG';
      }).map(function (k) {
        return '<div class="fbl-balance" data-balance="' + k + '">' + labels[k] + '<strong>' + money(data.balances[k]) + '</strong></div>';
      }).join('');

      var enabled = data.ready && data.workspace.status === 'ACTIVE' && !data.workspace.readOnlyReason;
      if (data.workspace.readOnlyReason) status(data.workspace.readOnlyReason, true);
      if (el('fbl-record-btn')) {
        ['fbl-record-btn', 'fbl-opening-btn'].forEach(function (id) {
          el(id).setAttribute('data-disabled', enabled ? '0' : '1');
          el(id).disabled = !enabled || busy;
        });
      }
      if (!data.ready) status('Recording is unavailable until the required database update is applied.', true);

      if (el('fbl-deposits')) {
        el('fbl-deposits').innerHTML = data.deposits.length ? data.deposits.map(function (d) {
          var m = d.metadata || {};
          var calc = m.calculation || {};
          var components = calc.components || {};
          var detail = '';
          if (components.total_franchise_fee_pct != null && m.source === 'preset') {
            detail = '<br>Franchise fee: ' + esc(components.total_franchise_fee_pct) + '% (Royalty ' +
              esc(components.royalty_pct) + '%, Marketing ' + esc(components.marketing_pct) +
              '%, Innovation ' + esc(components.innovation_pct) + '%)';
          }
          if (calc.gross_conversion) detail += '<br>Gross sales: ' + money(calc.gross_conversion.gross_cents);
          if (calc.rounding) detail += '<br>Rounding adjustment to Operations: ' + money(calc.rounding.adjustment_cents);
          var reversible = !d.reversed_by && !d.reverses_transaction_id;
          return '<div class="fbl-entry" data-deposit-id="' + esc(d.transaction_id) + '"><strong>' +
            esc(TYPES[d.transaction_type] || d.transaction_type) + ' ' + money(Math.round(Number(d.amount) * 100)) +
            '</strong> · ' + esc(date(d.transaction_timestamp)) + '<br>' +
            esc(allocationText(m.allocations, false)) + detail +
            (m.memo ? '<br>' + esc(m.memo) : '') +
            (d.reversed_by ? '<br>Reversed' : '') +
            (reversible ? '<br>' + reverseButton('deposit', d.transaction_id, enabled) : '') + '</div>';
        }).join('') : '<p>No deposits recorded.</p>';
      }

      el('fbl-transfers').innerHTML = data.transfers.length ? data.transfers.map(function (t) {
        var relatedActive = [t.business_workspace_id, t.personal_workspace_id].every(function (id) {
          var item = workspaces.find(function (x) { return x.id === id; });
          if (!item || item.status !== 'ACTIVE') return false;
          if (item.isSubsidiary) {
            var parent = workspaces.find(function (x) { return x.id === item.parentWorkspaceId; });
            return Boolean(parent && parent.status === 'ACTIVE' && parent.holdingStatus === 'ACTIVE');
          }
          return true;
        });
        return '<div class="fbl-entry" data-transfer-id="' + esc(t.id) + '"><strong>' + money(t.amount_cents) +
          '</strong> · ' + esc(date(t.executed_at)) + '<br>' + esc(t.business_name) + ' (' +
          esc(LABELS[t.source_business_bucket] || t.source_business_bucket) + ') → ' + esc(t.personal_name) +
          (t.personal_allocations ? '<br>' + esc(allocationText(t.personal_allocations, true)) : '') +
          (t.memo ? '<br>' + esc(t.memo) : '') +
          (t.reversed_by ? '<br>Reversed' : '<br>' + reverseButton('transfer', t.id, data.ready && relatedActive)) +
          '</div>';
      }).join('') : '<p>No Owner\'s Draw transfers recorded.</p>';

      if (el('fbl-intercompany')) {
        var entries = data.intercompany || [];
        var names = {
          INTERCOMPANY_OUT: 'Sent to ', INTERCOMPANY_IN: 'Received from ',
          INTERCOMPANY_OUT_REVERSAL: 'Returned from ', INTERCOMPANY_IN_REVERSAL: 'Returned to '
        };
        el('fbl-intercompany').innerHTML = entries.length ? entries.map(function (e) {
          return '<div class="fbl-entry" data-intercompany-id="' + esc(e.transaction_id) + '"><strong>' +
            money(Math.round(Number(e.amount) * 100)) + '</strong> · ' + esc(LABELS[e.allocation_bucket] || e.allocation_bucket) +
            ' · ' + esc(date(e.transaction_timestamp)) + (e.sweep_id ? ' · Cash sweep' : '') +
            '<br>' + esc(names[e.transaction_type] || '') +
            esc(e.counterpart_name || 'another workspace') + (e.memo ? '<br>' + esc(e.memo) : '') + '</div>';
        }).join('') : '<p>No intercompany transfer entries.</p>';
      }
    }).catch(function (err) {
      if (seq === loadSeq) status(err.message || 'Could not load balances.', true);
    });
  }

  var selectionSeq = 0;
  function loadWorkspaces(preferredId) {
    var seq = ++selectionSeq;
    return api('/api/mod_workspaces').then(function (data) {
      if (seq !== selectionSeq) return;
      workspaces = data.workspaces || [];
      var id = preferredId || (workspace && workspace.id) || data.activeWorkspaceId;
      var chosen = workspaces.find(function (w) { return w.id === id; }) || workspaces[0] || null;
      workspace = chosen;
      render();
    }).catch(function () {
      if (root && !workspace) root.hidden = true;
    });
  }

  function boot() {
    root = el('facts-business-ledger');
    if (!root) {
      if (!/^\/app(\.html)?\/?$/.test(location.pathname)) return;
      root = document.createElement('div');
      root.id = 'facts-business-ledger';
      var switcher = el('facts-workspace-switcher');
      if (switcher && switcher.parentNode) switcher.parentNode.insertBefore(root, switcher.nextSibling);
      else {
        var host = document.querySelector('header') || document.querySelector('nav') || document.body.firstElementChild;
        if (host && host.parentNode) host.parentNode.insertBefore(root, host.nextSibling);
        else document.body.appendChild(root);
      }
    }
    styles();
    root.hidden = true;
    root.addEventListener('click', function (event) {
      var b = event.target.closest('[data-fbl-reverse]');
      if (!b || !workspace || busy) return;
      if (!window.confirm('Reverse this entry? The original entry will remain in the history.')) return;
      var id = b.getAttribute('data-id');
      var path = b.getAttribute('data-fbl-reverse') === 'deposit'
        ? '/api/mod_workspaces/' + encodeURIComponent(workspace.id) + '/deposits/' + encodeURIComponent(id) + '/reverse'
        : '/api/mod_workspaces/owner-draw/' + encodeURIComponent(id) + '/reverse';
      run(function () { return submit(path, {}); }, 'Entry reversed.');
    });

    window.addEventListener('facts:business-allocation-changed', function (event) {
      var w = event.detail && event.detail.workspace;
      if (!w) return;
      var idx = workspaces.findIndex(function (x) { return x.id === w.id; });
      if (idx >= 0) workspaces[idx] = w;
      else workspaces.push(w);
      workspace = w;
      selectionSeq++;
      render();
    });
    window.addEventListener('facts:workspace-changed', function (event) {
      if (event.detail && event.detail.workspaceId) loadWorkspaces(event.detail.workspaceId);
    });
    window.addEventListener('facts:business-ledger-changed', refresh);

    var initial = window.FactsBusinessPresets && window.FactsBusinessPresets.getWorkspace();
    loadWorkspaces(initial && initial.id);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
