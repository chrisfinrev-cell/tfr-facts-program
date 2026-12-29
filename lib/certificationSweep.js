'use strict';

// Certification sweep used by GET /api/certification/status.

// Known financial institution keywords for AI Sweep transaction matching
const FINANCIAL_INSTITUTION_KEYWORDS = [
  'chase', 'wells fargo', 'bank of america', 'citibank', 'citi ', 'us bank',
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
  'carmax auto', 'carvana', 'loan payment', 'mortgage payment', 'home loan',
  'car payment', 'auto loan', 'student loan', 'credit card payment'
];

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
      const txnName = (txn.name || '').toLowerCase();
      const merchantName = (txn.merchant_name || '').toLowerCase();
      const combined = txnName + ' ' + merchantName;

      for (const keyword of FINANCIAL_INSTITUTION_KEYWORDS) {
        if (combined.includes(keyword)) {
          // Check if this institution is already linked
          let isLinked = false;
          for (const linkedInst of linkedInstitutions) {
            if (linkedInst.includes(keyword) || keyword.includes(linkedInst)) {
              isLinked = true;
              break;
            }
          }

          if (!isLinked && !seenInstitutions.has(keyword)) {
            seenInstitutions.add(keyword);
            // Canonicalize institution name from the transaction
            const displayName = txn.merchant_name || txn.name;
            flagged.push({
              institution: displayName,
              keyword: keyword,
              amount: txn.amount,
              date: txn.date,
              transaction_name: txn.name
            });
          }
          break; // Don't double-flag same transaction
        }
      }
    }

    return flagged;
  } catch (err) {
    console.error('[Certification] AI Sweep error:', err.message);
    return []; // Non-fatal — sweep failure doesn't block certification
  }
}

module.exports = { runCertificationAISweep };
