import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Text, TextInput, View } from 'react-native';
import { gbp } from '@/components/money';
import { Button, Card, Empty, H1, H2, P, Pill, Row, Screen, s } from '@/components/ui';
import { SERVICE_LABEL, when } from '@/lib/format';
import { useSession } from '@/lib/session';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

const BOOKING_COLS = 'id,reference,service,status,starts_at,start_date,start_time,duration_minutes,town,postcode,address,platform,meeting_link,client_name,deaf_person_name,ask_for,notes,actual_minutes,support_type';

/** Pre-booked work for interpreters: offers to accept, upcoming schedule, timesheets to send. */
export default function Work() {
  const { person } = useSession();
  const [offers, setOffers] = useState<any[]>([]);
  const [pay, setPay] = useState<Record<string, any>>({});
  const [jobs, setJobs] = useState<any[]>([]);
  const [due, setDue] = useState<any[]>([]);
  const [ts, setTs] = useState<Record<string, { st?: string; en?: string; br?: string; mi?: string }>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!person) return;
    const nowIso = new Date().toISOString();
    const [o, j, d] = await Promise.all([
      supabase.from('booking_offers').select(`id,expires_at,booking:bookings(${BOOKING_COLS})`).eq('interpreter_id', person.id).eq('status', 'sent'),
      supabase.from('bookings').select(BOOKING_COLS).or(`interpreter_id.eq.${person.id},coworker_id.eq.${person.id}`)
        .gte('starts_at', nowIso).in('status', ['confirmed', 'in_progress']).order('starts_at').limit(50),
      supabase.from('bookings').select(BOOKING_COLS).eq('interpreter_id', person.id)
        .lt('starts_at', nowIso).in('status', ['confirmed', 'in_progress']).order('starts_at').limit(50),
    ]);
    setOffers(o.data ?? []); setJobs(j.data ?? []); setDue(d.data ?? []);
    const p = await supabase.rpc('my_offer_pay');
    setPay(Object.fromEntries(((p.data as any[]) ?? []).map((r) => [r.offer_id, r])));
  }, [person]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  async function respond(id: string, accept: boolean) {
    setBusy(id);
    const { error } = await supabase.rpc('respond_offer', { p_offer: id, p_accept: accept });
    setBusy(null);
    if (error) Alert.alert('Not sent', niceError(error)); else load();
  }

  const setField = (id: string, k: 'st' | 'en' | 'br' | 'mi', v: string) => setTs((x) => ({ ...x, [id]: { ...x[id], [k]: v } }));
  const hhmm = (v?: string) => { const m = (v ?? '').trim().match(/^(\d{1,2})[:.]?(\d{2})$/); return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };

  async function submit(b: any) {
    const f = ts[b.id] ?? {};
    const st = hhmm(f.st ?? b.start_time), en = hhmm(f.en);
    if (!st || !en) { Alert.alert('Add your times', 'Enter start and finish as 24-hour times, e.g. 10:00 and 12:15.'); return; }
    setBusy(b.id);
    const { error } = await supabase.rpc('submit_timesheet_v2', { p: { booking_id: b.id, start_time: st, end_time: en, break_minutes: parseInt(f.br || '0', 10) || 0, miles: parseFloat(f.mi || '0') || 0 } });
    setBusy(null);
    if (error) Alert.alert('Not sent', niceError(error)); else { Alert.alert('Timesheet sent', `${st}–${en} for ${b.reference}. Add receipts in the interpreter portal if you have expenses.`); load(); }
  }

  const where = (b: any) => b.service === 'onsite' ? [b.address, b.town, b.postcode].filter(Boolean).join(', ') : (b.meeting_link || (b.platform ?? '').replace('_', ' '));

  return (
    <Screen refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }}>
      <H1>My work</H1>

      <H2>Offers {offers.length ? `(${offers.length})` : ''}</H2>
      {offers.length ? offers.map((o) => (
        <Card key={o.id} accent={C.pink}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.deep, flex: 1 }}>{when(o.booking ?? {})}</Text>
            <Pill text={SERVICE_LABEL[o.booking?.service] ?? ''} />
          </Row>
          <P muted style={{ marginTop: 4 }}>{o.booking?.duration_minutes} min · {o.booking?.support_type === 'csw' ? 'CSW' : 'Interpreter'} · {o.booking?.town || o.booking?.platform || ''}</P>
          {pay[o.id] ? <P style={{ marginTop: 6 }}><Text style={{ fontFamily: F.bold }}>{gbp(pay[o.id].pay)}</Text> for {pay[o.id].billable_minutes} min at {gbp(pay[o.id].pay_rate)}/hr{o.booking?.service === 'onsite' && Number(pay[o.id].mileage_rate) ? ` + ${Math.round(pay[o.id].mileage_rate * 100)}p a mile` : ''}</P> : null}
          {pay[o.id]?.blocked ? <P style={{ marginTop: 6, color: C.bad }}>{pay[o.id].blocked}. Upload the renewed document in Account to accept.</P> : null}
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
            {pay[o.id]?.blocked ? null : <Button title="Accept" style={{ flex: 1 }} busy={busy === o.id} onPress={() => respond(o.id, true)} />}
            <Button title="Decline" kind="ghost" style={{ flex: 1 }} disabled={busy === o.id} onPress={() => respond(o.id, false)} />
          </View>
        </Card>
      )) : <Empty text="No offers waiting." />}

      <H2>Timesheets to send</H2>
      {due.length ? due.map((b) => (
        <Card key={b.id} accent={C.warn}>
          <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.deep }}>{when(b)} · {b.reference}</Text>
          <P muted>{b.client_name} · booked {b.duration_minutes} min</P>
          <Row style={{ marginTop: 10, gap: 8 }}>
            <TextInput style={[s.input, { flex: 1 }]} accessibilityLabel="Start time" placeholder={b.start_time || 'Start 10:00'} value={ts[b.id]?.st ?? ''} onChangeText={(t) => setField(b.id, 'st', t)} />
            <TextInput style={[s.input, { flex: 1 }]} accessibilityLabel="Finish time" placeholder="Finish 12:00" value={ts[b.id]?.en ?? ''} onChangeText={(t) => setField(b.id, 'en', t)} />
          </Row>
          <Row style={{ marginTop: 8, gap: 8 }}>
            <TextInput style={[s.input, { flex: 1 }]} keyboardType="number-pad" accessibilityLabel="Break in minutes" placeholder="Break (min)" value={ts[b.id]?.br ?? ''} onChangeText={(t) => setField(b.id, 'br', t.replace(/\D/g, ''))} />
            {b.service === 'onsite' ? <TextInput style={[s.input, { flex: 1 }]} keyboardType="decimal-pad" accessibilityLabel="Miles driven" placeholder="Miles" value={ts[b.id]?.mi ?? ''} onChangeText={(t) => setField(b.id, 'mi', t.replace(/[^\d.]/g, ''))} /> : null}
          </Row>
          <Button title="Send timesheet" style={{ marginTop: 10 }} busy={busy === b.id} onPress={() => submit(b)} />
        </Card>
      )) : <Empty text="All timesheets are in." />}

      <H2>Coming up</H2>
      {jobs.length ? jobs.map((b) => (
        <Card key={b.id}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.deep, flex: 1 }}>{when(b)}</Text>
            <Pill text={SERVICE_LABEL[b.service] ?? b.service} />
          </Row>
          <P style={{ marginTop: 6 }}>{b.deaf_person_name || b.client_name} · {b.duration_minutes} min</P>
          <P muted>{where(b)}{b.ask_for ? ` · Ask for ${b.ask_for}` : ''}</P>
          {b.notes ? <P muted style={{ marginTop: 4 }}>{b.notes}</P> : null}
        </Card>
      )) : <Empty text="Nothing booked yet." />}
    </Screen>
  );
}
