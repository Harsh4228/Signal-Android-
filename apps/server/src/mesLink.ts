// The cryptography of the CellMate ↔ CNC MES link (chat quotations). The MES has the same code
// (apps/api/src/modules/chatQuotes/linkCrypto.ts in the CNC repository): change both together; the fixed vectors in
// test/mes-link.test.ts are checked on both sides.
//
//   pairing:  the CellMate admin scans the MES QR code ("cellmate-mes:<base64url JSON>": MES address, company code,
//             link id, one-time secret, MES X25519 public key). This server makes its own X25519 key pair, sends its
//             public key with the secret, and both derive the same link key:
//               linkKey = HKDF-SHA256(X25519(own private, peer public), salt = "<mes pub>|<cellmate pub>", "cellmate-mes link v1")
//             Both screens show the same 6 digits; the MES admin types them in the MES to finish.
//   calls:    X-Link-Id, X-Link-Time (ms), X-Link-Nonce, X-Link-Body-Sha256 and
//               X-Link-Signature = HMAC-SHA256(linkKey, "<METHOD>\n<path?query>\n<time>\n<nonce>\n<body sha256 hex>")
//             Older / newer than 5 minutes or a nonce seen before: refused.
//   at rest:  the link key is stored sealed with AES-256-GCM under SECRETS_KEY (server environment only).
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export const LINK_INFO = 'cellmate-mes link v1';
export const MAX_SKEW_MS = 5 * 60_000;

export interface PairingCode { v: 1; u: string; t: string; l: string; s: string; k: string; n: string }

const RAW_KEY = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads a scanned / pasted MES code. Throws a readable error when it is not one. */
export function decodePairingCode(text: string): PairingCode {
  const t = text.trim();
  if (!t.startsWith('cellmate-mes:')) throw new Error('This is not a CNC MES connection code. In the MES open Admin → CellMate → Show QR code.');
  let p: PairingCode;
  try {
    p = JSON.parse(Buffer.from(t.slice('cellmate-mes:'.length), 'base64url').toString('utf8')) as PairingCode;
  } catch {
    throw new Error('The connection code is damaged. Copy or scan it again.');
  }
  if (p.v !== 1 || typeof p.u !== 'string' || typeof p.t !== 'string' || !UUID.test(String(p.l)) || typeof p.s !== 'string' || p.s.length < 20 || !RAW_KEY.test(String(p.k))) {
    throw new Error('The connection code is damaged. Copy or scan it again.');
  }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(p.t)) throw new Error('The connection code has a bad company code.');
  return { ...p, n: typeof p.n === 'string' ? p.n.slice(0, 255) : p.t };
}

/**
 * The MES address must be https and a public name (a pasted code must not make this server call into its own
 * network). `allowHttp` is for tests on 127.0.0.1 only.
 */
export function checkMesUrl(u: string, allowHttp = false): URL {
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    throw new Error('The connection code has a bad MES address.');
  }
  if (allowHttp && url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return url;
  const host = url.hostname.toLowerCase();
  const privateIp = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd])/.test(host);
  if (url.protocol !== 'https:' || host === 'localhost' || privateIp || /^\d+\.\d+\.\d+\.\d+$/.test(host) || !host.includes('.')) {
    throw new Error('The MES address in the code must be an https web address.');
  }
  return url;
}

export interface KeyPair { privateDer: string; publicRaw: string }
export function newKeyPair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return {
    privateDer: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicRaw: publicKey.export({ format: 'jwk' }).x as string,
  };
}

export function deriveLinkKey(ownPrivateDer: string, peerPublicRaw: string, mesPub: string, cellmatePub: string): Buffer {
  if (!RAW_KEY.test(peerPublicRaw)) throw new Error('Bad public key');
  const privateKey = createPrivateKey({ key: Buffer.from(ownPrivateDer, 'base64'), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peerPublicRaw }, format: 'jwk' });
  const shared = diffieHellman({ privateKey, publicKey });
  return Buffer.from(hkdfSync('sha256', shared, Buffer.from(`${mesPub}|${cellmatePub}`), LINK_INFO, 32));
}

export function confirmCodeOf(linkKey: Buffer): string {
  const b = Buffer.from(hkdfSync('sha256', linkKey, Buffer.alloc(0), 'confirm code', 4));
  return String(b.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

export const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const EMPTY_SHA256 = sha256Hex('');

export const canonical = (method: string, pathAndQuery: string, time: string, nonce: string, bodySha256: string) =>
  `${method.toUpperCase()}\n${pathAndQuery}\n${time}\n${nonce}\n${bodySha256}`;

export const signCall = (linkKey: Buffer, method: string, pathAndQuery: string, time: string, nonce: string, bodySha256: string) =>
  createHmac('sha256', linkKey).update(canonical(method, pathAndQuery, time, nonce, bodySha256)).digest('hex');

export function signedHeaders(linkId: string, linkKey: Buffer, method: string, pathAndQuery: string, body: Buffer | string = '', bodySha?: string) {
  const time = String(Date.now());
  const nonce = randomBytes(16).toString('base64url');
  const hash = bodySha ?? sha256Hex(body);
  return {
    'x-link-id': linkId,
    'x-link-time': time,
    'x-link-nonce': nonce,
    'x-link-body-sha256': hash,
    'x-link-signature': signCall(linkKey, method, pathAndQuery, time, nonce, hash),
  };
}

export type SignatureProblem = 'MISSING' | 'STALE' | 'REPLAY' | 'BAD_SIGNATURE' | 'BODY_MISMATCH';

export function verifyCall(
  linkKey: Buffer,
  call: { method: string; pathAndQuery: string; time?: string; nonce?: string; signature?: string; headerBodySha256?: string; bodySha256: string | null },
  seen: (nonce: string) => boolean,
  now = Date.now(),
): SignatureProblem | null {
  const { time, nonce, signature, headerBodySha256 } = call;
  if (!time || !nonce || !signature || !headerBodySha256) return 'MISSING';
  if (!/^\d{10,16}$/.test(time) || Math.abs(now - Number(time)) > MAX_SKEW_MS) return 'STALE';
  if (call.bodySha256 !== null && call.bodySha256 !== headerBodySha256) return 'BODY_MISMATCH';
  const expected = Buffer.from(signCall(linkKey, call.method, call.pathAndQuery, time, nonce, headerBodySha256), 'hex');
  const given = Buffer.from(/^[0-9a-f]{64}$/.test(signature) ? signature : '', 'hex');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return 'BAD_SIGNATURE';
  if (seen(nonce)) return 'REPLAY';
  return null;
}

export class NonceBook {
  private seenAt = new Map<string, number>();
  seen(key: string, now = Date.now()): boolean {
    if (this.seenAt.size > 20_000) for (const [k, t] of this.seenAt) if (now - t > 2 * MAX_SKEW_MS) this.seenAt.delete(k);
    if (this.seenAt.has(key)) return true;
    this.seenAt.set(key, now);
    return false;
  }
}

/** AES-256-GCM with the server's secrets key: "v1:<iv>:<tag>:<data>" (base64) */
export function secretBox(masterKey: Buffer) {
  return {
    seal(plain: string): string {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', masterKey, iv);
      const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
      return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
    },
    open(sealed: string | null | undefined): string | null {
      if (!sealed) return null;
      const [v, iv, tag, data] = sealed.split(':');
      if (v !== 'v1' || !iv || !tag || !data) return null;
      try {
        const d = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(iv, 'base64'));
        d.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
      } catch {
        return null;
      }
    },
  };
}

/**
 * The 32-byte key that seals stored link keys: SECRETS_KEY (64 hex or 44 base64 characters) when set, otherwise
 * derived from TURN_SECRET (also only in the server environment); a fixed development key without either.
 */
export function secretsKeyFrom(secretsKey: string | undefined, turnSecret: string | undefined): Buffer {
  const raw = secretsKey?.trim();
  if (raw) {
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error('SECRETS_KEY must be 32 bytes (64 hex characters or 44 base64 characters)');
    return key;
  }
  return createHash('sha256').update(`cellmate-secrets:${turnSecret || 'development only'}`).digest();
}
