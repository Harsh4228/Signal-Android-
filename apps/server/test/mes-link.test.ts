import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { MemoryStorage, MessengerClient } from '@meetme/core';
import { startTestServer } from './harness';
import {
  NonceBook, canonical, checkMesUrl, confirmCodeOf, decodePairingCode, deriveLinkKey, newKeyPair, sha256Hex, signCall, signedHeaders, verifyCall,
} from '../src/mesLink';

// The same fixed vectors as the CNC MES tests (apps/api/tests/chatLinkCrypto.test.ts): both sides sign alike.
test('fixed vectors shared with the CNC MES', () => {
  const key = Buffer.alloc(32, 7);
  assert.equal(confirmCodeOf(key), '403873');
  const bodySha = sha256Hex(JSON.stringify({ hello: 'world' }));
  assert.equal(bodySha, '93a23971a914e5eacbf0a8d25154cda309c3c1c72fbb9914d47c60f3cb681588');
  assert.equal(canonical('post', '/api/v1/chat-link/requests?x=1', '1767000000000', 'nonce-123', bodySha), `POST\n/api/v1/chat-link/requests?x=1\n1767000000000\nnonce-123\n${bodySha}`);
  assert.equal(signCall(key, 'POST', '/api/v1/chat-link/requests?x=1', '1767000000000', 'nonce-123', bodySha), 'f1a4332fd29605721ef31680cdb7e5e8d945939edf611815d9c5e50f254b791f');
});

test('pasted codes and MES addresses are checked', () => {
  assert.throws(() => decodePairingCode('cellmate://join?x'), /not a CNC MES connection code/);
  assert.throws(() => decodePairingCode('cellmate-mes:%%%'), /damaged/);
  assert.throws(() => checkMesUrl('http://mes.example.com/api/v1'), /https/);
  assert.throws(() => checkMesUrl('https://127.0.0.1/api/v1'), /https/);
  assert.throws(() => checkMesUrl('https://192.168.1.5/api/v1'), /https/);
  assert.throws(() => checkMesUrl('https://localhost/api/v1'), /https/);
  assert.equal(checkMesUrl('https://mes.cellbe.in/api/v1').hostname, 'mes.cellbe.in');
  assert.throws(() => checkMesUrl('http://127.0.0.1:9/api/v1'), /https/);
  assert.equal(checkMesUrl('http://127.0.0.1:9/api/v1', true).port, '9');
});

// ── A small stand-in for the CNC MES chat-link routes (same rules as apps/api/src/modules/chatQuotes) ───────────

interface FakeLink { id: string; status: string; secretHash: string; priv: string; pub: string; key?: Buffer; peerUrl?: string; code?: string }
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function fakeMes() {
  let link: FakeLink | null = null;
  const nonces = new NonceBook();
  const calls: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const path = req.url ?? '';
    calls.push(`${req.method} ${path} ${req.headers['x-tenant'] ?? ''}`);
    if (req.headers['x-tenant'] !== 'acme') return reply(400, { success: false, message: 'Enter your company code' });
    if (req.method === 'POST' && path === '/api/v1/chat-link/pair') {
      const b = JSON.parse(raw.toString()) as { linkId: string; secret: string; publicKey: string; url: string };
      if (!link || link.id !== b.linkId || link.status !== 'PENDING' || sha(b.secret) !== link.secretHash) return reply(401, { success: false, message: 'This QR code is no longer valid.' });
      link.key = deriveLinkKey(link.priv, b.publicKey, link.pub, b.publicKey);
      link.code = confirmCodeOf(link.key);
      link.status = 'SCANNED';
      link.peerUrl = b.url;
      return reply(200, { status: 'SCANNED', mesCompanyName: 'Acme Machining' });
    }
    // Everything else is signed
    const ok = link?.key && (link.status === 'ACTIVE' || link.status === 'SCANNED') && req.headers['x-link-id'] === link.id
      && !verifyCall(link.key, {
        method: req.method!, pathAndQuery: path, time: req.headers['x-link-time'] as string, nonce: req.headers['x-link-nonce'] as string,
        signature: req.headers['x-link-signature'] as string, headerBodySha256: req.headers['x-link-body-sha256'] as string, bodySha256: sha256Hex(raw),
      }, (n) => nonces.seen(n));
    if (!ok) return reply(401, { success: false, message: 'This CellMate connection has ended.' });
    if (req.method === 'GET' && path === '/api/v1/chat-link/status') return reply(200, { status: link!.status, mesCompanyName: 'Acme Machining' });
    if (req.method === 'POST' && path === '/api/v1/chat-link/revoke') {
      link!.status = 'REVOKED';
      return reply(200, { status: 'REVOKED' });
    }
    reply(404, { success: false, message: 'not found' });
  });
  return {
    server,
    calls,
    get link() {
      return link;
    },
    /** Admin → CellMate → Show QR code */
    qr(base: string) {
      const keys = newKeyPair();
      const secret = randomBytes(24).toString('base64url');
      link = { id: crypto.randomUUID(), status: 'PENDING', secretHash: sha(secret), priv: keys.privateDer, pub: keys.publicRaw };
      return `cellmate-mes:${Buffer.from(JSON.stringify({ v: 1, u: `${base}/api/v1`, t: 'acme', l: link.id, s: secret, k: keys.publicRaw, n: 'Acme Machining' })).toString('base64url')}`;
    },
    /** The MES admin typed the right 6 digits */
    confirm(code: string) {
      if (!link || link.status !== 'SCANNED' || code !== link.code) throw new Error('wrong code');
      link.status = 'ACTIVE';
    },
    /** The MES tells CellMate the link ended (signed) */
    async revokeFromMes() {
      const url = new URL(`${link!.peerUrl}/v1/integrations/mes/revoked`);
      const body = '{}';
      const res = await fetch(url, { method: 'POST', headers: { ...signedHeaders(link!.id, link!.key!, 'POST', url.pathname, body), 'content-type': 'application/json' }, body });
      link!.status = 'REVOKED';
      return res.status;
    },
  };
}

let srv: Awaited<ReturnType<typeof startTestServer>>;
let mes: ReturnType<typeof fakeMes>;
let mesUrl = '';
const clients: MessengerClient[] = [];

before(async () => {
  srv = await startTestServer({ stunUrls: [], turnUrls: [], trustProxy: false, adminUsers: ['boss'], openRegistration: true, allowHttpMes: true });
  mes = fakeMes();
  await new Promise<void>((r) => mes.server.listen(0, '127.0.0.1', r));
  mesUrl = `http://127.0.0.1:${(mes.server.address() as AddressInfo).port}`;
});
after(async () => {
  clients.forEach((c) => c.dispose());
  await new Promise((r) => setTimeout(r, 100));
  mes.server.closeAllConnections();
  await new Promise((r) => mes.server.close(r));
  await srv.close();
});

async function newClient(name: string) {
  const c = new MessengerClient(new MemoryStorage());
  clients.push(c);
  await c.init();
  await c.register(srv.url, name);
  return c;
}
const auth = (c: MessengerClient) => ({ authorization: `Basic ${Buffer.from(`${c.account!.username}:${c.account!.password}`).toString('base64')}` });
async function api<T = unknown>(c: MessengerClient, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${srv.url}${path}`, { method, headers: { ...auth(c), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

test('admin connects the CNC MES by QR code: same 6 digits on both sides, signed calls, disconnect either side', async () => {
  const boss = await newClient('boss');
  const emp = await newClient('emp');

  assert.deepEqual(await api(boss, 'GET', '/v1/admin/mes'), { status: 'NONE' });
  await assert.rejects(api(emp, 'GET', '/v1/admin/mes'), /403/);
  await assert.rejects(api(boss, 'POST', '/v1/admin/mes', { code: 'hello' }), /400 This is not a CNC MES connection code/);

  // Wrong / used secret: the MES refuses
  const qr = mes.qr(mesUrl);
  const tampered = `cellmate-mes:${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(qr.slice(13), 'base64url').toString()), s: 'x'.repeat(30) })).toString('base64url')}`;
  await assert.rejects(api(boss, 'POST', '/v1/admin/mes', { code: tampered }), /400 This QR code is no longer valid/);

  const scanned = await api<{ status: string; confirmCode: string; mesCompanyName: string }>(boss, 'POST', '/v1/admin/mes', { code: qr });
  assert.equal(scanned.status, 'SCANNED');
  assert.equal(scanned.mesCompanyName, 'Acme Machining');
  assert.match(scanned.confirmCode, /^\d{6}$/);
  assert.equal(scanned.confirmCode, mes.link!.code, 'both servers show the same digits');
  // The link key is stored sealed, never plain
  const stored = JSON.parse((await srv.meta('mes_link'))!);
  assert.match(stored.linkKey, /^v1:/);
  assert.ok(!JSON.stringify(stored).includes(mes.link!.key!.toString('base64')));

  // A used QR code cannot pair again
  await assert.rejects(api(boss, 'POST', '/v1/admin/mes', { code: qr }), /400/);
  // (the failed retry above revoked the scanned link on the MES side first: scan a fresh code)
  const qr2 = mes.qr(mesUrl);
  const again = await api<{ status: string; confirmCode: string }>(boss, 'POST', '/v1/admin/mes', { code: qr2 });
  assert.equal((await api<{ status: string }>(boss, 'GET', '/v1/admin/mes')).status, 'SCANNED', 'waits until the MES admin types the digits');

  mes.confirm(again.confirmCode);
  const active = await api<{ status: string; connectedAt: number }>(boss, 'GET', '/v1/admin/mes');
  assert.equal(active.status, 'ACTIVE');
  assert.ok(active.connectedAt > 0);
  assert.ok(mes.calls.some((c) => c.startsWith('GET /api/v1/chat-link/status acme')), 'status asked with a signed call');

  // A call claiming to be the MES without the key is refused
  const forged = await fetch(`${srv.url}/v1/integrations/mes/revoked`, {
    method: 'POST', headers: { ...signedHeaders(mes.link!.id, Buffer.alloc(32, 1), 'POST', '/v1/integrations/mes/revoked', '{}'), 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(forged.status, 401);
  assert.equal((await api<{ status: string }>(boss, 'GET', '/v1/admin/mes')).status, 'ACTIVE');

  // The MES disconnects: CellMate forgets the link
  assert.equal(await mes.revokeFromMes(), 200);
  assert.equal((await api<{ status: string }>(boss, 'GET', '/v1/admin/mes')).status, 'NONE');

  // Connect again, then disconnect from CellMate: the MES is told (signed revoke)
  const qr3 = mes.qr(mesUrl);
  const third = await api<{ confirmCode: string }>(boss, 'POST', '/v1/admin/mes', { code: qr3 });
  mes.confirm(third.confirmCode);
  assert.equal((await api<{ status: string }>(boss, 'GET', '/v1/admin/mes')).status, 'ACTIVE');
  await api(boss, 'DELETE', '/v1/admin/mes');
  assert.equal(mes.link!.status, 'REVOKED');
  assert.equal((await api<{ status: string }>(boss, 'GET', '/v1/admin/mes')).status, 'NONE');
  assert.ok(!(await srv.meta('mes_link')));
});
