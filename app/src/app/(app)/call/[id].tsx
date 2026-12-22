import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, PermissionsAndroid, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { Button } from '@/components/ui';
import { MODE_LABEL, prettyNumber } from '@/lib/format';
import { useSession } from '@/lib/session';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

type Call = { id: string; status: string; mode: string; client_id: string; interpreter_id: string | null; client_name: string | null;
  queued_at: string; started_at: string | null; billed_minutes: number | null;
  dial_number: string | null; dial_label: string | null; dial_status: string | null; dial_error: string | null; dial_test: boolean;
  dial_answered_at: string | null; phone_minutes: number | null };
type Room = { url: string; token: string } | { stub: true } | null;

const fmt = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

/**
 * One screen for both sides of an on-demand call.
 * waiting → "finding an interpreter" (client) · active → video · ended/cancelled → summary.
 * Video runs Daily's call UI in a web view; until the Daily key is set, it shows a test-mode screen.
 */
export default function CallScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { person } = useSession();
  const [call, setCall] = useState<Call | null>(null);
  const [room, setRoom] = useState<Room>(null);
  const [roomErr, setRoomErr] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [ending, setEnding] = useState(false);
  const fetchingRoom = useRef(false);

  const load = useCallback(async () => {
    const { data } = await supabase.from('calls')
      .select('id,status,mode,client_id,interpreter_id,client_name,queued_at,started_at,billed_minutes,dial_number,dial_label,dial_status,dial_error,dial_test,dial_answered_at,phone_minutes').eq('id', id).maybeSingle();
    if (data) setCall(data as Call);
  }, [id]);

  useEffect(() => {
    load();
    const ch = supabase.channel(`call-${id}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'calls', filter: `id=eq.${id}` }, (p) => setCall((c) => ({ ...(c as Call), ...(p.new as Call) })))
      .subscribe();
    const poll = setInterval(load, 5000); // safety net if realtime drops
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { supabase.removeChannel(ch); clearInterval(poll); clearInterval(clock); };
  }, [id, load]);

  // Once the call is live, get the video room (asking for camera/mic first on Android).
  useEffect(() => {
    if (call?.status !== 'active' || room || fetchingRoom.current) return;
    fetchingRoom.current = true;
    (async () => {
      if (Platform.OS === 'android') {
        await PermissionsAndroid.requestMultiple([PermissionsAndroid.PERMISSIONS.CAMERA, PermissionsAndroid.PERMISSIONS.RECORD_AUDIO]);
      }
      const { data, error } = await supabase.functions.invoke('video-room', { body: { call_id: id } });
      if (error || data?.error) { setRoomErr(niceError(error ?? data.error)); fetchingRoom.current = false; return; }
      setRoom(data as Room);
    })();
  }, [call?.status, id, room]);

  async function end() {
    setEnding(true);
    const { error } = await supabase.rpc('end_call', { p_call: id });
    setEnding(false);
    if (error) Alert.alert('Couldn’t end the call', niceError(error)); else load();
  }

  function confirmEnd() {
    Alert.alert(call?.status === 'waiting' ? 'Stop waiting?' : 'End the call?', undefined, [
      { text: 'Keep going', style: 'cancel' },
      { text: call?.status === 'waiting' ? 'Cancel request' : 'End call', style: 'destructive', onPress: end },
    ]);
  }

  if (!call) return <SafeAreaView style={st.dark}><ActivityIndicator color="#fff" size="large" /></SafeAreaView>;

  const isInterpreter = call.interpreter_id === person?.id;
  const mode = MODE_LABEL[call.mode] ?? call.mode;
  const elapsed = Math.max(0, Math.round((now - new Date(call.started_at ?? call.queued_at).getTime()) / 1000));

  // ── Waiting for an interpreter ──
  if (call.status === 'waiting') {
    return (
      <SafeAreaView style={st.dark}>
        <View style={st.center}>
          <View style={st.pulse}><Text style={st.pulseGlyph}>✋</Text></View>
          <Text style={st.big}>Finding your interpreter</Text>
          {call.dial_number ? <Text style={st.sub}>They’ll ring {call.dial_label || prettyNumber(call.dial_number)} for you</Text> : null}
          <Text style={st.sub}>{mode} · waiting {fmt(elapsed)}</Text>
          <Text style={[st.sub, { marginTop: 18, maxWidth: 300 }]}>
            {elapsed > 180 ? 'Our interpreters are busy right now. Please keep waiting, or cancel and book a time instead.' : 'Interpreters have been alerted. This usually takes under a minute.'}
          </Text>
        </View>
        <Button title="Cancel" kind="danger" busy={ending} onPress={confirmEnd} style={{ margin: 20 }} />
      </SafeAreaView>
    );
  }

  // ── Finished ──
  if (call.status !== 'active') {
    return (
      <SafeAreaView style={st.dark}>
        <View style={st.center}>
          <Text style={st.big}>{call.status === 'ended' ? 'Call ended' : 'Request cancelled'}</Text>
          {call.status === 'ended' ? <Text style={st.sub}>{call.billed_minutes ?? 0} minute{call.billed_minutes === 1 ? '' : 's'} · {mode}</Text> : null}
          {call.status === 'ended' && call.phone_minutes ? <Text style={st.sub}>Phone call{call.dial_label ? ` to ${call.dial_label}` : ''}: {call.phone_minutes} min</Text> : null}
          <Text style={[st.sub, { marginTop: 12 }]}>Thank you for using ClickBSL.</Text>
        </View>
        <Button title="Done" onPress={() => router.back()} style={{ margin: 20 }} />
      </SafeAreaView>
    );
  }

  // ── Live call ──
  const header = (
    <View style={st.bar}>
      <View style={{ flex: 1 }}>
        <Text style={st.barTitle}>{isInterpreter ? (call.client_name || 'Client') : 'Your interpreter'}</Text>
        <Text style={st.barSub}>{mode} · {fmt(elapsed)}</Text>
      </View>
      <Pressable onPress={confirmEnd} accessibilityRole="button" accessibilityLabel="End call" style={st.endBtn}>
        <Text style={st.endTxt}>{ending ? '…' : 'End'}</Text>
      </Pressable>
    </View>
  );

  return (
    <SafeAreaView style={st.dark} edges={['top', 'bottom']}>
      {header}
      {call.mode === 'call' ? <PhoneBar call={call} isInterpreter={isInterpreter} now={now} onChange={load} /> : null}
      {roomErr ? (
        <View style={st.center}>
          <Text style={st.big}>Video couldn’t start</Text>
          <Text style={st.sub}>{roomErr}</Text>
          <Button title="Try again" onPress={() => { setRoomErr(null); }} style={{ marginTop: 20, alignSelf: 'stretch', marginHorizontal: 30 }} />
        </View>
      ) : !room ? (
        <View style={st.center}><ActivityIndicator color="#fff" size="large" /><Text style={st.sub}>Connecting video…</Text></View>
      ) : 'stub' in room ? (
        <View style={st.center}>
          <Text style={st.big}>You’re connected</Text>
          <Text style={[st.sub, { maxWidth: 300 }]}>Test mode: video switches on once the Daily account is added. Everything else (queue, timing, minutes) is live.</Text>
          <Text style={[st.big, { fontSize: 44, marginTop: 24 }]}>{fmt(elapsed)}</Text>
        </View>
      ) : (
        <WebView
          source={{ uri: `${room.url}?t=${room.token}` }}
          style={{ flex: 1, backgroundColor: '#000' }}
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          mediaCapturePermissionGrantType="grant"
          javaScriptEnabled
          domStorageEnabled
          originWhitelist={['https://*']}
        />
      )}
    </SafeAreaView>
  );
}

const DIAL_TEXT: Record<string, string> = { dialing: 'Dialling…', ringing: 'Ringing…', answered: 'Connected', ended: 'Phone call ended', failed: 'Didn’t connect' };

/**
 * Video relay phone line. The interpreter rings the number from ClickBSL's UK number and the hearing
 * person joins the video call by voice. The client sees what's happening to the phone.
 */
function PhoneBar({ call, isInterpreter, now, onChange }: { call: Call; isInterpreter: boolean; now: number; onChange: () => void }) {
  const [number, setNumber] = useState(call.dial_number ? prettyNumber(call.dial_number) : '');
  const [busy, setBusy] = useState(false);
  const live = ['dialing', 'ringing', 'answered'].includes(call.dial_status ?? '');
  const who = call.dial_label || (call.dial_number ? prettyNumber(call.dial_number) : 'the phone');
  const secs = call.dial_status === 'answered' && call.dial_answered_at ? Math.max(0, Math.round((now - new Date(call.dial_answered_at).getTime()) / 1000)) : null;
  const status = call.dial_status ? `${DIAL_TEXT[call.dial_status] ?? call.dial_status}${secs !== null ? ` · ${fmt(secs)}` : ''}` : null;

  async function act(action: 'start' | 'stop') {
    setBusy(true);
    const { data, error } = await supabase.functions.invoke('vrs-dial', { body: { action, call_id: call.id, number: action === 'start' ? number : undefined } });
    setBusy(false);
    if (error || data?.error) {
      let msg = data?.error;
      if (!msg && error && 'context' in error) { try { msg = (await (error as any).context.json()).error; } catch { /* keep generic */ } }
      Alert.alert(action === 'start' ? 'Couldn’t ring' : 'Couldn’t hang up', msg ?? niceError(error));
    }
    onChange();
  }

  if (!isInterpreter) {
    if (!call.dial_status && !call.dial_number) return null;
    return (
      <View style={st.phone}>
        <Text style={st.phoneIcon}>📞</Text>
        <Text style={st.phoneTxt} numberOfLines={2}>
          {call.dial_status ? `${who}: ${status}` : `Your interpreter will ring ${who}`}{call.dial_status === 'failed' && call.dial_error ? ` · ${call.dial_error}` : ''}
        </Text>
      </View>
    );
  }

  return (
    <View>
    <View style={st.vrsTag}>
      <Text style={st.vrsTagTxt}>VRS PHONE CALL</Text>
      <Text style={st.vrsHint} numberOfLines={2}>{live ? 'Sign to the client, speak to the hearing person.' : 'Greet the client, then tap Dial. Introduce it as a relay call.'}</Text>
    </View>
    <View style={st.phone}>
      <Text style={st.phoneIcon}>📞</Text>
      {live ? (
        <Text style={st.phoneTxt} numberOfLines={2}>{who}: {status}{call.dial_test ? ' (test, no real call)' : ''}</Text>
      ) : (
        <View style={{ flex: 1 }}>
          {call.dial_label ? <Text style={st.phoneLbl}>{call.dial_label}</Text> : null}
          <TextInput value={number} onChangeText={setNumber} placeholder="Number to ring" placeholderTextColor="#8fa3c2"
            keyboardType="phone-pad" style={st.phoneInput} accessibilityLabel="Number to ring" />
          {call.dial_status ? <Text style={st.phoneErr}>{status}{call.dial_error ? ` · ${call.dial_error}` : ''}</Text> : null}
        </View>
      )}
      <Pressable onPress={() => act(live ? 'stop' : 'start')} disabled={busy || (!live && !number.trim())} accessibilityRole="button"
        accessibilityLabel={live ? 'Hang up the phone' : 'Dial'} style={[st.dialBtn, { backgroundColor: live ? C.bad : C.good, opacity: busy ? 0.6 : 1 }]}>
        <Text style={st.endTxt}>{busy ? '…' : live ? 'Hang up' : call.dial_status ? 'Redial' : 'Dial'}</Text>
      </Pressable>
    </View>
    </View>
  );
}

const st = StyleSheet.create({
  phone: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#0b2a5c', paddingHorizontal: 16, paddingVertical: 10 },
  phoneIcon: { fontSize: 20 },
  vrsTag: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: C.pink, paddingHorizontal: 16, paddingVertical: 6 },
  vrsTagTxt: { color: '#fff', fontFamily: F.heavy, fontSize: 13, letterSpacing: 0.5 },
  vrsHint: { flex: 1, color: '#fff', fontSize: 12 },
  phoneTxt: { flex: 1, color: '#fff', fontFamily: F.bold, fontSize: 15 },
  phoneLbl: { color: '#c9d6ea', fontSize: 12, marginBottom: 2 },
  phoneInput: { backgroundColor: '#fff', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 8, fontSize: 17, fontFamily: F.bold, color: C.deep },
  phoneErr: { color: '#ffd2d2', fontSize: 12, marginTop: 4 },
  dialBtn: { borderRadius: 999, paddingHorizontal: 20, paddingVertical: 10 },
  dark: { flex: 1, backgroundColor: C.deep },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  big: { fontFamily: F.heavy, fontSize: 26, color: '#fff', textAlign: 'center' },
  sub: { fontSize: 16, color: '#c9d6ea', textAlign: 'center', marginTop: 8, lineHeight: 22 },
  pulse: { width: 120, height: 120, borderRadius: 60, backgroundColor: C.pink, alignItems: 'center', justifyContent: 'center', marginBottom: 28 },
  pulseGlyph: { fontSize: 54 },
  bar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10, backgroundColor: C.deep },
  barTitle: { fontFamily: F.bold, color: '#fff', fontSize: 17 },
  barSub: { color: '#c9d6ea', fontSize: 13, marginTop: 2 },
  endBtn: { backgroundColor: C.bad, borderRadius: 999, paddingHorizontal: 22, paddingVertical: 10 },
  endTxt: { fontFamily: F.bold, color: '#fff', fontSize: 16 },
});
