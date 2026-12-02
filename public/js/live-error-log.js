/**
 * Sends uncaught browser errors to the private live error log.
 * The same page load will not send the same message twice in eight seconds.
 */
(function () {
  if (window.__factsLiveErrorLog) return;
  window.__factsLiveErrorLog = true;
  var sent = Object.create(null);

  function send(payload) {
    var key = String(payload.message || '').slice(0, 180);
    if (!key) return;
    var now = Date.now();
    if (sent[key] && now - sent[key] < 8000) return;
    sent[key] = now;
    fetch('/api/mod_live_issues/errors', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(function () {});
  }

  window.factsLogError = function (error, source) {
    send({
      message: error && error.message,
      stack: error && error.stack,
      digest: error && error.digest,
      source: source || 'client',
      page_url: window.location.href
    });
  };

  window.addEventListener('error', function (event) {
    send({
      message: event.message,
      stack: event.error && event.error.stack,
      source: 'client',
      page_url: window.location.href
    });
  });

  window.addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    send({
      message: reason && reason.message ? reason.message : String(reason || 'Unhandled rejection'),
      stack: reason && reason.stack,
      source: 'client',
      page_url: window.location.href
    });
  });
})();
