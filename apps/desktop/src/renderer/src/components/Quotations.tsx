import { useEffect, useRef, useState } from 'react';
import { Box, CheckCircle2, FileText, HelpCircle, Loader2, Paperclip, Plus, RefreshCw, Send, Trophy, Undo2, X, XCircle } from 'lucide-react';
import {
  QUOTE_FILE_EXT,
  QUOTE_MAX_FILE_BYTES,
  QUOTE_MESSAGE_MAX,
  quoteFileAllowed,
  type QuoteFileKind,
  type QuoteStatus,
  type QuoteSupply,
  type QuoteUploadTicket,
  type QuoteView,
} from '@meetme/core';
import { client, useClient } from '../messenger';
import { errorText } from './ui';
import { PdfPages, Viewer } from './AttachmentView';

/** The browser app may only talk to its own server: there files go through it (not stored). */
const viaServer = () => window.meetme.platform === 'web';

export const QUOTE_STATUS: Record<QuoteStatus, { label: string; tone: 'wait' | 'work' | 'ready' | 'won' | 'lost' }> = {
  RECEIVED: { label: 'Received by the shop', tone: 'wait' },
  IN_PROGRESS: { label: 'Being priced', tone: 'work' },
  NEED_INFO: { label: 'The shop has a question', tone: 'wait' },
  QUOTED: { label: 'Quotation ready', tone: 'ready' },
  WON: { label: 'Won', tone: 'won' },
  LOST: { label: 'Lost', tone: 'lost' },
  CANCELLED: { label: 'Withdrawn', tone: 'lost' },
};
const STEPS: [string, QuoteStatus[]][] = [
  ['Sent', ['RECEIVED', 'IN_PROGRESS', 'NEED_INFO', 'QUOTED', 'WON', 'LOST']],
  ['Being priced', ['IN_PROGRESS', 'NEED_INFO', 'QUOTED', 'WON', 'LOST']],
  ['Quotation ready', ['QUOTED', 'WON', 'LOST']],
];
const rupees = (v: number) => `₹${(Number(v) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const newId = () => `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const DRAFT_KEY = 'cellmate-quote-draft';

/** Files picked this session, by request: a failed upload is tried again without picking them again */
const pickedFiles = new Map<string, Map<string, File>>();
/** An answer that failed to send keeps its id: sending the same text again cannot add it twice in the MES */
const replyIds = new Map<string, { text: string; id: string }>();
const OPEN_STATUSES: QuoteStatus[] = ['RECEIVED', 'IN_PROGRESS', 'NEED_INFO', 'QUOTED'];
/** Won / lost can be marked once a quotation was sent — also while the shop's question waits */
const decidable = (q: { status: QuoteStatus; revision: number }) => q.status === 'QUOTED' || (q.status === 'NEED_INFO' && q.revision >= 0);

/** The shop's questions and the answers on one request; the question the shop waits on stands out */
function QuoteThread({ q }: { q: QuoteView }) {
  const messages = q.messages ?? [];
  if (!messages.length) return null;
  const waitingOn = q.status === 'NEED_INFO' ? messages.map((m) => m.direction).lastIndexOf('SHOP') : -1;
  return (
    <div className="quote-thread">
      {messages.map((m, i) => (
        <div key={m.id} className={`quote-msg ${m.direction === 'SHOP' ? 'shop' : 'mine'}${i === waitingOn ? ' waiting' : ''}`}>
          <div className="quote-msg-head">
            {m.direction === 'SHOP' ? (
              <>
                <HelpCircle size={13} /> {i === waitingOn ? 'The shop asks' : 'The shop'}
                {m.author ? ` · ${m.author}` : ''}
              </>
            ) : (
              <>{m.author ?? 'Answer'}</>
            )}
            <span className="quote-msg-time">{new Date(m.createdAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</span>
          </div>
          <div className="quote-msg-body">{m.body}</div>
        </div>
      ))}
    </div>
  );
}

async function uploadAll(id: string, tickets: QuoteUploadTicket[], files: Map<string, File>) {
  const missing: string[] = [];
  for (const t of tickets) {
    const f = files.get(t.fileName);
    if (!f) {
      missing.push(t.fileName);
      continue;
    }
    await client.uploadQuoteFile(t, f, viaServer());
  }
  if (!missing.length) pickedFiles.delete(id);
  return missing;
}

export function QuotationsPanel({ onClose, onToast, mesName }: { onClose: () => void; onToast: (m: string) => void; mesName: string | null }) {
  const c = useClient();
  const [rows, setRows] = useState<QuoteView[] | null>(null);
  const [everyone, setEveryone] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pdf, setPdf] = useState<{ name: string; data: Uint8Array } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The answer being written, by request, and the request whose answer is on its way */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [replying, setReplying] = useState<string | null>(null);

  const reload = () =>
    client
      .listQuotes(1, everyone)
      .then((l) => setRows(l.rows))
      .catch((e) => {
        onToast(errorText(e));
        setRows((r) => r ?? []);
      });
  useEffect(() => {
    void reload();
    // The MES says something changed (a question from the shop, a quotation arrived): reload
    const off = client.on('quotes', () => void reload());
    return off;
  }, [everyone]);

  async function sendReply(q: QuoteView) {
    const text = (drafts[q.id] ?? '').trim();
    if (!text) return;
    const kept = replyIds.get(q.id);
    const id = kept?.text === text ? kept.id : newId();
    replyIds.set(q.id, { text, id });
    setReplying(q.id);
    try {
      const updated = await client.replyToQuote(q.id, text, id);
      replyIds.delete(q.id);
      setDrafts((d) => ({ ...d, [q.id]: '' }));
      setRows((r) => r?.map((x) => (x.id === q.id ? updated : x)) ?? r);
      onToast('Answer sent to the shop');
    } catch (e) {
      onToast(errorText(e));
    } finally {
      setReplying(null);
    }
  }

  async function openPdf(q: QuoteView, revision?: number) {
    setBusy(q.id);
    try {
      const p = await client.quotePdf(q.id, revision, viaServer());
      setPdf({ name: p.fileName, data: p.data });
    } catch (e) {
      onToast(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function outcome(q: QuoteView, status: 'WON' | 'LOST' | 'CANCELLED') {
    const ask = status === 'CANCELLED' ? `Withdraw ${q.requestNo}? The shop stops working on it.` : `Mark ${q.requestNo} as ${status === 'WON' ? 'won' : 'lost'}?`;
    if (!confirm(ask)) return;
    setBusy(q.id);
    try {
      await client.setQuoteOutcome(q.id, status);
      void reload();
    } catch (e) {
      onToast(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  /** Files that did not arrive: send the ones still picked, ask for the others */
  async function retryFiles(q: QuoteView, picked?: FileList | null) {
    const files = pickedFiles.get(q.id) ?? new Map<string, File>();
    for (const f of picked ?? []) files.set(f.name, f);
    pickedFiles.set(q.id, files);
    setBusy(q.id);
    try {
      const missing = await uploadAll(q.id, await client.quoteUploadTickets(q.id), files);
      onToast(missing.length ? `Pick these files again: ${missing.join(', ')}` : 'Files sent');
      void reload();
    } catch (e) {
      onToast(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal wide quotes" onClick={(e) => e.stopPropagation()}>
        <header>
          <div className="title">
            <span className="title-icon">
              <FileText size={18} />
            </span>
            Quotations{mesName ? ` · ${mesName}` : ''}
          </div>
          <div className="row">
            {c.isAdmin && (
              <label className="row small muted" title="Admins can see everyone's requests">
                <input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} /> Everyone
              </label>
            )}
            <button className="icon" title="Reload" onClick={() => void reload()}>
              <RefreshCw size={17} />
            </button>
            <button className="primary" onClick={() => setCreating(true)}>
              <Plus size={16} /> New quote
            </button>
            <button className="icon" onClick={onClose} title="Close">
              <X size={18} />
            </button>
          </div>
        </header>

        {rows === null ? (
          <div className="notice-empty muted">
            <Loader2 size={24} className="spin" />
          </div>
        ) : !rows.length ? (
          <div className="notice-empty muted">
            <FileText size={28} color="var(--faint)" />
            <div>No quote request yet</div>
            <div className="small">Press "New quote": add the part, quantities, 2D drawing and 3D model. The quotation PDF comes back here.</div>
          </div>
        ) : (
          <div className="quote-list">
            {rows.map((q) => {
              const st = QUOTE_STATUS[q.status] ?? { label: q.status, tone: 'wait' as const };
              const open = OPEN_STATUSES.includes(q.status);
              const asked = q.status === 'NEED_INFO';
              // The requester (or an admin) answers while the request is open and the shop has written
              const canReply = open && (asked || !!q.messages?.length) && (q.requestedBy === c.account?.username || c.isAdmin);
              const draft = drafts[q.id] ?? '';
              return (
                <div key={q.id} className="quote-card">
                  <div className="row quote-head">
                    <div className="grow">
                      <div className="quote-title">{q.partName}{q.partNo ? <span className="muted small"> · {q.partNo}</span> : null}</div>
                      <div className="muted small">
                        {q.requestNo} · for {q.customerName} · {q.quantities.map((n) => n.toLocaleString('en-IN')).join(' / ')} pcs
                        {q.supply === 'JOB_WORK' ? ' · job work' : ''}
                        {everyone && q.requestedByName ? ` · by ${q.requestedByName}` : ''}
                      </div>
                    </div>
                    <span className={`quote-status ${st.tone}`}>{st.label}</span>
                  </div>
                  {q.status !== 'CANCELLED' && (
                    <div className="quote-steps">
                      {STEPS.map(([label, done]) => (
                        <span key={label} className={done.includes(q.status) ? 'done' : ''}>
                          <CheckCircle2 size={13} /> {label}
                        </span>
                      ))}
                    </div>
                  )}
                  {q.latest && (
                    <div className="quote-price">
                      {q.latest.breaks.map((b) => (
                        <span key={b.qty}>
                          <b>{rupees(b.price)}</b>/pc at {b.qty.toLocaleString('en-IN')} pcs · total {rupees(b.grandTotal)} incl. GST
                        </span>
                      ))}
                      <span className="muted small">Rev {q.latest.revision} · valid till {q.latest.validUntil}</span>
                    </div>
                  )}
                  {!!q.waitingFiles?.length && (
                    <div className="notice">
                      <Paperclip size={15} />
                      <div className="grow">Not received yet: {q.waitingFiles.map((f) => f.fileName).join(', ')}</div>
                      <label className="file-btn">
                        <span>Send again</span>
                        <input type="file" multiple hidden onChange={(e) => void retryFiles(q, e.target.files)} />
                      </label>
                    </div>
                  )}
                  <QuoteThread q={q} />
                  {canReply && (
                    <div className="quote-reply">
                      <textarea
                        rows={2}
                        maxLength={QUOTE_MESSAGE_MAX}
                        value={draft}
                        placeholder={asked ? 'Your answer for the shop…' : 'Write to the shop…'}
                        aria-label={`Answer for the shop about ${q.requestNo}`}
                        disabled={replying === q.id}
                        onChange={(e) => setDrafts((d) => ({ ...d, [q.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                            e.preventDefault();
                            void sendReply(q);
                          }
                        }}
                      />
                      <button className={asked ? 'primary' : ''} disabled={replying === q.id || !draft.trim()} onClick={() => void sendReply(q)} title="Send (Ctrl+Enter)">
                        {replying === q.id ? <Loader2 size={15} className="spin" /> : <Send size={15} />} Send
                      </button>
                    </div>
                  )}
                  <div className="row quote-actions">
                    {q.revision >= 0 && (
                      <button className="primary" disabled={busy === q.id} onClick={() => void openPdf(q)}>
                        {busy === q.id ? <Loader2 size={15} className="spin" /> : <FileText size={15} />} Open quotation
                      </button>
                    )}
                    {decidable(q) && (
                      <>
                        <button disabled={busy === q.id} onClick={() => void outcome(q, 'WON')}>
                          <Trophy size={15} /> Won
                        </button>
                        <button disabled={busy === q.id} onClick={() => void outcome(q, 'LOST')}>
                          <XCircle size={15} /> Lost
                        </button>
                      </>
                    )}
                    {open && !decidable(q) && q.requestedBy === c.account?.username && (
                      <button className="danger-text" disabled={busy === q.id} onClick={() => void outcome(q, 'CANCELLED')}>
                        <Undo2 size={15} /> Withdraw
                      </button>
                    )}
                    <span className="grow" />
                    <span className="muted small">{new Date(q.createdAt).toLocaleDateString()}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <p className="muted small" style={{ marginBottom: 0 }}>
          Quote requests go to your company's CNC MES over an encrypted connection (HTTPS). Unlike your chats they are not
          end-to-end encrypted: the shop has to read the drawing to price it. Each quotation is billed to your company.
        </p>
      </div>
      {creating && (
        <QuoteForm
          onClose={() => setCreating(false)}
          onSent={(m) => {
            setCreating(false);
            onToast(m);
            void reload();
          }}
          onError={onToast}
        />
      )}
      {pdf && (
        <Viewer title={pdf.name} onClose={() => setPdf(null)}>
          <PdfPages data={pdf.data} />
        </Viewer>
      )}
    </div>
  );
}

interface Draft {
  customerName: string;
  partName: string;
  partNo: string;
  material: string;
  /** With material (the shop buys it) or job work (the customer sends it) */
  supply: QuoteSupply;
  quantities: string;
  neededBy: string;
  notes: string;
}
const emptyDraft: Draft = { customerName: '', partName: '', partNo: '', material: '', supply: 'WITH_MATERIAL', quantities: '', neededBy: '', notes: '' };
/** The quote type choice: what each means in one line */
const SUPPLY_CHOICES: [QuoteSupply, string, string][] = [
  ['WITH_MATERIAL', 'With material', 'The shop buys the material: the price is for the finished part'],
  ['JOB_WORK', 'Job work', 'You send the material free of cost: the price is for the machining only'],
];
const loadDraft = (): Draft => {
  try {
    return { ...emptyDraft, ...(JSON.parse(localStorage.getItem(DRAFT_KEY) ?? '{}') as Partial<Draft>) };
  } catch {
    return emptyDraft;
  }
};

/** "100, 500 1000" → [100, 500, 1000]; null when something is not a whole number */
export function parseQuantities(text: string): number[] | null {
  const parts = text.split(/[\s,;/]+/).filter(Boolean);
  if (!parts.length || parts.length > 6) return null;
  const out = parts.map((p) => Number(p.replace(/_/g, '')));
  return out.every((n) => Number.isInteger(n) && n >= 1 && n <= 10_000_000) ? [...new Set(out)].sort((a, b) => a - b) : null;
}

function FilePick({ kind, label, file, onPick }: { kind: QuoteFileKind; label: string; file: File | null; onPick: (f: File | null) => void }) {
  return (
    <div className="field-label">
      {label}
      <div className="row">
        <label className="file-btn">
          {kind === 'MODEL' ? <Box size={16} /> : <FileText size={16} />}
          <span>{file ? 'Change' : 'Choose file'}</span>
          <input type="file" hidden accept={QUOTE_FILE_EXT[kind].map((e) => `.${e}`).join(',')} onChange={(e) => onPick(e.target.files?.[0] ?? null)} />
        </label>
        {file ? (
          <>
            <span className="small grow ellipsis">{file.name} · {(file.size / 1048576).toFixed(1)} MB</span>
            <button className="icon" title="Remove" onClick={() => onPick(null)}>
              <X size={15} />
            </button>
          </>
        ) : (
          <span className="small muted">{QUOTE_FILE_EXT[kind].slice(0, 6).join(', ')}…</span>
        )}
      </div>
    </div>
  );
}

function QuoteForm({ onClose, onSent, onError }: { onClose: () => void; onSent: (m: string) => void; onError: (m: string) => void }) {
  const [d, setD] = useState<Draft>(loadDraft);
  const [drawing, setDrawing] = useState<File | null>(null);
  const [model, setModel] = useState<File | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const idRef = useRef(newId());
  // A draft until Send: the typed fields survive closing the form (files have to be picked again)
  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
    } catch {
      /* private mode */
    }
  }, [d]);
  const set = (k: keyof Draft) => (e: { target: { value: string } }) => setD((x) => ({ ...x, [k]: e.target.value }));

  const pick = (kind: QuoteFileKind, setter: (f: File | null) => void) => (f: File | null) => {
    if (f && !quoteFileAllowed(kind, f.name)) return onError(`${f.name}: this kind of file is not accepted here`);
    if (f && f.size > QUOTE_MAX_FILE_BYTES) return onError(`${f.name} is larger than ${QUOTE_MAX_FILE_BYTES / 1048576} MB`);
    setter(f);
  };

  async function send() {
    const quantities = parseQuantities(d.quantities);
    if (!d.customerName.trim() || !d.partName.trim()) return onError('Customer and part name are needed');
    if (!quantities) return onError('Quantities: 1 to 6 whole numbers, e.g. 100, 500, 1000');
    if (!drawing && !model) return onError('Add the 2D drawing or the 3D model: the shop needs it to price the part');
    const files = new Map<string, File>();
    if (drawing) files.set(drawing.name, drawing);
    if (model) files.set(model.name, model);
    try {
      setStep('Sending the request…');
      const r = await client.createQuote({
        externalId: idRef.current,
        customerName: d.customerName.trim(),
        partName: d.partName.trim(),
        partNo: d.partNo.trim() || null,
        material: d.material.trim() || null,
        supply: d.supply === 'JOB_WORK' ? 'JOB_WORK' : 'WITH_MATERIAL',
        quantities,
        neededBy: d.neededBy || null,
        notes: d.notes.trim() || null,
        files: [
          ...(drawing ? [{ kind: 'DRAWING' as const, fileName: drawing.name, sizeBytes: drawing.size }] : []),
          ...(model ? [{ kind: 'MODEL' as const, fileName: model.name, sizeBytes: model.size }] : []),
        ],
      });
      pickedFiles.set(r.request.id, files);
      setStep('Sending the files…');
      await uploadAll(r.request.id, r.uploads, files);
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        /* private mode */
      }
      onSent(`${r.request.requestNo} sent. The quotation comes back here.`);
    } catch (e) {
      // Sending again uses the same id: the MES keeps one request, and the files left are sent then
      onError(errorText(e));
      setStep(null);
    }
  }

  return (
    <div className="modal-bg" onClick={() => !step && onClose()}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header>
          <div className="title">
            <span className="title-icon">
              <FileText size={18} />
            </span>
            New quote
          </div>
          <button className="icon" onClick={onClose} title="Close" disabled={!!step}>
            <X size={18} />
          </button>
        </header>
        <div className="form-grid">
          <label className="field-label span-2">
            Customer
            <input value={d.customerName} maxLength={255} onChange={set('customerName')} placeholder="Who asks for the price" autoFocus />
          </label>
          <label className="field-label">
            Part name
            <input value={d.partName} maxLength={255} onChange={set('partName')} placeholder="e.g. Pump shaft" />
          </label>
          <label className="field-label">
            Part / drawing no.
            <input value={d.partNo} maxLength={100} onChange={set('partNo')} placeholder="Optional" />
          </label>
          <div className="field-label span-2">
            Quote type
            <div className="seg">
              {SUPPLY_CHOICES.map(([value, label]) => (
                <button key={value} type="button" className={d.supply === value ? 'active' : ''} onClick={() => setD((x) => ({ ...x, supply: value }))}>
                  {label}
                </button>
              ))}
            </div>
            <span className="small muted">{SUPPLY_CHOICES.find(([value]) => value === d.supply)?.[2]}</span>
          </div>
          <label className="field-label">
            {d.supply === 'JOB_WORK' ? 'Material (you send it)' : 'Material'}
            <input value={d.material} maxLength={255} onChange={set('material')} placeholder="e.g. EN8, SS304" />
          </label>
          <label className="field-label">
            Quantities
            <input value={d.quantities} maxLength={80} onChange={set('quantities')} placeholder="e.g. 100, 500, 1000" inputMode="numeric" />
          </label>
          <label className="field-label">
            Needed by
            <input type="date" value={d.neededBy} onChange={set('neededBy')} />
          </label>
          <div />
          <div className="span-2">
            <FilePick kind="DRAWING" label="2D drawing" file={drawing} onPick={pick('DRAWING', setDrawing)} />
          </div>
          <div className="span-2">
            <FilePick kind="MODEL" label="3D model" file={model} onPick={pick('MODEL', setModel)} />
          </div>
          <label className="field-label span-2">
            Notes for the shop
            <textarea value={d.notes} maxLength={4000} rows={3} onChange={set('notes')} placeholder="Finish, heat treatment, tolerances, packing…" />
          </label>
        </div>
        <p className="muted small">
          Goes to your CNC MES over HTTPS (not end-to-end encrypted like chats): the shop reads the drawing to price it. Each
          quotation is billed to your company.
        </p>
        <div className="row-end">
          <button onClick={onClose} disabled={!!step}>
            Cancel
          </button>
          <button className="primary" onClick={() => void send()} disabled={!!step}>
            {step ? <Loader2 size={16} className="spin" /> : <Send size={16} />} {step ?? 'Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
