/**
 * UUID v4 для ключей идемпотентности.
 *
 * `crypto.randomUUID()` есть только в защищённом контексте (HTTPS, `localhost`).
 * При заходе на сайт по IP через HTTP её нет, а `crypto.getRandomValues()` есть —
 * из него собирается тот же v4 (RFC 4122, раздел 4.4).
 */
export function generateUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return uuidFromRandomValues(cryptoApi);
}

/** Запасной UUID v4 на `crypto.getRandomValues`; экспортирован для теста. */
export function uuidFromRandomValues(cryptoApi: Pick<Crypto, 'getRandomValues'>): string {
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // версия 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // вариант RFC 4122
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
