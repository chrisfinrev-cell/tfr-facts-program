/**
 * Workspace Switcher — Business (5-Bucket) / Personal (6-Bucket)
 * Vanilla JS equivalent of WorkspaceSwitcher.tsx for FACTS public/.
 *
 * Mount: <div id="facts-workspace-switcher"></div> + this script.
 * APIs: GET /api/workspaces, POST /api/workspaces/switch,
 *       POST /api/workspaces/owner-draw,
 *       POST /api/billing/workspaces/:id/elite-checkout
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
    memo: ''
  };

  function $(sel, el) {
    return (el || document).querySelector(sel);
  }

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
      return res.json().then(function (data) {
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

  function findByKind(kind) {
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].kind === kind) return state.workspaces[i];
    }
    return null;
  }

  function activeWorkspace() {
    for (var i = 0; i < state.workspaces.length; i++) {
      if (state.workspaces[i].id === state.activeId) return state.workspaces[i];
    }
    return state.workspaces[0] || null;
  }

  function badge(ws) {
    if (!ws) return '';
    if (ws.kind === 'BUSINESS') return 'Business · 5-Bucket';
    if (ws.eliteUnlocked) return 'Personal · Elite';
    if (ws.tierCode === 'INDIVIDUAL') return 'Personal · Individual · Included';
    return 'Personal · Free';
  }

  function render() {
    var root = document.getElementById(ROOT_ID);
    if (!root) return;

    var biz = findByKind('BUSINESS');
    var personal = findByKind('PERSONAL');
    if (!biz && !personal) {
      root.innerHTML = '';
      root.hidden = true;
      return;
    }
    root.hidden = false;

    var active = activeWorkspace();
    var html = '';
    html += '<div class="fws-bar" role="group" aria-label="Workspace switcher">';
    html += '<div class="fws-segments">';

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
        (personal.eliteUnlocked ? 'Elite' : 'Individual · Included') +
        '</span></button>';
    }
    html += '</div>';

    html += '<div class="fws-meta">' + badge(active) + '</div>';

    html += '<div class="fws-actions">';
    if (biz && personal) {
      html +=
        '<button type="button" class="fws-btn" data-action="owner-draw">Owner\'s Draw</button>';
    }
    if (personal && !personal.eliteUnlocked && active && active.kind === 'PERSONAL') {
      html +=
        '<button type="button" class="fws-btn fws-btn-elite" data-action="unlock-elite">Unlock Elite Tier</button>';
    }
    html += '</div>';

    if (state.drawOpen && biz && personal) {
      html += '<div class="fws-draw">';
      html +=
        '<label>Amount (USD) <input type="number" min="1" step="1" id="fws-amount" value="' +
        (state.amountCents / 100).toFixed(0) +
        '"></label>';
      html +=
        '<label>Memo <input type="text" id="fws-memo" maxlength="200" value="' +
        String(state.memo || '').replace(/"/g, '&quot;') +
        '"></label>';
      html +=
        '<button type="button" class="fws-btn" data-action="confirm-draw">Transfer LIF → Personal</button>';
      html +=
        '<button type="button" class="fws-btn fws-btn-quiet" data-action="cancel-draw">Cancel</button>';
      html += '</div>';
    }

    html += '</div>';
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
      '.fws-bar{display:flex;flex-wrap:wrap;gap:0.75rem;align-items:center;' +
      'padding:0.65rem 0.85rem;background:linear-gradient(135deg,#1a2332,#0f1724);' +
      'color:#e8eef6;border:1px solid rgba(212,175,55,0.25)}' +
      '.fws-segments{display:flex;gap:0.35rem}' +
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
      '.fws-btn-elite{background:transparent;color:#d4af37}' +
      '.fws-btn-quiet{background:transparent;border-color:rgba(255,255,255,0.25);color:#ccc}' +
      '.fws-draw{width:100%;display:flex;flex-wrap:wrap;gap:0.5rem;align-items:end;' +
      'padding-top:0.5rem;border-top:1px solid rgba(255,255,255,0.12)}' +
      '.fws-draw label{display:flex;flex-direction:column;gap:0.2rem;font-size:0.75rem}' +
      '.fws-draw input{min-height:40px;padding:0.35rem 0.5rem;background:#0b1220;color:#fff;' +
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
        state.activeId = (data && data.activeWorkspaceId) || (state.workspaces[0] && state.workspaces[0].id);
        render();
      })
      .catch(function () {
        /* not logged in / module unavailable */
      });
  }

  function onClick(e) {
    var btn = e.target.closest('[data-ws-id], [data-action]');
    if (!btn) return;

    if (btn.getAttribute('data-ws-id')) {
      var id = btn.getAttribute('data-ws-id');
      api('/api/workspaces/switch', { method: 'POST', body: { workspaceId: id } })
        .catch(function () {
          return api('/api/mod_workspaces/switch', { method: 'POST', body: { workspaceId: id } });
        })
        .then(function () {
          state.activeId = id;
          state.drawOpen = false;
          render();
          try {
            window.dispatchEvent(
              new CustomEvent('facts:workspace-changed', { detail: { workspaceId: id } })
            );
          } catch (_) {}
        })
        .catch(function (err) {
          window.alert(err.message || 'Could not switch workspace');
        });
      return;
    }

    var action = btn.getAttribute('data-action');
    if (action === 'owner-draw') {
      state.drawOpen = true;
      render();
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
      var dollars = amountEl ? Number(amountEl.value) : 0;
      state.memo = memoEl ? memoEl.value : '';
      state.amountCents = Math.round(dollars * 100);
      if (!biz || !personal || state.amountCents <= 0) {
        window.alert('Enter a positive amount.');
        return;
      }
      api('/api/workspaces/owner-draw', {
        method: 'POST',
        body: {
          businessWorkspaceId: biz.id,
          personalWorkspaceId: personal.id,
          amountCents: state.amountCents,
          sourceBusinessBucket: 'LIF',
          memo: state.memo || null
        }
      })
        .then(function (data) {
          state.activeId = personal.id;
          state.drawOpen = false;
          render();
          window.alert((data && data.message) || 'Owner\'s Draw recorded.');
        })
        .catch(function (err) {
          window.alert(err.message || 'Owner\'s Draw failed');
        });
      return;
    }
    if (action === 'unlock-elite') {
      var personalWs = findByKind('PERSONAL');
      if (!personalWs) return;
      api('/api/billing/workspaces/' + encodeURIComponent(personalWs.id) + '/elite-checkout', {
        method: 'POST',
        body: {}
      })
        .then(function (data) {
          if (data && data.checkoutUrl) {
            window.location.href = data.checkoutUrl;
            return;
          }
          window.alert('Checkout session created, but no URL was returned.');
        })
        .catch(function (err) {
          window.alert(err.message || 'Unable to start Elite checkout');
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
    load();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.FactsWorkspaceSwitcher = { reload: load, state: state };
})();
