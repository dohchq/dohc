import { workspaceWords } from "@dohc/interface-words/workspace";
import { StyleSheet, Text } from "react-native";
import { useAccountStores } from "../account/AccountProvider";
import { confirm } from "../confirm";
import { haptics } from "../haptics";
import { captureTitle, type QueuedCapture } from "../server/captureQueue";
import { SpringPressable } from "../SpringPressable";
import { useTheme } from "../theme";
import { pressOpacity, ripple, TOUCH } from "../touch";
import { useMounted } from "../useMounted";

export function CaptureActions({
  capture,
  onEdit,
}: {
  capture: QueuedCapture;
  onEdit?: (capture: QueuedCapture) => void;
}) {
  const theme = useTheme();
  const { captureQueue, signIn } = useAccountStores();
  const mounted = useMounted();
  const discard = async () => {
    const agreed = await confirm({
      title: workspaceWords.captureDiscardTitle(captureTitle(capture)),
      message: workspaceWords.captureDiscardBody(!!capture.photo, capture.share !== undefined),
      confirm: workspaceWords.discard,
      destructive: true,
    });
    if (!agreed || !mounted.current || !signIn?.isCurrent()) return;
    // A withheld draft can be edited under the same request ID while the sheet is open.
    if (!captureQueue.state().items.includes(capture)) return;
    await captureQueue.discard(capture.requestId).catch(() => haptics.refused());
  };
  return (
    <>
      {onEdit ? (
        <SpringPressable
          onPress={() => onEdit(capture)}
          android_ripple={ripple(theme, true)}
          style={({ pressed }) => [styles.button, pressOpacity(pressed)]}
          accessibilityRole="button"
        >
          <Text style={[styles.label, { color: theme.accent }]}>{workspaceWords.edit}</Text>
        </SpringPressable>
      ) : null}
      <SpringPressable
        onPress={() => void discard()}
        android_ripple={ripple(theme, true)}
        style={({ pressed }) => [styles.button, pressOpacity(pressed)]}
        accessibilityRole="button"
      >
        <Text style={[styles.label, { color: theme.ink }]}>{workspaceWords.discard}</Text>
      </SpringPressable>
    </>
  );
}

const styles = StyleSheet.create({
  button: { minHeight: TOUCH, justifyContent: "center", paddingHorizontal: 8 },
  label: { fontSize: 14, fontWeight: "600" },
});
