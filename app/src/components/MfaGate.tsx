import { useCallback, useEffect, useState } from 'react';
import { Button, Field, H1, Logo, P, Screen } from '@/components/ui';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';

/**
 * Staff (ops, finance, admin) who have set up an authenticator app must enter its code
 * before staff data opens. Setting the authenticator up is done once on the web portals.
 */
export function MfaGate({ children }: { children: React.ReactNode }) {
  const { isStaff, session, signOut, refresh } = useSession();
  const [need, setNeed] = useState<{ factorId: string } | null>(null);
  const [checked, setChecked] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const check = useCallback(async () => {
    if (!isStaff || !session) { setNeed(null); setChecked(true); return; }
    const { data: lvl } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (lvl?.currentLevel === 'aal2' || lvl?.nextLevel !== 'aal2') { setNeed(null); setChecked(true); return; }
    const { data: f } = await supabase.auth.mfa.listFactors();
    const ok = (f?.totp ?? []).find((x) => x.status === 'verified');
    setNeed(ok ? { factorId: ok.id } : null);
    setChecked(true);
  }, [isStaff, session]);
  useEffect(() => { check(); }, [check]);

  async function verify() {
    const c = code.replace(/\s/g, '');
    if (!/^\d{6}$/.test(c) || !need) { setErr('Enter the 6-digit code from your authenticator app.'); return; }
    setBusy(true); setErr('');
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: need.factorId, code: c });
    setBusy(false);
    if (error) { setErr('That code didn’t work. Codes change every 30 seconds, so try the current one.'); return; }
    setCode(''); setNeed(null); await refresh();
  }

  if (!checked) return null;
  if (!need) return <>{children}</>;
  return (
    <Screen>
      <Logo height={32} />
      <H1>One more step</H1>
      <P muted>Open your authenticator app and enter the 6-digit code for ClickBSL.</P>
      <Field label="Code" value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={6} autoComplete="one-time-code" textContentType="oneTimeCode" />
      {err ? <P style={{ color: '#b42318' }}>{err}</P> : null}
      <Button title="Continue" busy={busy} onPress={verify} style={{ marginTop: 10 }} />
      <Button title="Sign out" kind="ghost" onPress={signOut} style={{ marginTop: 10 }} />
      <P muted style={{ marginTop: 12, fontSize: 13 }}>Lost your phone? Ask a ClickBSL admin to reset your authenticator.</P>
    </Screen>
  );
}
