'use strict';

/**
 * Injects the idle sign-out warning into Next HTML that was exported
 * before the dashboard included InactivityGuard.
 */

const GUARD_HTML = `
<div id="inactivity-modal" style="display:none;position:fixed;inset:0;width:100%;height:100%;background:rgba(0,0,0,.75);backdrop-filter:blur(8px);z-index:9999;align-items:center;justify-content:center;">
  <div style="background:#131827;border:1px solid rgba(255,255,255,.12);padding:32px;border-radius:16px;width:90%;max-width:400px;text-align:center;box-shadow:0 12px 32px rgba(0,0,0,.5);">
    <h3 style="color:#fff;margin:0 0 12px;font-size:1.25rem;">Session expiring soon</h3>
    <p style="color:#94a3b8;font-size:.95rem;line-height:1.5;margin:0 0 24px;">
      You have been inactive. For your security, you will be signed out in
      <span id="idle-countdown" style="color:#f59e0b;font-weight:bold;">60</span> seconds.
    </p>
    <button id="stay-logged-in-btn" type="button" style="background:#3b82f6;color:#fff;border:none;padding:12px 24px;font-weight:600;border-radius:8px;cursor:pointer;width:100%;font-size:1rem;">Stay signed in</button>
    <button id="logout-now-btn" type="button" style="margin-top:10px;background:transparent;color:#94a3b8;border:1px solid rgba(255,255,255,.12);padding:10px 24px;font-weight:600;border-radius:8px;cursor:pointer;width:100%;font-size:.95rem;">Sign out now</button>
  </div>
</div>
<script src="/js/facts-logout.js" defer></script>
<script src="/js/inactivity-logout.js" defer></script>
<script src="/legal-disclaimer.js" defer></script>
<script>
document.addEventListener('click', function (e) {
  var btn = e.target && e.target.closest ? e.target.closest('button') : null;
  if (!btn || btn.id === 'logout-now-btn') return;
  if ((btn.textContent || '').trim() !== 'Log Out') return;
  e.preventDefault();
  e.stopPropagation();
  if (window.factsLogout) window.factsLogout('/login');
}, true);
</script>
`;

const SETTINGS_HTML = `
<section id="facts-idle-settings" style="max-width:48rem;margin:1.5rem auto 2rem;padding:0 1rem;">
  <div style="background:#111827;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:20px;">
    <div style="font-size:.95rem;font-weight:700;color:#fff;margin-bottom:4px;">Auto sign-out</div>
    <p style="font-size:.82rem;color:#94a3b8;line-height:1.5;margin:0 0 12px;">Choose how long FACTS can sit idle before it signs you out. A 60-second warning appears first.</p>
    <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;">
      <div style="flex:1 1 180px;min-width:0;">
        <label for="settings-timeout-select" style="display:block;font-size:.82rem;color:#94a3b8;margin-bottom:8px;">Inactivity time</label>
        <select id="settings-timeout-select" style="width:100%;min-height:44px;padding:10px 14px;background:#0b1220;border:1px solid rgba(255,255,255,.12);border-radius:8px;color:#e2e8f0;font-size:16px;box-sizing:border-box;">
          <option value="5">5 minutes</option>
          <option value="10">10 minutes</option>
          <option value="15" selected>15 minutes</option>
          <option value="30">30 minutes</option>
          <option value="60">60 minutes</option>
          <option value="0">Never log off</option>
          <option value="custom">Custom</option>
        </select>
      </div>
      <div style="flex:1 1 140px;min-width:0;">
        <label for="settings-timeout-custom" style="display:block;font-size:.82rem;color:#94a3b8;margin-bottom:8px;">Custom minutes</label>
        <input id="settings-timeout-custom" type="number" inputmode="numeric" min="1" max="1440" step="1" placeholder="Minutes" style="width:100%;min-height:44px;padding:10px 14px;background:#0b1220;border:1px solid rgba(255,255,255,.12);border-radius:8px;color:#e2e8f0;font-size:16px;box-sizing:border-box;" />
      </div>
      <button id="settings-timeout-custom-save" type="button" style="flex:1 1 140px;min-height:44px;padding:10px 14px;border:none;border-radius:8px;background:#3b82f6;color:#fff;font-weight:600;font-size:.9rem;cursor:pointer;">Save custom</button>
    </div>
    <p id="settings-timeout-success" style="display:none;margin:12px 0 0;color:#34d399;font-size:.82rem;">Sign-out time saved.</p>
    <p id="settings-timeout-error" style="display:none;margin:12px 0 0;color:#f87171;font-size:.82rem;"></p>
  </div>
</section>
<script>
(function () {
  var select = document.getElementById('settings-timeout-select');
  var custom = document.getElementById('settings-timeout-custom');
  var saveCustom = document.getElementById('settings-timeout-custom-save');
  if (!select || select.dataset.factsBound === '1') return;
  select.dataset.factsBound = '1';
  function helpers() {
    return window.FactsIdleTimeoutPreference || {
      storedTimeoutMinutes: function (value) {
        if (value == null || value === '') return 15;
        var minutes = Number(value);
        if (minutes === 0) return 0;
        if (isFinite(minutes) && minutes > 0) return minutes;
        return 15;
      },
      isPresetTimeout: function (minutes) { return [5, 10, 15, 30, 60].indexOf(Number(minutes)) !== -1; },
      isNeverTimeout: function (minutes) { return Number(minutes) === 0; },
      parseCustomMinutes: function (value) {
        var raw = String(value == null ? '' : value).trim();
        if (!raw) return { ok: false, error: 'Enter a custom time in minutes.' };
        if (!/^-?\\d+$/.test(raw)) return { ok: false, error: 'Enter a whole number of minutes.' };
        var minutes = Number(raw);
        if (minutes === 0) return { ok: false, error: 'Custom time cannot be zero.' };
        if (minutes < 0) return { ok: false, error: 'Custom time cannot be negative.' };
        if (minutes < 1 || minutes > 1440) return { ok: false, error: 'Custom time must be between 1 and 1440 minutes.' };
        return { ok: true, minutes: minutes };
      }
    };
  }
  function show(kind, text) {
    var ok = document.getElementById('settings-timeout-success');
    var err = document.getElementById('settings-timeout-error');
    if (ok) ok.style.display = 'none';
    if (err) err.style.display = 'none';
    if (kind === 'success' && ok) {
      ok.style.display = 'block';
      setTimeout(function () { ok.style.display = 'none'; }, 3000);
    }
    if (kind === 'error' && err) {
      err.textContent = text || 'Could not save the timeout.';
      err.style.display = 'block';
    }
  }
  function applyUi(minutes) {
    var h = helpers();
    if (h.isNeverTimeout(minutes)) {
      select.value = '0';
      if (custom) custom.value = '';
      return;
    }
    if (h.isPresetTimeout(minutes)) {
      select.value = String(minutes);
      return;
    }
    select.value = 'custom';
    if (custom) custom.value = String(minutes);
  }
  function applyIdle(minutes) {
    if (window.FactsInactivityLogout && window.FactsInactivityLogout.setTimeoutMinutes) {
      window.FactsInactivityLogout.setTimeoutMinutes(minutes);
    }
  }
  function persist(minutes) {
    return fetch('/api/user/timeout-preference', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ timeout_minutes: minutes })
    }).then(function (res) {
      if (!res.ok) {
        return res.json().then(function (data) {
          show('error', data && data.error);
        }).catch(function () { show('error'); });
      }
      applyIdle(minutes);
      applyUi(minutes);
      show('success');
    }).catch(function () { show('error'); });
  }
  fetch('/api/user/timeout-preference', { credentials: 'same-origin' })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (data) {
      if (!data) return;
      applyUi(helpers().storedTimeoutMinutes(data.timeout_minutes));
    })
    .catch(function () {});
  select.addEventListener('change', function () {
    if (select.value === 'custom') {
      if (custom) custom.focus();
      return;
    }
    persist(parseInt(select.value, 10));
  });
  function saveCustomMinutes() {
    var parsed = helpers().parseCustomMinutes(custom ? custom.value : '');
    if (!parsed.ok) {
      show('error', parsed.error);
      return;
    }
    persist(parsed.minutes);
  }
  if (saveCustom) saveCustom.addEventListener('click', saveCustomMinutes);
  if (custom) {
    custom.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveCustomMinutes();
      }
    });
  }
})();
</script>
`;

function injectInactivityGuard(html, pathname) {
  const source = String(html || '');
  if (!source.includes('</body>')) return source;
  const path = String(pathname || '');
  const onSettings = path === '/settings' || path === '/settings.html';
  let next = source;
  if (!next.includes('id="inactivity-modal"')) {
    next = next.replace(/<\/body>/i, GUARD_HTML + '\n</body>');
  }
  // Next settings already renders IdleTimeoutSetting after hydration.
  // Inject the vanilla control only when the page is not a Next export.
  const isNextExport = next.includes('/_next/static');
  if (onSettings && !isNextExport && !next.includes('id="settings-timeout-select"')) {
    next = next.replace(/<\/body>/i, SETTINGS_HTML + '\n</body>');
  }
  if (onSettings && !next.includes('/js/idle-timeout-preference.js')) {
    next = next.replace(/<\/body>/i, '<script src="/js/idle-timeout-preference.js"></script>\n</body>');
  }
  if (!next.includes('/js/facts-logout.js')) {
    next = next.replace(/<\/body>/i, '<script src="/js/facts-logout.js" defer></script>\n</body>');
  }
  if (!next.includes('/legal-disclaimer.js')) {
    next = next.replace(/<\/body>/i, '<script src="/legal-disclaimer.js" defer></script>\n</body>');
  }
  if (!next.includes('/report-issue.js')) {
    next = next.replace(/<\/body>/i, '<script src="/report-issue.js" defer></script>\n</body>');
  }
  if (!next.includes('/js/live-error-log.js')) {
    next = next.replace(/<\/body>/i, '<script src="/js/live-error-log.js" defer></script>\n</body>');
  }
  if (onSettings && !next.includes('id="facts-password-form"')) {
    next = next.replace(/<\/body>/i, '<script src="/js/facts-account-security.js" defer></script>\n</body>');
  }
  return next;
}

module.exports = { injectInactivityGuard };
