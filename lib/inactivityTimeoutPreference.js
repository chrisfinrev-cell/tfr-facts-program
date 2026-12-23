'use strict';

/**
 * Auto-logoff preference stored on the account (minutes).
 * 0 means Never log off. Custom values are whole minutes.
 */

const PRESET_TIMEOUT_MINUTES = [5, 10, 15, 30, 60];
const NEVER_TIMEOUT_MINUTES = 0;
const DEFAULT_TIMEOUT_MINUTES = 15;
const MIN_CUSTOM_MINUTES = 1;
const MAX_CUSTOM_MINUTES = 1440;
const CUSTOM_TIMER_UNIT = 'minutes';

function isEmptyValue(value) {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

function parseIntegerMinutes(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, minutes: value };
  }
  const raw = String(value).trim();
  if (raw === '') return { ok: false, reason: 'empty' };
  if (!/^-?\d+$/.test(raw)) return { ok: false, reason: 'invalid' };
  const minutes = Number(raw);
  if (!Number.isSafeInteger(minutes)) return { ok: false, reason: 'invalid' };
  return { ok: true, minutes };
}

function parseCustomMinutes(value) {
  if (isEmptyValue(value)) {
    return { ok: false, error: 'Enter a custom time in minutes.' };
  }
  const parsed = parseIntegerMinutes(value);
  if (!parsed.ok) {
    return { ok: false, error: 'Enter a whole number of minutes.' };
  }
  if (parsed.minutes === 0) {
    return { ok: false, error: 'Custom time cannot be zero.' };
  }
  if (parsed.minutes < 0) {
    return { ok: false, error: 'Custom time cannot be negative.' };
  }
  if (parsed.minutes < MIN_CUSTOM_MINUTES || parsed.minutes > MAX_CUSTOM_MINUTES) {
    return {
      ok: false,
      error: 'Custom time must be between 1 and 1440 minutes.'
    };
  }
  return { ok: true, minutes: parsed.minutes };
}

function normalizeTimeoutPreference(value) {
  if (isEmptyValue(value)) {
    return { ok: false, error: 'Timeout preference is required.' };
  }
  const parsed = parseIntegerMinutes(value);
  if (!parsed.ok) {
    return { ok: false, error: 'Invalid timeout value.' };
  }
  if (parsed.minutes === NEVER_TIMEOUT_MINUTES) {
    return { ok: true, minutes: NEVER_TIMEOUT_MINUTES, never: true };
  }
  if (PRESET_TIMEOUT_MINUTES.includes(parsed.minutes)) {
    return { ok: true, minutes: parsed.minutes, never: false };
  }
  const custom = parseCustomMinutes(parsed.minutes);
  if (!custom.ok) return custom;
  return { ok: true, minutes: custom.minutes, never: false };
}

function storedTimeoutMinutes(value, fallback) {
  const defaultMinutes =
    fallback == null ? DEFAULT_TIMEOUT_MINUTES : fallback;
  if (value == null || value === '') return defaultMinutes;
  const minutes = Number(value);
  if (minutes === NEVER_TIMEOUT_MINUTES) return NEVER_TIMEOUT_MINUTES;
  if (Number.isInteger(minutes) && minutes > 0) return minutes;
  return defaultMinutes;
}

function isIdleLogoutDisabled(minutes) {
  return Number(minutes) === NEVER_TIMEOUT_MINUTES;
}

function idleTimeoutMs(minutes) {
  if (isIdleLogoutDisabled(minutes)) return null;
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n * 60 * 1000;
}

function isPresetTimeout(minutes) {
  return PRESET_TIMEOUT_MINUTES.includes(Number(minutes));
}

module.exports = {
  PRESET_TIMEOUT_MINUTES,
  NEVER_TIMEOUT_MINUTES,
  DEFAULT_TIMEOUT_MINUTES,
  MIN_CUSTOM_MINUTES,
  MAX_CUSTOM_MINUTES,
  CUSTOM_TIMER_UNIT,
  parseCustomMinutes,
  normalizeTimeoutPreference,
  storedTimeoutMinutes,
  isIdleLogoutDisabled,
  idleTimeoutMs,
  isPresetTimeout
};
