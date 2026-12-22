import * as DocumentPicker from 'expo-document-picker';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Linking, Text, View } from 'react-native';
import { Button, Card, Choice, Empty, Field, H2, P, Pill, Row } from '@/components/ui';
import { mins } from '@/lib/format';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

export const gbp = (v?: number | string | null) => `£${Number(v ?? 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d?: string | null) => (d ? new Date(d.length === 10 ? d + 'T12:00:00' : d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const daysTo = (d?: string | null) => (d ? Math.floor((new Date(d + 'T12:00:00').getTime() - Date.now()) / 864e5) : null);

// ---------------------------------------------------------------- interpreters

const DOCS = [
  { kind: 'nrcpd', label: 'NRCPD registration', col: 'nrcpd_expiry' },
  { kind: 'dbs', label: 'DBS check', col: 'dbs_expiry' },
  { kind: 'insurance', label: 'Insurance', col: 'insurance_expiry' },
] as const;
type Kind = (typeof DOCS)[number]['kind'];

function docState(d?: string | null): [string, string] {
  const n = daysTo(d);
  if (n == null) return [C.bad, 'Not on file'];
  if (n < 0) return [C.bad, `Expired ${day(d)}`];
  if (n <= 30) return [C.warn, `Expires ${day(d)}`];
  return [C.good, `Valid to ${day(d)}`];
}

/** Documents (with renewal upload), self-billing, pay statements and recent timesheet pay. */
export function InterpreterMoney({ personId, authId }: { personId: string; authId: string }) {
  const [me, setMe] = useState<any>(null);
  const [docs, setDocs] = useState<any[]>([]);
  const [stmts, setStmts] = useState<any[]>([]);
  const [sheets, setSheets] = useState<any[]>([]);
  const [kind, setKind] = useState<Kind>('nrcpd');
  const [expiry, setExpiry] = useState('');
  const [num, setNum] = useState('');
  const [file, setFile] = useState<DocumentPicker.DocumentPickerAsset | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [p, d, st, ts] = await Promise.all([
      supabase.from('people').select('nrcpd_expiry,dbs_expiry,insurance_expiry,self_bill_agreed_at,professions').eq('id', personId).single(),
      supabase.from('compliance_documents').select('id,kind,expiry,status,note,submitted_at').eq('person_id', personId).order('submitted_at', { ascending: false }).limit(6),
      supabase.from('pay_statements').select('id,statement_no,total,status,issued_at,paid_at').eq('interpreter_id', personId).in('status', ['issued', 'paid']).order('issued_at', { ascending: false }).limit(12),
      supabase.from('timesheets').select('id,status,worked_minutes,submitted_at,booking:my_bookings(reference,start_date)').eq('interpreter_id', personId).order('submitted_at', { ascending: false }).limit(10),
    ]);
    const own = ts.data?.length ? (await supabase.from('my_timesheet_pay').select('timesheet_id,payout').in('timesheet_id', ts.data.map((t) => t.id))).data ?? [] : [];
    const withPay = (ts.data ?? []).map((t) => { const o = own.find((x) => x.timesheet_id === t.id); return { ...t, quote: o ? { payout: o.payout } : null }; });
    setMe(p.data); setDocs(d.data ?? []);
    if (p.data && !((p.data.professions ?? ['interpreter']).includes('interpreter'))) setKind((k) => (k === 'nrcpd' ? 'dbs' : k)); setStmts(st.data ?? []); setSheets(withPay);
  }, [personId]);
  useEffect(() => { load(); }, [load]);

  async function pick() {
    const r = await DocumentPicker.getDocumentAsync({ type: ['application/pdf', 'image/*'], copyToCacheDirectory: true });
    if (!r.canceled && r.assets?.[0]) setFile(r.assets[0]);
  }

  async function send() {
    const iso = expiry.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    const exp = iso ? `${iso[3]}-${iso[2].padStart(2, '0')}-${iso[1].padStart(2, '0')}` : expiry.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(exp) || isNaN(Date.parse(exp))) { Alert.alert('Add the new expiry date', 'Use DD/MM/YYYY, e.g. 31/03/2028.'); return; }
    if (exp < new Date().toISOString().slice(0, 10)) { Alert.alert('Check the date', 'That expiry date has already passed.'); return; }
    if (!file) { Alert.alert('Choose the file', 'Pick a PDF or photo of the document.'); return; }
    if ((file.size ?? 0) > 10 * 1024 * 1024) { Alert.alert('File too big', 'Files must be under 10 MB.'); return; }
    setBusy(true);
    try {
      const body = await (await fetch(file.uri)).arrayBuffer();
      const path = `${authId}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}-${file.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
      const up = await supabase.storage.from('compliance').upload(path, body, { contentType: file.mimeType ?? 'application/octet-stream' });
      if (up.error) throw up.error;
      const { error } = await supabase.rpc('submit_compliance_document', { p: { kind, expiry: exp, number: num.trim(), file_path: path, file_name: file.name } });
      if (error) throw error;
      setFile(null); setExpiry(''); setNum('');
      Alert.alert('Sent', 'The team will check it, then your date updates here.');
      load();
    } catch (e) { Alert.alert('Not sent', niceError(e)); }
    setBusy(false);
  }

  async function agree() {
    Alert.alert('Agree to self-billing?', "ClickBSL will issue your invoices for you each month, so you won't send your own.", [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Agree', onPress: async () => { const { error } = await supabase.rpc('accept_self_billing'); if (error) Alert.alert('Not saved', niceError(error)); else load(); } },
    ]);
  }

  if (!me) return null;
  // NRCPD only applies to interpreters (CSW-only people don't need it)
  const myDocs = DOCS.filter((d) => d.kind !== 'nrcpd' || (me.professions?.length ? me.professions : ['interpreter']).includes('interpreter'));
  const pending = docs.filter((d) => d.status === 'pending');
  const SHEET: Record<string, [string, string]> = { submitted: [C.warn, 'Sent'], confirmed: [C.blue, 'Client confirmed'], disputed: [C.bad, 'Client queried'], approved: [C.good, 'Approved'], rejected: [C.bad, 'Sent back'] };

  return (
    <View>
      <H2>Documents</H2>
      <Card>
        {myDocs.map((d) => { const [col, txt] = docState(me[d.col]); return (
          <Row key={d.kind} style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <Text style={{ fontFamily: F.bold, color: C.deep }}>{d.label}</Text><Pill text={txt} color={col} />
          </Row>); })}
        {pending.length ? <P muted style={{ marginTop: 4 }}>Waiting for the team to check: {pending.map((p) => DOCS.find((d) => d.kind === p.kind)?.label).join(', ')}</P> : null}
        {docs.filter((d) => d.status === 'rejected').slice(0, 1).map((d) => <P key={d.id} style={{ color: C.bad, marginTop: 4 }}>Sent back: {d.note || 'please check and resend'}</P>)}
      </Card>
      <Card>
        <Text style={{ fontFamily: F.bold, color: C.deep, marginBottom: 8 }}>Upload a renewed document</Text>
        <Choice label="Document" value={kind} onChange={setKind} options={myDocs.map((d) => ({ value: d.kind, label: d.label }))} />
        <Field label="New expiry date (DD/MM/YYYY)" value={expiry} onChangeText={setExpiry} placeholder="31/03/2028" keyboardType="numbers-and-punctuation" />
        {kind === 'nrcpd' ? <Field label="Registration number (optional)" value={num} onChangeText={setNum} /> : null}
        <Button title={file ? `Chosen: ${file.name}` : 'Choose PDF or photo'} kind="ghost" onPress={pick} />
        <Button title="Send for checking" style={{ marginTop: 10 }} busy={busy} onPress={send} />
        <P muted style={{ marginTop: 8, fontSize: 13 }}>Your record updates once the team has checked it against the register.</P>
      </Card>

      <H2>Pay</H2>
      <Card accent={me.self_bill_agreed_at ? C.good : C.warn}>
        {me.self_bill_agreed_at
          ? <P>Self-billing agreed {day(me.self_bill_agreed_at)}. ClickBSL issues your invoices each month, so you don't need to send one.</P>
          : <><P>ClickBSL can issue your invoices for you each month (self-billing). Agree once and you never need to invoice us.</P><Button title="Agree to self-billing" style={{ marginTop: 10 }} onPress={agree} /></>}
      </Card>
      {stmts.length ? stmts.map((s) => (
        <Card key={s.id}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={{ fontFamily: F.bold, color: C.deep }}>{s.statement_no}</Text>
            <Pill text={s.status === 'paid' ? 'Paid' : 'Issued'} color={s.status === 'paid' ? C.good : C.blue} />
          </Row>
          <P style={{ marginTop: 4 }}>{gbp(s.total)}</P>
          <P muted>Issued {day(s.issued_at)}{s.paid_at ? ` · paid ${day(s.paid_at)}` : ''}</P>
        </Card>
      )) : <Empty text="No pay statements yet." />}

      <H2>Recent timesheets</H2>
      {sheets.length ? sheets.map((t) => { const [col, txt] = SHEET[t.status] ?? [C.muted, t.status]; return (
        <Card key={t.id}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={{ fontFamily: F.bold, color: C.deep, flex: 1 }}>{day(t.booking?.start_date)} · {t.booking?.reference}</Text>
            <Pill text={txt} color={col} />
          </Row>
          <P muted style={{ marginTop: 4 }}>{mins(t.worked_minutes)} worked{t.quote ? ` · ${gbp(t.quote.payout)}${t.status === 'approved' ? '' : ' estimated'}` : ''}</P>
        </Card>); }) : <Empty text="No timesheets yet." />}
    </View>
  );
}

// ---------------------------------------------------------------- clients

/** Issued invoices for a client: what's owed, due dates, pay link if finance has set one up. */
export function ClientInvoices({ personId }: { personId: string }) {
  const [list, setList] = useState<any[]>([]);
  const [info, setInfo] = useState<any>({});
  useEffect(() => {
    Promise.all([
      supabase.from('invoices').select('id,invoice_number,total,amount_paid,status,issue_date,due_date,crm_invoice_id').eq('person_id', personId).in('status', ['sent', 'part_paid', 'paid']).order('issue_date', { ascending: false }).limit(12),
      supabase.rpc('invoice_pay_info'),
    ]).then(([a, b]) => { setList(a.data ?? []); setInfo(b.data ?? {}); });
  }, [personId]);
  if (!list.length) return null;
  const owing = (i: any) => Math.max(0, Number(i.total) - Number(i.amount_paid ?? 0));
  const total = list.filter((i) => i.status !== 'paid').reduce((s, i) => s + owing(i), 0);
  return (
    <View>
      <H2>Invoices</H2>
      {total ? <P style={{ marginBottom: 8 }}><Text style={{ fontFamily: F.bold }}>{gbp(total)}</Text> to pay</P> : null}
      {list.map((i) => {
        const late = i.status !== 'paid' && (daysTo(i.due_date) ?? 0) < 0;
        const link = info.pay_link_template && i.crm_invoice_id && i.status !== 'paid' ? String(info.pay_link_template).replace('{id}', encodeURIComponent(i.crm_invoice_id)) : null;
        return (
          <Card key={i.id} accent={i.status === 'paid' ? C.good : late ? C.bad : C.blue}>
            <Row style={{ justifyContent: 'space-between' }}>
              <Text style={{ fontFamily: F.bold, color: C.deep }}>Invoice {i.invoice_number ?? ''}</Text>
              <Pill text={i.status === 'paid' ? 'Paid' : late ? 'Overdue' : i.status === 'part_paid' ? 'Part paid' : 'Due'} color={i.status === 'paid' ? C.good : late ? C.bad : C.blue} />
            </Row>
            <P style={{ marginTop: 4 }}>{gbp(i.total)}{i.status === 'part_paid' ? ` · ${gbp(owing(i))} left` : ''}</P>
            <P muted>Issued {day(i.issue_date)}{i.status !== 'paid' ? ` · due ${day(i.due_date)}` : ''}</P>
            {link ? <Button title="Pay now" style={{ marginTop: 10 }} onPress={() => Linking.openURL(link)} /> : null}
          </Card>
        );
      })}
      {list.some((i) => i.status !== 'paid') && !info.pay_link_template ? <P muted style={{ fontSize: 13 }}>To pay by card, use the link in the invoice email we sent you.{info.bank_details ? ` Or bank transfer: ${info.bank_details}` : ''}</P> : null}
    </View>
  );
}
