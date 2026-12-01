'use client';

import { useEffect } from 'react';

/**
 * Idle sign-out for the dashboard. Uses the shared /js/inactivity-logout.js
 * timer (15 minutes unless the account picked another length).
 */
export function InactivityGuard() {
  useEffect(() => {
    if (document.querySelector('script[data-facts-idle="1"]')) return;
    const script = document.createElement('script');
    script.src = '/js/inactivity-logout.js';
    script.defer = true;
    script.dataset.factsIdle = '1';
    document.body.appendChild(script);
  }, []);

  return (
    <div
      id="inactivity-modal"
      style={{
        display: 'none',
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        background: 'rgba(0, 0, 0, 0.75)',
        backdropFilter: 'blur(8px)',
        zIndex: 9999,
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      <div
        style={{
          background: '#131827',
          border: '1px solid rgba(255, 255, 255, 0.12)',
          padding: 32,
          borderRadius: 16,
          width: '90%',
          maxWidth: 400,
          textAlign: 'center'
        }}
      >
        <h3 style={{ color: '#fff', marginTop: 0, fontSize: '1.25rem' }}>Session expiring soon</h3>
        <p style={{ color: '#94a3b8', fontSize: '0.95rem', lineHeight: 1.5, marginBottom: 24 }}>
          You have been inactive. For your security, you will be signed out in{' '}
          <span id="idle-countdown" style={{ color: '#f59e0b', fontWeight: 700 }}>
            60
          </span>{' '}
          seconds.
        </p>
        <button
          id="stay-logged-in-btn"
          type="button"
          style={{
            background: '#3b82f6',
            color: '#fff',
            border: 'none',
            padding: '12px 24px',
            fontWeight: 600,
            borderRadius: 8,
            cursor: 'pointer',
            width: '100%',
            fontSize: '1rem'
          }}
        >
          Stay signed in
        </button>
        <button
          id="logout-now-btn"
          type="button"
          style={{
            marginTop: 10,
            background: 'transparent',
            color: '#94a3b8',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            padding: '10px 24px',
            fontWeight: 600,
            borderRadius: 8,
            cursor: 'pointer',
            width: '100%',
            fontSize: '0.95rem'
          }}
        >
          Sign out now
        </button>
      </div>
    </div>
  );
}
