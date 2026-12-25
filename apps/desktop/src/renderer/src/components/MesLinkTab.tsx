import { useCallback, useEffect, useState } from 'react';
import { Factory, Link2Off, Loader2, ShieldCheck } from 'lucide-react';
import type { MesLinkView } from '@meetme/core';
import { client } from '../messenger';
import { errorText } from './ui';

/**
 * Admin → CNC MES: connect the company's CNC MES (chat quotations), like WhatsApp Web. In the MES: Admin → CellMate →
 * Show QR code. Here: paste the code (phones scan it) → both screens show 6 digits → type them in the MES.
 */
export function MesLinkTab({ onToast }: { onToast: (m: string) => void }) {
  const [link, setLink] = useState<MesLinkView | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    client.getMesLink().then(setLink, (e) => setError(errorText(e)));
  }, []);
  useEffect(load, [load]);
  // While the MES admin types the digits, watch for "connected"
  useEffect(() => {
    if (link?.status !== 'SCANNED') return;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [link?.status, load]);

  const pair = async () => {
    setBusy(true);
    setError(null);
    try {
      setLink(await client.pairMes(code));
      setCode('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const disconnect = async (ask: boolean) => {
    if (ask && !confirm(`Disconnect ${link?.mesCompanyName ?? 'the CNC MES'}? Nobody can send quote requests until you connect again.`)) return;
    setBusy(true);
    try {
      await client.disconnectMes();
      setLink({ status: 'NONE' });
      onToast(ask ? 'CNC MES disconnected' : 'Cancelled');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!link) return error ? <div className="error">{error}</div> : <div className="muted"><Loader2 size={16} className="spin" /> Loading…</div>;

  return (
    <>
      <div className="section-title" style={{ marginTop: 4 }}>
        <Factory size={16} /> CNC MES
      </div>
      {error && <div className="error">{error}</div>}
      {link.ended && <div className="error">{link.ended}</div>}

      {link.status === 'ACTIVE' && (
        <>
          <div className="setting">
            <div className="grow">
              <div className="name">
                <ShieldCheck size={16} /> Connected to {link.mesCompanyName}
              </div>
              <div className="muted small">
                Since {link.connectedAt ? new Date(link.connectedAt).toLocaleString() : '—'} · company code {link.tenant} · {link.mesUrl}
              </div>
              <div className="muted small">
                People with the Quotations permission can send quote requests; quotations come back to them. Calls are signed and the key is stored encrypted on the server.
              </div>
            </div>
          </div>
          <button className="danger" disabled={busy} onClick={() => void disconnect(true)}>
            <Link2Off size={16} /> Disconnect
          </button>
        </>
      )}

      {link.status === 'SCANNED' && (
        <div className="setting" style={{ display: 'grid', gap: 10 }}>
          <div className="name">Type these digits in the CNC MES</div>
          <div style={{ fontSize: 34, fontWeight: 700, letterSpacing: '0.3em', fontVariantNumeric: 'tabular-nums' }} aria-label="Confirm code">
            {link.confirmCode}
          </div>
          <div className="muted small">
            In {link.mesCompanyName} (Admin → CellMate) type the same 6 digits. Equal digits prove nobody is in between. This page
            updates by itself once they are typed.
          </div>
          <div>
            <button disabled={busy} onClick={() => void disconnect(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {link.status === 'NONE' && (
        <form
          className="setting"
          style={{ display: 'grid', gap: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            void pair();
          }}
        >
          <div className="name">Connect your CNC MES</div>
          <ol className="muted small" style={{ margin: 0, paddingLeft: 18 }}>
            <li>In the CNC MES open Admin → CellMate → Show QR code.</li>
            <li>On a phone: CellMate → Admin → CNC MES → Scan QR code. Here: click Copy code in the MES and paste it below.</li>
            <li>Type the 6 digits shown here in the MES.</li>
          </ol>
          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="cellmate-mes:…"
            rows={3}
            spellCheck={false}
            aria-label="Connection code from the CNC MES"
          />
          <div>
            <button className="primary" type="submit" disabled={busy || !code.trim().startsWith('cellmate-mes:')}>
              {busy ? 'Connecting…' : 'Connect'}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
