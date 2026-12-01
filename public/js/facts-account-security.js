(function () {
  if (document.getElementById('facts-password-form')) return;

  var box = 'background:#111827;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:20px;margin:0 0 16px;';
  var label = 'display:block;font-size:.82rem;color:#94a3b8;margin:10px 0 6px;';
  var input = 'width:100%;padding:10px 14px;background:#0b1220;border:1px solid rgba(255,255,255,.12);border-radius:8px;color:#e2e8f0;font-size:.9rem;box-sizing:border-box;';
  var btn = 'margin-top:14px;width:100%;padding:11px 16px;border-radius:8px;font-weight:600;cursor:pointer;';

  var root = document.createElement('section');
  root.id = 'facts-account-security';
  root.style.cssText = 'max-width:48rem;margin:1.5rem auto;padding:0 1rem;';
  root.innerHTML =
    '<div style="' + box + '">' +
      '<div style="font-size:.95rem;font-weight:700;color:#fff;">Password</div>' +
      '<p style="font-size:.82rem;color:#94a3b8;margin:6px 0 0;">At least 10 characters, with one letter and one number.</p>' +
      '<form id="facts-password-form">' +
        '<label style="' + label + '" for="facts-current-password">Current password</label>' +
        '<input id="facts-current-password" type="password" autocomplete="current-password" style="' + input + '">' +
        '<label style="' + label + '" for="facts-new-password">New password</label>' +
        '<input id="facts-new-password" type="password" autocomplete="new-password" style="' + input + '">' +
        '<label style="' + label + '" for="facts-confirm-password">Confirm new password</label>' +
        '<input id="facts-confirm-password" type="password" autocomplete="new-password" style="' + input + '">' +
        '<p id="facts-password-msg" style="display:none;margin:12px 0 0;font-size:.82rem;"></p>' +
        '<button type="submit" style="' + btn + 'background:#10b981;color:#04120c;border:none;">Update password</button>' +
      '</form>' +
    '</div>' +
    '<div style="' + box + '">' +
      '<div style="font-size:.95rem;font-weight:700;color:#fff;">Two-factor authentication</div>' +
      '<p style="font-size:.82rem;color:#94a3b8;margin:6px 0 0;">When this is on, sign-in also requires a 6-digit code by email or SMS.</p>' +
      '<p id="facts-2fa-state" style="margin:12px 0;font-size:.85rem;color:#94a3b8;">Checking…</p>' +
      '<label style="' + label + '" for="facts-2fa-password">Password</label>' +
      '<input id="facts-2fa-password" type="password" autocomplete="current-password" style="' + input + '">' +
      '<p id="facts-2fa-msg" style="display:none;margin:12px 0 0;font-size:.82rem;"></p>' +
      '<button id="facts-2fa-toggle" type="button" style="' + btn + 'background:transparent;color:#34d399;border:1px solid #34d399;">Enable two-factor authentication</button>' +
      '<div id="facts-2fa-method" style="display:none;margin-top:16px;">' +
        '<div style="font-size:.85rem;font-weight:700;color:#fff;margin-bottom:8px;">Code delivery</div>' +
        '<label style="display:block;color:#e2e8f0;font-size:.85rem;margin-bottom:6px;"><input type="radio" name="facts-2fa-method" value="email" checked> Email</label>' +
        '<label style="display:block;color:#e2e8f0;font-size:.85rem;"><input type="radio" name="facts-2fa-method" value="sms"> SMS</label>' +
        '<input id="facts-2fa-phone" type="tel" placeholder="+12025551234" style="' + input + 'display:none;margin-top:8px;">' +
        '<button id="facts-2fa-method-save" type="button" style="' + btn + 'background:#10b981;color:#04120c;border:none;">Save code delivery</button>' +
      '</div>' +
    '</div>';

  document.body.appendChild(root);

  function show(id, text, ok) {
    var el = document.getElementById(id);
    if (!el) return;
    el.style.display = 'block';
    el.style.color = ok ? '#34d399' : '#fb7185';
    el.textContent = text;
  }

  var enabled = false;

  function paint() {
    var state = document.getElementById('facts-2fa-state');
    var toggle = document.getElementById('facts-2fa-toggle');
    var method = document.getElementById('facts-2fa-method');
    if (state) state.textContent = enabled ? 'Two-factor authentication is on.' : 'Two-factor authentication is off.';
    if (toggle) toggle.textContent = enabled ? 'Turn off two-factor authentication' : 'Enable two-factor authentication';
    if (method) method.style.display = enabled ? 'block' : 'none';
  }

  fetch('/api/auth/2fa/status', { credentials: 'same-origin' })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (data) {
      enabled = !!(data && data.enabled);
      paint();
      if (enabled) return fetch('/api/user/verification-method', { credentials: 'same-origin' });
      return null;
    })
    .then(function (res) { return res && res.ok ? res.json() : null; })
    .then(function (data) {
      if (!data) return;
      var sms = data.method === 'sms';
      var radios = document.querySelectorAll('input[name="facts-2fa-method"]');
      radios.forEach(function (radio) { radio.checked = radio.value === (sms ? 'sms' : 'email'); });
      var phone = document.getElementById('facts-2fa-phone');
      if (phone) {
        if (data.phone) phone.value = data.phone;
        phone.style.display = sms ? 'block' : 'none';
      }
    })
    .catch(function () { paint(); });

  document.getElementById('facts-password-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var current = document.getElementById('facts-current-password').value;
    var next = document.getElementById('facts-new-password').value;
    var confirm = document.getElementById('facts-confirm-password').value;
    fetch('/api/settings/change-password', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_password: current, new_password: next, confirm_password: confirm })
    }).then(function (res) {
      return res.json().then(function (data) { return { ok: res.ok, data: data }; });
    }).then(function (result) {
      show('facts-password-msg', result.ok ? 'Password updated.' : (result.data.error || 'Could not update the password.'), result.ok);
      if (result.ok) document.getElementById('facts-password-form').reset();
    }).catch(function () {
      show('facts-password-msg', 'Could not update the password.', false);
    });
  });

  document.getElementById('facts-2fa-toggle').addEventListener('click', function () {
    var password = document.getElementById('facts-2fa-password').value;
    if (!password) {
      show('facts-2fa-msg', 'Enter your password to change two-factor authentication.', false);
      return;
    }
    fetch(enabled ? '/api/auth/2fa/disable' : '/api/auth/2fa/enable', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password })
    }).then(function (res) {
      return res.json().then(function (data) { return { ok: res.ok, data: data }; });
    }).then(function (result) {
      if (!result.ok) {
        show('facts-2fa-msg', result.data.error || 'Could not update two-factor authentication.', false);
        return;
      }
      enabled = !enabled;
      document.getElementById('facts-2fa-password').value = '';
      show('facts-2fa-msg', result.data.message || 'Updated.', true);
      paint();
    }).catch(function () {
      show('facts-2fa-msg', 'Could not update two-factor authentication.', false);
    });
  });

  root.addEventListener('change', function (event) {
    if (!event.target || event.target.name !== 'facts-2fa-method') return;
    var phone = document.getElementById('facts-2fa-phone');
    if (phone) phone.style.display = event.target.value === 'sms' ? 'block' : 'none';
  });

  document.getElementById('facts-2fa-method-save').addEventListener('click', function () {
    var selected = document.querySelector('input[name="facts-2fa-method"]:checked');
    var method = selected ? selected.value : 'email';
    var phone = document.getElementById('facts-2fa-phone').value.trim();
    fetch('/api/user/verification-method', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: method, phone: phone })
    }).then(function (res) {
      return res.json().then(function (data) { return { ok: res.ok, data: data }; });
    }).then(function (result) {
      show('facts-2fa-msg', result.ok ? 'Code delivery saved.' : (result.data.error || 'Could not save code delivery.'), result.ok);
    }).catch(function () {
      show('facts-2fa-msg', 'Could not save code delivery.', false);
    });
  });
})();
