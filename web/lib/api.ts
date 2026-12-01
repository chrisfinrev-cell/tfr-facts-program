import axios, { type AxiosError } from 'axios';
import { clearAccessToken, getAccessToken, setAccessToken } from './auth-storage';

/**
 * Live Express routes (current FACTS backend).
 * Requested /api/v1/* names are aliased to these so the React app
 * talks to the existing Node server without a second API surface.
 */
export const apiRoutes = {
  login: '/api/auth/login',
  register: '/api/auth/register-beta',
  me: '/api/auth/me',
  logout: '/api/auth/logout',
  ndaAccept: '/api/nda/accept',
  ndaAcceptV1: '/api/v1/nda/accept',
  onboardingComplete: '/api/v1/onboarding/complete',
  buckets: '/api/mod_sweep/bucket-dashboard',
  plaidCreateLinkToken: '/api/mod_plaid/create-link-token',
  plaidExchangeToken: '/api/mod_plaid/exchange-token',
  plaidCreateLinkTokenAlias: '/api/plaid/create-link-token',
  plaidExchangeTokenAlias: '/api/plaid/exchange-token',
  plaidCreateLinkTokenV1: '/api/v1/plaid/create-link-token',
  plaidExchangeTokenV1: '/api/v1/plaid/exchange-token',
  plaidStatus: '/api/mod_plaid/status',
  plaidStatusAlias: '/api/plaid/status',
  plaidAccounts: '/api/mod_plaid/accounts',
  plaidBalances: '/api/mod_plaid/balances',
  plaidConnections: '/api/mod_plaid/connections',
  plaidSyncTransactions: '/api/mod_plaid/sync-transactions',
  allocationsPermanent: '/api/allocations/permanent',
  allocationsTemporary: '/api/allocations/temporary',
  categories: '/api/categories',
  transactions: '/api/transactions',
  subcategories: '/api/subcategories',
  importCsv: '/api/import/csv',
  importCsvSave: '/api/import/csv/save',
  importHistory: '/api/import/history',
  importMerchantRules: '/api/import/merchant-rules',
  importBatch: '/api/import/batch',
  bankAccounts: '/api/bank-accounts',
  receiptsScan: '/api/receipts/scan',
  autoModeStatus: '/api/billing/auto-mode-status',
  autoModePreference: '/api/billing/auto-mode-preference',
  autoModeAltPay: '/api/billing/auto-mode-alt-pay',
  cancelSubscription: '/api/billing/cancel-subscription',
  requestHiatus: '/api/billing/request-hiatus',
  reconcileHiatus: '/api/billing/reconcile-hiatus'
} as const;

export const api = axios.create({
  // Empty baseURL = same origin (Express :3000 when pages are proxied).
  // Avoid pointing at :3001 — browser CSP + CORS will break auth/Plaid calls.
  baseURL: process.env.NEXT_PUBLIC_API_URL || '',
  withCredentials: true,
  timeout: 15000,
  headers: {
    'Content-Type': 'application/json'
  }
});

api.interceptors.request.use((config) => {
  const token = getAccessToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  // Let the browser set multipart boundary — a forced application/json
  // Content-Type makes multer drop the file ("No file uploaded").
  if (typeof FormData !== 'undefined' && config.data instanceof FormData) {
    const headers = config.headers as {
      delete?: (key: string) => void;
      set?: (key: string, value: string) => void;
    } & Record<string, unknown>;
    if (typeof headers.delete === 'function') {
      headers.delete('Content-Type');
      headers.delete('content-type');
    } else {
      delete headers['Content-Type'];
      delete headers['content-type'];
    }
  }
  return config;
});

api.interceptors.response.use(
  (response) => {
    const token = response.data?.token || response.data?.accessToken;
    if (typeof token === 'string' && token.length > 0) {
      setAccessToken(token);
    }
    return response;
  },
  (error: AxiosError) => {
    if (error.response?.status === 401 && typeof window !== 'undefined') {
      clearAccessToken();
      if (!window.location.pathname.startsWith('/login')) {
        window.location.assign('/login');
      }
    }
    return Promise.reject(error);
  }
);
