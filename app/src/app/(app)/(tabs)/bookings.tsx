import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Text } from 'react-native';
import { Button, Card, Empty, H1, H2, Loading, P, Pill, Row, Screen } from '@/components/ui';
import { SERVICE_LABEL, STATUS_LABEL, when } from '@/lib/format';
import { useSession } from '@/lib/session';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

type B = { id: string; reference: string; service: string; status: string; starts_at: string | null; start_date: string | null; start_time: string | null;
  duration_minutes: number; interpreter_name: string | null; town: string | null; platform: string | null;
  series_id: string | null; series_index: number | null; repeats: string };

const REPEAT: Record<string, string> = { weekly: 'Weekly', fortnightly: 'Every two weeks', monthly: 'Monthly' };
const DONE = ['cancelled', 'in_progress', 'completed', 'timesheet_in', 'invoiced', 'paid'];

const statusColour = (s: string) => (['confirmed', 'completed', 'paid', 'invoiced'].includes(s) ? C.good : s === 'cancelled' ? C.muted : ['unfilled'].includes(s) ? C.warn : C.blue);

export default function Bookings() {
  const { person } = useSession();
  const router = useRouter();
  const [rows, setRows] = useState<B[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!person) return;
    const { data } = await supabase.from('bookings')
      .select('id,reference,service,status,starts_at,start_date,start_time,duration_minutes,interpreter_name,town,platform,series_id,series_index,repeats')
      .or(`client_id.eq.${person.id},booker_id.eq.${person.id}`).order('starts_at', { ascending: false }).limit(100);
    setRows((data as B[]) ?? []);
  }, [person]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const now = Date.now();
  const upcoming = (rows ?? []).filter((b) => b.starts_at && new Date(b.starts_at).getTime() >= now && b.status !== 'cancelled').reverse();
  const past = (rows ?? []).filter((b) => !upcoming.includes(b));

  function cancel(b: B) {
    const later = b.series_id ? (rows ?? []).filter((x) => x.series_id === b.series_id && (x.series_index ?? 0) >= (b.series_index ?? 0) && !DONE.includes(x.status)).length : 0;
    Alert.alert(b.series_id ? 'Cancel this session?' : 'Cancel this booking?',
      `${when(b)} · ${b.reference}\n\n${b.series_id ? 'This is part of a repeating booking. ' : ''}Cancelling with less than 48 hours’ notice may be charged.`, [
      { text: 'Keep it', style: 'cancel' },
      { text: b.series_id ? 'Cancel just this one' : 'Cancel booking', style: 'destructive', onPress: async () => {
        const { error } = await supabase.rpc('cancel_booking', { p_booking: b.id, p_reason: 'Cancelled in app' });
        if (error) Alert.alert('Couldn’t cancel', niceError(error)); else load();
      } },
      ...(later > 1 ? [{ text: `Cancel this and the ${later - 1} after it`, style: 'destructive' as const, onPress: async () => {
        const { error } = await supabase.rpc('cancel_series', { p_booking: b.id, p_reason: 'Cancelled in app' });
        if (error) Alert.alert('Couldn’t cancel', niceError(error)); else load();
      } }] : []),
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
      {b.series_id ? <P muted style={{ marginTop: 2 }}>{REPEAT[b.repeats] ?? 'Repeats'}{b.series_index ? ` · session ${b.series_index}` : ''}</P> : null}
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
