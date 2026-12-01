'use strict';

/**
 * Deterministic 31% Freedom Engine commission waterfall.
 *
 * Users never receive more than Tier 1 (16%) on a single referral event.
 * Empty / ghost / inactive / unqualified nodes are skipped without consuming a tier.
 * All unassigned pool % rolls up to the Company root.
 */

/**
 * @typedef {Object} UplineNode
 * @property {string} userId
 * @property {boolean} isCompany
 * @property {boolean} isActiveAndQualified Active subscription/waiver + passed monthly audit
 */

/**
 * @typedef {Object} PayoutAllocation
 * @property {string} recipientId
 * @property {boolean} isCompany
 * @property {number|null} tierIndex 1..5 for user tiers, null for company roll-up
 * @property {number} rate
 * @property {number} amount
 */

const TIER_RATES = Object.freeze([0.16, 0.08, 0.04, 0.02, 0.01]); // Total = 0.31 (31%)
const TOTAL_POOL_RATE = 0.31;

/**
 * Calculates the 31% commission split walking upward from the direct referrer
 * to the Company root node.
 *
 * @param {number} subscriptionAmount Gross commissionable subscription amount (e.g., 100.00)
 * @param {UplineNode[]} uplineChain Ordered array starting with [directReferrer, upline1, ..., companyRoot]
 * @param {string} companyId The system Company root account ID
 * @returns {PayoutAllocation[]}
 */
function processCommission(subscriptionAmount, uplineChain, companyId) {
  const allocations = [];
  let allocatedRate = 0;
  let currentTierIndex = 0;

  for (const node of uplineChain) {
    // Stop walking once all 5 user tiers are assigned or we hit the Company root
    if (currentTierIndex >= TIER_RATES.length || node.isCompany) {
      break;
    }

    // Skip empty, ghost, or inactive/unqualified slots without consuming the tier
    if (!node.isActiveAndQualified) {
      continue;
    }

    const rate = TIER_RATES[currentTierIndex];
    const amount = Number((subscriptionAmount * rate).toFixed(2));

    allocations.push({
      recipientId: node.userId,
      isCompany: false,
      tierIndex: currentTierIndex + 1,
      rate,
      amount
    });

    allocatedRate = Number((allocatedRate + rate).toFixed(4));
    currentTierIndex++;
  }

  // Roll up all remaining unassigned percentage (up to full 31%) to the Company root
  const companyRemainingRate = Number((TOTAL_POOL_RATE - allocatedRate).toFixed(4));
  if (companyRemainingRate > 0) {
    // Ensure exact penny reconciliation against the total 31% pool
    const totalPoolAmount = Number((subscriptionAmount * TOTAL_POOL_RATE).toFixed(2));
    const userAllocatedTotal = allocations.reduce((sum, item) => sum + item.amount, 0);
    const companyAmount = Number((totalPoolAmount - userAllocatedTotal).toFixed(2));

    allocations.push({
      recipientId: companyId,
      isCompany: true,
      tierIndex: null,
      rate: companyRemainingRate,
      amount: companyAmount
    });
  }

  return allocations;
}

module.exports = {
  TIER_RATES,
  TOTAL_POOL_RATE,
  processCommission
};
