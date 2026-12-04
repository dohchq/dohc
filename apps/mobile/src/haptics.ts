import * as Haptics from "expo-haptics";

function play(played: Promise<void>) {
  played.catch(() => {});
}

export const haptics = {
  /** A choice changed: a lane, a table, a workspace, a folded section, an option, a switch. */
  tick() {
    play(Haptics.selectionAsync());
  },
  /** The person's own action took effect: copied, kept. One light beat, since it plays often. */
  landed() {
    play(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light));
  },
  /** The action was refused, as a field that won't save. */
  refused() {
    play(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error));
  },
};
