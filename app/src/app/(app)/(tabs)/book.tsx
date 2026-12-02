import DateTimePicker from '@react-native-community/datetimepicker';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Alert, Platform, Pressable, Text, View } from 'react-native';
import { Button, Card, Choice, Field, H1, P, Screen, s } from '@/components/ui';
import { niceError, supabase } from '@/lib/supabase';
import { C } from '@/lib/theme';

const pad = (n: number) => String(n).padStart(2, '0');

/** The public booking form, rebuilt inside the app. Creates the booking in Supabase, which syncs it to GHL. */
export default function Book() {
  const router = useRouter();
  const tomorrow = new Date(Date.now() + 86400000); tomorrow.setHours(10, 0, 0, 0);
  const [support, setSupport] = useState<'interpreter' | 'csw'>('interpreter');
  const [service, setService] = useState<'onsite' | 'remote'>('onsite');
  const [type, setType] = useState('work');
  const [at, setAt] = useState(tomorrow);
  const [picker, setPicker] = useState<'date' | 'time' | null>(Platform.OS === 'ios' ? null : null);
  const [duration, setDuration] = useState('60');
  const [address, setAddress] = useState('');
  const [town, setTown] = useState('');
  const [postcode, setPostcode] = useState('');
  const [platform, setPlatform] = useState('clickbsl_video');
  const [link, setLink] = useState('');
  const [pref, setPref] = useState('any');
  const [deafName, setDeafName] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (service === 'onsite' && (!address.trim() || !postcode.trim())) { Alert.alert('Address needed', 'Please add the address and postcode.'); return; }
    if (at.getTime() < Date.now()) { Alert.alert('Check the date', 'The booking needs to be in the future.'); return; }
    setBusy(true);
    const { data, error } = await supabase.rpc('create_booking', {
      p: {
        support_type: support, service, appointment_type: type,
        start_date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
        start_time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
        duration_minutes: Number(duration) || 60,
        address, town, postcode,
        platform: service === 'remote' ? platform : '', meeting_link: service === 'remote' ? link : '',
        interpreter_preference: pref, deaf_person_name: deafName, notes,
      },
    });
    setBusy(false);
    if (error) { Alert.alert('Booking not sent', niceError(error)); return; }
    Alert.alert('Booking received', `Your reference is ${data}. We’ll confirm your interpreter as soon as one is assigned.`, [
      { text: 'View my bookings', onPress: () => router.push('/bookings') },
    ]);
    setNotes(''); setAddress(''); setTown(''); setPostcode(''); setLink('');
  }

  const dateLabel = at.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const timeLabel = `${pad(at.getHours())}:${pad(at.getMinutes())}`;

  return (
    <Screen>
      <H1>Book support</H1>
      <P muted style={{ marginBottom: 16 }}>Tell us when and where. We’ll match a qualified interpreter or CSW and confirm by email.</P>
      <Card>
        <Choice label="What do you need?" value={support} onChange={setSupport}
          options={[{ value: 'interpreter', label: 'BSL interpreter' }, { value: 'csw', label: 'CSW' }]} />
        <Choice label="How?" value={service} onChange={setService}
          options={[{ value: 'onsite', label: 'In person' }, { value: 'remote', label: 'Remote video' }]} />
        <Choice label="What is it for?" value={type} onChange={setType}
          options={[{ value: 'medical', label: 'Medical' }, { value: 'work', label: 'Work' }, { value: 'education', label: 'Education' },
            { value: 'legal', label: 'Legal' }, { value: 'social_care', label: 'Social care' }, { value: 'other', label: 'Other' }]} />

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
          <DateTimePicker
            value={at}
            mode={picker}
            minuteInterval={15}
            minimumDate={new Date()}
            display={Platform.OS === 'ios' ? 'spinner' : 'default'}
            onChange={(_e, d) => { if (Platform.OS !== 'ios') setPicker(null); if (d) setAt(d); }}
          />
        ) : null}
        {picker && Platform.OS === 'ios' ? <Button title="Done" kind="ghost" onPress={() => setPicker(null)} style={{ marginBottom: 14 }} /> : null}

        <Choice label="How long?" value={duration} onChange={setDuration}
          options={[{ value: '60', label: '1 hr' }, { value: '90', label: '1.5 hrs' }, { value: '120', label: '2 hrs' }, { value: '180', label: '3 hrs' }, { value: '240', label: 'Half day' }, { value: '420', label: 'Full day' }]} />

        {service === 'onsite' ? (
          <>
            <Field label="Address" value={address} onChangeText={setAddress} placeholder="Building and street" />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <View style={{ flex: 1 }}><Field label="Town" value={town} onChangeText={setTown} /></View>
              <View style={{ flex: 1 }}><Field label="Postcode" value={postcode} onChangeText={setPostcode} autoCapitalize="characters" /></View>
            </View>
          </>
        ) : (
          <>
            <Choice label="Platform" value={platform} onChange={setPlatform}
              options={[{ value: 'clickbsl_video', label: 'ClickBSL video' }, { value: 'zoom', label: 'Zoom' }, { value: 'teams', label: 'Teams' }, { value: 'google_meet', label: 'Google Meet' }]} />
            {platform !== 'clickbsl_video' ? <Field label="Meeting link" value={link} onChangeText={setLink} autoCapitalize="none" keyboardType="url" placeholder="https://" /> : null}
          </>
        )}

        <Choice label="Interpreter preference" value={pref} onChange={setPref}
          options={[{ value: 'any', label: 'No preference' }, { value: 'female', label: 'Female' }, { value: 'male', label: 'Male' }]} />
        <Field label="Deaf person’s name (if not you)" value={deafName} onChangeText={setDeafName} />
        <Field label="Anything we should know?" value={notes} onChangeText={setNotes} multiline placeholder="Who to ask for, access needs, subject matter…" />
        <Button title="Send booking request" kind="pink" big onPress={submit} busy={busy} />
      </Card>
    </Screen>
  );
}
