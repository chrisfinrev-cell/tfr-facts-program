'use strict';

// Certification sweep used by GET /api/certification/status.

// Institution names only. Generic payment phrases such as "credit card payment"
// are omitted because they are never linked institution names.
const FINANCIAL_INSTITUTION_KEYWORDS = [
  'chase', 'wells fargo', 'bank of america', 'citibank', 'citi', 'us bank',
  'pnc bank', 'capital one', 'td bank', 'truist', 'regions bank', 'suntrust',
  'fifth third', 'citizens bank', 'huntington', 'keybank', 'ally bank',
  'discover bank', 'synchrony', 'american express', 'amex', 'barclays',
  'vanguard', 'fidelity', 'schwab', 'merrill', 'edward jones', 'td ameritrade',
  'e*trade', 'etrade', 'robinhood', 'betterment', 'wealthfront', 'sofi',
  'navient', 'sallie mae', 'nelnet', 'mohela', 'aidvantage', 'fedloan',
  'great lakes', 'cornerstone', 'granite state', 'aspire', 'uheaa',
  'usaa', 'navy federal', 'pentagon federal', 'penfed', 'alliant',
  'affirm', 'afterpay', 'klarna', 'sezzle', 'uplift', 'bread financial',
  'paypal credit', 'marcus', 'goldman sachs', 'credit acceptance',
  'carmax auto', 'carvana'
];

const KEYWORDS_LONGEST_FIRST = FINANCIAL_INSTITUTION_KEYWORDS
  .slice()
  .sort((a, b) => b.length - a.length || a.localeCompare(b));

function normalizeName(value) {
  return String(value || '').trim().toLowerCase();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsKeyword(text, keyword) {
  const haystack = normalizeName(text);
  const needle = normalizeName(keyword);
  if (!haystack || !needle) return false;
  return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(needle)}(?:$|[^a-z0-9])`).test(haystack);
}

function namesOverlap(left, right) {
  const a = normalizeName(left);
  const b = normalizeName(right);
  if (!a || !b) return false;
  if (containsKeyword(a, b) || containsKeyword(b, a)) return true;
  // Linked Plaid names are often shorter or longer than the keyword ("Citi" vs "Citibank").
  return a.includes(b) || b.includes(a);
}

function matchInstitutionKeyword(txnName, merchantName) {
  const combined = `${txnName || ''} ${merchantName || ''}`;
  for (const keyword of KEYWORDS_LONGEST_FIRST) {
    if (containsKeyword(combined, keyword)) return keyword;
  }
  return null;
}

function isInstitutionLinked(linkedInstitutions, keyword) {
  for (const linkedInst of linkedInstitutions) {
    if (namesOverlap(linkedInst, keyword)) return true;
  }
  return false;
}

function alertIsAcknowledged(alert, flagged) {
  const alertName = normalizeName(alert && alert.institution);
  const alertKeyword = normalizeName(alert && alert.keyword);
  for (const entry of flagged || []) {
    if (!entry || !entry.acknowledged) continue;
    const ackName = normalizeName(entry.institution);
    const ackKeyword = normalizeName(entry.keyword);
    if (ackName && alertName && ackName === alertName) return true;
    if (ackKeyword && alertKeyword && ackKeyword === alertKeyword) return true;
    if (alertKeyword && ackName && containsKeyword(ackName, alertKeyword)) return true;
    if (ackKeyword && alertName && containsKeyword(alertName, ackKeyword)) return true;
  }
  return false;
}

function acknowledgeInstitution(flagged, institutionName, keyword, action) {
  const list = Array.isArray(flagged) ? flagged.map((entry) => ({ ...entry })) : [];
  const name = String(institutionName || '');
  const existing = list.find((entry) => normalizeName(entry.institution) === normalizeName(name));
  const payload = {
    institution: name,
    acknowledged: true,
    acknowledgedAt: new Date().toISOString(),
    action: action || 'acknowledge'
  };
  if (keyword) payload.keyword = keyword;
  if (existing) Object.assign(existing, payload);
  else list.push(payload);
  return list;
}

function keywordForInstitutionName(alerts, institutionName) {
  const target = normalizeName(institutionName);
  const match = (alerts || []).find((alert) => normalizeName(alert.institution) === target);
  return match ? match.keyword : null;
}

/**
 * Run the AI Sweep for a user.
 * Looks at outgoing Plaid transactions and flags institutions found in transaction
 * names/merchant_names that are NOT already linked as active mod_plaid.user_items.
 * Returns array of { institution, transaction_id, amount, date, name }
 */
async function runCertificationAISweep(pool, userId) {
  try {
    // Get linked Plaid institution names for this user (already declared)
    const linkedRes = await pool.query(
      `SELECT DISTINCT LOWER(institution_name) AS inst
         FROM mod_plaid.user_items
        WHERE user_id = $1 AND status = 'active'
          AND institution_name IS NOT NULL AND BTRIM(institution_name) <> ''`,
      [userId]
    );
    const linkedInstitutions = new Set(linkedRes.rows.map(r => r.inst));

    // Get recent outgoing transactions (last 90 days, positive amount = outgoing in Plaid)
    const txnRes = await pool.query(
      `SELECT st.plaid_transaction_id, st.name, st.merchant_name, st.amount,
              st.transaction_date AS date
         FROM mod_plaid.synced_transactions st
         JOIN mod_plaid.user_items ui ON ui.id = st.user_item_id AND ui.user_id = st.user_id
        WHERE st.user_id = $1
          AND ui.status = 'active'
          AND st.amount > 0
          AND st.transaction_date >= NOW() - INTERVAL '90 days'
        ORDER BY st.transaction_date DESC, st.id DESC
        LIMIT 500`,
      [userId]
    );

    const flagged = [];
    const seenInstitutions = new Set();

    for (const txn of txnRes.rows) {
      const keyword = matchInstitutionKeyword(txn.name, txn.merchant_name);
      if (!keyword) continue;

      if (isInstitutionLinked(linkedInstitutions, keyword)) continue;
      if (seenInstitutions.has(keyword)) continue;

      seenInstitutions.add(keyword);
      const displayName = txn.merchant_name || txn.name;
      flagged.push({
        institution: displayName,
        keyword: keyword,
        amount: txn.amount,
        date: txn.date,
        transaction_name: txn.name
      });
    }

    return flagged;
  } catch (err) {
    console.error('[Certification] AI Sweep error:', err.message);
    return []; // Non-fatal — sweep failure doesn't block certification
  }
}

module.exports = {
  runCertificationAISweep,
  matchInstitutionKeyword,
  alertIsAcknowledged,
  acknowledgeInstitution,
  keywordForInstitutionName
};
