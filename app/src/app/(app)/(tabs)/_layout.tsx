import { Tabs } from 'expo-router';
import { Text, type ColorValue } from 'react-native';
import { useSession } from '@/lib/session';
import { C, F } from '@/lib/theme';

const icon = (glyph: string) => ({ color }: { color: ColorValue }) => <Text style={{ fontSize: 20, color }}>{glyph}</Text>;

export default function TabsLayout() {
  const { isClient, isInterpreter, isStaff } = useSession();
  const hide = (show: boolean) => (show ? {} : { href: null });

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: C.blue,
        tabBarInactiveTintColor: '#8a94a6',
        tabBarLabelStyle: { fontFamily: F.bold, fontSize: 11 },
        tabBarStyle: { borderTopColor: C.line },
      }}
    >
      <Tabs.Screen name="index" options={{ title: 'Home', tabBarIcon: icon('⌂'), ...hide(isClient) }} />
      <Tabs.Screen name="book" options={{ title: 'Book', tabBarIcon: icon('＋'), ...hide(isClient) }} />
      <Tabs.Screen name="bookings" options={{ title: 'Bookings', tabBarIcon: icon('☰'), ...hide(isClient) }} />
      <Tabs.Screen name="help" options={{ title: 'Help', tabBarIcon: icon('?'), ...hide(isClient) }} />
      <Tabs.Screen name="live" options={{ title: 'Live', tabBarIcon: icon('◉'), ...hide(isInterpreter) }} />
      <Tabs.Screen name="work" options={{ title: 'My work', tabBarIcon: icon('▤'), ...hide(isInterpreter) }} />
      <Tabs.Screen name="board" options={{ title: 'Ops', tabBarIcon: icon('▦'), ...hide(isStaff) }} />
      <Tabs.Screen name="account" options={{ title: 'Account', tabBarIcon: icon('◎') }} />
    </Tabs>
  );
}
