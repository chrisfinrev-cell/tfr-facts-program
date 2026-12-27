export function normalizeInviteCode(value: string): string {
  return String(value || '')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .trim()
    .toUpperCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^A-Z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function isInviteUrl(value: string): boolean {
  const text = String(value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  return /^(https?:\/\/|www\.)/i.test(text)
    || text.startsWith('/')
    || text.startsWith('?')
    || /[?&](code|ref)=/i.test(text);
}

/** Extract the invite code from a code or a full invite URL. */
export function extractInviteCode(value: string): string {
  const text = String(value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!isInviteUrl(text)) return normalizeInviteCode(text);

  try {
    const url = new URL(/^www\./i.test(text) ? `https://${text}` : text, 'https://app.factsmoney.com');
    const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
    const candidates = [
      url.searchParams.get('code'),
      url.searchParams.get('ref'),
      hash.get('code'),
      hash.get('ref')
    ];
    for (const candidate of candidates) {
      const normalized = normalizeInviteCode(candidate || '');
      if (normalized) return normalized;
    }
  } catch {
    return '';
  }
  return '';
}

export function storeInviteCode(value: string): void {
  try {
    if (value) sessionStorage.setItem('facts_ref_code', value);
    else sessionStorage.removeItem('facts_ref_code');
  } catch {
    // The form remains usable when browser storage is unavailable.
  }
}
