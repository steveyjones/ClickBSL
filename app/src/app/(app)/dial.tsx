import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Emergency999 } from '@/components/Emergency';
import { Button, Field, H1, P, Screen } from '@/components/ui';
import { niceError, supabase } from '@/lib/supabase';
import { C, F } from '@/lib/theme';

const EMERGENCY = /^(\+?44|0)?(999|112)$|^911$/;

/**
 * Video relay: the Deaf client types who they want to ring (e.g. their GP).
 * An interpreter takes the call on video as usual, then rings the number from ClickBSL's UK number.
 */
export default function Dial() {
  const { support } = useLocalSearchParams<{ support?: string }>();
  const router = useRouter();
  const [number, setNumber] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const clean = number.replace(/[\s\-().]/g, '');
  const emergency = EMERGENCY.test(clean);

  async function go(withNumber: boolean) {
    if (withNumber && clean.length < 8) { Alert.alert('Check the number', 'Type the full phone number, including the area code.'); return; }
    setBusy(true);
    const { data, error } = await supabase.rpc('request_call', {
      p_mode: 'call', p_support: support === 'csw' ? 'csw' : 'interpreter',
      p_dial_number: withNumber ? number : null, p_dial_label: withNumber ? label : null,
    });
    setBusy(false);
    if (error) { Alert.alert('Can’t connect yet', niceError(error)); return; }
    router.replace({ pathname: '/call/[id]', params: { id: String(data) } });
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: C.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Screen>
          <Pressable onPress={() => router.back()} accessibilityRole="button" accessibilityLabel="Back"><Text style={st.back}>‹ Back</Text></Pressable>
          <H1>Make a phone call</H1>
          <P muted>An interpreter joins you on video and rings the number for you. The person you call answers an ordinary phone call. You sign, the interpreter speaks for you.</P>
          <Emergency999 />

          <View style={{ marginTop: 18 }}>
            <Field label="Number to ring" value={number} onChangeText={setNumber} keyboardType="phone-pad" autoComplete="tel"
              textContentType="telephoneNumber" placeholder="e.g. 020 7946 0123" accessibilityLabel="Phone number to ring" />
            {emergency ? (
              <View style={st.stop}>
                <Text style={st.stopTitle}>For an emergency, use 999 BSL</Text>
                <Text style={st.stopSub}>ClickBSL can’t ring 999. Tap the red box above to reach police, ambulance, fire or coastguard in BSL.</Text>
              </View>
            ) : null}
            <Field label="Who are you calling? (optional)" value={label} onChangeText={setLabel} placeholder="e.g. My GP surgery" maxLength={60} />
          </View>

          <Button title="Connect to an interpreter" big busy={busy} disabled={emergency || !clean} onPress={() => go(true)} />
          <Pressable onPress={() => go(false)} disabled={busy} accessibilityRole="button" style={{ marginTop: 16 }}>
            <Text style={st.link}>I’ll give the number to the interpreter instead</Text>
          </Pressable>
          <P muted style={{ marginTop: 18, fontSize: 13 }}>Calls come from a ClickBSL UK number. You use your on-demand minutes for the whole call, including while it rings.</P>
        </Screen>
    </KeyboardAvoidingView>
  );
}

const st = StyleSheet.create({
  back: { fontFamily: F.bold, color: C.blue, fontSize: 16, marginBottom: 8 },
  link: { fontFamily: F.bold, color: C.blue, fontSize: 15, textAlign: 'center' },
  stop: { backgroundColor: '#FDECEC', borderRadius: 12, padding: 12, marginTop: -6, marginBottom: 14 },
  stopTitle: { fontFamily: F.heavy, color: '#9B1C1C', fontSize: 15 },
  stopSub: { color: '#5B1A1A', fontSize: 13, marginTop: 2 },
});
