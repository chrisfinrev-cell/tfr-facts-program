'use strict';

/**
 * Workspace-aware ledger bucket validation.
 *
 * BUSINESS → 5-bucket matrix (NEC VEL RES GRO LIF). LEG forbidden.
 * PERSONAL → 6-bucket matrix (includes LEG).
 * Optional allocation map must sum to 100.00 (±0.01).
 */

const BUSINESS_BUCKETS = Object.freeze(['NEC', 'VEL', 'RES', 'GRO', 'LIF']);
const PERSONAL_BUCKETS = Object.freeze(['NEC', 'VEL', 'RES', 'GRO', 'LIF', 'LEG']);

const BUSINESS_SET = new Set(BUSINESS_BUCKETS);
const PERSONAL_SET = new Set(PERSONAL_BUCKETS);

function normalizeBucket(value) {
  return String(value || '').trim().toUpperCase();
}

function normalizeKind(value) {
  return String(value || '').trim().toUpperCase();
}

/**
 * @param {string} workspaceKind PERSONAL | BUSINESS
 * @param {string} allocationBucket
 * @returns {{ ok: boolean, bucket?: string, status?: number, error?: string, code?: string }}
 */
function validateAllocationBucket(workspaceKind, allocationBucket) {
  const kind = normalizeKind(workspaceKind);
  const bucket = normalizeBucket(allocationBucket);

  if (!bucket) {
    return {
      ok: false,
      status: 400,
      code: 'BUCKET_REQUIRED',
      error: 'allocation_bucket is required.'
    };
  }

  if (kind === 'BUSINESS') {
    if (bucket === 'LEG') {
      return {
        ok: false,
        status: 400,
        code: 'BUSINESS_LEG_FORBIDDEN',
        error: 'Business workspaces use the 5-bucket matrix (LEG / Legacy is not allowed).'
      };
    }
    if (!BUSINESS_SET.has(bucket)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_BUSINESS_BUCKET',
        error: `Invalid business bucket "${bucket}". Allowed: ${BUSINESS_BUCKETS.join(', ')}.`
      };
    }
    return { ok: true, bucket };
  }

  // PERSONAL (and any non-business kind treated as personal matrix)
  if (!PERSONAL_SET.has(bucket)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PERSONAL_BUCKET',
      error: `Invalid personal bucket "${bucket}". Allowed: ${PERSONAL_BUCKETS.join(', ')}.`
    };
  }
  return { ok: true, bucket };
}

/**
 * Validate an allocation percentage map.
 * @param {string} workspaceKind
 * @param {Record<string, number|string>} allocations
 * @returns {{ ok: boolean, normalized?: Record<string, number>, status?: number, error?: string, code?: string }}
 */
function validateAllocationPercents(workspaceKind, allocations) {
  if (!allocations || typeof allocations !== 'object' || Array.isArray(allocations)) {
    return {
      ok: false,
      status: 400,
      code: 'ALLOCATIONS_REQUIRED',
      error: 'allocations object is required.'
    };
  }

  const kind = normalizeKind(workspaceKind);
  const allowed = kind === 'BUSINESS' ? BUSINESS_SET : PERSONAL_SET;
  const normalized = {};
  let sum = 0;

  for (const [rawKey, rawVal] of Object.entries(allocations)) {
    const key = normalizeBucket(rawKey);
    if (!key) continue;

    if (kind === 'BUSINESS' && key === 'LEG') {
      const legVal = Number(rawVal);
      if (Number.isFinite(legVal) && Math.abs(legVal) > 0.009) {
        return {
          ok: false,
          status: 400,
          code: 'BUSINESS_LEG_FORBIDDEN',
          error: 'Business workspaces cannot allocate to LEG (Legacy).'
        };
      }
      continue;
    }

    if (!allowed.has(key)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_ALLOCATION_BUCKET',
        error: `Bucket "${key}" is not allowed for ${kind || 'PERSONAL'} workspaces.`
      };
    }

    const num = Number(rawVal);
    if (!Number.isFinite(num) || num < 0) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_ALLOCATION_VALUE',
        error: `Allocation for ${key} must be a non-negative number.`
      };
    }
    normalized[key] = Math.round(num * 100) / 100;
    sum += normalized[key];
  }

  if (Object.keys(normalized).length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'ALLOCATIONS_EMPTY',
      error: 'At least one allocation bucket is required.'
    };
  }

  if (Math.abs(sum - 100) > 0.01) {
    return {
      ok: false,
      status: 400,
      code: 'ALLOCATION_SUM',
      error: `Allocations must sum to 100.00 (got ${sum.toFixed(2)}).`
    };
  }

  return { ok: true, normalized };
}

/**
 * Combined entry validator for POST ledger bodies.
 * Accepts either allocation_bucket (single) or allocations (percent map).
 */
function validateLedgerEntryPayload(workspace, body) {
  const kind = workspace && workspace.kind;
  const payload = body || {};

  if (payload.allocations != null) {
    return validateAllocationPercents(kind, payload.allocations);
  }

  const bucketResult = validateAllocationBucket(
    kind,
    payload.allocation_bucket || payload.allocationBucket || payload.bucket
  );
  if (!bucketResult.ok) return bucketResult;

  const amount = Number(payload.amount);
  if (!Number.isFinite(amount) || amount === 0) {
    return {
      ok: false,
      status: 400,
      code: 'AMOUNT_REQUIRED',
      error: 'amount must be a non-zero number.'
    };
  }

  return {
    ok: true,
    bucket: bucketResult.bucket,
    amount
  };
}

module.exports = {
  BUSINESS_BUCKETS,
  PERSONAL_BUCKETS,
  normalizeBucket,
  validateAllocationBucket,
  validateAllocationPercents,
  validateLedgerEntryPayload
};
