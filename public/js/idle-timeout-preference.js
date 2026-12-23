(function (root) {
  var PRESET_TIMEOUT_MINUTES = [5, 10, 15, 30, 60];
  var NEVER_TIMEOUT_MINUTES = 0;
  var DEFAULT_TIMEOUT_MINUTES = 15;
  var MIN_CUSTOM_MINUTES = 1;
  var MAX_CUSTOM_MINUTES = 1440;

  function isEmptyValue(value) {
    return value == null || (typeof value === 'string' && String(value).trim() === '');
  }

  function parseIntegerMinutes(value) {
    if (typeof value === 'number') {
      if (!isFinite(value) || Math.floor(value) !== value) {
        return { ok: false };
      }
      return { ok: true, minutes: value };
    }
    var raw = String(value).trim();
    if (raw === '') return { ok: false };
    if (!/^-?\d+$/.test(raw)) return { ok: false };
    return { ok: true, minutes: Number(raw) };
  }

  function parseCustomMinutes(value) {
    if (isEmptyValue(value)) {
      return { ok: false, error: 'Enter a custom time in minutes.' };
    }
    var parsed = parseIntegerMinutes(value);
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
      return { ok: false, error: 'Custom time must be between 1 and 1440 minutes.' };
    }
    return { ok: true, minutes: parsed.minutes };
  }

  function storedTimeoutMinutes(value) {
    if (value == null || value === '') return DEFAULT_TIMEOUT_MINUTES;
    var minutes = Number(value);
    if (minutes === NEVER_TIMEOUT_MINUTES) return NEVER_TIMEOUT_MINUTES;
    if (isFinite(minutes) && Math.floor(minutes) === minutes && minutes > 0) {
      return minutes;
    }
    return DEFAULT_TIMEOUT_MINUTES;
  }

  function isPresetTimeout(minutes) {
    return PRESET_TIMEOUT_MINUTES.indexOf(Number(minutes)) !== -1;
  }

  function isNeverTimeout(minutes) {
    return Number(minutes) === NEVER_TIMEOUT_MINUTES;
  }

  root.FactsIdleTimeoutPreference = {
    PRESET_TIMEOUT_MINUTES: PRESET_TIMEOUT_MINUTES,
    NEVER_TIMEOUT_MINUTES: NEVER_TIMEOUT_MINUTES,
    DEFAULT_TIMEOUT_MINUTES: DEFAULT_TIMEOUT_MINUTES,
    parseCustomMinutes: parseCustomMinutes,
    storedTimeoutMinutes: storedTimeoutMinutes,
    isPresetTimeout: isPresetTimeout,
    isNeverTimeout: isNeverTimeout
  };
})(typeof window !== 'undefined' ? window : globalThis);
