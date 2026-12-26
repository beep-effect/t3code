import {
  DICTATE_AND_SEND_CUE_TONES,
  DICTATE_AND_SEND_CUE_VIBRATION,
  type DictateAndSendCue,
} from "@t3tools/client-runtime/voice-input";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { requireOptionalNativeModule } from "expo";
import * as Haptics from "expo-haptics";
import { Platform, Vibration } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";

type Tones = (typeof DICTATE_AND_SEND_CUE_TONES)[DictateAndSendCue];

// Absent from native builds older than the tones.
const NativeControls = requireOptionalNativeModule<{
  playTones?: (tones: Tones) => Promise<void>;
}>("T3NativeControls");

// iOS gives apps no vibration lengths, so each cue has the nearest system haptic.
const IOS_HAPTICS: Record<DictateAndSendCue, () => Promise<void>> = {
  listening: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium),
  stopped: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy),
  sent: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
  cancelled: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning),
};

function tonesEnabled(): boolean {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return !AsyncResult.isSuccess(preferences) || preferences.value.dictationTonesEnabled !== false;
}

export async function playDictateAndSendCue(cue: DictateAndSendCue): Promise<void> {
  if (Platform.OS === "android") {
    // Android patterns begin with a wait.
    Vibration.vibrate([0, ...DICTATE_AND_SEND_CUE_VIBRATION[cue]]);
  }
  try {
    // Without tones this still lets iOS play haptics while the microphone is on.
    await NativeControls?.playTones?.(tonesEnabled() ? DICTATE_AND_SEND_CUE_TONES[cue] : []);
  } catch (error) {
    console.warn("[voice-input] cue tone failed", error);
  }
  if (Platform.OS === "ios") await IOS_HAPTICS[cue]().catch(() => undefined);
}
