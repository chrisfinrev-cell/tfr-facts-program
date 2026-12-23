'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {
  PRESET_TIMEOUT_MINUTES,
  NEVER_TIMEOUT_MINUTES,
  CUSTOM_TIMER_UNIT,
  parseCustomMinutes,
  normalizeTimeoutPreference,
  storedTimeoutMinutes,
  isIdleLogoutDisabled,
  idleTimeoutMs
} = require('../lib/inactivityTimeoutPreference');
const { injectInactivityGuard } = require('../lib/inactivityPageGuard');

const ROOT = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('auto-logoff options', () => {
  it('keeps the existing 5, 10, 15, 30, and 60 minute choices', () => {
    expect(PRESET_TIMEOUT_MINUTES).toEqual([5, 10, 15, 30, 60]);
    for (const minutes of PRESET_TIMEOUT_MINUTES) {
      expect(normalizeTimeoutPreference(minutes)).toEqual({
        ok: true,
        minutes,
        never: false
      });
      expect(idleTimeoutMs(minutes)).toBe(minutes * 60 * 1000);
      expect(isIdleLogoutDisabled(minutes)).toBe(false);
    }
  });

  it('accepts Never log off and disables idle logout', () => {
    expect(normalizeTimeoutPreference(NEVER_TIMEOUT_MINUTES)).toEqual({
      ok: true,
      minutes: 0,
      never: true
    });
    expect(normalizeTimeoutPreference('0')).toEqual({
      ok: true,
      minutes: 0,
      never: true
    });
    expect(storedTimeoutMinutes(0)).toBe(0);
    expect(isIdleLogoutDisabled(0)).toBe(true);
    expect(idleTimeoutMs(0)).toBeNull();
  });

  it('accepts a custom duration in minutes and enforces it as idle time', () => {
    expect(CUSTOM_TIMER_UNIT).toBe('minutes');
    expect(parseCustomMinutes(20)).toEqual({ ok: true, minutes: 20 });
    expect(normalizeTimeoutPreference(20)).toEqual({
      ok: true,
      minutes: 20,
      never: false
    });
    expect(idleTimeoutMs(20)).toBe(20 * 60 * 1000);
    expect(isIdleLogoutDisabled(20)).toBe(false);
  });

  it('rejects an empty, zero, or negative custom time', () => {
    expect(parseCustomMinutes('').ok).toBe(false);
    expect(parseCustomMinutes(null).ok).toBe(false);
    expect(parseCustomMinutes(0).ok).toBe(false);
    expect(parseCustomMinutes('0').ok).toBe(false);
    expect(parseCustomMinutes(-5).ok).toBe(false);
    expect(parseCustomMinutes('-3').ok).toBe(false);
    expect(normalizeTimeoutPreference('').ok).toBe(false);
    expect(normalizeTimeoutPreference(-1).ok).toBe(false);
  });

  it('shows the preset choices, Never log off, and a custom timer on settings surfaces', () => {
    const settingsHtml = read('public/settings.html');
    const nextSettings = read('web/components/IdleTimeoutSetting.tsx');
    const injected = injectInactivityGuard('<html><body></body></html>', '/settings');
    const exportedSettingsDir = path.join(ROOT, 'web/out/_next/static/chunks/app/settings');
    const exportedChunk = fs
      .readdirSync(exportedSettingsDir)
      .filter((name) => name.startsWith('page-') && name.endsWith('.js'))
      .map((name) => fs.readFileSync(path.join(exportedSettingsDir, name), 'utf8'))
      .join('\n');

    for (const source of [settingsHtml, nextSettings, injected, exportedChunk]) {
      expect(source).toContain('Never log off');
      expect(source).toMatch(/settings-timeout-custom/);
      for (const minutes of PRESET_TIMEOUT_MINUTES) {
        expect(source).toContain(String(minutes));
      }
    }
  });

  it('applies Never and a custom duration on the shared idle logout manager', async () => {
    const source = read('public/js/inactivity-logout.js');
    const timers = [];
    const context = {
      window: {},
      document: {
        readyState: 'complete',
        addEventListener() {},
        getElementById() {
          return null;
        },
        querySelector() {
          return null;
        }
      },
      localStorage: {
        store: {},
        getItem(key) {
          return this.store[key] || null;
        },
        setItem(key, value) {
          this.store[key] = String(value);
        },
        removeItem(key) {
          delete this.store[key];
        }
      },
      sessionStorage: { clear() {} },
      fetch: jest.fn(async (url) => {
        if (String(url).includes('/api/auth/me')) {
          return { ok: true, json: async () => ({}) };
        }
        if (String(url).includes('/api/user/preferences')) {
          return { ok: true, json: async () => ({ inactivityTimeout: 15 }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }),
      setTimeout(fn, ms) {
        const id = timers.length + 1;
        timers.push({ id, fn, ms });
        return id;
      },
      clearTimeout() {},
      setInterval() {
        return 1;
      },
      clearInterval() {},
      Date,
      console,
      location: { href: '' }
    };
    context.window = context;
    context.window.addEventListener = () => {};
    context.window.FactsInactivityLogout = undefined;
    vm.createContext(context);
    vm.runInContext(source, context);

    const idle = context.window.FactsInactivityLogout;
    await idle.ensureArmed();
    expect(idle.getTimeoutMinutes()).toBe(15);

    idle.setTimeoutMinutes(30);
    expect(idle.getTimeoutMinutes()).toBe(30);
    expect(timers.some((timer) => timer.ms === 30 * 60 * 1000)).toBe(true);

    idle.setTimeoutMinutes(20);
    expect(idle.getTimeoutMinutes()).toBe(20);
    expect(timers.some((timer) => timer.ms === 20 * 60 * 1000)).toBe(true);

    const beforeNever = timers.length;
    idle.setTimeoutMinutes(0);
    expect(idle.getTimeoutMinutes()).toBe(0);
    expect(timers.length).toBe(beforeNever);
  });
});
