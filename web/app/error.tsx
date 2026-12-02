'use client';

import { useEffect } from 'react';

export default function AppError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    const log = (window as Window & { factsLogError?: (err: Error, source: string) => void }).factsLogError;
    if (typeof log === 'function') {
      log(error, 'boundary');
      return;
    }
    fetch('/api/mod_live_issues/errors', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: error.message,
        stack: error.stack,
        digest: error.digest,
        source: 'boundary',
        page_url: window.location.href
      })
    }).catch(() => {});
  }, [error]);

  return (
    <main style={{ minHeight: '60vh', display: 'grid', placeItems: 'center', padding: 24, color: '#e2e8f0', background: '#07090f' }}>
      <div style={{ maxWidth: 420, textAlign: 'center' }}>
        <h1 style={{ fontSize: '1.4rem', marginBottom: 8 }}>Something went wrong</h1>
        <p style={{ color: '#94a3b8', marginTop: 0 }}>This crash was logged. You can try the page again.</p>
        <button
          type="button"
          onClick={() => reset()}
          style={{ background: '#10b981', color: '#04120c', border: 'none', borderRadius: 999, padding: '8px 16px', fontWeight: 700 }}
        >
          Try again
        </button>
      </div>
    </main>
  );
}
