'use client';

import { useEffect } from 'react';

export default function GlobalError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    fetch('/api/mod_live_issues/errors', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: error.message,
        stack: error.stack,
        digest: error.digest,
        source: 'global-boundary',
        page_url: window.location.href
      })
    }).catch(() => {});
  }, [error]);

  return (
    <html lang="en">
      <body style={{ margin: 0, minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#07090f', color: '#e2e8f0', fontFamily: 'system-ui, sans-serif' }}>
        <main style={{ maxWidth: 420, textAlign: 'center', padding: 24 }}>
          <h1 style={{ fontSize: '1.4rem' }}>Something went wrong</h1>
          <p style={{ color: '#94a3b8' }}>This crash was logged. You can try the page again.</p>
          <button
            type="button"
            onClick={() => reset()}
            style={{ background: '#10b981', color: '#04120c', border: 'none', borderRadius: 999, padding: '8px 16px', fontWeight: 700 }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
