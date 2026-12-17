import { StatusError } from 'expo-server';

const IV_BYTES = 12;

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

async function loadKey(): Promise<CryptoKey> {
  const secret = process.env.BANK_SECRET_KEY;
  if (!secret) throw new StatusError(503, 'Conexão com banco não configurada (falta BANK_SECRET_KEY)');
  const bytes = fromBase64(secret);
  if (bytes.length !== 32) throw new Error('BANK_SECRET_KEY must be 32 bytes in base64');
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// `context` ties the value to its row, so it cannot be moved to another one and still be read.
export async function encrypt(value: string, context: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(context) },
    await loadKey(),
    new TextEncoder().encode(value),
  );
  return `${toBase64(iv)}.${toBase64(new Uint8Array(data))}`;
}

export async function decrypt(value: string, context: string): Promise<string> {
  const [iv, data] = value.split('.').map(fromBase64);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(context) },
    await loadKey(),
    data,
  );
  return new TextDecoder().decode(plain);
}
