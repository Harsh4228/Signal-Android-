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

interface FakeMessage { id: string; externalId: string; direction: 'SHOP' | 'CHAT'; author: string | null; body: string; createdAt: string }
interface FakeRequest { id: string; requestNo: string; status: string; requestedBy: string; requestedByName: string; partName: string; customerName: string; revision: number; body: Record<string, unknown>; messages?: FakeMessage[]; statusBeforeQuestion?: string | null }

function fakeMes() {
  let link: FakeLink | null = null;
  const nonces = new NonceBook();
  const calls: string[] = [];
  const requests: FakeRequest[] = [];
  const uploads = new Map<string, { requestId: string; fileName: string; size: number; got?: Buffer }>();
  /** What the MES received on its messages route (to check who CellMate says wrote it) */
  const replies: { externalId: string; body: string; by: string; byName: string | null }[] = [];
  let base = '';
  const view = (r: FakeRequest) => ({ ...r.body, id: r.id, requestNo: r.requestNo, status: r.status, requestedBy: r.requestedBy, requestedByName: r.requestedByName, revision: r.revision, revisions: [], files: [], waitingFiles: [], messages: (r.messages ?? []).map(({ externalId: _x, ...m }) => m) });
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
    // The device's own upload: only the ticket in the address (no signature, no company header)
    const ticket = path.match(/^\/api\/v1\/chat-files\/(.+)$/)?.[1];
    if (req.method === 'PUT' && ticket) {
      const u = uploads.get(ticket);
      if (!u || u.got) return reply(409, { success: false, message: 'This file has already been sent' });
      if (raw.length > u.size) return reply(413, { success: false, message: 'The file is bigger than announced' });
      u.got = raw;
      return reply(201, { fileName: u.fileName, sizeBytes: raw.length });
    }
    if (req.method === 'GET' && ticket === 'pdf-ticket') {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'inline; filename="q.pdf"' });
      return res.end('%PDF-1.4 fake quotation');
    }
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
    if (link!.status !== 'ACTIVE') return reply(401, { success: false, message: 'not connected' });
    if (req.method === 'POST' && path === '/api/v1/chat-link/requests') {
      const b = JSON.parse(raw.toString()) as Record<string, unknown> & { externalId: string; requestedBy: string; requestedByName: string; partName: string; customerName: string; files: { fileName: string; sizeBytes: number; kind: string }[] };
      let r = requests.find((x) => x.id === b.externalId);
      if (!r) {
        r = { id: b.externalId, requestNo: `CQ-26-${String(requests.length + 1).padStart(5, '0')}`, status: 'RECEIVED', requestedBy: b.requestedBy, requestedByName: b.requestedByName, partName: b.partName, customerName: b.customerName, revision: -1, body: b };
        requests.push(r);
      }
      const tickets = b.files.map((f, i) => {
        const t = `${r!.id}-${i}.${randomBytes(8).toString('hex')}`;
        uploads.set(t, { requestId: r!.id, fileName: f.fileName, size: f.sizeBytes });
        return { id: `u${i}`, kind: f.kind, fileName: f.fileName, sizeBytes: f.sizeBytes, url: `${base}/api/v1/chat-files/${t}`, expiresAt: new Date(Date.now() + 300_000).toISOString() };
      });
      return reply(201, { request: view(r), uploads: tickets });
    }
    const list = path.match(/^\/api\/v1\/chat-link\/requests\?(.*)$/);
    if (req.method === 'GET' && list) {
      const q = new URLSearchParams(list[1]);
      const rows = requests.filter((r) => !q.get('requestedBy') || r.requestedBy === q.get('requestedBy')).map(view);
      return reply(200, { rows, total: rows.length, page: Number(q.get('page')), pageSize: 30 });
    }
    const one = path.match(/^\/api\/v1\/chat-link\/requests\/([^/?]+)(?:\/(pdf|outcome|messages))?$/);
    const r = one && requests.find((x) => x.id === one[1]);
    if (one && !r) return reply(404, { success: false, message: 'Quote request not found' });
    if (req.method === 'GET' && one && !one[2]) return reply(200, view(r!));
    if (req.method === 'POST' && one?.[2] === 'pdf') {
      if (r!.revision < 0) return reply(409, { success: false, message: 'No quotation has been sent for this request yet' });
      return reply(200, { url: `${base}/api/v1/chat-files/pdf-ticket`, fileName: `Quotation-${r!.requestNo}-R${r!.revision}.pdf`, expiresAt: new Date().toISOString() });
    }
    // The requester's answer (same rules as modules/chatQuotes/messages.ts): once per message id; a waiting request goes back
    if (req.method === 'POST' && one?.[2] === 'messages') {
      const b = JSON.parse(raw.toString()) as { externalId: string; body: string; by: string; byName: string | null };
      replies.push(b);
      r!.messages ??= [];
      if (!r!.messages.some((m) => m.externalId === b.externalId)) {
        if (['WON', 'LOST', 'CANCELLED'].includes(r!.status)) return reply(409, { success: false, message: 'This request is closed' });
        r!.messages.push({ id: `m${r!.messages.length + 1}`, externalId: b.externalId, direction: 'CHAT', author: b.byName || b.by, body: b.body, createdAt: new Date().toISOString() });
        if (r!.status === 'NEED_INFO') {
          r!.status = r!.statusBeforeQuestion ?? 'IN_PROGRESS';
          r!.statusBeforeQuestion = null;
        }
      }
      return reply(200, view(r!));
    }
    if (req.method === 'POST' && one?.[2] === 'outcome') {
      const b = JSON.parse(raw.toString()) as { status: string; by: string };
      if (b.status !== 'CANCELLED' && r!.status !== 'QUOTED') return reply(409, { success: false, message: 'Won or lost can be marked once the quotation is sent' });
      r!.status = b.status;
      return reply(200, view(r!));
    }
    reply(404, { success: false, message: 'not found' });
  });
  return {
    server,
    calls,
    requests,
    uploads,
    replies,
    set base(v: string) {
      base = v;
    },
    get link() {
      return link;
    },
    /** The engineer pressed Send to chat: the outbox delivers a QUOTE event (signed) */
    async sendQuotation(requestId: string, eventId: string = crypto.randomUUID()) {
      const r = requests.find((x) => x.id === requestId)!;
      r.status = 'QUOTED';
      r.revision += 1;
      const url = new URL(`${link!.peerUrl}/v1/integrations/mes/events`);
      const body = JSON.stringify({ events: [{ id: eventId, kind: 'QUOTE', requestId, requestNo: r.requestNo, requestedBy: r.requestedBy, status: 'QUOTED', payload: { revision: r.revision } }] });
      const res = await fetch(url, { method: 'POST', headers: { ...signedHeaders(link!.id, link!.key!, 'POST', url.pathname, body), 'content-type': 'application/json' }, body });
      return res.status;
    },
    /** The engineer pressed Ask in chat: the request waits (NEED_INFO) and the outbox delivers a MESSAGE event (signed) */
    async askQuestion(requestId: string, body: string, eventId: string = crypto.randomUUID()) {
      const r = requests.find((x) => x.id === requestId)!;
      r.messages ??= [];
      if (!r.messages.some((m) => m.externalId === eventId)) {
        r.messages.push({ id: `m${r.messages.length + 1}`, externalId: eventId, direction: 'SHOP', author: 'Ravi (estimator)', body, createdAt: new Date().toISOString() });
        if (r.status !== 'NEED_INFO') r.statusBeforeQuestion = r.status;
        r.status = 'NEED_INFO';
      }
      const url = new URL(`${link!.peerUrl}/v1/integrations/mes/events`);
      const payload = JSON.stringify({ events: [{ id: eventId, kind: 'MESSAGE', requestId, requestNo: r.requestNo, requestedBy: r.requestedBy, status: r.status, payload: { messageId: r.messages.at(-1)!.id, body, author: 'Ravi (estimator)' } }] });
      const res = await fetch(url, { method: 'POST', headers: { ...signedHeaders(link!.id, link!.key!, 'POST', url.pathname, payload), 'content-type': 'application/json' }, body: payload });
      return res.status;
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
  mes.base = mesUrl;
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

async function waitFor(fn: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** An ApiError with this status (and message) */
const is = (status: number, text?: RegExp) => (e: unknown) => (e as { status?: number }).status === status && (!text || text.test((e as Error).message));

test('quotations: only with the right and a connection; the request goes to the MES, files straight from the device, the quotation comes back', async () => {
  const boss = clients.find((c) => c.account?.username === 'boss')!;
  const emp = clients.find((c) => c.account?.username === 'emp')!;
  const other = await newClient('other');

  // Not connected yet (the test above disconnected): everyone sees it switched off
  assert.deepEqual(await emp.getQuoteAccess(), { connected: false, allowed: false, mesCompanyName: null });
  const input = { externalId: 'req-0001-abcd', customerName: 'Globex Pumps', partName: 'Pump shaft', partNo: 'PS-120', material: 'EN8', quantities: [100, 500], neededBy: '2027-01-15', notes: 'Hardened', files: [{ kind: 'DRAWING' as const, fileName: 'shaft.pdf', sizeBytes: 11 }] };
  await assert.rejects(emp.createQuote(input), is(403));

  // Connect, and the admin gives emp the Quotations right (nobody has it by default)
  const qr = mes.qr(mesUrl);
  const s = await api<{ confirmCode: string }>(boss, 'POST', '/v1/admin/mes', { code: qr });
  mes.confirm(s.confirmCode);
  await api(boss, 'GET', '/v1/admin/mes');
  assert.deepEqual(await emp.getQuoteAccess(), { connected: true, allowed: false, mesCompanyName: 'Acme Machining' });
  await assert.rejects(emp.createQuote(input), is(403, /You do not have the Quotations right/));
  await api(boss, 'PUT', '/v1/rights', { feature: 'quotations', scope: 'user', target: 'emp', allow: true });
  assert.equal((await emp.getQuoteAccess()).allowed, true);
  assert.equal((await boss.getQuoteAccess()).allowed, true, 'admins may always');

  // Bad input is stopped here already
  await assert.rejects(emp.createQuote({ ...input, quantities: [] }), is(400, /Give 1 to 6 quantities/));
  await assert.rejects(emp.createQuote({ ...input, files: [{ kind: 'MODEL', fileName: 'virus.exe', sizeBytes: 5 }] }), is(400, /virus.exe: this kind of file is not accepted/));
  await assert.rejects(emp.createQuote({ ...input, supply: 'FREE' as never }), is(400, /supply must be WITH_MATERIAL or JOB_WORK/));

  // Send: the MES gets the request with who sent it (the server says who, the app cannot)
  const sent = await emp.createQuote({ ...input, requestedBy: 'boss' } as typeof input);
  assert.equal(sent.request.requestNo, 'CQ-26-00001');
  assert.equal(mes.requests[0]!.requestedBy, 'emp');
  // No quote type from the app (older apps): the shop supplies the material
  assert.equal(mes.requests[0]!.body.supply, 'WITH_MATERIAL');
  assert.equal(sent.uploads.length, 1);
  // The file goes straight to the MES with its ticket — the chat server never sees it
  await emp.uploadQuoteFile(sent.uploads[0]!, new TextEncoder().encode('%PDF-drawng'));
  assert.equal([...mes.uploads.values()][0]!.got?.toString(), '%PDF-drawng');
  await assert.rejects(emp.uploadQuoteFile(sent.uploads[0]!, new TextEncoder().encode('again')), is(409, /This file has already been sent/));
  assert.ok(!mes.calls.some((c) => c.includes('chat-files') && c.endsWith(' acme')), 'uploads carry no company header');
  // Sending the same request again gives the same request (no duplicate)
  await emp.createQuote(input);
  assert.equal(mes.requests.length, 1);

  // Lists: my own; an admin may see everyone's; someone else's request does not exist for others
  assert.equal((await emp.listQuotes()).rows.length, 1);
  assert.equal((await boss.listQuotes()).rows.length, 0);
  assert.equal((await boss.listQuotes(1, true)).rows.length, 1);
  await api(boss, 'PUT', '/v1/rights', { feature: 'quotations', scope: 'user', target: 'other', allow: true });
  await assert.rejects(other.getQuote(input.externalId), is(404));
  assert.equal((await other.listQuotes(1, true)).rows.length, 0, 'not an admin: "all" shows only their own');
  assert.equal((await boss.getQuote(input.externalId)).requestNo, 'CQ-26-00001');

  // No quotation yet: no PDF, and it cannot be marked won
  await assert.rejects(emp.quotePdfLink(input.externalId), is(409, /No quotation/));
  await assert.rejects(emp.setQuoteOutcome(input.externalId, 'WON'), is(409));

  // The MES sends the quotation: emp's app is told to reload (refresh frame), each event only once
  emp.connect();
  await waitFor(() => emp.status === 'online', 'emp online');
  let reloads = 0;
  emp.on('quotes', () => reloads++);
  assert.equal(await mes.sendQuotation(input.externalId, 'event-1'), 200);
  await waitFor(() => reloads === 1, 'quotes refresh');
  // The MES retries an event it is not sure arrived: the same event id is not announced twice
  assert.equal(await mes.sendQuotation(input.externalId, 'event-1'), 200);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(reloads, 1);
  // An event for someone of another company is ignored
  mes.requests.push({ ...mes.requests[0]!, id: 'req-other-co', requestedBy: 'x-globex' });
  assert.equal(await mes.sendQuotation('req-other-co', 'event-2'), 200);
  const pdf = await emp.quotePdfLink(input.externalId);
  assert.match(pdf.url, /\/api\/v1\/chat-files\//);
  assert.equal(pdf.fileName, 'Quotation-CQ-26-00001-R1.pdf');
  // The PDF itself: straight from the MES (phones, desktop), or through this server (the browser app)
  assert.equal(new TextDecoder().decode((await emp.quotePdf(input.externalId)).data), '%PDF-1.4 fake quotation');
  assert.equal(new TextDecoder().decode((await emp.quotePdf(input.externalId, undefined, true)).data), '%PDF-1.4 fake quotation');

  // Browser app upload through this server: streamed to the MES file link, nothing kept here
  const viaWeb = await emp.createQuote({ ...input, externalId: 'req-web-1', supply: 'JOB_WORK' });
  // Job work goes to the MES as chosen
  assert.equal(mes.requests.find((x) => x.id === 'req-web-1')!.body.supply, 'JOB_WORK');
  await emp.uploadQuoteFile(viaWeb.uploads[0]!, new TextEncoder().encode('%PDF-web-1'), true);
  assert.equal([...mes.uploads.values()].find((u) => u.requestId === 'req-web-1')!.got?.toString(), '%PDF-web-1');
  // ...but only to this company's MES file links: no open relay to other addresses
  for (const to of ['http://evil.example/api/v1/chat-files/x', `${viaWeb.uploads[0]!.url.replace(/chat-files\/.*/, '')}chat-link/requests`, `${viaWeb.uploads[0]!.url}/../../chat-link/status`]) {
    await assert.rejects(api(emp, 'GET', `/v1/quotes/relay?to=${encodeURIComponent(to)}`), /400 .*Not a file link of your CNC MES/);
  }
  // ...and only with the Quotations right
  const stranger = await newClient('stranger');
  await assert.rejects(api(stranger, 'GET', `/v1/quotes/relay?to=${encodeURIComponent(viaWeb.uploads[0]!.url)}`), /403/);

  // Won, from the chat
  assert.equal((await emp.setQuoteOutcome(input.externalId, 'WON')).status, 'WON');
  const log = await boss.getAuditLog();
  assert.ok(log.some((e) => e.action === 'quote.requested' && e.detail.includes('CQ-26-00001')));
  assert.ok(log.some((e) => e.action === 'quote.outcome' && e.detail.includes('won')));

  // Rights taken away: nothing more
  await api(boss, 'PUT', '/v1/rights', { feature: 'quotations', scope: 'user', target: 'emp', allow: false });
  await assert.rejects(emp.listQuotes(), is(403));
});

test('ask in chat: the shop asks, the requester answers from the app; this server says who answered, a resend adds nothing', async () => {
  const boss = clients.find((c) => c.account?.username === 'boss')!;
  const emp = clients.find((c) => c.account?.username === 'emp')!;
  const other = clients.find((c) => c.account?.username === 'other')!;
  const stranger = clients.find((c) => c.account?.username === 'stranger')!;
  await api(boss, 'PUT', '/v1/rights', { feature: 'quotations', scope: 'user', target: 'emp', allow: true });
  const id = 'req-ask-0001';
  const sent = await emp.createQuote({ externalId: id, customerName: 'Globex Pumps', partName: 'Bearing housing', quantities: [250], files: [] });
  mes.requests.find((r) => r.id === id)!.status = 'IN_PROGRESS';

  // The shop asks: the MES delivers a MESSAGE event and only the requester's apps are told to reload, once per event
  await waitFor(() => emp.status === 'online', 'emp online');
  let reloads = 0;
  const off = emp.on('quotes', () => reloads++);
  assert.equal(await mes.askQuestion(id, 'Which surface finish on the Ø52 bore?', 'event-q1'), 200);
  await waitFor(() => reloads === 1, 'quotes refresh after the question');
  assert.equal(await mes.askQuestion(id, 'Which surface finish on the Ø52 bore?', 'event-q1'), 200);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(reloads, 1, 'the same event is not announced twice');
  const asked = await emp.getQuote(id);
  assert.equal(asked.status, 'NEED_INFO');
  assert.deepEqual(asked.messages.map((m) => [m.direction, m.author, m.body]), [['SHOP', 'Ravi (estimator)', 'Which surface finish on the Ø52 bore?']]);

  // The answer reaches the MES with who wrote it: this server sets it, the app cannot claim to be someone else
  const answered = await api<{ status: string; messages: { direction: string; body: string }[] }>(emp, 'POST', `/v1/quotes/${id}/messages`, { id: 'msg-0001-abcd', body: '  Ra 0.8, honed  ', by: 'boss', byName: 'The Boss' });
  assert.equal(answered.status, 'IN_PROGRESS', 'back to where it was before the question');
  assert.deepEqual(answered.messages.map((m) => m.direction), ['SHOP', 'CHAT']);
  const got = mes.replies.at(-1)!;
  assert.equal(got.by, 'emp');
  assert.notEqual(got.byName, 'The Boss');
  assert.equal(got.body, 'Ra 0.8, honed');
  assert.equal(got.externalId, 'msg-0001-abcd');
  await waitFor(() => reloads === 2, "the requester's other apps reload after the answer");

  // Sent again after a lost connection (same message id): the same message, no duplicate
  await emp.replyToQuote(id, 'Ra 0.8, honed', 'msg-0001-abcd');
  assert.equal(mes.requests.find((r) => r.id === id)!.messages!.filter((m) => m.direction === 'CHAT').length, 1);
  // A new note gets its own id
  const noted = await emp.replyToQuote(id, 'Deburr all edges too');
  assert.equal(noted.messages.length, 3);
  assert.equal(noted.status, 'IN_PROGRESS', 'a note while nothing waits changes no status');

  // Checked here already
  await assert.rejects(emp.replyToQuote(id, '   '), is(400, /Write the answer first/));
  await assert.rejects(emp.replyToQuote(id, 'x'.repeat(4001)), is(400, /4000 characters/));
  await assert.rejects(api(emp, 'POST', `/v1/quotes/${id}/messages`, { id: 'bad id!', body: 'hi' }), /400 .*bad message id/);

  // Someone else's request does not exist for them (they have the right, but are not the requester or an admin)
  const before = mes.replies.length;
  await assert.rejects(other.replyToQuote(id, 'I can answer that'), is(404));
  // An admin may answer for the requester: the MES is told it was the admin
  await boss.replyToQuote(id, 'Packing: 10 per box');
  assert.equal(mes.replies.length, before + 1, 'the refused answer never reached the MES');
  assert.equal(mes.replies.at(-1)!.by, 'boss');
  // No Quotations right: refused before anything else
  await assert.rejects(stranger.replyToQuote(id, 'hello'), is(403));

  const log = await boss.getAuditLog();
  assert.ok(log.some((e) => e.action === 'quote.reply' && e.actor === 'emp' && e.detail.includes(sent.request.requestNo)));
  assert.ok(!log.some((e) => e.action === 'quote.reply' && e.detail.includes('Ra 0.8')), 'the answer itself is not written to the audit log');
  off();
});
