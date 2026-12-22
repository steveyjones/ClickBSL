import * as Notifications from 'expo-notifications';
import { Stack, useRouter } from 'expo-router';
import { useEffect } from 'react';
import { MfaGate } from '@/components/MfaGate';
import { registerPush } from '@/lib/push';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';

export default function AppLayout() {
  const { person, isInterpreter } = useSession();
  const router = useRouter();

  useEffect(() => { if (person?.id) registerPush(person.id); }, [person?.id]);

  // Interpreters who tap an "Incoming call" alert land on the live dashboard.
  useEffect(() => {
    const sub = Notifications.addNotificationResponseReceivedListener((r) => {
      const d = r.notification.request.content.data as { kind?: string };
      if (d?.kind === 'incoming_call' && isInterpreter) router.push('/live');
    });
    return () => sub.remove();
  }, [isInterpreter, router]);

  // Keep "last seen" fresh for online interpreters.
  useEffect(() => {
    if (!isInterpreter || !person?.on_demand_online) return;
    const t = setInterval(() => { supabase.rpc('set_online', { p_online: true }); }, 120000);
    return () => clearInterval(t);
  }, [isInterpreter, person?.on_demand_online]);

  return (
    <MfaGate>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="call/[id]" options={{ presentation: 'fullScreenModal', gestureEnabled: false }} />
        <Stack.Screen name="support/[id]" options={{ presentation: 'fullScreenModal', gestureEnabled: false }} />
        <Stack.Screen name="amend/[id]" options={{ presentation: 'modal' }} />
        <Stack.Screen name="dial" options={{ presentation: 'modal' }} />
      </Stack>
    </MfaGate>
  );
}
