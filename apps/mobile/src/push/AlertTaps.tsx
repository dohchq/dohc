import { accountWords, type ServerProblemKind } from "@dohc/interface-words/account";
import { noticesWords } from "@dohc/interface-words/notices";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { androidAlerts } from "../../modules/android-alerts";
import { useAccountStores } from "../account/AccountProvider";
import { Toast } from "../notices/Toast";
import { useKeyboardCover } from "../notices/useKeyboardCover";
import { serverName } from "../server/origin";
import { openTap, type AlertsState } from "./alerts";

const UNAVAILABLE: AlertsState = { status: "unavailable" };
const none = { subscribe: () => () => undefined, state: () => UNAVAILABLE };
const taps = {
  subscribe(listener: () => void) {
    const subscription = androidAlerts().addListener("onTap", listener);
    return () => subscription.remove();
  },
  read: () => androidAlerts().tap(),
};

/** Opens the chat of a tapped Android alert (AlertTaps.ios.tsx has the iPhone's, which also takes replies). */
export function AlertTaps() {
  const router = useRouter();
  const tap = useSyncExternalStore(taps.subscribe, taps.read);
  const { signIn, alerts, workspaceList, chooseWorkspace } = useAccountStores();
  const alertsState = useSyncExternalStore((alerts ?? none).subscribe, (alerts ?? none).state);
  const handled = useRef<string | null>(null);
  const [failed, setFailed] = useState<{
    readonly tap: string;
    readonly problem: ServerProblemKind;
  } | null>(null);
  /** A tap whose message was closed. Try again closes it first, and takes this back before the tap is forgotten. */
  const [closed, setClosed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const keyboardHeight = useKeyboardCover();

  useEffect(() => {
    if (tap === null) {
      handled.current = null;
      return;
    }
    if (!signIn || handled.current === tap || alertsState.status === "loading") return;
    handled.current = tap;
    setFailed(null);
    const generation = () => alerts?.generation() ?? null;
    void openTap(signIn, JSON.parse(tap), generation, workspaceList).then((target) => {
      // A newer tap has come, or a sign-out or alerts turned off cleared this one, which says nothing when it does.
      if (handled.current !== tap || androidAlerts().tap() !== tap) return;
      if (target === null || target === "offline" || target === "server-busy") {
        handled.current = null;
        // Null once the sign-in has ended, which needs no words here.
        if (target !== null) setFailed({ tap, problem: target });
        return;
      }
      androidAlerts().forgetTap(tap);
      if (target === "home") return router.navigate("/home");
      chooseWorkspace(target.workspaceId);
      router.push({
        pathname: "/chat/[id]",
        params: {
          id: target.threadId,
          thread: "1",
          workspace: target.workspaceId,
          message: target.messageId,
        },
      });
    });
  }, [tap, signIn, alerts, alertsState, attempt, workspaceList, chooseWorkspace, router]);

  useEffect(() => {
    if (closed === null) return;
    // So a later launch doesn't open it. A newer tap stays.
    androidAlerts().forgetTap(closed);
    setClosed(null);
  }, [closed]);

  // A newer tap, a sign-out or alerts turned off leaves nothing to say about the one that failed.
  if (!failed || failed.tap !== tap || !signIn) return null;
  return (
    <Toast
      message={{
        tone: "failure",
        title: accountWords.problem(failed.problem, serverName(signIn.origin)),
        action: {
          label: noticesWords.tryAgain,
          onPress: () => {
            setClosed(null);
            setAttempt((count) => count + 1);
          },
        },
      }}
      keyboardHeight={keyboardHeight}
      onClose={() => {
        setClosed(failed.tap);
        setFailed(null);
      }}
    />
  );
}
