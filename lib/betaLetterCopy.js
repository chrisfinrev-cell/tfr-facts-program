'use strict';

const { letterCopy, listLetters, normalizeLetter } = require('./disclosureBadges');

async function ensureLetterTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS beta_letter_copy (
      letter_key VARCHAR(32) PRIMARY KEY,
      subject TEXT,
      disclosure TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function loadLetterOverrides(db, { readOnly = false } = {}) {
  if (!db || typeof db.query !== 'function') return {};
  try {
    if (!readOnly) await ensureLetterTable(db);
    const found = await db.query('SELECT letter_key, subject, disclosure FROM beta_letter_copy');
    const map = {};
    for (const row of found.rows) {
      map[row.letter_key] = {
        subject: row.subject || '',
        disclosure: row.disclosure || ''
      };
    }
    return map;
  } catch (err) {
    console.warn('[betaLetterCopy] overrides unavailable:', err.message);
    return {};
  }
}

function mergedLetter(key, overrides) {
  const base = letterCopy(key);
  const saved = overrides && overrides[normalizeLetter(key)];
  return {
    key: normalizeLetter(key),
    title: base.title,
    paysAffiliate: base.paysAffiliate === true,
    subject: saved && saved.subject ? saved.subject : base.subject,
    disclosure: saved && saved.disclosure ? saved.disclosure : base.disclosure
  };
}

async function resolveLetterCopy(db, key) {
  const overrides = await loadLetterOverrides(db);
  return mergedLetter(key, overrides);
}

async function listResolvedLetters(db, options) {
  const overrides = await loadLetterOverrides(db, options);
  return listLetters().map((letter) => mergedLetter(letter.key, overrides));
}

async function saveLetterCopy(db, key, fields) {
  const letterKey = String(key || '').trim();
  const known = listLetters().some((letter) => letter.key === letterKey);
  if (!known) {
    const error = new Error('That letter is not one of the beta letters.');
    error.status = 400;
    throw error;
  }
  const subject = String((fields && fields.subject) || '').trim();
  const disclosure = String((fields && fields.disclosure) || '').trim();
  if (!subject || !disclosure) {
    const error = new Error('A letter needs a subject and a disclosure.');
    error.status = 400;
    throw error;
  }
  if (subject.length > 180 || disclosure.length > 2000) {
    const error = new Error('That letter is too long to save.');
    error.status = 400;
    throw error;
  }
  await ensureLetterTable(db);
  await db.query(
    `INSERT INTO beta_letter_copy (letter_key, subject, disclosure, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (letter_key) DO UPDATE
       SET subject = EXCLUDED.subject,
           disclosure = EXCLUDED.disclosure,
           updated_at = NOW()`,
    [letterKey, subject, disclosure]
  );
  return mergedLetter(letterKey, { [letterKey]: { subject, disclosure } });
}

module.exports = {
  ensureLetterTable,
  listResolvedLetters,
  loadLetterOverrides,
  resolveLetterCopy,
  saveLetterCopy
};
