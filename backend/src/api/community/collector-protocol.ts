import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
} from 'node:crypto';

export const COLLECTOR_PROTOCOL_VERSION = 1;
export const USER_BANDS = ['1-9', '10-49', '50-249', '250-999', '1000+'] as const;
export type UserBand = (typeof USER_BANDS)[number];

const COVERED = '("@method" "@authority" "@path" "content-digest")';
const POW_CHUNK = 5_000;
export const MAX_POW_BITS = 24;

export interface CollectorKey {
  keyId: string;
  privateKey: KeyObject;
}

export function generateCollectorKey(): CollectorKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { keyId: publicKey.export({ format: 'jwk' }).x ?? '', privateKey };
}

export function exportCollectorKey(key: CollectorKey): string {
  return key.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
}

export function importCollectorKey(keyId: string, stored: string): CollectorKey {
  const privateKey = createPrivateKey({
    key: Buffer.from(stored, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  return { keyId, privateKey };
}

export function contentDigest(body: Uint8Array): string {
  return `sha-256=:${createHash('sha256').update(body).digest('base64')}:`;
}

export function signatureParams(created: number, keyId: string): string {
  return `${COVERED};created=${created};keyid="${keyId}";alg="ed25519"`;
}

export interface SignedParts {
  method: string;
  authority: string;
  path: string;
  digest: string;
}

export function signatureBase(parts: SignedParts, params: string): string {
  return [
    `"@method": ${parts.method}`,
    `"@authority": ${parts.authority.toLowerCase()}`,
    `"@path": ${parts.path}`,
    `"content-digest": ${parts.digest}`,
    `"@signature-params": ${params}`,
  ].join('\n');
}

export function signRequest(
  parts: Omit<SignedParts, 'digest'>,
  body: Uint8Array,
  key: CollectorKey,
  created: number
): Record<string, string> {
  const digest = contentDigest(body);
  const params = signatureParams(created, key.keyId);
  const base = signatureBase({ ...parts, digest }, params);
  const value = sign(null, Buffer.from(base), key.privateKey).toString('base64');
  return {
    'content-digest': digest,
    'signature-input': `sig1=${params}`,
    signature: `sig1=:${value}:`,
  };
}

export function nextCreated(last: number, nowMs: number): number {
  return Math.max(Math.floor(nowMs / 1000), last + 1);
}

export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte !== 0) return bits + Math.clz32(byte) - 24;
    bits += 8;
  }
  return bits;
}

export function challengeBits(challenge: string): number | null {
  const bits = Number(challenge.split('.')[0]);
  return Number.isInteger(bits) && bits >= 0 && bits <= MAX_POW_BITS ? bits : null;
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function solveChallenge(
  challenge: string,
  keyId: string,
  signal?: AbortSignal
): Promise<string> {
  const bits = challengeBits(challenge);
  if (bits === null) throw new Error('The collector asked for an unreasonable proof of work');
  const prefix = `${challenge}.${keyId}.`;
  for (let nonce = 0; ; nonce++) {
    if (nonce % POW_CHUNK === 0) {
      await yieldToEventLoop();
      signal?.throwIfAborted();
    }
    const digest = createHash('sha256').update(`${prefix}${nonce}`).digest();
    if (leadingZeroBits(digest) >= bits) return String(nonce);
  }
}

export function userBand(owners: number): UserBand {
  if (owners < 10) return '1-9';
  if (owners < 50) return '10-49';
  if (owners < 250) return '50-249';
  if (owners < 1000) return '250-999';
  return '1000+';
}
