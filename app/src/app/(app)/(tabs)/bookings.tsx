import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Text } from 'react-native';
import { Button, Card, Empty, H1, H2, Loading, P, Pill, Row, Screen } from '@/components/ui';
import { SERVICE_LABEL, STATUS_LABEL, when } from '@/lib/format';
import { useSession } from '@/lib/session';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

type B = { id: string; reference: string; service: string; status: string; starts_at: string | null; start_date: string | null; start_time: string | null;
  duration_minutes: number; interpreter_name: string | null; town: string | null; platform: string | null };

const statusColour = (s: string) => (['confirmed', 'completed', 'paid', 'invoiced'].includes(s) ? C.good : s === 'cancelled' ? C.muted : ['unfilled'].includes(s) ? C.warn : C.blue);

export default function Bookings() {
  const { person } = useSession();
  const router = useRouter();
  const [rows, setRows] = useState<B[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!person) return;
    const { data } = await supabase.from('bookings')
      .select('id,reference,service,status,starts_at,start_date,start_time,duration_minutes,interpreter_name,town,platform')
      .or(`client_id.eq.${person.id},booker_id.eq.${person.id}`).order('starts_at', { ascending: false }).limit(100);
    setRows((data as B[]) ?? []);
  }, [person]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const now = Date.now();
  const upcoming = (rows ?? []).filter((b) => b.starts_at && new Date(b.starts_at).getTime() >= now && b.status !== 'cancelled').reverse();
  const past = (rows ?? []).filter((b) => !upcoming.includes(b));

  function cancel(b: B) {
    Alert.alert('Cancel this booking?', `${when(b)} · ${b.reference}\n\nCancelling with less than 48 hours’ notice may be charged.`, [
      { text: 'Keep it', style: 'cancel' },
      { text: 'Cancel booking', style: 'destructive', onPress: async () => {
        const { error } = await supabase.rpc('cancel_booking', { p_booking: b.id, p_reason: 'Cancelled in app' });
        if (error) Alert.alert('Couldn’t cancel', niceError(error)); else load();
      } },
    ]);
  }

  const item = (b: B, canCancel: boolean) => (
    <Card key={b.id}>
      <Row style={{ justifyContent: 'space-between' }}>
        <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.deep, flex: 1 }}>{when(b)}</Text>
        <Pill text={STATUS_LABEL[b.status] ?? b.status} color={statusColour(b.status)} />
      </Row>
      <P muted style={{ marginTop: 6 }}>
        {SERVICE_LABEL[b.service] ?? b.service} · {b.duration_minutes} min{b.town ? ` · ${b.town}` : ''} · {b.reference}
      </P>
      <P style={{ marginTop: 4 }}>{b.interpreter_name ? `Interpreter: ${b.interpreter_name}` : 'Interpreter not yet assigned'}</P>
      {canCancel && ['requested', 'offered', 'confirmed', 'unfilled'].includes(b.status) && b.service !== 'on_demand'
        ? <Button title="Change booking" kind="ghost" onPress={() => router.push(`/amend/${b.id}`)} style={{ marginTop: 12 }} /> : null}
      {canCancel ? <Button title="Cancel booking" kind="ghost" onPress={() => cancel(b)} style={{ marginTop: 8 }} /> : null}
    </Card>
  );

  return (
    <Screen refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }}>
      <H1>Bookings</H1>
      {rows === null ? <Loading /> : (
        <>
          <H2>Upcoming</H2>
          {upcoming.length ? upcoming.map((b) => item(b, true)) : <Empty text="No upcoming bookings." />}
          <H2>Past and cancelled</H2>
          {past.length ? past.slice(0, 30).map((b) => item(b, false)) : <Empty text="Nothing here yet." />}
        </>
      )}
    </Screen>
  );
}
