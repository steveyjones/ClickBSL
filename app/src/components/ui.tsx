import React from 'react';
import {
  ActivityIndicator, Image, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View,
  type TextInputProps, type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { C, F, LOGO_RATIO, LOGO_URL } from '@/lib/theme';

export function Screen({ children, refreshing, onRefresh, scroll = true }: {
  children: React.ReactNode; refreshing?: boolean; onRefresh?: () => void; scroll?: boolean;
}) {
  return (
    <SafeAreaView style={s.safe} edges={['top']}>
      {scroll ? (
        <ScrollView
          contentContainerStyle={s.scroll}
          keyboardShouldPersistTaps="handled"
          refreshControl={onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} tintColor={C.blue} /> : undefined}
        >
          {children}
        </ScrollView>
      ) : <View style={[s.scroll, { flex: 1 }]}>{children}</View>}
    </SafeAreaView>
  );
}

export function Logo({ height = 34 }: { height?: number }) {
  return (
    <Image
      source={require('../../assets/logo.png')}
      style={{ height, width: height * LOGO_RATIO }}
      resizeMode="contain"
      accessibilityLabel="ClickBSL"
    />
  );
}

export function H1({ children }: { children: React.ReactNode }) {
  return <Text style={s.h1} accessibilityRole="header">{children}</Text>;
}
export function H2({ children }: { children: React.ReactNode }) {
  return <Text style={s.h2} accessibilityRole="header">{children}</Text>;
}
export function P({ children, muted, style }: { children: React.ReactNode; muted?: boolean; style?: object }) {
  return <Text style={[s.p, muted && { color: C.muted }, style]}>{children}</Text>;
}

export function Card({ children, style, accent }: { children: React.ReactNode; style?: ViewStyle; accent?: string }) {
  return <View style={[s.card, accent ? { borderLeftWidth: 4, borderLeftColor: accent } : null, style]}>{children}</View>;
}

export function Button({ title, onPress, kind = 'primary', busy, disabled, style, big }: {
  title: string; onPress: () => void; kind?: 'primary' | 'pink' | 'ghost' | 'danger'; busy?: boolean; disabled?: boolean; style?: ViewStyle; big?: boolean;
}) {
  const bg = { primary: C.blue, pink: C.pink, ghost: 'transparent', danger: C.bad }[kind];
  const fg = kind === 'ghost' ? C.blue : '#fff';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [
        s.btn, big && { paddingVertical: 18 }, { backgroundColor: bg, opacity: disabled ? 0.5 : pressed ? 0.85 : 1 },
        kind === 'ghost' && { borderWidth: 1.5, borderColor: C.blue }, style,
      ]}
    >
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[s.btnText, { color: fg }, big && { fontSize: 18 }]}>{title}</Text>}
    </Pressable>
  );
}

export function Field({ label, ...props }: TextInputProps & { label: string }) {
  return (
    <View style={{ marginBottom: 14 }}>
      <Text style={s.label}>{label}</Text>
      <TextInput placeholderTextColor="#98a2b3" style={[s.input, props.multiline && { minHeight: 90, textAlignVertical: 'top' }]} {...props} />
    </View>
  );
}

/** A row of choice chips. */
export function Choice<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <View style={{ marginBottom: 14 }}>
      <Text style={s.label}>{label}</Text>
      <View style={s.chips}>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <Pressable
              key={o.value}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              onPress={() => onChange(o.value)}
              style={[s.chip, on && { backgroundColor: C.blue, borderColor: C.blue }]}
            >
              <Text style={[s.chipText, on && { color: '#fff' }]}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function Pill({ text, color = C.blue }: { text: string; color?: string }) {
  return (
    <View style={[s.pill, { backgroundColor: color + '1a' }]}>
      <Text style={[s.pillText, { color }]}>{text}</Text>
    </View>
  );
}

export function Row({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  return <View style={[{ flexDirection: 'row', alignItems: 'center', gap: 10 }, style]}>{children}</View>;
}

export function Empty({ text }: { text: string }) {
  return <Text style={[s.p, { color: C.muted, textAlign: 'center', paddingVertical: 18 }]}>{text}</Text>;
}

export function Loading() {
  return <View style={{ padding: 40 }}><ActivityIndicator color={C.blue} size="large" /></View>;
}

export const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  scroll: { padding: 20, paddingBottom: 40 },
  h1: { fontFamily: F.heavy, fontSize: 26, color: C.deep, marginBottom: 6 },
  h2: { fontFamily: F.bold, fontSize: 18, color: C.blue, marginTop: 18, marginBottom: 10 },
  p: { fontSize: 16, lineHeight: 23, color: C.text },
  card: {
    backgroundColor: C.card, borderRadius: 16, padding: 16, marginBottom: 12,
    borderWidth: 1, borderColor: C.line,
    shadowColor: '#04193f', shadowOpacity: 0.05, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 1,
  },
  btn: { borderRadius: 14, paddingVertical: 14, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center', minHeight: 50 },
  btnText: { fontFamily: F.bold, fontSize: 16 },
  label: { fontFamily: F.bold, fontSize: 14, color: C.deep, marginBottom: 6 },
  input: {
    backgroundColor: '#fff', borderWidth: 1.5, borderColor: C.line, borderRadius: 12,
    paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, color: C.text,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1.5, borderColor: C.line, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9, backgroundColor: '#fff' },
  chipText: { fontFamily: F.medium, fontSize: 15, color: C.deep },
  pill: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, alignSelf: 'flex-start' },
  pillText: { fontFamily: F.bold, fontSize: 12 },
});
