import { Linking, Pressable, StyleSheet, Text } from 'react-native';
import { F } from '@/lib/theme';

/** ClickBSL isn't an emergency service: point people to the official 999 BSL video relay. */
export const BSL999_URL = 'https://999bsl.co.uk';

export function Emergency999({ style }: { style?: object }) {
  return (
    <Pressable onPress={() => Linking.openURL(BSL999_URL)} accessibilityRole="link"
      accessibilityLabel="Emergency? ClickBSL is not an emergency service. Use 999 BSL. Opens the 999 BSL website."
      style={({ pressed }) => [st.box, pressed && { opacity: 0.8 }, style]}>
      <Text style={st.title}>Emergency? Use 999 BSL</Text>
      <Text style={st.sub}>ClickBSL is not an emergency service. Tap for 999 BSL: police, ambulance, fire or coastguard in BSL.</Text>
    </Pressable>
  );
}

const st = StyleSheet.create({
  box: { backgroundColor: '#FDECEC', borderColor: '#C62828', borderWidth: 1, borderLeftWidth: 5, borderRadius: 14, padding: 12, marginTop: 12 },
  title: { fontFamily: F.heavy, fontSize: 16, color: '#9B1C1C' },
  sub: { fontSize: 13, color: '#5B1A1A', marginTop: 2, lineHeight: 18 },
});
