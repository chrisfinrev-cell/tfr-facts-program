/**
 * Manual holding company cash sweeps for the owner.
 * Records educational ledger entries only.
 */
(function () {
  'use strict';

  var BUCKETS = ['RES', 'NEC'];
  var LABELS = { RES: 'Reserves', NEC: 'Operations' };
  var root = null;
  var holdingId = null;
  var seq = 0;
  var busy = false;
  var message = '';
  var isError = false;
  var state = null;
  var preview = null;
  var chosen = {};
  var memo = '';
  var retry = null;
  var drafts = {};

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function el(id) { return document.getElementById(id); }
  function req() { return window.FactsLedgerRequests; }
  function money(c) { return req().money(c); }
  function path(suffix) { return '/api/mod_workspaces/holdings/' + encodeURIComponent(holdingId) + '/sweeps' + (suffix || ''); }
  function dollars(c) { return (Number(c || 0) / 100).toFixed(2); }

  function styles() {
    var s = document.createElement('style');
    s.textContent = [
      '#facts-holding-sweeps{margin:0 0 28px;padding:20px;background:#141c2e;color:#e8eef6;border:1px solid rgba(255,255,255,.1);border-radius:12px;font-family:ui-sans-serif,system-ui,sans-serif;box-sizing:border-box;overflow-wrap:anywhere}',
      '#facts-holding-sweeps[hidden]{display:none!important}',
      '#facts-holding-sweeps h2{color:#f5c542;font-size:1.1rem;margin:0 0 8px}',
      '#facts-holding-sweeps h3{font-size:1rem;margin:20px 0 8px;color:#e8eef6}',
      '#facts-holding-sweeps p{color:#cbd5e1;font-size:.88rem;line-height:1.5;margin:6px 0}',
      '#facts-holding-sweeps .fhs-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:10px 0}',
      '#facts-holding-sweeps .fhs-card{padding:10px 12px;border:1px solid rgba(255,255,255,.12);border-radius:8px;margin-bottom:8px;font-size:.88rem;line-height:1.5}',
      '#facts-holding-sweeps label{display:flex;flex-direction:column;gap:5px;font-size:.85rem;min-width:0}',
      '#facts-holding-sweeps label.fhs-check{flex-direction:row;align-items:center;gap:8px;min-height:32px}',
      '#facts-holding-sweeps input,#facts-holding-sweeps select{width:100%;box-sizing:border-box;min-height:44px;padding:8px 10px;background:#0b1220;color:#fff;border:1px solid #475569;border-radius:6px;font-size:16px}',
      '#facts-holding-sweeps input[type=checkbox]{width:20px;height:20px;min-height:0;padding:0;flex:none}',
      '#facts-holding-sweeps button{min-height:44px;padding:8px 12px;border-radius:6px;border:1px solid #f5c542;background:#f5c542;color:#111;font-weight:600;cursor:pointer}',
      '#facts-holding-sweeps button.fhs-secondary{background:transparent;color:#e8eef6;border-color:#64748b}',
      '#facts-holding-sweeps button:disabled{opacity:.5;cursor:default}',
      '#facts-holding-sweeps .fhs-error{color:#fecaca}',
      '#facts-holding-sweeps summary{cursor:pointer;min-height:32px;padding-top:6px}'
    ].join('');
    document.head.appendChild(s);
  }

  function status(text, error) {
    message = text || '';
    isError = Boolean(error);
    var s = el('fhs-status');
    if (s) { s.textContent = message; s.className = isError ? 'fhs-error' : ''; }
  }

  function capture() {
    if (el('fhs-memo')) memo = el('fhs-memo').value;
    Array.prototype.forEach.call(root.querySelectorAll('[data-fhs-rule]'), function (f) {
      var id = f.getAttribute('data-fhs-rule');
      var d = {
        bucket: f.querySelector('[data-fhs-bucket]').value,
        retain: f.querySelector('[data-fhs-retain]').value,
        enabled: f.querySelector('[data-fhs-enabled]').checked
      };
      var saved = ((state && state.rules) || []).find(function (r) { return r.subsidiaryId === id; });
      if (saved && d.bucket === saved.bucket && d.enabled === saved.enabled && req().parseCents(d.retain, true) === saved.retainCents) {
        delete drafts[id];
      } else {
        drafts[id] = d;
      }
    });
  }

  function run(action, success) {
    if (busy) return;
    capture();
    busy = true;
    status('Working…');
    Array.prototype.forEach.call(root.querySelectorAll('button'), function (b) { b.disabled = true; });
    Promise.resolve().then(action).then(function () {
      message = success; isError = false;
    }).catch(function (err) {
      message = err.message || 'The cash sweep request failed.'; isError = true;
    }).then(function () {
      busy = false;
      return load(true);
    });
  }

  function ruleHtml(r) {
    var d = drafts[r.subsidiaryId] || { bucket: r.bucket, retain: dollars(r.retainCents), enabled: r.enabled };
    return '<form class="fhs-card" data-fhs-rule="' + esc(r.subsidiaryId) + '"><strong>' + esc(r.name) + '</strong>' +
      '<div class="fhs-grid"><label>Sweep bucket<select data-fhs-bucket>' + BUCKETS.map(function (k) {
        return '<option value="' + k + '"' + (d.bucket === k ? ' selected' : '') + '>' + LABELS[k] + '</option>';
      }).join('') + '</select></label>' +
      '<label>Keep in subsidiary ($)<input data-fhs-retain type="number" inputmode="decimal" min="0" step="0.01" value="' + esc(d.retain) + '"></label></div>' +
      '<label class="fhs-check"><input type="checkbox" data-fhs-enabled' + (d.enabled ? ' checked' : '') + '>Include in cash sweeps</label>' +
      '<button type="submit" class="fhs-secondary">Save rule</button></form>';
  }

  function selectedItems() {
    if (!preview) return [];
    return preview.subsidiaries.filter(function (s) { return s.eligibleCents > 0 && chosen[s.subsidiaryId]; })
      .map(function (s) { return { subsidiaryId: s.subsidiaryId, amountCents: s.eligibleCents, bucket: s.bucket }; });
  }

  function previewHtml() {
    if (!preview) return '';
    var html = '<div id="fhs-preview">' + preview.subsidiaries.map(function (s) {
      var detail = LABELS[s.bucket] + ' available ' + money(s.availableCents) + ' · kept ' + money(s.retainCents);
      return '<div class="fhs-card" data-fhs-preview="' + esc(s.subsidiaryId) + '">' +
        (s.eligibleCents > 0
          ? '<label class="fhs-check"><input type="checkbox" data-fhs-choose="' + esc(s.subsidiaryId) + '"' +
            (chosen[s.subsidiaryId] ? ' checked' : '') + (retry ? ' disabled' : '') + '><span><strong>' + esc(s.name) +
            '</strong> · <span data-fhs-eligible>' + money(s.eligibleCents) + '</span></span></label>'
          : '<strong>' + esc(s.name) + '</strong> · <span data-fhs-eligible>' + money(0) + '</span>' +
            (s.enabled ? '' : ' · Excluded by its rule') + '<br>') +
        esc(detail) + '</div>';
    }).join('') + '</div>';
    if (preview.totalEligibleCents > 0) {
      html += '<p id="fhs-selected"></p><div class="fhs-grid"><label>Memo (optional)<input id="fhs-memo" maxlength="500" value="' +
        esc(memo) + '"' + (retry ? ' disabled' : '') + '></label></div>' +
        '<button type="button" id="fhs-execute">' + (retry ? 'Retry cash sweep' : 'Record cash sweep') + '</button>';
    } else {
      html += '<p>No subsidiary has an eligible amount to sweep.</p>';
    }
    return html;
  }

  function historyHtml(sweeps, members) {
    if (!sweeps.length) return '<p>No cash sweeps recorded.</p>';
    return sweeps.map(function (s) {
      var d = new Date(s.created_at);
      var reversible = state.active && s.status === 'RECORDED' && s.items.every(function (i) {
        return members.indexOf(i.subsidiary_workspace_id) >= 0;
      });
      return '<div class="fhs-card" data-fhs-sweep="' + esc(s.id) + '"><strong>' + money(s.total_cents) + '</strong> · ' +
        esc(isNaN(d.getTime()) ? '' : d.toLocaleString()) +
        s.items.map(function (i) {
          return '<br>' + esc(i.subsidiary_name) + ': ' + money(i.amount_cents) + ' ' + esc(LABELS[i.bucket] || i.bucket) +
            (i.reversed_by ? ' (reversed)' : '');
        }).join('') +
        (s.memo ? '<br>' + esc(s.memo) : '') +
        (s.status === 'REVERSED' ? '<br>Reversed'
          : s.status === 'PARTIALLY_REVERSED' ? '<br>Partly reversed. Reverse the remaining transfers in the intercompany transfer history.'
          : '<br><button type="button" class="fhs-secondary" data-fhs-reverse="' + esc(s.id) + '"' + (reversible ? '' : ' disabled') + '>Reverse sweep</button>') +
        '</div>';
    }).join('');
  }

  function render() {
    var rulesOpen = el('fhs-rules') ? el('fhs-rules').open : false;
    var rules = state.rules || [];
    var html = '<h2>Holding Company Cash Sweeps</h2>' +
      '<p>Manually move eligible funds from attached subsidiaries into the holding company. The same bucket is used on both sides. ' +
      'These entries are bookkeeping records and do not move bank funds.</p>' +
      '<p id="fhs-status" role="status" class="' + (isError ? 'fhs-error' : '') + '">' + esc(message) + '</p>';
    if (!state.active) {
      html += '<p>Cash sweeps are unavailable while the holding company is inactive.</p>';
    } else if (!rules.length) {
      html += '<p>Create or attach an active subsidiary to sweep funds.</p>';
    } else {
      html += '<details id="fhs-rules"' + (rulesOpen ? ' open' : '') + '><summary>Sweep rules</summary>' +
        '<p>By default, each subsidiary sweeps its full Reserves balance. You can switch to Operations or keep an amount in the subsidiary.</p>' +
        rules.map(ruleHtml).join('') + '</details>' +
        '<h3>Sweep preview</h3>' +
        '<button type="button" id="fhs-preview-btn" class="fhs-secondary"' + (retry ? ' disabled' : '') + '>' +
        (preview ? 'Refresh preview' : 'Preview sweep') + '</button>' +
        (preview ? '<p>Preview of eligible amounts. Nothing is recorded until you record the sweep.</p>' + previewHtml() : '');
    }
    html += '<h3>Cash sweep history</h3><div id="fhs-history">' +
      historyHtml(state.sweeps || [], rules.map(function (r) { return r.subsidiaryId; })) + '</div>';
    root.hidden = false;
    root.innerHTML = html;
    showSelected();
  }

  function showSelected() {
    var out = el('fhs-selected');
    if (!out) return;
    var items = selectedItems();
    var sum = items.reduce(function (t, i) { return t + i.amountCents; }, 0);
    out.textContent = 'Selected to sweep: ' + money(sum);
    el('fhs-execute').disabled = !items.length;
  }

  function execute() {
    var body = retry || { items: selectedItems(), memo: (el('fhs-memo').value || '').trim() || null };
    if (!body.items.length) return status('Choose at least one subsidiary.', true);
    var sum = body.items.reduce(function (t, i) { return t + i.amountCents; }, 0);
    if (!retry && !window.confirm('Record a cash sweep of ' + money(sum) + ' into the holding company?')) return;
    run(function () {
      return req().submit(path(), body).then(function () {
        retry = null; preview = null; chosen = {}; memo = '';
      }, function (err) {
        var definite = err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
        if (definite) {
          retry = null;
          if (err.status === 409 || err.status === 404) { preview = null; chosen = {}; }
        } else {
          retry = body;
        }
        throw err;
      });
    }, 'Cash sweep recorded.');
  }

  function load(keep) {
    if (!root || busy) return Promise.resolve();
    if (!keep) capture();
    var mine = ++seq;
    return req().api('/api/mod_workspaces/holdings').then(function (data) {
      if (mine !== seq) return;
      var parent = (data.workspaces || []).find(function (w) { return w.holding_tier === 'business_holding'; });
      if (!data.enabled || !data.ready || !parent) {
        holdingId = null; preview = null; retry = null; state = null;
        root.hidden = true; root.innerHTML = '';
        return;
      }
      if (holdingId !== parent.id) { preview = null; retry = null; drafts = {}; }
      holdingId = parent.id;
      return req().api(path()).then(function (res) {
        if (mine !== seq || busy) return;
        state = res;
        if (!res.active) { preview = null; retry = null; }
        render();
      });
    }).catch(function (err) {
      if (mine !== seq || !root) return;
      if (!holdingId) { root.hidden = true; return; }
      root.hidden = false;
      root.innerHTML = '<h2>Holding Company Cash Sweeps</h2><p id="fhs-status" role="status" class="fhs-error">' + esc(err.message) + '</p>';
    });
  }

  function refresh() {
    if (busy) return;
    capture();
    if (preview && !retry) {
      preview = null; chosen = {};
      message = 'Balances or workspaces changed. Preview the sweep again.';
      isError = false;
    }
    load(true);
  }

  function boot() {
    var anchor = el('facts-holding-ledger');
    if (!anchor || !req()) return;
    root = document.createElement('div');
    root.id = 'facts-holding-sweeps';
    root.hidden = true;
    anchor.parentNode.insertBefore(root, anchor.nextSibling);
    styles();

    root.addEventListener('change', function (ev) {
      var id = ev.target.getAttribute('data-fhs-choose');
      if (!id) return;
      chosen[id] = ev.target.checked;
      showSelected();
    });
    root.addEventListener('submit', function (ev) {
      var f = ev.target.closest('[data-fhs-rule]');
      if (!f) return;
      ev.preventDefault();
      if (busy) return;
      capture();
      var id = f.getAttribute('data-fhs-rule');
      var d = {
        bucket: f.querySelector('[data-fhs-bucket]').value,
        retain: f.querySelector('[data-fhs-retain]').value,
        enabled: f.querySelector('[data-fhs-enabled]').checked
      };
      var retain = req().parseCents(d.retain, true);
      if (retain === null) return status('Enter an amount to keep with at most two decimal places.', true);
      run(function () {
        return req().api(path('/rules/' + encodeURIComponent(id)), { bucket: d.bucket, retainCents: retain, enabled: d.enabled })
          .then(function () {
            delete drafts[id];
            if (!retry) { preview = null; chosen = {}; }
          });
      }, 'Sweep rule saved.');
    });
    root.addEventListener('click', function (ev) {
      var b = ev.target.closest('button');
      if (!b || busy || !holdingId) return;
      if (b.id === 'fhs-preview-btn') {
        run(function () {
          return req().api(path('/preview')).then(function (data) {
            preview = data; chosen = {};
            data.subsidiaries.forEach(function (s) { chosen[s.subsidiaryId] = s.eligibleCents > 0; });
          }, function (err) { preview = null; throw err; });
        }, 'Sweep preview ready.');
      } else if (b.id === 'fhs-execute') {
        execute();
      } else if (b.hasAttribute('data-fhs-reverse')) {
        if (!window.confirm('Reverse this cash sweep in full? The original entries will remain in the history.')) return;
        var id = b.getAttribute('data-fhs-reverse');
        run(function () {
          return req().submit(path('/' + encodeURIComponent(id) + '/reverse'), {}).then(function () {
            if (!retry) { preview = null; chosen = {}; }
          });
        }, 'Cash sweep reversed.');
      }
    });
    window.addEventListener('facts:workspace-changed', refresh);
    window.addEventListener('facts:business-ledger-changed', refresh);
    load(true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
