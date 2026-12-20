const DEVICE_ID_KEY = 'voz_epona_device_id';

function generateDeviceToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `dev_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `dev_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function isValidDeviceId(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(value);
}

let cachedDeviceId: string | null = null;

/**
 * Returns a stable, strictly per-device anonymous identifier stored locally
 * in this browser profile so multi-user server records and caches stay isolated
 * between concurrent visitors without exposing personal information or OS paths.
 */
export function getOrCreateDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const existing = window.localStorage.getItem(DEVICE_ID_KEY);
      if (isValidDeviceId(existing)) {
        cachedDeviceId = existing;
        return existing;
      }
      const created = generateDeviceToken();
      window.localStorage.setItem(DEVICE_ID_KEY, created);
      cachedDeviceId = created;
      return created;
    }
  } catch {
    // Private browsing or blocked storage fallback
  }

  cachedDeviceId = generateDeviceToken();
  return cachedDeviceId;
}

export function withDeviceQueryParam(url: string): string {
  const id = getOrCreateDeviceId();
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}deviceId=${encodeURIComponent(id)}`;
}
