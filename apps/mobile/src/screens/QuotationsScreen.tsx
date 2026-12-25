import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { errorCodes, isErrorWithCode, pick, types } from '@react-native-documents/picker';
import { Box, CheckCircle2, FileText, HelpCircle, Paperclip, Plus, Send, Trophy, Undo2, X, XCircle } from 'lucide-react-native';
import {
  QUOTE_MAX_FILE_BYTES,
  QUOTE_MESSAGE_MAX,
  quoteFileAllowed,
  toBase64,
  type QuoteFileKind,
  type QuoteStatus,
  type QuoteSupply,
  type QuoteUploadTicket,
  type QuoteView,
} from '@meetme/core';
import { client, useClient } from '../messenger';
import { colors, s } from '../theme';
import { Banner, Button, Field, Header, IconButton, errorText, fileSize, useBack } from '../ui';
import { PdfView } from './AttachmentView';
import type { Route } from '../App';

const STATUS: Record<QuoteStatus, { label: string; tone: 'wait' | 'work' | 'ready' | 'won' | 'lost' }> = {
  RECEIVED: { label: 'Received by the shop', tone: 'wait' },
  IN_PROGRESS: { label: 'Being priced', tone: 'work' },
  NEED_INFO: { label: 'The shop has a question', tone: 'wait' },
  QUOTED: { label: 'Quotation ready', tone: 'ready' },
  WON: { label: 'Won', tone: 'won' },
  LOST: { label: 'Lost', tone: 'lost' },
  CANCELLED: { label: 'Withdrawn', tone: 'lost' },
};
const TONE: Record<'wait' | 'work' | 'ready' | 'won' | 'lost', [string, string]> = {
  wait: [colors.warnSoft, colors.warn],
  work: [colors.accentSoft, colors.accentText],
  ready: [colors.okSoft, colors.ok],
  won: [colors.ok, '#fff'],
  lost: [colors.dangerSoft, colors.danger],
};
const STEPS: [string, QuoteStatus[]][] = [
  ['Sent', ['RECEIVED', 'IN_PROGRESS', 'NEED_INFO', 'QUOTED', 'WON', 'LOST']],
  ['Being priced', ['IN_PROGRESS', 'NEED_INFO', 'QUOTED', 'WON', 'LOST']],
  ['Quotation ready', ['QUOTED', 'WON', 'LOST']],
];
const rupees = (v: number) => `₹${(Number(v) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const newId = () => `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** A file picked on this phone: read when it is sent (not kept in memory) */
interface Picked {
  name: string;
  size: number;
  uri: string;
}
/** Files picked this session, by request: a failed upload is tried again without picking them again */
const pickedFiles = new Map<string, Map<string, Picked>>();
/** An answer that failed to send keeps its id: sending the same text again cannot add it twice in the MES */
const replyIds = new Map<string, { text: string; id: string }>();
const OPEN_STATUSES: QuoteStatus[] = ['RECEIVED', 'IN_PROGRESS', 'NEED_INFO', 'QUOTED'];
/** Won / lost can be marked once a quotation was sent — also while the shop's question waits */
const decidable = (q: { status: QuoteStatus; revision: number }) => q.status === 'QUOTED' || (q.status === 'NEED_INFO' && q.revision >= 0);
const when = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
};

/** The shop's questions and the answers on one request; the question the shop waits on stands out */
function QuoteThread({ q }: { q: QuoteView }) {
  const messages = q.messages ?? [];
  if (!messages.length) return null;
  const waitingOn = q.status === 'NEED_INFO' ? messages.map((m) => m.direction).lastIndexOf('SHOP') : -1;
  return (
    <View style={{ gap: 6 }}>
      {messages.map((m, i) => {
        const shop = m.direction === 'SHOP';
        const waiting = i === waitingOn;
        return (
          <View key={m.id} style={[styles.msg, shop ? styles.msgShop : styles.msgMine, waiting && styles.msgWaiting]}>
            <View style={[s.row, { gap: 5, flexWrap: 'wrap' }]}>
              {shop && <HelpCircle size={13} color={waiting ? colors.warn : colors.muted} />}
              <Text style={{ fontSize: 12, fontWeight: '700', color: waiting ? colors.warn : colors.muted }}>
                {shop ? `${waiting ? 'The shop asks' : 'The shop'}${m.author ? ` · ${m.author}` : ''}` : (m.author ?? 'Answer')}
              </Text>
              <Text style={{ fontSize: 12, color: colors.faint }}>{when(m.createdAt)}</Text>
            </View>
            <Text style={{ color: colors.text, fontSize: 14.5, marginTop: 2 }}>{m.body}</Text>
          </View>
        );
      })}
    </View>
  );
}

async function uploadAll(id: string, tickets: QuoteUploadTicket[], files: Map<string, Picked>) {
  const missing: string[] = [];
  for (const t of tickets) {
    const f = files.get(t.fileName);
    if (!f) {
      missing.push(t.fileName);
      continue;
    }
    // Android content:// and iOS file:// URIs are read by fetch as a Blob: streamed, not copied into JS memory
    const blob = await (await fetch(f.uri)).blob();
    await client.uploadQuoteFile(t, blob);
  }
  if (!missing.length) pickedFiles.delete(id);
  return missing;
}

async function pickOne(kind: QuoteFileKind, many = false): Promise<Picked[]> {
  try {
    const res = await pick({ type: [types.allFiles], allowMultiSelection: many });
    return res.map((r) => ({ name: r.name ?? 'file', size: r.size ?? 0, uri: r.uri })).filter((f) => {
      if (!quoteFileAllowed(kind, f.name)) throw new Error(`${f.name}: this kind of file is not accepted here`);
      if (f.size > QUOTE_MAX_FILE_BYTES) throw new Error(`${f.name} is larger than ${QUOTE_MAX_FILE_BYTES / 1048576} MB`);
      return true;
    });
  } catch (e) {
    if (isErrorWithCode(e) && e.code === errorCodes.OPERATION_CANCELED) return [];
    throw e;
  }
}

/** "100, 500 1000" → [100, 500, 1000]; null when something is not a whole number */
export function parseQuantities(text: string): number[] | null {
  const parts = text.split(/[\s,;/]+/).filter(Boolean);
  if (!parts.length || parts.length > 6) return null;
  const out = parts.map((p) => Number(p));
  return out.every((n) => Number.isInteger(n) && n >= 1 && n <= 10_000_000) ? [...new Set(out)].sort((a, b) => a - b) : null;
}

export function QuotationsScreen({ navigate, onToast }: { navigate: (r: Route) => void; onToast: (m: string) => void }) {
  const c = useClient();
  const [rows, setRows] = useState<QuoteView[] | null>(null);
  const [mes, setMes] = useState<string | null>(null);
  const [everyone, setEveryone] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pdf, setPdf] = useState<{ name: string; b64: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  /** The answer being written, by request, and the request whose answer is on its way */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [replying, setReplying] = useState<string | null>(null);
  const close = () => navigate({ name: 'list' });
  useBack(pdf ? () => setPdf(null) : creating ? null : close);

  const reload = () =>
    client
      .listQuotes(1, everyone)
      .then((l) => setRows(l.rows))
      .catch((e) => {
        onToast(errorText(e));
        setRows((r) => r ?? []);
      })
      .finally(() => setRefreshing(false));
  useEffect(() => {
    void reload();
    return client.on('quotes', () => void reload());
  }, [everyone]);
  useEffect(() => {
    client.getQuoteAccess().then((a) => setMes(a.mesCompanyName), () => undefined);
  }, []);

  async function openPdf(q: QuoteView) {
    setBusy(q.id);
    try {
      const p = await client.quotePdf(q.id);
      setPdf({ name: p.fileName, b64: toBase64(p.data) });
    } catch (e) {
      onToast(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  function outcome(q: QuoteView, status: 'WON' | 'LOST' | 'CANCELLED') {
    const [title, text] =
      status === 'CANCELLED'
        ? ['Withdraw request', `Withdraw ${q.requestNo}? The shop stops working on it.`]
        : [status === 'WON' ? 'Order won' : 'Order lost', `Mark ${q.requestNo} as ${status === 'WON' ? 'won' : 'lost'}?`];
    Alert.alert(title, text, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: status === 'CANCELLED' ? 'Withdraw' : 'Yes',
        style: status === 'CANCELLED' ? 'destructive' : 'default',
        onPress: () => {
          setBusy(q.id);
          client
            .setQuoteOutcome(q.id, status)
            .then(reload, (e) => onToast(errorText(e)))
            .finally(() => setBusy(null));
        },
      },
    ]);
  }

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

  async function retryFiles(q: QuoteView) {
    const files = pickedFiles.get(q.id) ?? new Map<string, Picked>();
    setBusy(q.id);
    try {
      const tickets = await client.quoteUploadTickets(q.id);
      if (tickets.some((t) => !files.has(t.fileName))) {
        for (const f of await pickOne('OTHER', true)) files.set(f.name, f);
      }
      pickedFiles.set(q.id, files);
      const missing = await uploadAll(q.id, tickets, files);
      onToast(missing.length ? `Pick these files: ${missing.join(', ')}` : 'Files sent');
      void reload();
    } catch (e) {
      onToast(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  if (creating) {
    return (
      <QuoteForm
        onClose={() => setCreating(false)}
        onSent={(m) => {
          setCreating(false);
          onToast(m);
          void reload();
        }}
        onError={onToast}
      />
    );
  }

  return (
    <View style={s.fill}>
      <Header
        title="Quotations"
        subtitle={mes ? <Text style={[s.muted, { fontSize: 12.5 }]}>{mes}</Text> : undefined}
        onBack={close}
        right={<IconButton icon={Plus} label="New quote" color={colors.accent} onPress={() => setCreating(true)} />}
      />
      <ScrollView
        contentContainerStyle={{ padding: 12, gap: 10, paddingBottom: 32 }}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => (setRefreshing(true), void reload())} />}
      >
        {c.isAdmin && (
          <View style={[s.row, { gap: 8 }]}>
            {(['Mine', 'Everyone'] as const).map((label) => {
              const on = (label === 'Everyone') === everyone;
              return (
                <Pressable key={label} onPress={() => setEveryone(label === 'Everyone')} style={[styles.chip, on && { backgroundColor: colors.accent, borderColor: colors.accent }]}>
                  <Text style={{ color: on ? '#fff' : colors.text2, fontWeight: '600', fontSize: 13 }}>{label}</Text>
                </Pressable>
              );
            })}
          </View>
        )}
        {rows === null ? (
          <ActivityIndicator style={{ marginTop: 40 }} color={colors.accent} />
        ) : !rows.length ? (
          <View style={{ alignItems: 'center', gap: 10, marginTop: 40, paddingHorizontal: 24 }}>
            <FileText size={34} color={colors.faint} />
            <Text style={s.textStrong}>No quote request yet</Text>
            <Text style={[s.muted, { textAlign: 'center' }]}>Tap + to send a part with its quantities, 2D drawing and 3D model. The quotation PDF comes back here.</Text>
          </View>
        ) : (
          rows.map((q) => {
            const st = STATUS[q.status] ?? { label: q.status, tone: 'wait' as const };
            const [bg, fg] = TONE[st.tone];
            const open = ['RECEIVED', 'IN_PROGRESS', 'NEED_INFO'].includes(q.status);
            const asked = q.status === 'NEED_INFO';
            // The requester (or an admin) answers while the request is open and the shop has written
            const canReply = OPEN_STATUSES.includes(q.status) && (asked || !!q.messages?.length) && (q.requestedBy === c.account?.username || c.isAdmin);
            const draft = drafts[q.id] ?? '';
            return (
              <View key={q.id} style={styles.card}>
                <View style={[s.row, { alignItems: 'flex-start', gap: 8 }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={[s.textStrong, { fontSize: 16 }]}>{q.partName}</Text>
                    <Text style={[s.muted, { fontSize: 12.5 }]}>
                      {q.requestNo} · for {q.customerName}
                      {q.partNo ? ` · ${q.partNo}` : ''}
                    </Text>
                    <Text style={[s.muted, { fontSize: 12.5 }]}>
                      {q.quantities.map((n) => n.toLocaleString('en-IN')).join(' / ')} pcs
                      {q.supply === 'JOB_WORK' ? ' · job work' : ''}
                      {everyone && q.requestedByName ? ` · by ${q.requestedByName}` : ''}
                    </Text>
                  </View>
                  <View style={[styles.badge, { backgroundColor: bg }]}>
                    <Text style={{ color: fg, fontSize: 12, fontWeight: '700' }}>{st.label}</Text>
                  </View>
                </View>
                {q.status !== 'CANCELLED' && (
                  <View style={[s.row, { gap: 12, flexWrap: 'wrap' }]}>
                    {STEPS.map(([label, done]) => {
                      const on = done.includes(q.status);
                      return (
                        <View key={label} style={[s.row, { gap: 4 }]}>
                          <CheckCircle2 size={13} color={on ? colors.ok : colors.faint} />
                          <Text style={{ fontSize: 12, color: on ? colors.ok : colors.faint, fontWeight: on ? '700' : '400' }}>{label}</Text>
                        </View>
                      );
                    })}
                  </View>
                )}
                {q.latest && (
                  <View style={styles.price}>
                    {q.latest.breaks.map((b) => (
                      <Text key={b.qty} style={{ color: colors.text, fontSize: 14 }}>
                        <Text style={{ fontWeight: '800', fontSize: 17 }}>{rupees(b.price)}</Text>/pc at {b.qty.toLocaleString('en-IN')} pcs
                        {'\n'}
                        <Text style={s.muted}>total {rupees(b.grandTotal)} incl. GST</Text>
                      </Text>
                    ))}
                    <Text style={[s.muted, { fontSize: 12 }]}>
                      Rev {q.latest.revision} · valid till {q.latest.validUntil}
                    </Text>
                  </View>
                )}
                {!!q.waitingFiles?.length && (
                  <Banner kind="warn" icon={Paperclip}>
                    Not received yet: {q.waitingFiles.map((f) => f.fileName).join(', ')}
                  </Banner>
                )}
                <QuoteThread q={q} />
                {canReply && (
                  <View style={{ gap: 8 }}>
                    <Field
                      value={draft}
                      onChangeText={(v) => setDrafts((d) => ({ ...d, [q.id]: v }))}
                      maxLength={QUOTE_MESSAGE_MAX}
                      multiline
                      editable={replying !== q.id}
                      placeholder={asked ? 'Your answer for the shop…' : 'Write to the shop…'}
                      accessibilityLabel={`Answer for the shop about ${q.requestNo}`}
                      autoCapitalize="sentences"
                      autoCorrect
                      style={{ minHeight: 60, textAlignVertical: 'top' }}
                    />
                    <Button
                      title="Send answer"
                      variant={asked ? 'primary' : 'secondary'}
                      icon={Send}
                      busy={replying === q.id}
                      disabled={!draft.trim()}
                      onPress={() => void sendReply(q)}
                    />
                  </View>
                )}
                <View style={[s.row, { gap: 8, flexWrap: 'wrap' }]}>
                  {q.revision >= 0 && <Button title="Open quotation" variant="primary" icon={FileText} busy={busy === q.id} onPress={() => void openPdf(q)} />}
                  {!!q.waitingFiles?.length && <Button title="Send files again" icon={Paperclip} busy={busy === q.id} onPress={() => void retryFiles(q)} />}
                  {decidable(q) && (
                    <>
                      <Button title="Won" icon={Trophy} disabled={busy === q.id} onPress={() => outcome(q, 'WON')} />
                      <Button title="Lost" icon={XCircle} disabled={busy === q.id} onPress={() => outcome(q, 'LOST')} />
                    </>
                  )}
                  {open && q.requestedBy === c.account?.username && (
                    <Button title="Withdraw" variant="danger" icon={Undo2} disabled={busy === q.id} onPress={() => outcome(q, 'CANCELLED')} />
                  )}
                </View>
              </View>
            );
          })
        )}
        <Text style={[s.muted, { fontSize: 12, marginTop: 6 }]}>
          Quote requests go to your company's CNC MES over an encrypted connection (HTTPS). Unlike your chats they are not end-to-end
          encrypted: the shop has to read the drawing to price it. Each quotation is billed to your company.
        </Text>
      </ScrollView>
      {pdf && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }]}>
          <View style={s.header}>
            <IconButton icon={X} label="Close" onPress={() => setPdf(null)} />
            <Text style={[s.textStrong, { flex: 1 }]} numberOfLines={1}>
              {pdf.name}
            </Text>
          </View>
          <PdfView b64={pdf.b64} />
        </View>
      )}
    </View>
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
/** A draft until Send: the typed fields survive leaving the form (while the app runs) */
let draft: Draft = emptyDraft;
/** The quote type choice: what each means in one line */
const SUPPLY_CHOICES: [QuoteSupply, string, string][] = [
  ['WITH_MATERIAL', 'With material', 'The shop buys the material: the price is for the finished part'],
  ['JOB_WORK', 'Job work', 'You send the material free of cost: the price is for the machining only'],
];

function FileRow({ label, kind, file, onPick, onRemove }: { label: string; kind: QuoteFileKind; file: Picked | null; onPick: () => void; onRemove: () => void }) {
  const Icon = kind === 'MODEL' ? Box : FileText;
  return (
    <View>
      <Text style={s.label}>{label}</Text>
      <View style={[s.row, styles.fileRow]}>
        <Icon size={20} color={colors.accent} />
        <Text style={{ flex: 1, color: file ? colors.text : colors.muted }} numberOfLines={1}>
          {file ? `${file.name} · ${fileSize(file.size)}` : 'No file chosen'}
        </Text>
        {file ? <IconButton icon={X} label="Remove" size={18} onPress={onRemove} /> : <Button title="Choose" onPress={onPick} />}
      </View>
    </View>
  );
}

function QuoteForm({ onClose, onSent, onError }: { onClose: () => void; onSent: (m: string) => void; onError: (m: string) => void }) {
  const [d, setD] = useState<Draft>(draft);
  const [drawing, setDrawing] = useState<Picked | null>(null);
  const [model, setModel] = useState<Picked | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const idRef = useRef(newId());
  useBack(step ? () => undefined : onClose);
  useEffect(() => {
    draft = d;
  }, [d]);
  const set = (k: keyof Draft) => (v: string) => setD((x) => ({ ...x, [k]: v }));
  const choose = (kind: QuoteFileKind, setter: (f: Picked | null) => void) => () =>
    void pickOne(kind).then(
      (f) => f[0] && setter(f[0]),
      (e) => onError(errorText(e)),
    );

  async function send() {
    const quantities = parseQuantities(d.quantities);
    if (!d.customerName.trim() || !d.partName.trim()) return onError('Customer and part name are needed');
    if (!quantities) return onError('Quantities: 1 to 6 whole numbers, e.g. 100, 500, 1000');
    if (d.neededBy && !/^\d{4}-\d{2}-\d{2}$/.test(d.neededBy)) return onError('Needed by: write the date as YYYY-MM-DD');
    if (!drawing && !model) return onError('Add the 2D drawing or the 3D model: the shop needs it to price the part');
    const files = new Map<string, Picked>();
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
      draft = emptyDraft;
      onSent(`${r.request.requestNo} sent. The quotation comes back here.`);
    } catch (e) {
      // Sending again uses the same id: the MES keeps one request, and the files left are sent then
      onError(errorText(e));
      setStep(null);
    }
  }

  return (
    <View style={s.fill}>
      <Header title="New quote" onBack={step ? undefined : onClose} />
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12, paddingBottom: 40 }} keyboardShouldPersistTaps="handled">
        <Field label="Customer" value={d.customerName} onChangeText={set('customerName')} maxLength={255} placeholder="Who asks for the price" autoCapitalize="words" />
        <Field label="Part name" value={d.partName} onChangeText={set('partName')} maxLength={255} placeholder="e.g. Pump shaft" autoCapitalize="sentences" />
        <Field label="Part / drawing no. (optional)" value={d.partNo} onChangeText={set('partNo')} maxLength={100} />
        <View style={{ gap: 6 }}>
          <Text style={s.label}>Quote type</Text>
          <View style={[s.row, { gap: 8 }]}>
            {SUPPLY_CHOICES.map(([value, label]) => (
              <Pressable
                key={value}
                onPress={() => setD((x) => ({ ...x, supply: value }))}
                style={[styles.supplyChip, d.supply === value && styles.supplyChipActive]}
                accessibilityRole="radio"
                accessibilityState={{ selected: d.supply === value }}
              >
                <Text style={{ fontSize: 14, color: d.supply === value ? colors.accentText : colors.text2, fontWeight: '600' }}>{label}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={[s.muted, { fontSize: 12.5 }]}>{SUPPLY_CHOICES.find(([value]) => value === d.supply)?.[2]}</Text>
        </View>
        <Field
          label={d.supply === 'JOB_WORK' ? 'Material (you send it)' : 'Material'}
          value={d.material}
          onChangeText={set('material')}
          maxLength={255}
          placeholder="e.g. EN8, SS304"
          autoCapitalize="characters"
        />
        <Field label="Quantities" value={d.quantities} onChangeText={set('quantities')} maxLength={80} placeholder="e.g. 100, 500, 1000" keyboardType="numbers-and-punctuation" />
        <Field label="Needed by (optional)" value={d.neededBy} onChangeText={set('neededBy')} maxLength={10} placeholder="YYYY-MM-DD" keyboardType="numbers-and-punctuation" />
        <FileRow label="2D drawing" kind="DRAWING" file={drawing} onPick={choose('DRAWING', setDrawing)} onRemove={() => setDrawing(null)} />
        <FileRow label="3D model" kind="MODEL" file={model} onPick={choose('MODEL', setModel)} onRemove={() => setModel(null)} />
        <Field
          label="Notes for the shop"
          value={d.notes}
          onChangeText={set('notes')}
          maxLength={4000}
          multiline
          placeholder="Finish, heat treatment, tolerances, packing…"
          autoCapitalize="sentences"
          style={{ minHeight: 90, textAlignVertical: 'top' }}
        />
        <Text style={[s.muted, { fontSize: 12 }]}>
          Goes to your CNC MES over HTTPS (not end-to-end encrypted like chats): the shop reads the drawing to price it. Each quotation is billed to your
          company.
        </Text>
        <Button title={step ?? 'Send'} variant="primary" icon={Send} busy={!!step} onPress={() => void send()} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line, padding: 14, gap: 10 },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  supplyChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, borderWidth: 1, borderColor: colors.lineStrong, backgroundColor: colors.surface },
  supplyChipActive: { backgroundColor: colors.accentSoft, borderColor: colors.accent },
  price: { backgroundColor: colors.okSoft, borderRadius: 10, padding: 10, gap: 6 },
  msg: { maxWidth: '90%', paddingHorizontal: 10, paddingVertical: 7, borderRadius: 10 },
  msgShop: { alignSelf: 'flex-start', backgroundColor: colors.hover },
  msgMine: { alignSelf: 'flex-end', backgroundColor: colors.accentSoft },
  msgWaiting: { backgroundColor: colors.warnSoft, borderLeftWidth: 3, borderLeftColor: colors.warn },
  chip: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface },
  fileRow: { gap: 10, borderWidth: 1, borderColor: colors.line, borderRadius: 10, paddingLeft: 12, paddingRight: 6, paddingVertical: 6, backgroundColor: colors.surface },
});
