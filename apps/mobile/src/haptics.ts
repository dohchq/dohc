import * as Haptics from "expo-haptics";
import { Platform } from "react-native";

const { AndroidHaptics } = Haptics;

// Android plays its system haptics, which follow its touch feedback setting; expo-haptics' other calls run the
// vibrator there. A constant newer than the device's SDK throws, so each moment names an older stand-in.
const androidSdk = Platform.OS === "android" ? Number(Platform.Version) : 0;
const ANDROID_11 = 30;
const ANDROID_14 = 34;

function play(ios: () => Promise<void>, android: Haptics.AndroidHaptics) {
  const played = Platform.OS === "android" ? Haptics.performAndroidHapticsAsync(android) : ios();
  played.catch(() => {});
}

export const haptics = {
  /** A choice changed: a lane, a table, a workspace, a folded section, a poll option, a Notice swipe. */
  tick() {
    play(
      Haptics.selectionAsync,
      androidSdk >= ANDROID_14 ? AndroidHaptics.Segment_Tick : AndroidHaptics.Clock_Tick,
    );
  },
  /** A switch or a checked option flipped. */
  toggled(on: boolean) {
    const android14 = on ? AndroidHaptics.Toggle_On : AndroidHaptics.Toggle_Off;
    play(Haptics.selectionAsync, androidSdk >= ANDROID_14 ? android14 : AndroidHaptics.Clock_Tick);
  },
  /** Something came up off the surface under the finger, as a canvas card does to be moved. */
  lifted() {
    play(
      () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium),
      androidSdk >= ANDROID_14 ? AndroidHaptics.Drag_Start : AndroidHaptics.Long_Press,
    );
  },
  /** The person's own action took effect: copied, kept. One light beat, since it plays often. */
  landed() {
    play(
      () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
      androidSdk >= ANDROID_11 ? AndroidHaptics.Confirm : AndroidHaptics.Context_Click,
    );
  },
  /**
   * Something the person was waiting for is here: a job they asked for, as they watch, or an app they just approved. The
   * one rich beat, so it plays for nothing else.
   */
  finished() {
    play(
      () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
      androidSdk >= ANDROID_11 ? AndroidHaptics.Confirm : AndroidHaptics.Long_Press,
    );
  },
  /** The action was refused, as a field that won't save or a message the phone couldn't keep. */
  refused() {
    play(
      () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error),
      androidSdk >= ANDROID_11 ? AndroidHaptics.Reject : AndroidHaptics.Long_Press,
    );
  },
};
