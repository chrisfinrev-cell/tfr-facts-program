const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || '';

type ApiClientOptions = RequestInit & {
  headers?: HeadersInit;
};

export async function apiClient<T = unknown>(
  endpoint: string,
  options: ApiClientOptions = {}
): Promise<T> {
  const defaultHeaders: HeadersInit = {
    'Content-Type': 'application/json'
  };

  const config: RequestInit = {
    ...options,
    headers: {
      ...defaultHeaders,
      ...(options.headers || {})
    },
    // CRITICAL: send/receive session cookies same-origin (and cross-origin when configured)
    credentials: 'include'
  };

  try {
    const response = await fetch(`${API_BASE_URL}${endpoint}`, config);

    // Handle session expiration or missing authentication
    if (response.status === 401) {
      throw new Error('Authentication required. Please sign in.');
    }

    if (!response.ok) {
      const errorData = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new Error(errorData.error || `HTTP error! status: ${response.status}`);
    }

    return (await response.json()) as T;
  } catch (error) {
    console.error('API Client Error:', error);
    throw error;
  }
}
