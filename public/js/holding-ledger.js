/**
 * Holding company rollup and intercompany transfers.
 * Records educational ledger entries only.
 */
(function () {
  'use strict';

  var BUCKETS = ['NEC', 'VEL', 'RES', 'GRO', 'LIF'];
  var LABELS = { NEC: 'Operations', VEL: 'Taxes', RES: 'Reserves', GRO: 'Marketing', LIF: 'Innovation' };
  var root = null;
  var holdingId = null;
  var isAdmin = false;
  var seq = 0;
  var busy = false;
  var message = '';
  var isError = false;
  var form = { from: '', to: '', bucket: 'NEC', amount: '', memo: '' };
  var adminView = null;
  var adminId = '';
  var followSelection = false;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function el(id) { return document.getElementById(id); }
  function req() { return window.FactsLedgerRequests; }
  function money(c) { return req().money(c); }
  function path(id, suffix) { return '/api/mod_workspaces/holdings/' + encodeURIComponent(id) + suffix; }
  function activeId() {
    var s = window.FactsWorkspaceSwitcher;
    return s && s.state ? s.state.activeId : null;
  }

  function styles() {
    var s = document.createElement('style');
    s.textContent = [
      '#facts-holding-ledger{margin:0 0 28px;padding:20px;background:#141c2e;color:#e8eef6;border:1px solid rgba(255,255,255,.1);border-radius:12px;font-family:ui-sans-serif,system-ui,sans-serif;box-sizing:border-box;overflow-wrap:anywhere}',
      '#facts-holding-ledger[hidden]{display:none!important}',
      '#facts-holding-ledger h2{color:#f5c542;font-size:1.1rem;margin:0 0 8px}',
      '#facts-holding-ledger h3{font-size:1rem;margin:20px 0 8px;color:#e8eef6}',
      '#facts-holding-ledger p{color:#cbd5e1;font-size:.88rem;line-height:1.5;margin:6px 0}',
      '#facts-holding-ledger .fhl-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:10px 0}',
      '#facts-holding-ledger .fhl-card{padding:10px 12px;border:1px solid rgba(255,255,255,.12);border-radius:8px;margin-bottom:8px;font-size:.88rem;line-height:1.5}',
      '#facts-holding-ledger .fhl-card.is-active{border-color:#d4af37}',
      '#facts-holding-ledger .fhl-total strong{display:block;font-size:1.15rem;margin-top:4px}',
      '#facts-holding-ledger label{display:flex;flex-direction:column;gap:5px;font-size:.85rem;min-width:0}',
      '#facts-holding-ledger input,#facts-holding-ledger select{width:100%;box-sizing:border-box;min-height:44px;padding:8px 10px;background:#0b1220;color:#fff;border:1px solid #475569;border-radius:6px;font-size:16px}',
      '#facts-holding-ledger button{min-height:44px;padding:8px 12px;border-radius:6px;border:1px solid #f5c542;background:#f5c542;color:#111;font-weight:600;cursor:pointer}',
      '#facts-holding-ledger button.fhl-secondary{background:transparent;color:#e8eef6;border-color:#64748b}',
      '#facts-holding-ledger button:disabled{opacity:.5;cursor:default}',
      '#facts-holding-ledger .fhl-error{color:#fecaca}',
      '#facts-holding-ledger summary{cursor:pointer;min-height:32px;padding-top:6px}'
    ].join('');
    document.head.appendChild(s);
  }

  function bucketText(b) {
    return BUCKETS.map(function (k) { return LABELS[k] + ' ' + money(b[k]); }).join(' · ');
  }

  function entityCard(e, selected) {
    return '<div class="fhl-card' + (e.id === selected ? ' is-active' : '') + '" data-fhl-entity="' + esc(e.id) + '">' +
      '<strong>' + esc(e.name) + '</strong> · ' + (e.role === 'parent' ? 'Holding company' : 'Subsidiary') +
      (e.archivedReason ? ' · ' + esc(e.archivedReason) : '') +
      '<br>Total: <span data-fhl-entity-total>' + money(e.totalCents) + '</span><br>' + esc(bucketText(e.balances)) + '</div>';
  }

  function rollupHtml(r, selected) {
    var x = r.intercompanyEliminated;
    var html = '<div class="fhl-grid">' +
      '<div class="fhl-card fhl-total">Consolidated operating total<strong data-fhl-total>' + money(r.consolidated.operatingTotalCents) + '</strong></div>' +
      '<div class="fhl-card fhl-total">Intercompany transfers eliminated<strong data-fhl-eliminated>' + money(x.amountCents) + '</strong>' +
      esc(x.transferCount) + ' internal transfer' + (x.transferCount === 1 ? '' : 's') + '</div></div>' +
      '<p>' + esc(bucketText(r.consolidated.balances)) + '</p>' +
      '<p>Internal transfers move money between entities in this group, so they are excluded from combined activity and are counted once in the total.</p>';
    if (x.netWithArchivedCents) {
      html += '<p data-fhl-archived-net>Net transfers with archived subsidiaries: ' + money(x.netWithArchivedCents) + '</p>';
    }
    var sw = r.sweepSummary;
    if (sw) {
      html += '<h3>Cash sweep summary</h3><div class="fhl-card" data-fhl-sweeps>' +
        (sw.sweepCount
          ? '<strong data-fhl-sweep-net>' + money(sw.netCents) + '</strong> net swept into the holding company<br>' +
            esc(sw.sweepCount) + ' sweep' + (sw.sweepCount === 1 ? '' : 's') + ' · ' + money(sw.sweptCents) + ' swept · ' +
            money(sw.reversedCents) + ' reversed<br>Reserves ' + money(sw.byBucket.RES) + ' · Operations ' + money(sw.byBucket.NEC) +
            sw.subsidiaries.map(function (s) {
              return '<br>' + esc(s.name) + (s.archived ? ' (archived)' : '') + ': ' + money(s.netCents);
            }).join('') +
            '<br>Sweeps are included in the intercompany transfers above and are not added to the consolidated total again.'
          : 'No cash sweeps recorded.') + '</div>';
    }
    html += '<h3>Entity balances</h3><div data-fhl-entities>' +
      r.entities.map(function (e) { return entityCard(e, selected); }).join('') + '</div>';
    html += '<h3>Archived subsidiaries</h3><div data-fhl-archived>' +
      (r.archived.entities.length
        ? '<p>Detached and read-only subsidiaries are excluded from the consolidated total. Archived total: ' + money(r.archived.totalCents) + '</p>' +
          r.archived.entities.map(function (e) { return entityCard(e, selected); }).join('')
        : '<p>No archived subsidiaries.</p>') + '</div>';
    return html;
  }

  function capture() {
    if (!el('fhl-from')) return;
    form.from = el('fhl-from').value;
    form.to = el('fhl-to').value;
    form.bucket = el('fhl-bucket').value;
    form.amount = el('fhl-amount').value;
    form.memo = el('fhl-memo').value;
  }

  function status(text, error) {
    message = text || '';
    isError = Boolean(error);
    var s = el('fhl-status');
    if (s) { s.textContent = message; s.className = isError ? 'fhl-error' : ''; }
  }

  function run(action, success, onSuccess) {
    if (busy) return;
    capture();
    busy = true;
    status('Saving…');
    Array.prototype.forEach.call(root.querySelectorAll('button'), function (b) { b.disabled = true; });
    Promise.resolve().then(action).then(function () {
      if (onSuccess) onSuccess();
      message = success; isError = false;
    }).catch(function (err) {
      message = err.message || 'The transfer could not be saved.'; isError = true;
    }).then(function () {
      busy = false;
      return load(true);
    });
  }

  function render(r, transfers) {
    var selected = activeId();
    var html = '<h2>Holding Company Rollup and Transfers</h2>' +
      '<p>These entries are bookkeeping records and do not move bank funds.</p>' +
      '<p id="fhl-status" role="status" class="' + (isError ? 'fhl-error' : '') + '">' + esc(message) + '</p>';
    if (r) {
      html += '<div id="fhl-rollup">' + rollupHtml(r, selected) + '</div>';
      var members = r.holding.active ? r.entities : [];
      var ids = members.map(function (e) { return e.id; });
      html += '<h3>Intercompany transfer</h3>';
      if (!r.holding.active) {
        html += '<p>Transfers are unavailable while the holding company is inactive.</p>';
      } else if (members.length < 2) {
        html += '<p>Create or attach a subsidiary to record an intercompany transfer.</p>';
      } else {
        if (followSelection) {
          if (ids.indexOf(selected) >= 0) form.from = selected;
          followSelection = false;
        }
        if (ids.indexOf(form.from) < 0) form.from = ids.indexOf(selected) >= 0 ? selected : ids[0];
        if (ids.indexOf(form.to) < 0 || form.to === form.from) {
          form.to = ids.filter(function (id) { return id !== form.from; })[0];
        }
        var options = function (value) {
          return members.map(function (e) {
            return '<option value="' + esc(e.id) + '"' + (e.id === value ? ' selected' : '') + '>' + esc(e.name) + '</option>';
          }).join('');
        };
        html += '<form id="fhl-form"><div class="fhl-grid">' +
          '<label>From<select id="fhl-from">' + options(form.from) + '</select></label>' +
          '<label>To<select id="fhl-to">' + options(form.to) + '</select></label>' +
          '<label>Bucket<select id="fhl-bucket">' + BUCKETS.map(function (k) {
            return '<option value="' + k + '"' + (form.bucket === k ? ' selected' : '') + '>' + LABELS[k] + '</option>';
          }).join('') + '</select></label>' +
          '<label>Amount ($)<input id="fhl-amount" type="number" inputmode="decimal" min="0.01" step="0.01" required value="' + esc(form.amount) + '"></label>' +
          '<label>Memo (optional)<input id="fhl-memo" maxlength="500" value="' + esc(form.memo) + '"></label></div>' +
          '<p id="fhl-available"></p><button type="submit" id="fhl-submit">Record transfer</button></form>';
      }
      html += '<h3>Intercompany transfer history</h3><div id="fhl-history">' +
        (transfers.length ? transfers.map(function (t) {
          var reversible = !t.reversed_by && ids.indexOf(t.from_workspace_id) >= 0 && ids.indexOf(t.to_workspace_id) >= 0;
          var d = new Date(t.created_at);
          return '<div class="fhl-card" data-fhl-transfer="' + esc(t.id) + '"><strong>' + money(t.amount_cents) + '</strong> · ' +
            esc(LABELS[t.bucket] || t.bucket) + ' · ' + esc(isNaN(d.getTime()) ? '' : d.toLocaleString()) +
            (t.sweep_id ? ' · Cash sweep' : '') +
            '<br>' + esc(t.from_name) + ' → ' + esc(t.to_name) +
            (t.memo ? '<br>' + esc(t.memo) : '') +
            (t.reversed_by ? '<br>Reversed' : '<br><button type="button" class="fhl-secondary" data-fhl-reverse="' + esc(t.id) + '"' +
              (reversible ? '' : ' disabled') + '>Reverse</button>') + '</div>';
        }).join('') : '<p>No intercompany transfers recorded.</p>') + '</div>';
    }
    if (isAdmin) {
      html += '<details id="fhl-admin"' + (adminView || !r ? ' open' : '') + '><summary>Administrator: view a holding company rollup</summary>' +
        '<form id="fhl-admin-form"><div class="fhl-grid"><label>Holding company workspace ID<input id="fhl-admin-id" required value="' + esc(adminId) + '"></label></div>' +
        '<button type="submit" class="fhl-secondary">View rollup</button></form>' +
        (adminView ? '<div id="fhl-admin-view"><p>Read-only view of ' + esc(adminView.holding.name) + '</p>' + rollupHtml(adminView) + '</div>' : '') +
        '</details>';
    }
    root.hidden = false;
    root.innerHTML = html;

    var f = el('fhl-form');
    if (f) {
      var showAvailable = function () {
        var e = r.entities.find(function (x) { return x.id === el('fhl-from').value; });
        var k = el('fhl-bucket').value;
        el('fhl-available').textContent = e ? 'Available in ' + LABELS[k] + ': ' + money(e.balances[k]) : '';
      };
      el('fhl-from').addEventListener('change', showAvailable);
      el('fhl-bucket').addEventListener('change', showAvailable);
      showAvailable();
      f.addEventListener('submit', function (ev) {
        ev.preventDefault();
        capture();
        var cents = req().parseCents(form.amount, false);
        if (cents === null) return status('Enter a positive amount with at most two decimal places.', true);
        if (form.from === form.to) return status('Choose two different Business workspaces.', true);
        var body = { fromWorkspaceId: form.from, toWorkspaceId: form.to, amountCents: cents, bucket: form.bucket, memo: form.memo.trim() || null };
        run(function () { return req().submit(path(holdingId, '/transfers'), body); }, 'Intercompany transfer recorded.', function () {
          form.amount = ''; form.memo = '';
        });
      });
    }
    var a = el('fhl-admin-form');
    if (a) a.addEventListener('submit', function (ev) {
      ev.preventDefault();
      adminId = el('fhl-admin-id').value.trim();
      run(function () {
        return req().api('/api/mod_workspaces/admin/holdings/' + encodeURIComponent(adminId) + '/rollup').then(function (data) {
          adminView = data;
        }, function (err) { adminView = null; throw err; });
      }, 'Rollup loaded.');
    });
  }

  function load(keepForm) {
    if (!root || busy) return Promise.resolve();
    if (!keepForm) capture();
    var mine = ++seq;
    return req().api('/api/mod_workspaces/holdings').then(function (data) {
      if (mine !== seq) return;
      var parent = (data.workspaces || []).find(function (w) { return w.holding_tier === 'business_holding'; });
      isAdmin = Boolean(data.isAdmin);
      holdingId = parent ? parent.id : null;
      if (!data.enabled || !data.ready || (!parent && !isAdmin)) {
        root.hidden = true;
        root.innerHTML = '';
        return;
      }
      if (!parent) return render(null, []);
      return Promise.all([req().api(path(parent.id, '/rollup')), req().api(path(parent.id, '/transfers'))]).then(function (res) {
        if (mine !== seq || busy) return;
        render(res[0], res[1].transfers || []);
      });
    }).catch(function (err) {
      if (mine !== seq || !root) return;
      if (!holdingId) { root.hidden = true; return; }
      root.hidden = false;
      root.innerHTML = '<h2>Holding Company Rollup and Transfers</h2><p id="fhl-status" role="status" class="fhl-error">' + esc(err.message) + '</p>';
    });
  }

  function boot() {
    var anchor = el('facts-holding-companies') || el('facts-business-ledger');
    if (!anchor || !req()) return;
    root = document.createElement('div');
    root.id = 'facts-holding-ledger';
    root.hidden = true;
    anchor.parentNode.insertBefore(root, anchor.nextSibling);
    styles();
    root.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-fhl-reverse]');
      if (!b || busy || !holdingId) return;
      if (!window.confirm('Reverse this intercompany transfer in full? Both original entries will remain in the history.')) return;
      var id = b.getAttribute('data-fhl-reverse');
      run(function () {
        return req().submit(path(holdingId, '/transfers/' + encodeURIComponent(id) + '/reverse'), {});
      }, 'Intercompany transfer reversed.');
    });
    window.addEventListener('facts:workspace-changed', function () {
      if (!busy) {
        capture();
        followSelection = true;
      }
      load(true);
    });
    window.addEventListener('facts:business-ledger-changed', function () { load(false); });
    load(true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
