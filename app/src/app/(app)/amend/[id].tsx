import DateTimePicker from '@react-native-community/datetimepicker';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert, Platform, Pressable, Text, View } from 'react-native';
import { Button, Card, Choice, Field, H1, Loading, P, Screen, s } from '@/components/ui';
import { mins, when } from '@/lib/format';
import { niceError, supabase } from '@/lib/supabase';
import { C } from '@/lib/theme';

const pad = (n: number) => String(n).padStart(2, '0');
const LENGTHS = ['30', '45', '60', '90', '120', '180', '240', '300', '420'];

type B = { id: string; reference: string; status: string; service: string; support_type: string; appointment_type: string;
  starts_at: string | null; start_date: string | null; start_time: string | null; duration_minutes: number;
  address: string | null; town: string | null; postcode: string | null; ask_for: string | null; platform: string | null; meeting_link: string | null;
  notes: string | null; interpreter_id: string | null; coworker_id: string | null; interpreter_name: string | null };

/** Change a booking (public.amend_booking). Small changes keep the interpreter; big ones are re-offered to them. */
export default function Amend() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [b, setB] = useState<B | null>(null);
  const [at, setAt] = useState(new Date());
  const [picker, setPicker] = useState<'date' | 'time' | null>(null);
  const [duration, setDuration] = useState('60');
  const [service, setService] = useState<'onsite' | 'remote'>('remote');
  const [type, setType] = useState('other');
  const [address, setAddress] = useState('');
  const [town, setTown] = useState('');
  const [postcode, setPostcode] = useState('');
  const [askFor, setAskFor] = useState('');
  const [platform, setPlatform] = useState('clickbsl_video');
  const [link, setLink] = useState('');
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    supabase.from('bookings').select('*').eq('id', id).maybeSingle().then(({ data }) => {
      if (!data) return;
      const x = data as B;
      setB(x);
      if (x.starts_at) setAt(new Date(x.starts_at));
      setDuration(String(x.duration_minutes || 60));
      setService(x.service === 'onsite' ? 'onsite' : 'remote');
      setType(x.appointment_type || 'other');
      setAddress(x.address || ''); setTown(x.town || ''); setPostcode(x.postcode || ''); setAskFor(x.ask_for || '');
      setPlatform(x.platform || 'clickbsl_video'); setLink(x.meeting_link || ''); setNotes(x.notes || '');
    });
  }, [id]);

  if (!b) return <Screen><Loading /></Screen>;

  const pro = b.support_type === 'csw' ? 'CSW' : 'interpreter';
  const hasPro = !!(b.interpreter_id || b.coworker_id);
  const late = hasPro && !!b.starts_at && new Date(b.starts_at).getTime() - Date.now() < 48 * 3600e3;
  const lengths = LENGTHS.includes(String(b.duration_minutes)) ? LENGTHS : [...LENGTHS, String(b.duration_minutes)].sort((x, y) => Number(x) - Number(y));
  const dateLabel = at.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const timeLabel = `${pad(at.getHours())}:${pad(at.getMinutes())}`;

  async function save() {
    if (!b) return;
    if (service === 'onsite' && !address.trim() && !town.trim() && !postcode.trim()) { Alert.alert('Address needed', 'Please add the address.'); return; }
    if (at.getTime() < Date.now()) { Alert.alert('Check the date', 'The booking needs to be in the future.'); return; }
    setBusy(true);
    const { data, error } = await supabase.rpc('amend_booking', {
      p_booking: b.id,
      p: {
        start_date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
        start_time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
        duration_minutes: Number(duration), service, appointment_type: type,
        address, town, postcode, ask_for: askFor,
        platform: service === 'remote' ? platform : b.platform ?? '', meeting_link: service === 'remote' ? link : b.meeting_link ?? '',
        notes, reason,
      },
    });
    setBusy(false);
    if (error) { Alert.alert('Not changed', niceError(error)); return; }
    const out = (data as { outcome?: string })?.outcome;
    Alert.alert('Booking changed', out === 'reconfirm' ? `We’ve asked your ${pro} to confirm the new details and will let you know.`
      : out === 'requeued' ? `Your ${pro} can’t do the new details, so we’re finding someone else and will confirm soon.`
      : 'We’ve let everyone involved know.', [{ text: 'OK', onPress: () => router.back() }]);
  }

  return (
    <Screen>
      <H1>Change booking</H1>
      <P muted style={{ marginBottom: 12 }}>{b.reference} · now {when(b)} · {mins(b.duration_minutes)}</P>
      {late ? (
        <Card accent={C.warn}><P>This booking is less than 48 hours away and your {pro} is booked. You can change the video link, who to ask for and the notes. To change the date, time, length or place, please contact us.</P></Card>
      ) : hasPro ? (
        <Card><P>{b.interpreter_name || `Your ${pro}`} stays booked for small changes. If you change the date, time or place, switch between in person and video, or make it longer, we’ll ask them to confirm again, or find someone else.</P></Card>
      ) : null}
      <Card>
        {!late ? (
          <>
            <Text style={s.label}>When?</Text>
            <View style={{ flexDirection: 'row', gap: 10, marginBottom: 14 }}>
              <Pressable style={[s.input, { flex: 2 }]} onPress={() => setPicker('date')} accessibilityRole="button" accessibilityLabel={`Date, ${dateLabel}`}>
                <Text style={{ fontSize: 16, color: C.text }}>{dateLabel}</Text>
              </Pressable>
              <Pressable style={[s.input, { flex: 1 }]} onPress={() => setPicker('time')} accessibilityRole="button" accessibilityLabel={`Time, ${timeLabel}`}>
                <Text style={{ fontSize: 16, color: C.text }}>{timeLabel}</Text>
              </Pressable>
            </View>
            {picker ? (
              <DateTimePicker value={at} mode={picker} minuteInterval={15} minimumDate={new Date()}
                display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                onChange={(_e, d) => { if (Platform.OS !== 'ios') setPicker(null); if (d) setAt(d); }} />
            ) : null}
            {picker && Platform.OS === 'ios' ? <Button title="Done" kind="ghost" onPress={() => setPicker(null)} style={{ marginBottom: 14 }} /> : null}
            <Choice label="How long?" value={duration} onChange={setDuration} options={lengths.map((v) => ({ value: v, label: mins(Number(v)) }))} />
            <Choice label="How?" value={service} onChange={setService}
              options={[{ value: 'onsite', label: 'In person' }, { value: 'remote', label: 'Remote video' }]} />
          </>
        ) : null}
        <Choice label="What is it for?" value={type} onChange={setType}
          options={[{ value: 'medical', label: 'Medical' }, { value: 'work', label: 'Work' }, { value: 'education', label: 'Education' },
            { value: 'legal', label: 'Legal' }, { value: 'social_care', label: 'Social care' }, { value: 'other', label: 'Other' }]} />
        {service === 'onsite' ? (
          <>
            {!late ? (
              <>
                <Field label="Address" value={address} onChangeText={setAddress} />
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <View style={{ flex: 1 }}><Field label="Town" value={town} onChangeText={setTown} /></View>
                  <View style={{ flex: 1 }}><Field label="Postcode" value={postcode} onChangeText={setPostcode} autoCapitalize="characters" /></View>
                </View>
              </>
            ) : null}
            <Field label="Who to ask for on arrival" value={askFor} onChangeText={setAskFor} />
          </>
        ) : (
          <>
            <Choice label="Platform" value={platform} onChange={setPlatform}
              options={[{ value: 'clickbsl_video', label: 'ClickBSL video' }, { value: 'zoom', label: 'Zoom' }, { value: 'teams', label: 'Teams' }, { value: 'google_meet', label: 'Google Meet' }]} />
            {platform !== 'clickbsl_video' ? <Field label="Meeting link" value={link} onChangeText={setLink} autoCapitalize="none" keyboardType="url" placeholder="https://" /> : null}
          </>
        )}
        <Field label={`Notes for us and your ${pro}`} value={notes} onChangeText={setNotes} multiline />
        <Field label="Why are you changing it? (optional)" value={reason} onChangeText={setReason} />
        <Button title="Save changes" kind="pink" big onPress={save} busy={busy} />
        <Button title="Keep it as it was" kind="ghost" onPress={() => router.back()} style={{ marginTop: 10 }} />
      </Card>
    </Screen>
  );
}
