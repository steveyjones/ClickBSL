import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { VideoPick } from '@/components/VideoPick';
import { Button, Card, Empty, Field, H1, H2, Loading, P, Pill, Row, Screen } from '@/components/ui';
import { SERVICE_LABEL, STATUS_LABEL, when } from '@/lib/format';
import { useSession } from '@/lib/session';
import { uploadVideo, type Video } from '@/lib/support';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

type B = { id: string; reference: string; service: string; status: string; starts_at: string | null; start_date: string | null; start_time: string | null;
  duration_minutes: number; interpreter_name: string | null; town: string | null; platform: string | null };

const statusColour = (s: string) => (['confirmed', 'completed', 'paid', 'invoiced'].includes(s) ? C.good : s === 'cancelled' ? C.muted : ['unfilled'].includes(s) ? C.warn : C.blue);

export default function Bookings() {
  const { person } = useSession();
  const [rows, setRows] = useState<B[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [fb, setFb] = useState<Record<string, { rating: number; message: string | null }>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [rating, setRating] = useState(0);
  const [note, setNote] = useState('');
  const [video, setVideo] = useState<Video | null>(null);
  const [sending, setSending] = useState(false);

  const load = useCallback(async () => {
    if (!person) return;
    const { data } = await supabase.from('bookings')
      .select('id,reference,service,status,starts_at,start_date,start_time,duration_minutes,interpreter_name,town,platform')
      .or(`client_id.eq.${person.id},booker_id.eq.${person.id}`).order('starts_at', { ascending: false }).limit(100);
    setRows((data as B[]) ?? []);
    const { data: f } = await supabase.from('support_requests').select('booking_id,rating,message').eq('person_id', person.id).eq('kind', 'feedback');
    setFb(Object.fromEntries((f ?? []).map((x: any) => [x.booking_id, { rating: x.rating, message: x.message }])));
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

  function openFeedback(b: B) {
    setOpen(open === b.id ? null : b.id); setRating(fb[b.id]?.rating ?? 0); setNote(fb[b.id]?.message ?? ''); setVideo(null);
  }
  async function sendFeedback(b: B) {
    if (!rating) { Alert.alert('Choose a star rating first'); return; }
    setSending(true);
    try {
      const video_path = video ? await uploadVideo(video, 'fb') : null;
      const { error } = await supabase.rpc('submit_support_request', { p: { kind: 'feedback', booking_id: b.id, rating, message: note, video_path, source: 'app' } });
      if (error) throw error;
      setOpen(null); Alert.alert('Thank you', 'Thanks for your feedback.'); load();
    } catch (e) { Alert.alert('Not sent', niceError(e as any)); }
    setSending(false);
  }
  const canRate = (b: B) => b.status !== 'cancelled' && !!b.starts_at && new Date(b.starts_at).getTime() < now;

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
      {canCancel ? <Button title="Cancel booking" kind="ghost" onPress={() => cancel(b)} style={{ marginTop: 12 }} /> : null}
      {!canCancel && canRate(b) && open !== b.id ? (
        <Row style={{ marginTop: 10, justifyContent: 'space-between' }}>
          {fb[b.id] ? <Text style={{ color: C.pink, fontSize: 18 }} accessibilityLabel={`You rated ${fb[b.id].rating} out of 5`}>{'★'.repeat(fb[b.id].rating)}<Text style={{ color: C.line }}>{'★'.repeat(5 - fb[b.id].rating)}</Text></Text> : <View />}
          <Button title={fb[b.id] ? 'Edit feedback' : 'Give feedback'} kind="ghost" onPress={() => openFeedback(b)} style={{ minHeight: 40, paddingVertical: 8 }} />
        </Row>
      ) : null}
      {open === b.id ? (
        <View style={{ marginTop: 12 }}>
          <Text style={{ fontFamily: F.bold, color: C.deep, fontSize: 16 }}>How was this session?</Text>
          <Row style={{ marginVertical: 8 }} >
            {[1, 2, 3, 4, 5].map((n) => (
              <Pressable key={n} onPress={() => setRating(n)} accessibilityRole="radio" accessibilityState={{ selected: rating === n }} accessibilityLabel={`${n} star${n > 1 ? 's' : ''}`} hitSlop={6}>
                <Text style={{ fontSize: 36, color: n <= rating ? C.pink : C.line }}>★</Text>
              </Pressable>
            ))}
          </Row>
          <Field label="Tell us more (optional)" value={note} onChangeText={setNote} multiline placeholder="What went well, what could be better" />
          <VideoPick value={video} onChange={setVideo} />
          <Row>
            <Button title="Send feedback" kind="pink" busy={sending} onPress={() => sendFeedback(b)} style={{ flex: 1 }} />
            <Button title="Cancel" kind="ghost" onPress={() => setOpen(null)} style={{ flex: 1 }} />
          </Row>
        </View>
      ) : null}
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
