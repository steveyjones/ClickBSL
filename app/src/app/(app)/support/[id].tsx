import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, PermissionsAndroid, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { Button } from '@/components/ui';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

type Req = { id: string; status: string; topic: string | null; created_at: string };
type Room = { url: string; token: string } | { stub: true } | null;
const fmt = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

/** A live BSL video call with the ClickBSL team: waiting → video (Daily, in the app) → done. */
export default function SupportCall() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [req, setReq] = useState<Req | null>(null);
  const [room, setRoom] = useState<Room>(null);
  const [roomErr, setRoomErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [waitLimit, setWaitLimit] = useState(180);
  const fetching = useRef(false);

  const load = useCallback(async () => {
    const { data } = await supabase.from('support_requests').select('id,status,topic,created_at').eq('id', id).maybeSingle();
    if (data) setReq(data as Req);
  }, [id]);

  useEffect(() => {
    load();
    supabase.from('app_settings').select('value').eq('key', 'support').maybeSingle().then(({ data }) => { const w = (data?.value as any)?.wait_seconds; if (w) setWaitLimit(Number(w)); });
    const ch = supabase.channel(`support-${id}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'support_requests', filter: `id=eq.${id}` }, (p) => setReq((r) => ({ ...(r as Req), ...(p.new as Req) })))
      .subscribe();
    const poll = setInterval(load, 4000);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { supabase.removeChannel(ch); clearInterval(poll); clearInterval(clock); };
  }, [id, load]);

  useEffect(() => {
    if (req?.status !== 'answered' || room || fetching.current) return;
    fetching.current = true;
    (async () => {
      if (Platform.OS === 'android') await PermissionsAndroid.requestMultiple([PermissionsAndroid.PERMISSIONS.CAMERA, PermissionsAndroid.PERMISSIONS.RECORD_AUDIO]);
      const { data, error } = await supabase.functions.invoke('support-room', { body: { request_id: id } });
      if (error || data?.error) { setRoomErr(niceError(error ?? data.error)); fetching.current = false; return; }
      setRoom(data as Room);
    })();
  }, [req?.status, id, room]);

  async function stop() {
    await supabase.rpc('support_stop_waiting', { p_id: id });
    router.back();
  }

  if (!req) return <SafeAreaView style={st.dark}><ActivityIndicator color="#fff" size="large" /></SafeAreaView>;
  const waited = Math.max(0, Math.round((now - new Date(req.created_at).getTime()) / 1000));

  if (req.status === 'waiting') {
    const late = waited >= waitLimit;
    return (
      <SafeAreaView style={st.dark}>
        <View style={st.center}>
          <View style={st.pulse}><Text style={{ fontSize: 54 }}>🤟</Text></View>
          <Text style={st.big}>{late ? 'Sorry, everyone’s busy' : 'Connecting you to the team'}</Text>
          <Text style={st.sub}>Waiting {fmt(waited)}</Text>
          <Text style={[st.sub, { marginTop: 18, maxWidth: 300 }]}>
            {late ? 'Nobody has answered yet. Keep waiting, or send us a BSL video and we’ll get back to you.' : 'The video opens here as soon as someone answers.'}
          </Text>
        </View>
        {late ? <Button title="Send a BSL video instead" kind="pink" onPress={async () => { await supabase.rpc('support_stop_waiting', { p_id: id }); router.replace('/help'); }} style={{ marginHorizontal: 20, marginBottom: 10 }} /> : null}
        <Button title="Stop waiting" kind="danger" onPress={() => Alert.alert('Stop waiting?', undefined, [{ text: 'Keep waiting', style: 'cancel' }, { text: 'Stop', style: 'destructive', onPress: stop }])} style={{ marginHorizontal: 20, marginBottom: 20 }} />
      </SafeAreaView>
    );
  }

  if (req.status !== 'answered') {
    return (
      <SafeAreaView style={st.dark}>
        <View style={st.center}>
          <Text style={st.big}>{req.status === 'closed' ? 'Call ended' : 'Request stopped'}</Text>
          <Text style={[st.sub, { marginTop: 12 }]}>Thanks for getting in touch with ClickBSL.</Text>
        </View>
        <Button title="Done" onPress={() => router.back()} style={{ margin: 20 }} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={st.dark} edges={['top', 'bottom']}>
      <View style={st.bar}>
        <Text style={[st.barTitle, { flex: 1 }]}>BSL video support</Text>
        <Pressable onPress={() => router.back()} accessibilityRole="button" accessibilityLabel="Leave call" style={st.endBtn}><Text style={st.endTxt}>Leave</Text></Pressable>
      </View>
      {roomErr ? (
        <View style={st.center}><Text style={st.big}>Video couldn’t start</Text><Text style={st.sub}>{roomErr}</Text>
          <Button title="Try again" onPress={() => setRoomErr(null)} style={{ marginTop: 20, alignSelf: 'stretch', marginHorizontal: 30 }} /></View>
      ) : !room ? (
        <View style={st.center}><ActivityIndicator color="#fff" size="large" /><Text style={st.sub}>Connecting video…</Text></View>
      ) : 'stub' in room ? (
        <View style={st.center}><Text style={st.big}>You’re connected</Text>
          <Text style={[st.sub, { maxWidth: 300 }]}>Test mode: video switches on once the Daily account is added.</Text></View>
      ) : (
        <WebView source={{ uri: `${room.url}?t=${room.token}` }} style={{ flex: 1, backgroundColor: '#000' }} allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false} mediaCapturePermissionGrantType="grant" javaScriptEnabled domStorageEnabled originWhitelist={['https://*']} />
      )}
    </SafeAreaView>
  );
}

const st = StyleSheet.create({
  dark: { flex: 1, backgroundColor: C.deep },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  big: { fontFamily: F.heavy, fontSize: 26, color: '#fff', textAlign: 'center' },
  sub: { fontSize: 16, color: '#c9d6ea', textAlign: 'center', marginTop: 8, lineHeight: 22 },
  pulse: { width: 120, height: 120, borderRadius: 60, backgroundColor: C.pink, alignItems: 'center', justifyContent: 'center', marginBottom: 28 },
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10, backgroundColor: C.deep },
  barTitle: { fontFamily: F.bold, color: '#fff', fontSize: 17 },
  endBtn: { backgroundColor: C.bad, borderRadius: 999, paddingHorizontal: 22, paddingVertical: 10 },
  endTxt: { fontFamily: F.bold, color: '#fff', fontSize: 16 },
});
