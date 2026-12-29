/**
 * Workspace Switcher — Business (5-Bucket) / Personal (6-Bucket)
 * Vanilla JS equivalent of WorkspaceSwitcher.tsx for FACTS public/.
 *
 * Behaviors:
 * 1. Unlock Elite → POST elite-checkout → window.location.assign(checkoutUrl)
 * 2. ?elite_upgraded=1 → success banner + refresh + switch to workspace + strip query
 * 3. ?elite_canceled=1 → error banner + strip query
 * 4. Owner's Draw → POST /api/workspaces/owner-draw
 * 5. Personal badge: Elite vs Individual • Included
 * 6. min-height 44px touch targets
 */
(function () {
  'use strict';

  var ROOT_ID = 'facts-workspace-switcher';
  var state = {
    workspaces: [],
    activeId: null,
    loading: false,
    drawOpen: false,
    amountCents: 10000,
    memo: '',
    banner: null, // { type: 'success'|'error', text: string }
    unlocking: false,
    portalLoading: false
  };

  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: Object.assign(
        { Accept: 'application/json' },
        opts.body ? { 'Content-Type': 'application/json' } : {},
        opts.headers || {}
      ),
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error((data && (data.error || data.message)) || res.statusText);
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function findById(id) {
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].id === id) return state.workspaces[i];
    }
    return null;
  }

  function findByKind(kind) {
    if (kind === 'BUSINESS') {
      var active = findById(state.activeId);
      if (active && active.kind === 'BUSINESS') return active;
      var previous = findById(state.lastBusinessId);
      if (previous && previous.kind === 'BUSINESS') return previous;
      for (var j = 0; j < state.workspaces.length; j++) {
        var w = state.workspaces[j];
        if (w.kind === 'BUSINESS' && !w.isSubsidiary) return w;
      }
    }
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].kind === kind) return state.workspaces[i];
    }
    return null;
  }

  function hasHierarchy() {
    return state.workspaces.some(function (w) { return w.holdingTier || w.isSubsidiary; }) ||
      state.workspaces.filter(function (w) { return w.kind === 'BUSINESS'; }).length > 1;
  }

  function activeWorkspace() {
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].id === state.activeId) return state.workspaces[i];
    }
    return state.workspaces[0] || null;
  }

  function badge(ws) {
    if (!ws) return '';
    if (ws.kind === 'BUSINESS') {
      if (ws.holdingTier) {
        return (ws.holdingStatus === 'CANCELLED' ? 'Holding company · Cancelled' : 'Holding company') + ' · 5-Bucket';
      }
      if (ws.isSubsidiary) return (ws.parentWorkspaceId ? 'Subsidiary' : 'Detached subsidiary') + ' · 5-Bucket';
      return 'Business · 5-Bucket';
    }
    if (ws.eliteUnlocked) return 'Personal · Elite';
    if (ws.tierCode === 'INDIVIDUAL') return 'Personal · Individual · Included';
    return 'Personal · Free';
  }

  function personalSegmentLabel(personal) {
    if (!personal) return 'Personal';
    if (personal.eliteUnlocked) return 'Elite';
    if (personal.tierCode === 'INDIVIDUAL' || personal.tier_code === 'INDIVIDUAL') {
      return 'Individual · Included';
    }
    return 'Free';
  }

  function stripEliteQueryParams() {
    try {
      var url = new URL(window.location.href);
      var changed = false;
      ['elite_upgraded', 'elite_canceled', 'portal_return', 'session_id'].forEach(function (key) {
        if (url.searchParams.has(key)) {
          url.searchParams.delete(key);
          changed = true;
        }
      });
      // Keep workspace= for deep-link, or strip after switch — keep workspace id in state only
      if (changed) {
        window.history.replaceState({}, '', url.pathname + (url.search ? url.search : '') + url.hash);
      }
    } catch (_) { /* ignore */ }
  }

  function dispatchWorkspaceChanged(workspaceId) {
    try {
      window.dispatchEvent(
        new CustomEvent('facts:workspace-changed', { detail: { workspaceId: workspaceId } })
      );
    } catch (_) { /* ignore */ }
  }

  function render() {
    var root = document.getElementById(ROOT_ID);
    if (!root) return;

    var biz = findByKind('BUSINESS');
    var personal = findByKind('PERSONAL');
    if (!biz && !personal && !state.banner) {
      root.innerHTML = '';
      root.hidden = true;
      return;
    }
    root.hidden = false;

    var active = activeWorkspace();
    if (active && active.kind === 'BUSINESS') state.lastBusinessId = active.id;
    var html = '';

    if (state.banner) {
      html +=
        '<div class="fws-banner fws-banner-' +
        state.banner.type +
        '" role="status">' +
        String(state.banner.text || '') +
        ' <button type="button" class="fws-banner-dismiss" data-action="dismiss-banner" aria-label="Dismiss">×</button>' +
        '</div>';
    }

    if (biz || personal) {
      html += '<div class="fws-bar" role="group" aria-label="Workspace switcher">';
      html += '<div class="fws-segments' + (hasHierarchy() ? ' fws-hierarchy' : '') + '">';

      if (hasHierarchy()) {
        var renderWorkspace = function (w, depth) {
          var status = w.status !== 'ACTIVE' ? ' · Inactive' : '';
          return '<button type="button" class="fws-seg' + (depth ? ' fws-child' : '') +
            (active && active.id === w.id ? ' is-active' : '') + '"' +
            (active && active.id === w.id ? ' aria-current="true"' : '') +
            ' data-ws-id="' + esc(w.id) + '">' +
            (depth ? '<span aria-hidden="true">↳ </span>' : '') +
            esc(w.name) + ' <span class="fws-badge">' + esc(badge(w) + status) + '</span></button>';
        };
        state.workspaces.forEach(function (w) {
          if (w.kind !== 'BUSINESS' || (w.parentWorkspaceId && findById(w.parentWorkspaceId))) return;
          html += renderWorkspace(w, 0);
          state.workspaces.forEach(function (child) {
            if (child.parentWorkspaceId === w.id) html += renderWorkspace(child, 1);
          });
        });
        state.workspaces.forEach(function (w) {
          if (w.kind === 'PERSONAL') html += renderWorkspace(w, 0);
        });
      } else {

        if (biz) {
          html +=
            '<button type="button" class="fws-seg' +
            (active && active.id === biz.id ? ' is-active' : '') +
            '" data-ws-id="' +
            biz.id +
            '">Business <span class="fws-badge">5-Bucket</span></button>';
        }
        if (personal) {
          html +=
            '<button type="button" class="fws-seg' +
            (active && active.id === personal.id ? ' is-active' : '') +
            '" data-ws-id="' +
            personal.id +
            '">Personal <span class="fws-badge">' +
            personalSegmentLabel(personal) +
            '</span></button>';
        }
      }

      html += '</div>';

      html += '<div class="fws-meta">' + badge(active) + '</div>';

      html += '<div class="fws-actions">';
      if (biz && personal) {
        html +=
          '<button type="button" class="fws-btn" data-action="owner-draw">Owner\'s Draw</button>';
      }
      if (personal && active && active.kind === 'PERSONAL') {
        if (!personal.eliteUnlocked) {
          html +=
            '<button type="button" class="fws-btn fws-btn-elite" data-action="unlock-elite"' +
            (state.unlocking ? ' disabled' : '') +
            '>' +
            (state.unlocking ? 'Starting checkout…' : 'Unlock Elite Tier') +
            '</button>';
        } else {
          html +=
            '<button type="button" class="fws-btn fws-btn-quiet" data-action="manage-elite"' +
            (state.portalLoading ? ' disabled' : '') +
            '>' +
            (state.portalLoading ? 'Opening Billing…' : 'Manage Elite Billing') +
            '</button>';
        }
      }
      html += '</div>';

      if (state.drawOpen && biz && personal) {
        html += '<div class="fws-draw">';
        if (hasHierarchy()) {
          html += '<div class="fws-draw-from" id="fws-draw-from">From ' + esc(biz.name) + ' to ' + esc(personal.name) + '</div>';
        }
        var source = state.drawSource || 'NEC';
        var sourceNames = { NEC: 'Operations', VEL: 'Taxes', RES: 'Reserves', GRO: 'Marketing', LIF: 'Innovation' };
        html += '<label>From Business bucket <select id="fws-source">' +
          Object.keys(sourceNames).map(function (key) {
            var available = state.drawBalances ? ' — ' + (state.drawBalances[key] / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' }) : '';
            return '<option value="' + key + '"' + (source === key ? ' selected' : '') + '>' + sourceNames[key] + available + '</option>';
          }).join('') + '</select></label>';
        html +=
          '<label>Amount (USD) <input type="number" min="0.01" step="0.01" id="fws-amount" value="' +
          (state.amountCents / 100).toFixed(2) +
          '"></label>';
        html +=
          '<label>Memo <input type="text" id="fws-memo" maxlength="200" value="' +
          String(state.memo || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') +
          '"></label>';
        html +=
          '<button type="button" class="fws-btn" data-action="confirm-draw"' +
          (state.drawBusy ? ' disabled' : '') + '>' +
          (state.drawBusy ? 'Recording…' : 'Transfer to Personal') + '</button>';
        html +=
          '<button type="button" class="fws-btn fws-btn-quiet" data-action="cancel-draw">Cancel</button>';
        html += '</div>';
      }

      html += '</div>';
    }

    root.innerHTML = html;
  }

  function ensureStyles() {
    if (document.getElementById('fws-styles')) return;
    var style = document.createElement('style');
    style.id = 'fws-styles';
    style.textContent =
      '#' +
      ROOT_ID +
      '{font-family:Georgia,"Times New Roman",serif;margin:0.75rem 0}' +
      '.fws-banner{display:flex;align-items:center;justify-content:space-between;gap:0.75rem;' +
      'padding:0.65rem 0.85rem;margin-bottom:0.5rem;min-height:44px}' +
      '.fws-banner-success{background:rgba(16,185,129,0.15);border:1px solid rgba(16,185,129,0.45);color:#d1fae5}' +
      '.fws-banner-error{background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.45);color:#fecaca}' +
      '.fws-banner-dismiss{appearance:none;border:0;background:transparent;color:inherit;font-size:1.25rem;' +
      'cursor:pointer;min-width:44px;min-height:44px}' +
      '.fws-bar{display:flex;flex-wrap:wrap;gap:0.75rem;align-items:center;' +
      'padding:0.65rem 0.85rem;background:linear-gradient(135deg,#1a2332,#0f1724);' +
      'color:#e8eef6;border:1px solid rgba(212,175,55,0.25)}' +
      '.fws-segments{display:flex;gap:0.35rem}' +
      '.fws-hierarchy{display:flex;flex-direction:column;width:100%;min-width:0}' +
      '.fws-hierarchy .fws-seg{text-align:left;overflow-wrap:anywhere;max-width:100%;box-sizing:border-box}' +
      '.fws-hierarchy .fws-child{width:calc(100% - 20px);margin-left:20px}' +
      '.fws-draw-from{width:100%;font-size:0.85rem;overflow-wrap:anywhere}' +
      '.fws-seg{appearance:none;border:1px solid rgba(255,255,255,0.18);' +
      'background:transparent;color:#d7e0ea;padding:0.45rem 0.7rem;cursor:pointer;' +
      'min-height:44px}' +
      '.fws-seg.is-active{background:rgba(212,175,55,0.18);border-color:#d4af37;color:#fff}' +
      '.fws-badge{display:inline-block;margin-left:0.35rem;font-size:0.7rem;opacity:0.85;' +
      'font-family:ui-sans-serif,system-ui,sans-serif}' +
      '.fws-meta{font-size:0.8rem;opacity:0.8;flex:1}' +
      '.fws-actions{display:flex;gap:0.4rem;flex-wrap:wrap}' +
      '.fws-btn{appearance:none;border:1px solid #d4af37;background:#d4af37;color:#111;' +
      'padding:0.4rem 0.7rem;cursor:pointer;min-height:44px;font-weight:600}' +
      '.fws-btn:disabled{opacity:0.6;cursor:wait}' +
      '.fws-btn-elite{background:transparent;color:#d4af37}' +
      '.fws-btn-quiet{background:transparent;border-color:rgba(255,255,255,0.25);color:#ccc}' +
      '.fws-draw{width:100%;display:flex;flex-wrap:wrap;gap:0.5rem;align-items:end;' +
      'padding-top:0.5rem;border-top:1px solid rgba(255,255,255,0.12)}' +
      '.fws-draw label{display:flex;flex-direction:column;gap:0.2rem;font-size:0.75rem}' +
      '.fws-draw select{min-height:44px;padding:0.35rem 0.5rem;background:#0b1220;color:#fff;' +
      'border:1px solid rgba(255,255,255,0.2);max-width:100%}' +
      '.fws-draw input{max-width:100%;min-height:44px;padding:0.35rem 0.5rem;background:#0b1220;color:#fff;' +
      'border:1px solid rgba(255,255,255,0.2)}';
    document.head.appendChild(style);
  }

  function load() {
    return api('/api/workspaces')
      .catch(function () {
        return api('/api/mod_workspaces');
      })
      .then(function (data) {
        state.workspaces = (data && data.workspaces) || [];
        if (!state.activeId || !findById(state.activeId)) {
          state.activeId =
            (data && data.activeWorkspaceId) ||
            (state.workspaces[0] && state.workspaces[0].id);
        }
        render();
        return data;
      })
      .catch(function () {
        /* not logged in / module unavailable */
      });
  }

  function switchTo(workspaceId) {
    return api('/api/workspaces/switch', { method: 'POST', body: { workspaceId: workspaceId } })
      .catch(function () {
        return api('/api/mod_workspaces/switch', {
          method: 'POST',
          body: { workspaceId: workspaceId }
        });
      })
      .then(function () {
        state.activeId = workspaceId;
        state.drawOpen = false;
        state.drawBalances = null;
        render();
        dispatchWorkspaceChanged(workspaceId);
      });
  }

  function handleReturnQueryFlags() {
    var params;
    try {
      params = new URLSearchParams(window.location.search);
    } catch (_) {
      return Promise.resolve();
    }

    var upgraded = params.get('elite_upgraded') === '1';
    var canceled = params.get('elite_canceled') === '1';
    var portalReturn = params.get('portal_return') === '1';
    var workspaceParam = params.get('workspace');

    if (!upgraded && !canceled && !portalReturn) return Promise.resolve();

    return load().then(function () {
      if (upgraded) {
        state.banner = {
          type: 'success',
          text: 'Elite Tier unlocked on your Personal workspace. Turbo Mode and advanced tools unlock at Level 7.'
        };
        var personal = findByKind('PERSONAL');
        var targetId = workspaceParam || (personal && personal.id);
        if (targetId) {
          return switchTo(targetId).then(function () {
            stripEliteQueryParams();
            render();
          });
        }
      } else if (canceled) {
        state.banner = {
          type: 'error',
          text: 'Elite checkout was canceled. Your Personal seat remains Individual · Included with Business.'
        };
      } else if (portalReturn) {
        state.banner = {
          type: 'success',
          text: 'Returned from Stripe billing portal. Elite subscription status will refresh shortly.'
        };
        if (workspaceParam) state.activeId = workspaceParam;
      }
      stripEliteQueryParams();
      render();
    });
  }

  function loadDrawBalances() {
    var biz = findByKind('BUSINESS');
    if (!biz || !window.FactsLedgerRequests) return;
    window.FactsLedgerRequests.api('/api/mod_workspaces/' + encodeURIComponent(biz.id) + '/business-ledger')
      .then(function (data) {
        var current = findByKind('BUSINESS');
        if (!current || current.id !== biz.id) return;
        state.drawBalances = data.balances;
        var select = document.getElementById('fws-source');
        if (!select) return;
        var names = { NEC: 'Operations', VEL: 'Taxes', RES: 'Reserves', GRO: 'Marketing', LIF: 'Innovation' };
        Array.prototype.forEach.call(select.options, function (option) {
          option.textContent = names[option.value] + ' — ' + window.FactsLedgerRequests.money(data.balances[option.value]);
        });
      })
      .catch(function () { /* The transfer request reports any server error. */ });
  }

  window.addEventListener('facts:business-ledger-changed', function () {
    if (state.drawOpen) loadDrawBalances();
  });

  function onClick(e) {
    var btn = e.target.closest('[data-ws-id], [data-action]');
    if (!btn) return;

    if (btn.getAttribute('data-ws-id')) {
      switchTo(btn.getAttribute('data-ws-id')).catch(function (err) {
        window.alert(err.message || 'Could not switch workspace');
      });
      return;
    }

    var action = btn.getAttribute('data-action');
    if (action === 'dismiss-banner') {
      state.banner = null;
      render();
      return;
    }
    if (action === 'owner-draw') {
      state.drawOpen = true;
      state.drawBalances = null;
      render();
      loadDrawBalances();
      return;
    }
    if (action === 'cancel-draw') {
      state.drawOpen = false;
      render();
      return;
    }
    if (action === 'confirm-draw') {
      var biz = findByKind('BUSINESS');
      var personal = findByKind('PERSONAL');
      var amountEl = document.getElementById('fws-amount');
      var memoEl = document.getElementById('fws-memo');
      if (state.drawBusy) return;
      var sourceEl = document.getElementById('fws-source');
      state.drawSource = sourceEl ? sourceEl.value : 'NEC';
      state.memo = memoEl ? memoEl.value : '';
      var requests = window.FactsLedgerRequests;
      var parsed = requests ? requests.parseCents(amountEl ? amountEl.value : '', false) : null;
      if (!biz || !personal || parsed === null) {
        window.alert('Enter a positive amount with at most two decimal places.');
        return;
      }
      state.amountCents = parsed;
      state.drawBusy = true;
      btn.disabled = true;
      btn.textContent = 'Recording…';
      requests.submit('/api/mod_workspaces/owner-draw', {
          businessWorkspaceId: biz.id,
          personalWorkspaceId: personal.id,
          amountCents: state.amountCents,
          sourceBusinessBucket: state.drawSource,
          memo: state.memo || null
      })
        .then(function (data) {
          state.drawBusy = false;
          state.activeId = personal.id;
          state.drawOpen = false;
          state.banner = {
            type: 'success',
            text: (data && data.message) || 'Owner\'s Draw recorded. Viewing Personal workspace.'
          };
          render();
          dispatchWorkspaceChanged(personal.id);
        })
        .catch(function (err) {
          state.drawBusy = false;
          var current = document.querySelector('#facts-workspace-switcher [data-action="confirm-draw"]');
          if (current) {
            current.disabled = false;
            current.textContent = 'Transfer to Personal';
          }
          window.alert(err.message || 'Owner\'s Draw failed');
        });
      return;
    }
    if (action === 'unlock-elite') {
      var personalWs = findByKind('PERSONAL');
      if (!personalWs || state.unlocking) return;
      state.unlocking = true;
      render();
      api(
        '/api/billing/workspaces/' + encodeURIComponent(personalWs.id) + '/elite-checkout',
        { method: 'POST', body: {} }
      )
        .then(function (data) {
          if (data && data.checkoutUrl) {
            window.location.assign(data.checkoutUrl);
            return;
          }
          state.unlocking = false;
          state.banner = {
            type: 'error',
            text: 'Checkout session created, but no URL was returned.'
          };
          render();
        })
        .catch(function (err) {
          state.unlocking = false;
          state.banner = {
            type: 'error',
            text: err.message || 'Unable to start Elite checkout'
          };
          render();
        });
      return;
    }
    if (action === 'manage-elite') {
      var eliteWs = findByKind('PERSONAL');
      if (!eliteWs || !eliteWs.eliteUnlocked || state.portalLoading) return;
      state.portalLoading = true;
      render();
      api('/api/billing/portal-session', {
        method: 'POST',
        body: { returnWorkspaceId: eliteWs.id }
      })
        .then(function (data) {
          if (data && data.portalUrl) {
            window.location.assign(data.portalUrl);
            return;
          }
          state.portalLoading = false;
          state.banner = {
            type: 'error',
            text: 'Could not open billing portal.'
          };
          render();
        })
        .catch(function (err) {
          state.portalLoading = false;
          state.banner = {
            type: 'error',
            text: err.message || 'Network error while opening billing portal.'
          };
          render();
        });
    }
  }

  function boot() {
    var root = document.getElementById(ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = ROOT_ID;
      var host =
        document.querySelector('header') ||
        document.querySelector('nav') ||
        document.body.firstElementChild ||
        document.body;
      if (host && host.parentNode) host.parentNode.insertBefore(root, host.nextSibling);
      else document.body.appendChild(root);
    }
    ensureStyles();
    root.addEventListener('click', onClick);
    root.addEventListener('input', function (event) {
      if (event.target.id === 'fws-source') state.drawSource = event.target.value;
      if (event.target.id === 'fws-memo') state.memo = event.target.value;
    });
    root.addEventListener('change', function (event) {
      if (event.target.id === 'fws-source') state.drawSource = event.target.value;
    });
    handleReturnQueryFlags().then(function () {
      return load();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.FactsWorkspaceSwitcher = {
    reload: load,
    switchTo: switchTo,
    state: state
  };
})();
