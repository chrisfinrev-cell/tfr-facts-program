/**
 * Shared client identity for in-app pages.
 * Prefer live session (/api/auth/me), then JWT, then stored email.
 * Pages should only show a Sign In wall when this returns null.
 */
(function (global) {
  'use strict';

  function readStoredToken() {
    try {
      return (
        localStorage.getItem('token') ||
        sessionStorage.getItem('token') ||
        localStorage.getItem('authToken') ||
        sessionStorage.getItem('authToken') ||
        ''
      ).trim();
    } catch (_) {
      return '';
    }
  }

  function readStoredEmail() {
    try {
      const email = (localStorage.getItem('user_email') || '').trim().toLowerCase();
      return email.includes('@') ? email : '';
    } catch (_) {
      return '';
    }
  }

  function authHeaders(extra) {
    const headers = Object.assign({ Accept: 'application/json' }, extra || {});
    const token = readStoredToken();
    if (token) headers.Authorization = 'Bearer ' + token;
    return headers;
  }

  async function resolveSessionIdentity() {
    const params = new URLSearchParams(global.location.search);
    const fromQuery = (params.get('email') || '').trim().toLowerCase();
    if (fromQuery.includes('@')) {
      try {
        localStorage.setItem('user_email', fromQuery);
      } catch (_) { /* ignore */ }
    }

    try {
      const meRes = await fetch('/api/auth/me', {
        credentials: 'include',
        headers: authHeaders()
      });
      if (meRes.ok) {
        const me = await meRes.json();
        const email =
          (me && me.user && me.user.email) ||
          me.email ||
          null;
        const id =
          (me && me.user && (me.user.id || me.user.user_id)) ||
          me.userId ||
          me.id ||
          null;
        if (me && me.authenticated && email) {
          try {
            localStorage.setItem('user_email', String(email).toLowerCase());
          } catch (_) { /* ignore */ }
          return {
            authenticated: true,
            email: String(email).toLowerCase(),
            userId: id,
            token: readStoredToken() || null,
            source: 'session'
          };
        }
      }
    } catch (_) {
      /* fall through */
    }

    const token = readStoredToken();
    const email = fromQuery.includes('@') ? fromQuery : readStoredEmail();
    if (token || email) {
      return {
        authenticated: true,
        email: email || null,
        userId: null,
        token: token || null,
        source: token ? 'token' : 'stored_email'
      };
    }
    return null;
  }

  function apiUrl(path, identity) {
    if (!identity || !identity.email) return path;
    if (path.indexOf('email=') !== -1) return path;
    const join = path.indexOf('?') >= 0 ? '&' : '?';
    return path + join + 'email=' + encodeURIComponent(identity.email);
  }

  global.FACTS_SESSION = {
    resolveSessionIdentity: resolveSessionIdentity,
    authHeaders: authHeaders,
    apiUrl: apiUrl,
    readStoredToken: readStoredToken,
    readStoredEmail: readStoredEmail
  };
})(typeof window !== 'undefined' ? window : globalThis);
