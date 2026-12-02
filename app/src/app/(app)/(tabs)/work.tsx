import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Text, TextInput, View } from 'react-native';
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
  const [jobs, setJobs] = useState<any[]>([]);
  const [due, setDue] = useState<any[]>([]);
  const [minsIn, setMinsIn] = useState<Record<string, string>>({});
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
        .lt('starts_at', nowIso).in('status', ['confirmed', 'in_progress']).is('actual_minutes', null).order('starts_at').limit(50),
    ]);
    setOffers(o.data ?? []); setJobs(j.data ?? []); setDue(d.data ?? []);
  }, [person]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  async function respond(id: string, accept: boolean) {
    setBusy(id);
    const { error } = await supabase.rpc('respond_offer', { p_offer: id, p_accept: accept });
    setBusy(null);
    if (error) Alert.alert('Not sent', niceError(error)); else load();
  }

  async function submit(b: any) {
    const m = parseInt(minsIn[b.id] ?? String(b.duration_minutes), 10);
    if (!m || m < 1) { Alert.alert('Enter the minutes worked'); return; }
    setBusy(b.id);
    const { error } = await supabase.rpc('submit_timesheet', { p_booking: b.id, p_minutes: m, p_note: null });
    setBusy(null);
    if (error) Alert.alert('Not sent', niceError(error)); else { Alert.alert('Timesheet sent', `${m} minutes for ${b.reference}.`); load(); }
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
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
            <Button title="Accept" style={{ flex: 1 }} busy={busy === o.id} onPress={() => respond(o.id, true)} />
            <Button title="Decline" kind="ghost" style={{ flex: 1 }} disabled={busy === o.id} onPress={() => respond(o.id, false)} />
          </View>
        </Card>
      )) : <Empty text="No offers waiting." />}

      <H2>Timesheets to send</H2>
      {due.length ? due.map((b) => (
        <Card key={b.id} accent={C.warn}>
          <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.deep }}>{when(b)} · {b.reference}</Text>
          <P muted>{b.client_name} · booked {b.duration_minutes} min</P>
          <Row style={{ marginTop: 10 }}>
            <TextInput
              style={[s.input, { flex: 1 }]} keyboardType="number-pad" accessibilityLabel="Minutes worked"
              placeholder={String(b.duration_minutes)} value={minsIn[b.id] ?? ''}
              onChangeText={(t) => setMinsIn((x) => ({ ...x, [b.id]: t.replace(/\D/g, '') }))}
            />
            <Button title="Send" busy={busy === b.id} onPress={() => submit(b)} />
          </Row>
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
