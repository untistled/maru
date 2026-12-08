const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function nowIso(now: number = Date.now()): string {
  return new Date(now).toISOString();
}

function encodeTime(time: number, length: number): string {
  let remaining = Math.max(0, Math.floor(time));
  let result = '';

  for (let index = 0; index < length; index += 1) {
    result = CROCKFORD[remaining % 32] + result;
    remaining = Math.floor(remaining / 32);
  }

  return result;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoApi = globalThis.crypto;

  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
    return bytes;
  }

  for (let index = 0; index < length; index += 1) {
    bytes[index] = Math.floor(Math.random() * 256);
  }

  return bytes;
}

function encodeRandom(length: number): string {
  const bytes = randomBytes(length);
  let result = '';

  for (const byte of bytes) {
    result += CROCKFORD[byte % 32];
  }

  return result;
}

/**
 * ULID: 10 chars of millisecond timestamp + 16 chars of randomness.
 * Lexicographically sortable by creation time, merge-friendly.
 */
export function newUlid(now: number = Date.now()): string {
  return encodeTime(now, 10) + encodeRandom(16);
}

export function isUlid(value: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
}

export function ulidTime(value: string): number | null {
  if (!isUlid(value)) {
    return null;
  }

  let time = 0;

  for (const character of value.slice(0, 10)) {
    const digit = CROCKFORD.indexOf(character);
    if (digit < 0) {
      return null;
    }
    time = time * 32 + digit;
  }

  return time;
}
