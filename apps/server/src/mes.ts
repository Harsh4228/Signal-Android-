// CNC MES connection of a CellMate company (chat quotations). The company admin scans the MES QR code; this server
// pairs with the MES (mesLink.ts), keeps the link sealed in the meta table and signs every call to the MES.
//   meta "mes_link:<company>"   → MesLinkState (link key sealed with SECRETS_KEY)
//   meta "mes_link_id:<linkId>" → the company, so a signed call from the MES finds its link
import {
  EMPTY_SHA256, NonceBook, checkMesUrl, confirmCodeOf, decodePairingCode, deriveLinkKey, newKeyPair, secretBox, sha256Hex, signedHeaders, verifyCall,
} from './mesLink';

export interface MesLinkState {
  mesUrl: string;
  tenant: string;
  linkId: string;
  mesCompanyName: string;
  mesPublicKey: string;
  ownPublicKey: string;
  linkKey: string;
  status: 'SCANNED' | 'ACTIVE';
  confirmCode: string | null;
  pairedBy: string;
  pairedAt: number;
  connectedAt: number | null;
}

export interface MesView {
  status: 'NONE' | 'SCANNED' | 'ACTIVE';
  mesCompanyName?: string;
  mesUrl?: string;
  tenant?: string;
  confirmCode?: string | null;
  pairedBy?: string;
  pairedAt?: number;
  connectedAt?: number | null;
  /** Why the link just ended (shown once) */
  ended?: string;
}

export class MesError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface Deps {
  getMeta(key: string): Promise<string | undefined | null>;
  setMeta(key: string, value: string): Promise<void>;
  secretsKey: Buffer;
  /** Tests run the MES on http://127.0.0.1 */
  allowHttp?: boolean;
}

const metaKey = (key: string, company: string) => (company ? `${key}:${company}` : key);
const message = (text: string) => {
  try {
    const j = JSON.parse(text) as { message?: string; error?: string };
    return j.message || j.error || text;
  } catch {
    return text;
  }
};

export function createMesConnector(deps: Deps) {
  const box = secretBox(deps.secretsKey);
  const nonces = new NonceBook();

  async function state(co: string): Promise<MesLinkState | null> {
    const raw = await deps.getMeta(metaKey('mes_link', co));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as MesLinkState;
    } catch {
      return null;
    }
  }
  async function save(co: string, s: MesLinkState | null, old?: MesLinkState | null) {
    if (old && (!s || old.linkId !== s.linkId)) await deps.setMeta(`mes_link_id:${old.linkId}`, '');
    await deps.setMeta(metaKey('mes_link', co), s ? JSON.stringify(s) : '');
    if (s) await deps.setMeta(`mes_link_id:${s.linkId}`, co || '-');
  }
  const keyOf = (s: MesLinkState) => {
    const k = box.open(s.linkKey);
    if (!k) throw new MesError(500, 'The stored MES key cannot be opened (SECRETS_KEY changed?). Disconnect and connect again.');
    return Buffer.from(k, 'base64');
  };
  const view = (s: MesLinkState | null, ended?: string): MesView =>
    s
      ? {
          status: s.status, mesCompanyName: s.mesCompanyName, mesUrl: s.mesUrl, tenant: s.tenant,
          confirmCode: s.status === 'SCANNED' ? s.confirmCode : null, pairedBy: s.pairedBy, pairedAt: s.pairedAt, connectedAt: s.connectedAt,
        }
      : { status: 'NONE', ...(ended ? { ended } : {}) };

  /** A signed call to the MES. 401 from the MES = the link ended there (it is forgotten here too). */
  async function call<T = unknown>(co: string, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, s?: MesLinkState | null): Promise<T> {
    const link = s ?? (await state(co));
    if (!link) throw new MesError(409, 'CNC MES is not connected. Ask your admin to connect it (Admin → CNC MES).');
    const url = new URL(link.mesUrl.replace(/\/$/, '') + path);
    const payload = body === undefined ? '' : JSON.stringify(body);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          ...signedHeaders(link.linkId, keyOf(link), method, url.pathname + url.search, payload),
          'x-tenant': link.tenant,
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
        body: payload || undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new MesError(502, 'The CNC MES cannot be reached right now. Try again in a minute.');
    }
    const text = await res.text();
    if (res.status === 401) {
      await save(co, null, link);
      throw new MesError(409, 'The CNC MES connection has ended. Ask your admin to connect again.');
    }
    if (!res.ok) throw new MesError(res.status >= 500 ? 502 : res.status, message(text) || `CNC MES answered ${res.status}`);
    return (text ? JSON.parse(text) : null) as T;
  }

  return {
    state,

    /** Admin screen: the link, its status refreshed from the MES while the code waits to be confirmed */
    async view(co: string): Promise<MesView> {
      const s = await state(co);
      if (s?.status === 'SCANNED') {
        try {
          const r = await call<{ status: string; mesCompanyName?: string }>(co, 'GET', '/chat-link/status', undefined, s);
          if (r.status === 'ACTIVE') {
            const done: MesLinkState = { ...s, status: 'ACTIVE', confirmCode: null, connectedAt: Date.now(), mesCompanyName: r.mesCompanyName || s.mesCompanyName };
            await save(co, done, s);
            return view(done);
          }
        } catch (e) {
          if (e instanceof MesError && e.status === 409) return view(null, 'The MES cancelled the connection, or the code was not confirmed. Scan a new QR code.');
          // MES unreachable: keep waiting
        }
      }
      return view(s);
    },

    /** The admin scanned / pasted the MES code: pair, then both screens show the same 6 digits. */
    async pair(co: string, companyName: string, code: string, me: string, ownUrl: string): Promise<MesView> {
      let p;
      try {
        p = decodePairingCode(code);
        checkMesUrl(p.u, deps.allowHttp);
      } catch (e) {
        throw new MesError(400, (e as Error).message);
      }
      const old = await state(co);
      if (old) {
        await call(co, 'POST', '/chat-link/revoke', {}, old).catch(() => {});
        await save(co, null, old);
      }
      const keys = newKeyPair();
      let res: Response;
      try {
        res = await fetch(`${p.u.replace(/\/$/, '')}/chat-link/pair`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-tenant': p.t },
          body: JSON.stringify({ linkId: p.l, secret: p.s, publicKey: keys.publicRaw, url: ownUrl, company: co || 'main', companyName: companyName || co || 'CellMate' }),
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        throw new MesError(502, 'The CNC MES cannot be reached. Check the address in the QR code and the internet connection.');
      }
      const text = await res.text();
      if (!res.ok) throw new MesError(res.status === 401 ? 400 : res.status >= 500 ? 502 : res.status, message(text) || 'The CNC MES refused the code');
      const answer = JSON.parse(text) as { status?: string; mesCompanyName?: string };
      const key = deriveLinkKey(keys.privateDer, p.k, p.k, keys.publicRaw);
      const s: MesLinkState = {
        mesUrl: p.u.replace(/\/$/, ''), tenant: p.t, linkId: p.l, mesCompanyName: answer.mesCompanyName || p.n, mesPublicKey: p.k,
        ownPublicKey: keys.publicRaw, linkKey: box.seal(key.toString('base64')), status: 'SCANNED', confirmCode: confirmCodeOf(key),
        pairedBy: me, pairedAt: Date.now(), connectedAt: null,
      };
      await save(co, s);
      return view(s);
    },

    async disconnect(co: string): Promise<boolean> {
      const s = await state(co);
      if (!s) return false;
      await call(co, 'POST', '/chat-link/revoke', {}, s).catch(() => {});
      await save(co, null, s);
      return true;
    },

    call,

    /**
     * A call from the MES to this server: finds the link by X-Link-Id and checks the signature over the raw body.
     * Returns the company, or throws 401.
     */
    async verifyIncoming(headers: Record<string, string | string[] | undefined>, method: string, pathAndQuery: string, rawBody: Buffer): Promise<{ co: string; link: MesLinkState }> {
      const h = (k: string) => (Array.isArray(headers[k]) ? (headers[k] as string[])[0] : (headers[k] as string | undefined));
      const linkId = h('x-link-id') ?? '';
      const stored = /^[0-9a-f-]{36}$/i.test(linkId) ? await deps.getMeta(`mes_link_id:${linkId}`) : null;
      if (!stored) throw new MesError(401, 'unknown link');
      const co = stored === '-' ? '' : stored;
      const s = await state(co);
      if (!s || s.linkId !== linkId) throw new MesError(401, 'unknown link');
      const problem = verifyCall(keyOf(s), {
        method, pathAndQuery, time: h('x-link-time'), nonce: h('x-link-nonce'), signature: h('x-link-signature'),
        headerBodySha256: h('x-link-body-sha256'), bodySha256: rawBody.length ? sha256Hex(rawBody) : EMPTY_SHA256,
      }, (n) => nonces.seen(`${linkId}|${n}`));
      if (problem) throw new MesError(401, `refused (${problem})`);
      return { co, link: s };
    },

    /** The MES ended the link */
    async forget(co: string) {
      const s = await state(co);
      if (s) await save(co, null, s);
    },
  };
}

export type MesConnector = ReturnType<typeof createMesConnector>;
