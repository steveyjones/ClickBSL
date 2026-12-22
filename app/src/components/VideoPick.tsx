import { Text, View } from 'react-native';
import { Button, P, Row } from '@/components/ui';
import { getVideo, type Video } from '@/lib/support';
import { C, F } from '@/lib/theme';

/** "Record a BSL video" / "Choose a video" with a small summary once one is added. */
export function VideoPick({ value, onChange, maxSeconds = 180 }: { value: Video | null; onChange: (v: Video | null) => void; maxSeconds?: number }) {
  if (value) {
    return (
      <View style={{ backgroundColor: '#fde0ef', borderRadius: 12, padding: 12, marginBottom: 12 }}>
        <Text style={{ fontFamily: F.bold, color: C.deep }}>🎥 BSL video added{value.duration ? ` · ${Math.round(value.duration / 1000)}s` : ''}</Text>
        <Row style={{ marginTop: 8 }}>
          <Button title="Record again" kind="ghost" onPress={async () => { const v = await getVideo('camera', maxSeconds); if (v) onChange(v); }} style={{ flex: 1, minHeight: 40, paddingVertical: 8 }} />
          <Button title="Remove" kind="ghost" onPress={() => onChange(null)} style={{ flex: 1, minHeight: 40, paddingVertical: 8 }} />
        </Row>
      </View>
    );
  }
  return (
    <View style={{ marginBottom: 12 }}>
      <Row>
        <Button title="🎥 Record BSL video" kind="pink" onPress={async () => { const v = await getVideo('camera', maxSeconds); if (v) onChange(v); }} style={{ flex: 1 }} />
        <Button title="Choose video" kind="ghost" onPress={async () => { const v = await getVideo('library', maxSeconds); if (v) onChange(v); }} style={{ flex: 1 }} />
      </Row>
      <P muted style={{ fontSize: 13, marginTop: 6 }}>Up to {Math.floor(maxSeconds / 60)} minutes. Only the ClickBSL team sees it.</P>
    </View>
  );
}
