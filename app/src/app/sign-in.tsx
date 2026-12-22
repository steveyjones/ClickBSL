import { useState } from 'react';
import { KeyboardAvoidingView, Platform, View } from 'react-native';
import { Button, Card, Field, H1, Logo, P, Screen } from '@/components/ui';
import { Emergency999 } from '@/components/Emergency';
import { niceError, supabase } from '@/lib/supabase';
import { C } from '@/lib/theme';

/** One simple login for everyone: email, then the code we email them. */
export default function SignIn() {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function sendCode() {
    const e = email.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(e)) { setMsg('Please enter a valid email address.'); return; }
    setBusy(true); setMsg(null);
    const { error } = await supabase.auth.signInWithOtp({ email: e, options: { shouldCreateUser: true } });
    setBusy(false);
    if (error) setMsg(niceError(error));
    else { setSent(true); setMsg(`We've emailed a sign-in code to ${e}.`); }
  }

  async function verify() {
    setBusy(true); setMsg(null);
    const { error } = await supabase.auth.verifyOtp({ email: email.trim().toLowerCase(), token: code.trim(), type: 'email' });
    setBusy(false);
    if (error) setMsg('That code didn’t work. Check it, or send a new one.');
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Screen>
        <View style={{ alignItems: 'center', marginTop: 40, marginBottom: 30 }}>
          <Logo height={52} />
        </View>
        <H1>{sent ? 'Enter your code' : 'Sign in'}</H1>
        <P muted style={{ marginBottom: 20 }}>
          {sent ? 'Type the code from your email.' : 'Book interpreters, connect to a live interpreter, or manage your work. New to ClickBSL? Just enter your email.'}
        </P>
        <Card>
          {!sent ? (
            <>
              <Field label="Email" value={email} onChangeText={setEmail} autoCapitalize="none" autoComplete="email"
                keyboardType="email-address" textContentType="emailAddress" placeholder="you@example.com" onSubmitEditing={sendCode} />
              <Button title="Email me a code" onPress={sendCode} busy={busy} />
            </>
          ) : (
            <>
              <Field label="Code" value={code} onChangeText={(t) => setCode(t.replace(/\D/g, '').slice(0, 10))} keyboardType="number-pad"
                textContentType="oneTimeCode" autoComplete="one-time-code" placeholder="Code" maxLength={10} onSubmitEditing={verify} />
              <Button title="Sign in" onPress={verify} busy={busy} disabled={code.length < 6} />
              <Button title="Use a different email" kind="ghost" onPress={() => { setSent(false); setCode(''); setMsg(null); }} style={{ marginTop: 10 }} />
            </>
          )}
          {msg ? <P style={{ marginTop: 14, color: msg.startsWith('We') ? C.good : C.bad }}>{msg}</P> : null}
        </Card>
        <Emergency999 style={{ marginTop: 20 }} />
      </Screen>
    </KeyboardAvoidingView>
  );
}
