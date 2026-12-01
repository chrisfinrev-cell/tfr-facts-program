'use strict';

const request = require('supertest');
const express = require('express');

jest.mock('../db/pool', () => ({
  pool: {
    query: jest.fn(),
    on: jest.fn(),
    end: jest.fn()
  }
}));

const { pool } = require('../db/pool');
const { setGateCookies } = require('../lib/gateCookies');

function buildOnboardingApp({ authenticated }) {
  const app = express();
  app.use(express.json());
  // Lightweight cookie shim (mirrors cookie-parser's res.cookie for gate cookies)
  app.use((req, res, next) => {
    res.cookie = (name, value) => {
      const prev = res.getHeader('Set-Cookie');
      const list = !prev ? [] : Array.isArray(prev) ? prev.slice() : [String(prev)];
      list.push(`${name}=${value}; Path=/; HttpOnly`);
      res.setHeader('Set-Cookie', list);
    };
    if (authenticated) {
      req.session = { userId: 42 };
    }
    next();
  });

  app.post('/api/v1/onboarding/complete', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: 'Unauthorized. Please log in.' });
    }
    try {
      const result = await pool.query(
        `UPDATE users SET onboarding_completed = TRUE WHERE id = $1
         RETURNING onboarding_completed, nda_accepted_at`,
        [req.session.userId]
      );
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'User not found.' });
      }
      setGateCookies(res, {
        ndaAccepted: Boolean(result.rows[0].nda_accepted_at),
        onboardingCompleted: true
      });
      return res.json({
        success: true,
        onboarding_completed: true,
        redirectUrl: '/dashboard'
      });
    } catch (err) {
      return res.status(500).json({ error: 'Failed to complete onboarding.' });
    }
  });

  app.post('/api/v1/nda/accept', async (req, res) => {
    if (!req.session || !req.session.userId) {
      return res.status(401).json({ error: 'Unauthorized. Please log in.' });
    }
    await pool.query('SELECT 1');
    setGateCookies(res, { ndaAccepted: true, onboardingCompleted: false });
    return res.json({ success: true, redirectUrl: '/welcome' });
  });

  return app;
}

describe('Onboarding API endpoints', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('POST /api/v1/nda/accept requires auth', async () => {
    const app = buildOnboardingApp({ authenticated: false });
    const res = await request(app)
      .post('/api/v1/nda/accept')
      .send({ typedSignature: 'Test User' });
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/nda/accept returns welcome redirect when setup pending', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ ok: true }] });
    const app = buildOnboardingApp({ authenticated: true });
    const res = await request(app)
      .post('/api/v1/nda/accept')
      .send({ typedSignature: 'Test User' });
    expect(res.status).toBe(200);
    expect(res.body.redirectUrl).toBe('/welcome');
    const setCookie = res.headers['set-cookie'] || [];
    expect(setCookie.join(';')).toMatch(/nda_accepted=true/);
    expect(setCookie.join(';')).toMatch(/onboarding_completed=false/);
  });

  test('POST /api/v1/onboarding/complete requires auth', async () => {
    const app = buildOnboardingApp({ authenticated: false });
    const res = await request(app).post('/api/v1/onboarding/complete').send({});
    expect(res.status).toBe(401);
  });

  test('POST /api/v1/onboarding/complete unlocks dashboard', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [{ onboarding_completed: true, nda_accepted_at: new Date() }]
    });
    const app = buildOnboardingApp({ authenticated: true });
    const res = await request(app).post('/api/v1/onboarding/complete').send({});
    expect(res.status).toBe(200);
    expect(res.body.redirectUrl).toBe('/dashboard');
    expect(res.body.onboarding_completed).toBe(true);
    const setCookie = res.headers['set-cookie'] || [];
    expect(setCookie.join(';')).toMatch(/onboarding_completed=true/);
  });
});
