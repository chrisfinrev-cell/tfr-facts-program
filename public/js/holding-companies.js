/**
 * Holding company administration and subsidiary management.
 */
(function () {
  'use strict';

  var root = null;
  var busy = false;
  var message = '';
  var isError = false;
  var sequence = 0;
  var pendingCreate = null;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function api(path, body) {
    var headers = { Accept: 'application/json' };
    try {
      var token = localStorage.getItem('token');
      if (token) headers.Authorization = 'Bearer ' + token;
    } catch (_) { /* session cookie */ }
    if (body) headers['Content-Type'] = 'application/json';
    return fetch('/api/mod_workspaces' + path, {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      headers: headers,
      body: body ? JSON.stringify(body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || data.message || 'Request failed.');
        return data;
      });
    });
  }

  function key() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'k-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
  }

  function styles() {
    var s = document.createElement('style');
    s.textContent =
      '#facts-holding-companies{margin:0 0 28px;padding:20px;background:#141c2e;color:#e8eef6;border:1px solid rgba(255,255,255,.1);border-radius:12px;font-family:ui-sans-serif,system-ui,sans-serif;box-sizing:border-box}' +
      '#facts-holding-companies[hidden]{display:none!important}' +
      '#facts-holding-companies h2{color:#f5c542;font-size:1.1rem;margin:0 0 8px}' +
      '#facts-holding-companies h3{font-size:1rem;margin:18px 0 8px}' +
      '#facts-holding-companies p,#facts-holding-companies li{color:#cbd5e1;font-size:.88rem;line-height:1.5;overflow-wrap:anywhere}' +
      '#facts-holding-companies ul{list-style:none;padding:0;margin:10px 0}' +
      '#facts-holding-companies li{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:1px solid rgba(255,255,255,.1)}' +
      '#facts-holding-companies form{display:flex;flex-wrap:wrap;gap:10px;align-items:end;margin:12px 0}' +
      '#facts-holding-companies label{display:flex;flex-direction:column;gap:5px;font-size:.85rem;flex:1 1 180px;min-width:0}' +
      '#facts-holding-companies input{width:100%;box-sizing:border-box;min-height:44px;padding:8px 10px;background:#0b1220;color:#fff;border:1px solid #475569;border-radius:6px;font-size:16px}' +
      '#facts-holding-companies button{min-height:44px;padding:8px 12px;border-radius:6px;border:1px solid #f5c542;background:#f5c542;color:#111;font-weight:600;cursor:pointer}' +
      '#facts-holding-companies button.fhc-secondary{background:transparent;color:#e8eef6;border-color:#64748b}' +
      '#facts-holding-companies button:disabled{opacity:.5;cursor:default}' +
      '#facts-holding-companies .fhc-error{color:#fecaca}' +
      '#facts-holding-companies summary{cursor:pointer;min-height:32px;padding-top:6px}';
    document.head.appendChild(s);
  }

  function load() {
    var seq = ++sequence;
    return api('/holdings').then(function (data) {
      if (seq !== sequence || !root) return;
      var parent = (data.workspaces || []).find(function (w) { return w.holding_tier === 'business_holding'; });
      if (!data.enabled || (!parent && !data.isAdmin)) {
        root.hidden = true;
        root.innerHTML = '';
        return;
      }
      var children = parent ? data.workspaces.filter(function (w) { return w.parent_workspace_id === parent.id; }) : [];
      var detached = data.workspaces.filter(function (w) { return w.is_subsidiary && !w.parent_workspace_id; });
      var active = parent && parent.holding_status === 'ACTIVE' && parent.status === 'ACTIVE';
      var html = '<h2>Holding Company</h2><p id="fhc-status" role="status" class="' + (isError ? 'fhc-error' : '') + '">' + esc(message) + '</p>';

      if (!data.ready) {
        html += '<p>Holding companies are unavailable until the required database update is applied.</p>';
      } else {
        if (parent) {
          html += '<p><strong>' + esc(parent.name) + '</strong> · ' +
            (active ? 'Active' : 'Inactive') + ' · ' + children.length + ' of ' +
            esc(parent.max_child_workspaces) + ' subsidiaries attached.</p>';
          if (!active) html += '<p>Subsidiaries and their records are retained. Subsidiaries are read-only while the holding company is inactive.</p>';
          html += '<ul>';
          children.forEach(function (w) {
            html += '<li data-fhc-child="' + esc(w.id) + '"><span>' + esc(w.name) + '</span>' +
              '<button type="button" class="fhc-secondary" data-fhc="detach" data-id="' + esc(w.id) + '">Detach</button></li>';
          });
          detached.forEach(function (w) {
            html += '<li data-fhc-child="' + esc(w.id) + '"><span>' + esc(w.name) + ' · Detached, read-only</span>' +
              '<button type="button" class="fhc-secondary" data-fhc="attach" data-id="' + esc(w.id) + '"' +
              (active && children.length < parent.max_child_workspaces ? '' : ' disabled') + '>Attach</button></li>';
          });
          html += '</ul>';
          if (active) {
            html += '<form id="fhc-create"><label>New subsidiary name<input id="fhc-name" maxlength="120" required></label>' +
              '<button type="submit" id="fhc-create-btn"' + (children.length >= parent.max_child_workspaces ? ' disabled' : '') + '>Create subsidiary</button></form>' +
              '<p>New subsidiaries use Standard Business allocations. Detaching a subsidiary keeps its records and allocations.</p>' +
              '<button type="button" class="fhc-secondary" data-fhc="cancel">Cancel holding company</button>';
          }
        }
        if (data.isAdmin) {
          html += '<details id="fhc-admin"' + (parent ? '' : ' open') + '><summary>Administrator: grant holding company access</summary>' +
            '<p>Holding company access is granted by an administrator. Checkout is unavailable.</p>' +
            '<form id="fhc-grant"><label>Owner email<input id="fhc-email" type="email" required></label>' +
            '<label>Maximum subsidiaries<input id="fhc-limit" type="number" min="0" max="25" step="1" value="10" required></label>' +
            '<button type="submit" id="fhc-grant-btn">Grant or update access</button></form>' +
            '<form id="fhc-admin-cancel"><label>Business workspace ID to cancel<input id="fhc-cancel-id" required></label>' +
            '<button type="submit" class="fhc-secondary">Cancel holding access</button></form></details>';
        }
      }
      root.hidden = false;
      root.innerHTML = html;

      function run(request, success, selectCreated) {
        if (busy) return;
        busy = true;
        Array.prototype.forEach.call(root.querySelectorAll('button'), function (b) { b.disabled = true; });
        request().then(function (result) {
          message = success;
          isError = false;
          var reload = window.FactsWorkspaceSwitcher ? window.FactsWorkspaceSwitcher.reload() : Promise.resolve();
          return Promise.resolve(reload).then(function () {
            var switcher = window.FactsWorkspaceSwitcher;
            var target = selectCreated && result.workspace ? result.workspace.id : null;
            if (target && switcher) return switcher.switchTo(target);
            if (switcher && switcher.state.activeId) {
              window.dispatchEvent(new CustomEvent('facts:workspace-changed', { detail: { workspaceId: switcher.state.activeId } }));
            }
          });
        }).catch(function (err) {
          message = err.message || 'The change could not be saved.';
          isError = true;
        }).then(function () {
          busy = false;
          return load();
        });
      }

      var create = document.getElementById('fhc-create');
      if (create) create.addEventListener('submit', function (e) {
        e.preventDefault();
        var name = document.getElementById('fhc-name').value.trim();
        if (!pendingCreate || pendingCreate.name !== name || pendingCreate.parent !== parent.id) {
          pendingCreate = { name: name, parent: parent.id, key: key() };
        }
        var pending = pendingCreate;
        run(function () {
          return api('/' + encodeURIComponent(parent.id) + '/children', {
            name: name, idempotencyKey: pending.key
          }).then(function (result) {
            pendingCreate = null;
            return result;
          });
        }, 'Subsidiary created.', true);
      });

      var grant = document.getElementById('fhc-grant');
      if (grant) grant.addEventListener('submit', function (e) {
        e.preventDefault();
        var email = document.getElementById('fhc-email').value.trim();
        var limit = Number(document.getElementById('fhc-limit').value);
        run(function () {
          return api('/admin/holdings/grant', { ownerEmail: email, maxChildWorkspaces: limit });
        }, 'Holding company access saved.');
      });

      var adminCancel = document.getElementById('fhc-admin-cancel');
      if (adminCancel) adminCancel.addEventListener('submit', function (e) {
        e.preventDefault();
        var id = document.getElementById('fhc-cancel-id').value.trim();
        if (!window.confirm('Cancel holding company access? Workspaces and records will be retained, and subsidiaries will become read-only.')) return;
        run(function () {
          return api('/admin/holdings/' + encodeURIComponent(id) + '/cancel', {});
        }, 'Holding company access cancelled.');
      });

      root.onclick = function (e) {
        var b = e.target.closest('[data-fhc]');
        if (!b || !parent) return;
        var id = b.getAttribute('data-id');
        var action = b.getAttribute('data-fhc');
        if (action === 'detach') {
          if (!window.confirm('Detach this subsidiary? Its records and allocations will be retained, and it will become read-only until reattached.')) return;
          run(function () {
            return api('/' + encodeURIComponent(parent.id) + '/children/' + encodeURIComponent(id) + '/detach', {});
          }, 'Subsidiary detached.');
        } else if (action === 'attach') {
          run(function () {
            return api('/' + encodeURIComponent(parent.id) + '/children/attach', { childWorkspaceId: id });
          }, 'Subsidiary attached.');
        } else if (action === 'cancel') {
          if (!window.confirm('Cancel this holding company? Workspaces and records will be retained, and subsidiaries will become read-only. An administrator can restore access.')) return;
          run(function () {
            return api('/holdings/' + encodeURIComponent(parent.id) + '/cancel', {});
          }, 'Holding company cancelled.');
        }
      };
    }).catch(function () {
      if (root && seq === sequence && !root.innerHTML) root.hidden = true;
    });
  }

  function boot() {
    var ledger = document.getElementById('facts-business-ledger');
    if (!ledger && !/^\/app(\.html)?\/?$/.test(location.pathname)) return;
    root = document.createElement('div');
    root.id = 'facts-holding-companies';
    root.hidden = true;
    if (ledger && ledger.parentNode) ledger.parentNode.insertBefore(root, ledger);
    else {
      var switcher = document.getElementById('facts-workspace-switcher');
      if (switcher && switcher.parentNode) switcher.parentNode.insertBefore(root, switcher.nextSibling);
      else document.body.appendChild(root);
    }
    styles();
    load();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
