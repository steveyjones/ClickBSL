import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';
import { Button, Card, Empty, H1, H2, P, Pill, Row, Screen } from '@/components/ui';
import { MODE_LABEL, SERVICE_LABEL, STATUS_LABEL, when } from '@/lib/format';
import { fullName } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

/** A pocket ops view for staff: who's online, live calls, bookings that still need cover. */
export default function Board() {
  const [stats, setStats] = useState<any>(null);
  const [calls, setCalls] = useState<any[]>([]);
  const [online, setOnline] = useState<any[]>([]);
  const [cover, setCover] = useState<any[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    const in14 = new Date(Date.now() + 14 * 86400000).toISOString();
    const [st, c, o, b] = await Promise.all([
      supabase.from('live_board').select('*').maybeSingle(),
      supabase.from('calls').select('id,mode,status,client_name,queued_at,started_at').in('status', ['waiting', 'active']).order('queued_at'),
      supabase.from('people').select('id,first_name,last_name,last_seen').contains('roles', ['interpreter']).eq('on_demand_online', true),
      supabase.from('bookings').select('id,reference,service,status,starts_at,start_date,start_time,client_name,town')
        .in('status', ['requested', 'offered', 'unfilled']).lte('starts_at', in14).order('starts_at').limit(30),
    ]);
    setStats(st.data); setCalls(c.data ?? []); setOnline(o.data ?? []); setCover(b.data ?? []);
  }, []);
  useFocusEffect(useCallback(() => { load(); }, [load]));
  useEffect(() => {
    const ch = supabase.channel('ops-calls').on('postgres_changes', { event: '*', schema: 'public', table: 'calls' }, () => load()).subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [load]);

  const tile = (n: any, l: string, colour = C.blue) => (
    <Card style={st.tile}><Text style={[st.num, { color: colour }]}>{n ?? '–'}</Text><Text style={st.lbl}>{l}</Text></Card>
  );

  return (
    <Screen refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }}>
      <H1>Ops</H1>
      <View style={st.grid}>
        {tile(stats?.interpreters_online, 'interpreters online', C.good)}
        {tile(stats?.calls_waiting, 'calls waiting', stats?.calls_waiting ? C.pink : C.blue)}
        {tile(stats?.calls_active, 'calls live')}
        {tile(stats?.minutes_today, 'minutes today')}
      </View>

      <H2>Live calls</H2>
      {calls.length ? calls.map((c) => (
        <Card key={c.id} accent={c.status === 'waiting' ? C.pink : C.good}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={st.name}>{c.client_name || 'Client'}</Text>
            <Pill text={c.status === 'waiting' ? 'Waiting' : 'Live'} color={c.status === 'waiting' ? C.pink : C.good} />
          </Row>
          <P muted>{MODE_LABEL[c.mode] ?? c.mode} · since {new Date(c.started_at ?? c.queued_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</P>
        </Card>
      )) : <Empty text="No calls right now." />}

      <H2>Online interpreters</H2>
      {online.length ? <Card>{online.map((p) => <P key={p.id}>● {fullName(p)}</P>)}</Card> : <Empty text="Nobody online." />}

      <H2>Needs cover (next 14 days)</H2>
      {cover.length ? cover.map((b) => (
        <Card key={b.id} accent={b.status === 'unfilled' ? C.warn : C.blue}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={st.name}>{when(b)}</Text>
            <Pill text={STATUS_LABEL[b.status] ?? b.status} color={b.status === 'unfilled' ? C.warn : C.blue} />
          </Row>
          <P muted>{b.client_name} · {SERVICE_LABEL[b.service] ?? b.service}{b.town ? ` · ${b.town}` : ''} · {b.reference}</P>
        </Card>
      )) : <Empty text="Everything is covered." />}

      <Button title="Open the full Bookings portal" kind="ghost" style={{ marginTop: 16 }}
        onPress={() => Linking.openURL('https://link.clickmovements.com/preview/RbgpmRzXmhmXUh2GkwZO')} />
    </Screen>
  );
}

const st = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 10 },
  tile: { width: '48%', alignItems: 'center', paddingVertical: 16, marginBottom: 0 },
  num: { fontFamily: F.heavy, fontSize: 26 },
  lbl: { fontSize: 13, color: C.muted, marginTop: 2, textAlign: 'center' },
  name: { fontFamily: F.bold, fontSize: 16, color: C.deep, flex: 1 },
});
