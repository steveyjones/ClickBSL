import * as ImagePicker from 'expo-image-picker';
import { Alert } from 'react-native';
import { supabase } from './supabase';

export type Topic = { key: string; label: string; blurb?: string };
export type SupportCfg = { topics?: Topic[]; email?: string; whatsapp?: string; hours_note?: string; wait_seconds?: number; video_max_seconds?: number };
export type Agent = { first_name: string | null; topics: string[] };
export type Video = { uri: string; mimeType: string; duration?: number | null };

export const DEFAULT_TOPICS: Topic[] = [
  { key: 'booking', label: 'A booking', blurb: 'Change, check or ask about a booking' },
  { key: 'funding', label: 'Access to Work and funding', blurb: 'Your award, budget or paperwork' },
  { key: 'payments', label: 'Invoices and payments', blurb: 'Bills, plans and Pay As You Go' },
  { key: 'tech', label: 'App or tech help', blurb: 'Signing in, video calls, the app' },
  { key: 'other', label: 'Something else', blurb: 'Anything else, including complaints' },
];
export const REPLY_BY = [
  { value: 'email', label: 'Email' }, { value: 'sms', label: 'Text' }, { value: 'whatsapp', label: 'WhatsApp' }, { value: 'bsl_video', label: 'BSL video call' },
] as const;

export async function loadSupport(): Promise<{ cfg: SupportCfg; online: Agent[] }> {
  const [c, o] = await Promise.all([
    supabase.from('app_settings').select('value').eq('key', 'support').maybeSingle(),
    supabase.rpc('support_online'),
  ]);
  return { cfg: (c.data?.value as SupportCfg) ?? {}, online: (o.data as Agent[]) ?? [] };
}
export const topicsOf = (cfg: SupportCfg) => (cfg.topics?.length ? cfg.topics : DEFAULT_TOPICS);

/** Record a BSL video with the front camera, or pick one already on the phone. */
export async function getVideo(from: 'camera' | 'library', maxSeconds = 180): Promise<Video | null> {
  if (from === 'camera') {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) { Alert.alert('Camera needed', 'Allow ClickBSL to use your camera in Settings, or choose a video you’ve already recorded.'); return null; }
  }
  const opts: ImagePicker.ImagePickerOptions = {
    mediaTypes: ['videos'], videoMaxDuration: maxSeconds, quality: 0.7,
    videoQuality: ImagePicker.UIImagePickerControllerQualityType.Medium,
    cameraType: ImagePicker.CameraType.front,
  };
  const r = from === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
  if (r.canceled || !r.assets?.length) return null;
  const a = r.assets[0];
  if (a.fileSize && a.fileSize > 50 * 1048576) { Alert.alert('Video too long', 'Please keep it under 50 MB (about 3 minutes).'); return null; }
  return { uri: a.uri, mimeType: a.mimeType ?? 'video/mp4', duration: a.duration };
}

/** Uploads to the private bsl-videos store, in the signed-in person's own folder. Returns the stored path. */
export async function uploadVideo(v: Video, slot: string): Promise<string> {
  const { data: u } = await supabase.auth.getUser();
  if (!u.user) throw new Error('Please sign in again.');
  const ext = /quicktime/.test(v.mimeType) ? 'mov' : /webm/.test(v.mimeType) ? 'webm' : 'mp4';
  const path = `${u.user.id}/${Date.now()}-${slot}.${ext}`;
  const body = await (await fetch(v.uri)).arrayBuffer();
  const { error } = await supabase.storage.from('bsl-videos').upload(path, body, { contentType: v.mimeType });
  if (error) throw new Error('The video could not upload: ' + error.message);
  return path;
}
