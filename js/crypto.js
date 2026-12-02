// Encrypts the GitHub access token with the 6-digit PIN (PBKDF2 -> AES-GCM),
// so the encrypted token can live in the public repo as auth.json.

const ITERATIONS = 600000;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function b64ToBytes(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const utf8ToB64 = (text) => bytesToB64(enc.encode(text));
export const b64ToUtf8 = (b64) => dec.decode(b64ToBytes(b64));

export const isValidPin = (pin) => /^\d{6}$/.test(pin);

async function deriveKey(pin, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSecret(secret, pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(pin, salt, ITERATIONS);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(secret));
  return {
    kdf: 'PBKDF2-SHA256',
    iterations: ITERATIONS,
    salt: bytesToB64(salt),
    iv: bytesToB64(iv),
    ciphertext: bytesToB64(new Uint8Array(ct)),
  };
}

export class WrongPinError extends Error {
  constructor() { super('Wrong PIN'); this.name = 'WrongPinError'; }
}

export async function decryptSecret(box, pin) {
  const key = await deriveKey(pin, b64ToBytes(box.salt), box.iterations);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(box.iv) }, key, b64ToBytes(box.ciphertext));
  } catch {
    throw new WrongPinError();
  }
  return dec.decode(plain);
}
