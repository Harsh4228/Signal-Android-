import { useCallback, useEffect, useState } from 'react';
import { Alert, Modal, PermissionsAndroid, Platform, ScrollView, Text, TextInput, View } from 'react-native';
import { Factory, Link2Off, QrCode, ShieldCheck } from 'lucide-react-native';
import type { MesLinkView } from '@meetme/core';
import { client } from '../messenger';
import { colors, mono, s } from '../theme';
import { Banner, Button, errorText } from '../ui';
import { QrScanner } from './RegisterScreen';

/**
 * Admin → CNC MES: connect the company's CNC MES (chat quotations), like WhatsApp Web. In the MES: Admin → CellMate →
 * Show QR code. Here: Scan QR code → both screens show 6 digits → the MES admin types them in the MES.
 */
export function MesLinkTab({ onToast }: { onToast: (m: string) => void }) {
  const [link, setLink] = useState<MesLinkView | null>(null);
  const [scanning, setScanning] = useState(false);
  const [pasted, setPasted] = useState('');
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

  const pair = async (code: string) => {
    setBusy(true);
    setError(null);
    try {
      setLink(await client.pairMes(code));
      setPasted('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const startScan = async () => {
    setError(null);
    if (Platform.OS === 'android') {
      const r = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA);
      if (r !== PermissionsAndroid.RESULTS.GRANTED) return setError('Camera permission is needed to scan the QR code');
    }
    setScanning(true);
  };
  const disconnect = async () => {
    setBusy(true);
    try {
      await client.disconnectMes();
      setLink({ status: 'NONE' });
      onToast('CNC MES disconnected');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const askDisconnect = () =>
    Alert.alert('Disconnect the CNC MES?', `Nobody can send quote requests to ${link?.mesCompanyName ?? 'the MES'} until you connect again.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Disconnect', style: 'destructive', onPress: () => void disconnect() },
    ]);

  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
      <Modal visible={scanning} animationType="slide" onRequestClose={() => setScanning(false)}>
        <QrScanner
          prompt="Point the camera at the QR code in the CNC MES (Admin → CellMate)"
          wrongCode="That's not a CNC MES code. In the MES open Admin → CellMate → Show QR code."
          onCode={(value) => {
            if (!value.startsWith('cellmate-mes:')) return false;
            setScanning(false);
            void pair(value);
            return true;
          }}
          onClose={() => setScanning(false)}
        />
      </Modal>

      <Text style={[s.section, { marginTop: 4 }]}>CNC MES</Text>
      {error && <Banner kind="error">{error}</Banner>}
      {link?.ended && <Banner kind="warn">{link.ended}</Banner>}
      {!link && !error && <Text style={s.muted}>Loading…</Text>}

      {link?.status === 'ACTIVE' && (
        <View style={[s.card, { padding: 16, gap: 8 }]}>
          <View style={[s.row, { gap: 8 }]}>
            <ShieldCheck size={18} color={colors.accent} />
            <Text style={[s.textStrong, { flex: 1 }]}>Connected to {link.mesCompanyName}</Text>
          </View>
          <Text style={[s.muted, { lineHeight: 19 }]}>
            Since {link.connectedAt ? new Date(link.connectedAt).toLocaleString() : '—'} · company code {link.tenant}
          </Text>
          <Text style={[s.muted, { lineHeight: 19 }]}>
            People with the Quotations permission can send quote requests; quotations come back to them. Calls are signed and the key
            is stored encrypted on the server.
          </Text>
          <Button title="Disconnect" variant="danger" icon={Link2Off} disabled={busy} onPress={askDisconnect} />
        </View>
      )}

      {link?.status === 'SCANNED' && (
        <View style={[s.card, { padding: 16, gap: 10, alignItems: 'center' }]}>
          <Text style={s.textStrong}>Type these digits in the CNC MES</Text>
          <Text style={{ fontSize: 36, fontWeight: '700', letterSpacing: 8, color: colors.text, fontFamily: mono }} accessibilityLabel="Confirm code">
            {link.confirmCode}
          </Text>
          <Text style={[s.muted, { lineHeight: 19, textAlign: 'center' }]}>
            In {link.mesCompanyName} (Admin → CellMate) type the same 6 digits. Equal digits prove nobody is in between. This page
            updates by itself.
          </Text>
          <Button title="Cancel" disabled={busy} onPress={() => void disconnect()} />
        </View>
      )}

      {link?.status === 'NONE' && (
        <View style={[s.card, { padding: 16, gap: 10 }]}>
          <View style={[s.row, { gap: 8 }]}>
            <Factory size={18} color={colors.accent} />
            <Text style={[s.textStrong, { flex: 1 }]}>Connect your CNC MES</Text>
          </View>
          <Text style={[s.muted, { lineHeight: 19 }]}>
            1. In the CNC MES open Admin → CellMate → Show QR code.{'\n'}2. Scan it here.{'\n'}3. Type the 6 digits shown here in the MES.
          </Text>
          <Button title={busy ? 'Connecting…' : 'Scan QR code'} variant="primary" icon={QrCode} disabled={busy} busy={busy} onPress={() => void startScan()} />
          <Text style={[s.label, { marginTop: 6 }]}>Or paste the code</Text>
          <TextInput
            value={pasted}
            onChangeText={setPasted}
            placeholder="cellmate-mes:…"
            placeholderTextColor={colors.faint}
            autoCapitalize="none"
            autoCorrect={false}
            multiline
            style={{ borderWidth: 1, borderColor: colors.lineStrong, borderRadius: 10, padding: 10, color: colors.text, minHeight: 60 }}
          />
          <Button title="Connect" disabled={busy || !pasted.trim().startsWith('cellmate-mes:')} onPress={() => void pair(pasted)} />
        </View>
      )}
    </ScrollView>
  );
}
