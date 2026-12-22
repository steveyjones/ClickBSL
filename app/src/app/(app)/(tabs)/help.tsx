import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { VideoPick } from '@/components/VideoPick';
import { Button, Card, Choice, Field, H1, H2, Loading, P, Pill, Row, Screen } from '@/components/ui';
import { useSession } from '@/lib/session';
import { loadSupport, REPLY_BY, topicsOf, uploadVideo, type Agent, type SupportCfg, type Video } from '@/lib/support';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

type Step = 'topics' | 'how' | 'write' | 'sent';
type Reply = (typeof REPLY_BY)[number]['value'];

/**
 * Help & support: pick a topic, then sign to the team on a live video call (when someone is online for that topic),
 * send a BSL video, or write. Replaces the website's popup with Zoom/Teams links: everything stays in ClickBSL.
 */
export default function Help() {
  const { person } = useSession();
  const router = useRouter();
  const [cfg, setCfg] = useState<SupportCfg | null>(null);
  const [online, setOnline] = useState<Agent[]>([]);
  const [step, setStep] = useState<Step>('topics');
  const [topic, setTopic] = useState('other');
  const [mode, setMode] = useState<'video' | 'text'>('video');
  const [text, setText] = useState('');
  const [video, setVideo] = useState<Video | null>(null);
  const pref = person?.contact_preference === 'whatsapp_video' ? 'whatsapp' : (person?.contact_preference as Reply) || 'email';
  const [reply, setReply] = useState<Reply>(pref);
  const [busy, setBusy] = useState(false);
  const [mine, setMine] = useState<any[]>([]);

  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    const s = await loadSupport();
    setCfg(s.cfg); setOnline(s.online);
    if (person) {
      const { data } = await supabase.from('support_requests').select('id,kind,topic,status,message,video_path,created_at')
        .eq('person_id', person.id).neq('kind', 'feedback').order('created_at', { ascending: false }).limit(5);
      setMine(data ?? []);
    }
  }, [person]);
  useFocusEffect(useCallback(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t); }, [load]));

  if (!cfg) return <Screen><H1>Help & support</H1><Loading /></Screen>;
  const topics = topicsOf(cfg);
  const label = (k: string) => topics.find((t) => t.key === k)?.label ?? 'Something else';
  const who = (k?: string) => online.filter((a) => !k || (a.topics ?? []).includes(k));
  const reset = () => { setStep('topics'); setText(''); setVideo(null); };

  async function call() {
    setBusy(true);
    const { data, error } = await supabase.rpc('submit_support_request', { p: { kind: 'live_call', topic, source: 'app' } });
    setBusy(false);
    if (error) { Alert.alert('Couldn’t start the call', niceError(error)); return; }
    reset();
    router.push({ pathname: '/support/[id]', params: { id: String(data) } });
  }

  async function send() {
    if (!text.trim() && !video) { Alert.alert(mode === 'video' ? 'Add your BSL video' : 'Write your message', mode === 'video' ? 'Record or choose a video first.' : 'Tell us how we can help, or add a BSL video.'); return; }
    setBusy(true);
    try {
      const video_path = video ? await uploadVideo(video, 'sup') : null;
      const { error } = await supabase.rpc('submit_support_request', { p: { kind: 'message', topic, message: text, video_path, reply_by: reply, source: 'app' } });
      if (error) throw error;
      setStep('sent'); setText(''); setVideo(null); load();
    } catch (e) { Alert.alert('Not sent', niceError(e as any)); }
    setBusy(false);
  }

  return (
    <Screen refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }}>
      <Row style={{ justifyContent: 'space-between' }}>
        <H1>Help & support</H1>
        <Pill text={who().length ? '● Team online' : 'Team offline'} color={who().length ? C.good : C.muted} />
      </Row>

      {step === 'topics' ? (
        <>
          <P muted>What do you need help with? Sign to us on a video call, send a BSL video, or write.</P>
          <View style={{ marginTop: 14 }}>
            {topics.map((t) => (
              <Pressable key={t.key} accessibilityRole="button" onPress={() => { setTopic(t.key); setStep('how'); }} style={({ pressed }) => [st.topic, pressed && { opacity: 0.8 }]}>
                <Text style={st.topicTitle}>{t.label}</Text>
                {t.blurb ? <Text style={st.topicBlurb}>{t.blurb}</Text> : null}
                {who(t.key).length ? <Text style={st.live}>● Someone can sign with you now</Text> : null}
              </Pressable>
            ))}
          </View>
          {cfg.hours_note ? <P muted style={{ fontSize: 14, marginTop: 6 }}>{cfg.hours_note}</P> : null}
          {cfg.email ? <Button title={`Email ${cfg.email}`} kind="ghost" onPress={() => Linking.openURL(`mailto:${cfg.email}`)} style={{ marginTop: 12 }} /> : null}
          {cfg.whatsapp ? <Button title="WhatsApp us" kind="ghost" onPress={() => Linking.openURL(`https://wa.me/${String(cfg.whatsapp).replace(/\D/g, '')}`)} style={{ marginTop: 10 }} /> : null}
          {mine.length ? <H2>Your recent requests</H2> : null}
          {mine.map((r) => (
            <Card key={r.id}>
              <Row style={{ justifyContent: 'space-between' }}>
                <Text style={{ fontFamily: F.bold, color: C.deep, flex: 1 }}>{r.kind === 'live_call' ? 'Video call' : r.video_path ? 'BSL video' : 'Message'} · {label(r.topic)}</Text>
                <Pill text={r.status === 'closed' ? 'Answered' : r.status === 'missed' ? 'Missed call' : r.status === 'answered' ? 'Call answered' : 'With the team'} color={r.status === 'closed' || r.status === 'answered' ? C.good : r.status === 'missed' ? C.muted : C.warn} />
              </Row>
              <P muted style={{ fontSize: 13, marginTop: 4 }}>{new Date(r.created_at).toLocaleDateString('en-GB')}{r.message ? ` · ${String(r.message).slice(0, 80)}` : ''}</P>
            </Card>
          ))}
        </>
      ) : null}

      {step === 'how' ? (
        <>
          <Pressable onPress={reset} accessibilityRole="button"><Text style={st.back}>← {label(topic)}</Text></Pressable>
          <Pressable accessibilityRole="button" disabled={!who(topic).length || busy} onPress={call}
            style={[st.big, { backgroundColor: who(topic).length ? C.pink : '#e9eef6' }]}>
            <Text style={[st.bigTitle, { color: who(topic).length ? '#fff' : C.muted }]}>🤟 BSL video call now</Text>
            <Text style={[st.bigSub, { color: who(topic).length ? '#fff' : C.muted }]}>
              {who(topic).length ? `${who(topic).map((a) => a.first_name).filter(Boolean).slice(0, 3).join(', ') || 'The team'} ${who(topic).length === 1 ? 'is' : 'are'} online` : 'Nobody is online for this right now'}
            </Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => { setMode('video'); setStep('write'); }} style={[st.big, st.bigLight]}>
            <Text style={st.bigTitle}>🎥 Send a BSL video</Text><Text style={st.bigSub}>Record a signed message. We reply the way you choose.</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => { setMode('text'); setStep('write'); }} style={[st.big, st.bigLight]}>
            <Text style={st.bigTitle}>✉️ Write to us</Text><Text style={st.bigSub}>Type your question instead.</Text>
          </Pressable>
        </>
      ) : null}

      {step === 'write' ? (
        <>
          <Pressable onPress={() => setStep('how')} accessibilityRole="button"><Text style={st.back}>← {label(topic)}</Text></Pressable>
          <Card>
            {mode === 'video' ? <VideoPick value={video} onChange={setVideo} maxSeconds={cfg.video_max_seconds ?? 180} /> : null}
            <Field label={mode === 'video' ? 'Anything to add in writing? (optional)' : 'How can we help?'} value={text} onChangeText={setText} multiline />
            {mode === 'text' ? <VideoPick value={video} onChange={setVideo} maxSeconds={cfg.video_max_seconds ?? 180} /> : null}
            <Choice label="Reply to me by" value={reply} onChange={setReply} options={REPLY_BY.map((o) => ({ value: o.value, label: o.label }))} />
            <Button title="Send" kind="pink" busy={busy} onPress={send} />
          </Card>
        </>
      ) : null}

      {step === 'sent' ? (
        <Card accent={C.good}>
          <Text style={{ fontFamily: F.bold, fontSize: 17, color: C.deep }}>Thanks, we’ve got your message</Text>
          <P muted style={{ marginTop: 6 }}>We’ll reply by {REPLY_BY.find((o) => o.value === reply)?.label.toLowerCase()}.</P>
          <Button title="Done" onPress={reset} style={{ marginTop: 12 }} />
        </Card>
      ) : null}
    </Screen>
  );
}

const st = StyleSheet.create({
  topic: { backgroundColor: '#fff', borderRadius: 14, borderWidth: 1.5, borderColor: C.line, padding: 14, marginBottom: 10 },
  topicTitle: { fontFamily: F.bold, fontSize: 16, color: C.deep },
  topicBlurb: { fontSize: 14, color: C.muted, marginTop: 2 },
  live: { fontFamily: F.bold, fontSize: 13, color: C.good, marginTop: 6 },
  back: { fontFamily: F.bold, color: C.blue, fontSize: 16, marginVertical: 12 },
  big: { borderRadius: 16, padding: 18, marginBottom: 12 },
  bigLight: { backgroundColor: '#fff', borderWidth: 1.5, borderColor: C.line },
  bigTitle: { fontFamily: F.heavy, fontSize: 18, color: C.deep },
  bigSub: { fontSize: 14, color: C.muted, marginTop: 4 },
});
