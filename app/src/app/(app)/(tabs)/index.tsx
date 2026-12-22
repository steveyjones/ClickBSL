import { Redirect, useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { Card, H2, Logo, P, Pill, Row, Screen } from '@/components/ui';
import { Emergency999 } from '@/components/Emergency';
import { MODE_LABEL, SERVICE_LABEL, mins, when } from '@/lib/format';
import { useSession } from '@/lib/session';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

const SERVICES = [
  { mode: 'call', title: 'Call', blurb: 'An interpreter rings a phone number for you', icon: require('../../../../assets/icons/call.png') },
  { mode: 'meet', title: 'Meet', blurb: 'Interpreter for someone in the room with you', icon: require('../../../../assets/icons/meet.png') },
  { mode: 'read_write', title: 'Read & write', blurb: 'Help with a letter, form or email', icon: require('../../../../assets/icons/read-write.png') },
  { mode: 'tech', title: 'Tech', blurb: 'Help with a device or app', icon: require('../../../../assets/icons/tech.png') },
] as const;

type Funding = { id: string; funding_type: string; minutes_remaining: number | null; amount_remaining: number | null; status: string; services_allowed: string[] | null };

export default function Home() {
  const { person, isClient, isInterpreter } = useSession();
  const router = useRouter();
  const [funding, setFunding] = useState<Funding[]>([]);
  const [next, setNext] = useState<any | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [support, setSupport] = useState<'interpreter' | 'csw'>('interpreter');
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!person) return;
    const [f, b] = await Promise.all([
      supabase.from('funding_accounts').select('id,funding_type,minutes_remaining,amount_remaining,status,services_allowed').eq('holder_id', person.id),
      supabase.from('my_bookings').select('id,reference,service,status,starts_at,start_date,start_time,interpreter_name')
        .or(`client_id.eq.${person.id},booker_id.eq.${person.id}`).gte('starts_at', new Date().toISOString())
        .not('status', 'eq', 'cancelled').order('starts_at').limit(1),
    ]);
    setFunding((f.data as Funding[]) ?? []);
    setNext(b.data?.[0] ?? null);
  }, [person]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  if (!isClient && isInterpreter) return <Redirect href="/live" />;

  const onDemand = funding.filter((f) => (f.services_allowed ?? []).includes('on_demand') && ['active', 'low'].includes(f.status));
  const minutesLeft = onDemand.reduce((t, f) => t + (f.minutes_remaining ?? 0), 0);

  async function connect(mode: string) {
    setBusy(mode);
    const { data, error } = await supabase.rpc('request_call', { p_mode: mode, p_support: support });
    setBusy(null);
    if (error) { Alert.alert('Can’t connect yet', niceError(error)); return; }
    router.push({ pathname: '/call/[id]', params: { id: String(data) } });
  }

  return (
    <Screen refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }}>
      <Logo height={32} />
      <Text style={st.hello}>Hi {person?.first_name || 'there'}</Text>
      <Emergency999 />

      <View style={st.hero}>
        <Text style={st.heroTitle}>Connect to {support === 'csw' ? 'a CSW' : 'an interpreter'} now</Text>
        <Text style={st.heroSub}>
          {onDemand.length ? `${mins(minutesLeft)} left · tap what you need below` : 'On-demand minutes appear here once your plan is set up'}
        </Text>
      </View>

      <View style={st.seg} accessibilityRole="radiogroup" accessibilityLabel="Who do you need?">
        {([['interpreter', 'BSL interpreter'], ['csw', 'CSW']] as const).map(([v, l]) => (
          <Pressable key={v} accessibilityRole="radio" accessibilityState={{ selected: support === v }} onPress={() => setSupport(v)}
            style={[st.segBtn, support === v && st.segOn]}>
            <Text style={[st.segTxt, support === v && { color: '#fff' }]}>{l}</Text>
          </Pressable>
        ))}
      </View>
      {support === 'csw' ? <P muted style={{ marginBottom: 10, fontSize: 14 }}>A Communication Support Worker helps with written English, emails, forms and meetings.</P> : null}

      <View style={st.grid}>
        {SERVICES.map((s) => (
          <Pressable
            key={s.mode}
            accessibilityRole="button"
            accessibilityLabel={`${s.title}. ${s.blurb}`}
            onPress={() => s.mode === 'call' ? router.push({ pathname: '/dial', params: { support } }) : connect(s.mode)}
            disabled={!!busy}
            style={({ pressed }) => [st.tile, pressed && { transform: [{ scale: 0.98 }] }, busy === s.mode && { opacity: 0.6 }]}
          >
            <Image source={s.icon} style={st.tileIcon} resizeMode="contain" />
            <Text style={st.tileTitle}>{busy === s.mode ? 'Connecting…' : s.title}</Text>
            <Text style={st.tileBlurb}>{s.blurb}</Text>
          </Pressable>
        ))}
      </View>

      <H2>Book ahead</H2>
      <Card accent={C.pink}>
        <P>Need an interpreter or CSW in person or by video at a set time?</P>
        <Pressable onPress={() => router.push('/book')} accessibilityRole="link">
          <Text style={st.link}>Book an interpreter →</Text>
        </Pressable>
      </Card>

      {next ? (
        <>
          <H2>Your next booking</H2>
          <Card>
            <Row style={{ justifyContent: 'space-between' }}>
              <Text style={st.strong}>{when(next)}</Text>
              <Pill text={SERVICE_LABEL[next.service] ?? next.service} />
            </Row>
            <P muted style={{ marginTop: 6 }}>{next.interpreter_name ? `With ${next.interpreter_name}` : 'We’re finding your interpreter'} · {next.reference}</P>
          </Card>
        </>
      ) : null}
      <P muted style={{ marginTop: 10, fontSize: 13 }}>Services: {Object.values(MODE_LABEL).join(' · ')}</P>
    </Screen>
  );
}

const st = StyleSheet.create({
  hello: { fontFamily: F.heavy, fontSize: 28, color: C.deep, marginTop: 18 },
  hero: { backgroundColor: C.blue, borderRadius: 20, padding: 18, marginTop: 14, marginBottom: 14 },
  heroTitle: { fontFamily: F.heavy, fontSize: 20, color: '#fff' },
  heroSub: { fontSize: 15, color: '#d6e4f5', marginTop: 4 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  seg: { flexDirection: 'row', backgroundColor: '#fff', borderRadius: 14, borderWidth: 1, borderColor: C.line, padding: 4, marginBottom: 10 },
  segBtn: { flex: 1, paddingVertical: 10, borderRadius: 10, alignItems: 'center' },
  segOn: { backgroundColor: C.blue },
  segTxt: { fontFamily: F.bold, fontSize: 15, color: C.deep },
  tile: {
    width: '47.5%', backgroundColor: '#fff', borderRadius: 18, padding: 16, minHeight: 150,
    borderWidth: 1, borderColor: C.line, borderTopWidth: 5, borderTopColor: C.pink,
  },
  tileIcon: { width: 44, height: 44 },
  tileTitle: { fontFamily: F.heavy, fontSize: 19, color: C.deep, marginTop: 8 },
  tileBlurb: { fontSize: 14, color: C.muted, marginTop: 4, lineHeight: 19 },
  link: { fontFamily: F.bold, color: C.blue, fontSize: 16, marginTop: 10 },
  strong: { fontFamily: F.bold, fontSize: 16, color: C.deep },
});
