import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Linking, Text } from 'react-native';
import { ClientInvoices, InterpreterMoney } from '@/components/money';
import { Button, Card, Choice, Field, H1, H2, P, Pill, Row, Screen } from '@/components/ui';
import { mins } from '@/lib/format';
import { fullName, useSession } from '@/lib/session';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

const FUNDING_LABEL: Record<string, string> = {
  atw: 'Access to Work', employer_contract: 'Employer', public_contract: 'Public body', subscription: 'Subscription', prepaid_credit: 'Prepaid', payg: 'Pay as you go',
};

export default function Account() {
  const { session, person, refresh, signOut, isInterpreter, isStaff } = useSession();
  const [funding, setFunding] = useState<any[]>([]);
  const [first, setFirst] = useState(person?.first_name ?? '');
  const [last, setLast] = useState(person?.last_name ?? '');
  const [phone, setPhone] = useState(person?.phone ?? '');
  const [pref, setPref] = useState<'email' | 'sms' | 'whatsapp'>(((person as any)?.contact_preference === 'whatsapp_video' ? 'whatsapp' : (person as any)?.contact_preference) || 'email');
  const [busy, setBusy] = useState(false);

  const [refreshing, setRefreshing] = useState(false);
  const load = useCallback(async () => {
    if (!person) return;
    const { data } = await supabase.from('funding_accounts').select('id,reference,funding_type,status,end_date,award_amount,amount_remaining,minutes_allowance,minutes_remaining,amount_reserved,minutes_reserved')
      .eq('holder_id', person.id);
    setFunding(data ?? []);
  }, [person]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  async function save() {
    setBusy(true);
    if (pref !== 'email' && !phone.trim()) { setBusy(false); Alert.alert('Add your mobile', 'Texts and WhatsApp need your mobile number.'); return; }
    let { error } = await supabase.rpc('ensure_profile', { p_first: first, p_last: last, p_phone: phone });
    if (!error && person) ({ error } = await supabase.from('people').update({ contact_preference: pref }).eq('id', person.id));
    setBusy(false);
    if (error) Alert.alert('Not saved', niceError(error)); else { await refresh(); Alert.alert('Saved'); }
  }

  return (
    <Screen refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }}>
      <H1>{fullName(person) || 'Your account'}</H1>
      <P muted>{person?.email}</P>
      <Row style={{ marginTop: 10, flexWrap: 'wrap' }}>
        {(person?.roles ?? []).map((r) => <Pill key={r} text={r} />)}
      </Row>

      {funding.length ? <H2>Your funding</H2> : null}
      {funding.map((f) => (
        <Card key={f.id} accent={f.status === 'low' ? C.warn : f.status === 'active' ? C.good : C.muted}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text style={{ fontFamily: F.bold, fontSize: 16, color: C.deep }}>{FUNDING_LABEL[f.funding_type] ?? f.funding_type}</Text>
            <Pill text={f.status} color={f.status === 'low' ? C.warn : f.status === 'active' ? C.good : C.muted} />
          </Row>
          {f.minutes_allowance != null ? <P style={{ marginTop: 6 }}>{mins(f.minutes_remaining)} left of {mins(f.minutes_allowance)}</P> : null}
          {f.award_amount != null && Number(f.amount_reserved ?? 0) > 0 ? <P muted style={{ marginTop: 2 }}>£{Number(f.amount_reserved).toFixed(2)} held for booked sessions · £{(Number(f.amount_remaining ?? 0) - Number(f.amount_reserved)).toFixed(2)} free to book</P> : null}
          {f.award_amount != null ? <P style={{ marginTop: 6 }}>£{Number(f.amount_remaining ?? 0).toFixed(2)} left of £{Number(f.award_amount).toFixed(2)}</P> : null}
          {f.end_date ? <P muted>Ends {new Date(f.end_date).toLocaleDateString('en-GB')}</P> : null}
        </Card>
      ))}

      {person ? <ClientInvoices personId={person.id} /> : null}
      {person && isInterpreter && session?.user ? <InterpreterMoney personId={person.id} authId={session.user.id} /> : null}

      <H2>Your details</H2>
      <Card>
        <Field label="First name" value={first} onChangeText={setFirst} />
        <Field label="Last name" value={last} onChangeText={setLast} />
        <Field label="Mobile" value={phone} onChangeText={setPhone} keyboardType="phone-pad" />
        <Choice label="How should we contact you?" value={pref} onChange={setPref}
          options={[{ value: 'email', label: 'Email' }, { value: 'sms', label: 'Text' }, { value: 'whatsapp', label: 'WhatsApp' }]} />
        <P muted style={{ fontSize: 13, marginTop: -6, marginBottom: 10 }}>Booking confirmations, changes and reminders come this way, and in the app.</P>
        <Button title="Save" onPress={save} busy={busy} />
      </Card>

      {isInterpreter || isStaff ? (
        <Card>
          <P>Full web portals (timesheets history, documents, management reports):</P>
          <Button title="Open ClickBSL web portal" kind="ghost" style={{ marginTop: 10 }}
            onPress={() => Linking.openURL(isStaff ? 'https://link.clickmovements.com/preview/O6flmwqmMMtZW3t2y638' : 'https://link.clickmovements.com/preview/Uc1D7coytoPoHMfVHOMF')} />
        </Card>
      ) : null}

      <Button title="Sign out" kind="danger" onPress={signOut} style={{ marginTop: 20 }} />
      <P muted style={{ marginTop: 16, fontSize: 13, textAlign: 'center' }}>ClickBSL · BSL interpreting, CSWs and live captions</P>
    </Screen>
  );
}
