import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, Switch, Text, View } from 'react-native';
import { Button, Card, Empty, H1, H2, P, Pill, Row, Screen } from '@/components/ui';
import { MODE_LABEL, mins } from '@/lib/format';
import { useSession } from '@/lib/session';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

type Call = { id: string; mode: string; support_type?: string | null; client_name: string | null; queued_at: string; status: string; started_at: string | null; billed_minutes: number | null; note: string | null };

/** The interpreter's ClickBSL live dashboard: go online, see who's waiting, take calls. */
export default function Live() {
  const { person, refresh } = useSession();
  const router = useRouter();
  const [online, setOnline] = useState(!!person?.on_demand_online);
  const [queue, setQueue] = useState<Call[]>([]);
  const [mine, setMine] = useState<Call[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [, tick] = useState(0);

  useEffect(() => setOnline(!!person?.on_demand_online), [person?.on_demand_online]);

  const load = useCallback(async () => {
    if (!person) return;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const [q, m] = await Promise.all([
      supabase.from('calls').select('id,mode,support_type,client_name,queued_at,status,started_at,billed_minutes,note').eq('status', 'waiting').order('queued_at'),
      supabase.from('calls').select('id,mode,client_name,queued_at,status,started_at,billed_minutes,note')
        .eq('interpreter_id', person.id).gte('queued_at', today.toISOString()).order('queued_at', { ascending: false }),
    ]);
    const can = person.professions?.length ? person.professions : ['interpreter'];
    setQueue(((q.data as Call[]) ?? []).filter((c) => can.includes((c.support_type as any) || 'interpreter')));
    setMine((m.data as Call[]) ?? []);
  }, [person]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  // Live updates while this screen is open, plus a slow poll as a safety net.
  useEffect(() => {
    const ch = supabase.channel('calls-live').on('postgres_changes', { event: '*', schema: 'public', table: 'calls' }, () => load()).subscribe();
    const poll = setInterval(() => { load(); tick((t) => t + 1); }, 15000);
    return () => { supabase.removeChannel(ch); clearInterval(poll); };
  }, [load]);

  async function toggle(v: boolean) {
    setOnline(v);
    const { error } = await supabase.rpc('set_online', { p_online: v });
    if (error) { setOnline(!v); Alert.alert('Couldn’t change status', niceError(error)); return; }
    await refresh(); load();
  }

  async function take(c: Call) {
    setBusy(c.id);
    const { error } = await supabase.rpc('accept_call', { p_call: c.id });
    setBusy(null);
    if (error) { Alert.alert('Call taken', niceError(error)); load(); return; }
    router.push({ pathname: '/call/[id]', params: { id: c.id } });
  }

  const active = mine.find((c) => c.status === 'active');
  const done = mine.filter((c) => c.status === 'ended');
  const minutesToday = done.reduce((t, c) => t + (c.billed_minutes ?? 0), 0);
  const waitFor = (iso: string) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));

  return (
    <Screen>
      <H1>Live dashboard</H1>
      <View style={[st.status, { backgroundColor: online ? C.good : C.deep }]}>
        <View style={{ flex: 1 }}>
          <Text style={st.statusTitle}>{online ? 'You’re online' : 'You’re offline'}</Text>
          <Text style={st.statusSub}>{online ? 'Clients can reach you for on-demand calls.' : 'Go online to take on-demand calls.'}</Text>
        </View>
        <Switch value={online} onValueChange={toggle} accessibilityLabel="Online for on-demand calls"
          trackColor={{ true: '#7ee2a8', false: '#5b6577' }} thumbColor="#fff" />
      </View>

      <Row style={{ gap: 12 }}>
        <Card style={st.stat}><Text style={st.statNum}>{done.length}</Text><Text style={st.statLbl}>calls today</Text></Card>
        <Card style={st.stat}><Text style={st.statNum}>{mins(minutesToday)}</Text><Text style={st.statLbl}>interpreted</Text></Card>
        <Card style={st.stat}><Text style={st.statNum}>{queue.length}</Text><Text style={st.statLbl}>waiting</Text></Card>
      </Row>

      {active ? (
        <Card accent={C.pink}>
          <P>You’re on a call with {active.client_name || 'a client'}.</P>
          <Button title="Return to call" kind="pink" style={{ marginTop: 10 }} onPress={() => router.push({ pathname: '/call/[id]', params: { id: active.id } })} />
        </Card>
      ) : null}

      <H2>Waiting now</H2>
      {!online ? <Empty text="Go online to see clients waiting." /> : queue.length === 0 ? <Empty text="Nobody waiting. We’ll alert you when someone calls." /> : queue.map((c) => (
        <Card key={c.id} accent={C.pink}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={st.name}>{c.client_name || 'Client'}</Text>
            <Pill text={`${c.support_type === 'csw' ? 'CSW · ' : ''}${MODE_LABEL[c.mode] ?? c.mode}`} color={C.pink} />
          </Row>
          <P muted style={{ marginTop: 4 }}>Waiting {Math.floor(waitFor(c.queued_at) / 60)}m {waitFor(c.queued_at) % 60}s{c.note ? ` · ${c.note}` : ''}</P>
          <Button title="Take this call" big busy={busy === c.id} disabled={!!active} onPress={() => take(c)} style={{ marginTop: 12 }} />
        </Card>
      ))}

      <H2>Today’s calls</H2>
      {done.length ? done.map((c) => (
        <Card key={c.id}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={st.name}>{c.client_name || 'Client'}</Text>
            <Text style={{ fontFamily: F.bold, color: C.blue }}>{mins(c.billed_minutes)}</Text>
          </Row>
          <P muted>{MODE_LABEL[c.mode] ?? c.mode} · {c.started_at ? new Date(c.started_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : ''}</P>
        </Card>
      )) : <Empty text="No calls yet today." />}
    </Screen>
  );
}

const st = StyleSheet.create({
  status: { flexDirection: 'row', alignItems: 'center', borderRadius: 18, padding: 18, marginVertical: 14, gap: 12 },
  statusTitle: { fontFamily: F.heavy, fontSize: 20, color: '#fff' },
  statusSub: { color: '#e6edf7', fontSize: 14, marginTop: 2 },
  stat: { flex: 1, alignItems: 'center', paddingVertical: 14 },
  statNum: { fontFamily: F.heavy, fontSize: 22, color: C.blue },
  statLbl: { fontSize: 12, color: C.muted, marginTop: 2 },
  name: { fontFamily: F.bold, fontSize: 17, color: C.deep },
});
