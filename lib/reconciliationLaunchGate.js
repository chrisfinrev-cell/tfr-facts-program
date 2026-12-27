'use strict';

// Reconciliation strikes begin with the first full 1st–7th UTC window
// after the owner enables Official Launch.
function parseTime(value) {
  if (value == null) return NaN;
  if (value instanceof Date) return value.getTime();
  let s = String(value);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/(Z|[+-]\d{2}(:?\d{2})?)$/i.test(s)) {
    s = s.replace(' ', 'T') + 'Z';
  }
  return new Date(s).getTime();
}

async function loadLaunchState(db, lock = false) {
  const tables = (await db.query(`
    SELECT to_regclass('mod_official_launch.settings') IS NOT NULL AS settings,
           to_regclass('mod_official_launch.admin_events') IS NOT NULL AS events
  `)).rows[0];
  if (!tables || !tables.settings) return { enabled: false, launchedAt: NaN };

  const settings = (await db.query(
    `SELECT enabled, updated_at FROM mod_official_launch.settings
      WHERE id = 1 ${lock ? 'FOR SHARE' : ''}`
  )).rows[0];
  if (!settings) return { enabled: false, launchedAt: NaN };

  let launchedAt = NaN;
  if (tables.events) {
    const first = (await db.query(
      `SELECT MIN(created_at) AS launched_at
         FROM mod_official_launch.admin_events
        WHERE action = 'enabled'`
    )).rows[0];
    launchedAt = parseTime(first && first.launched_at);
  }
  if (!Number.isFinite(launchedAt) && settings.enabled === true) {
    launchedAt = parseTime(settings.updated_at);
  }
  return { enabled: settings.enabled === true, launchedAt };
}

function exclusionFor(state, auditMonth) {
  const month = String(auditMonth || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return 'before_official_launch';
  const start = Date.parse(`${month}-01T00:00:00.000Z`);
  if (!Number.isFinite(state.launchedAt) || state.launchedAt > start) {
    return 'before_official_launch';
  }
  if (!state.enabled) return 'official_launch_disabled';
  return null;
}

async function strikeExclusion(db, auditMonth, lock = false) {
  return exclusionFor(await loadLaunchState(db, lock), auditMonth);
}

module.exports = { loadLaunchState, exclusionFor, strikeExclusion };
