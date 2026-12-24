import { accountWords, type ServerProblemKind } from "@dohc/interface-words/account";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { Toast } from "../notices/Toast";
import { useKeyboardCover } from "../notices/useKeyboardCover";
import type { SignIn } from "../server/account";
import { serverName } from "../server/origin";
import { replyOf } from "./alertReply";
import { openTap, tapData, type AlertsState } from "./alerts";

const UNAVAILABLE: AlertsState = { status: "unavailable" };
const none = { subscribe: () => () => undefined, state: () => UNAVAILABLE };

export function AlertTaps() {
  const router = useRouter();
  const response = Notifications.useLastNotificationResponse();
  const { signIn, alerts, workspaceList, chooseWorkspace, tappedReplies } = useAccountStores();
  const alertsState = useSyncExternalStore((alerts ?? none).subscribe, (alerts ?? none).state);
  const held = useSyncExternalStore(tappedReplies.subscribe, tappedReplies.state);
  const handled = useRef<string | null>(null);
  const [failed, setFailed] = useState<ServerProblemKind | null>(null);
  const [attempt, setAttempt] = useState(0);
  const keyboardHeight = useKeyboardCover();
  /** A reply that wasn't sent, whose question this phone can't open, or can't yet. Its words are on disk. */
  const [lost, setLost] = useState<{
    readonly signIn: SignIn;
    readonly text: string;
    readonly again: boolean;
  } | null>(null);
  const request =
    response?.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER
      ? response.notification.request
      : null;
  const reply = request && replyOf(request);
  const unsent = reply && signIn ? tappedReplies.words(reply.id, signIn) : null;

  useEffect(() => {
    if (!response) return;
    // Kept, it would hide a tap on the chat's next alert, which Apple gives the same identifier.
    if (!request) return Notifications.clearLastNotificationResponse();
    tappedReplies.hold(request);
    const tap = `${request.identifier} ${response.notification.date}`;
    // A reply's chat opens once its words are on disk, whatever the server answers.
    if (!signIn || handled.current === tap || unsent === undefined) return;
    if (alertsState.status === "loading") return;
    handled.current = tap;
    setFailed(null);
    setLost(null);
    void (async () => {
      const data = tapData(request);
      // Alerts doesn't read it again by itself after a read that failed.
      const saved = (await alerts?.savedGeneration().catch(() => null)) ?? null;
      const target = await openTap(
        signIn,
        data,
        () => alerts?.generation() ?? saved,
        workspaceList,
      );
      if (handled.current !== tap || !signIn.isCurrent()) return;
      if (target === null || target === "offline" || target === "server-busy") {
        handled.current = null;
        return unsent === null ? setFailed(target) : setLost({ signIn, text: unsent, again: true });
      }
      Notifications.clearLastNotificationResponse();
      if (target === "home") {
        if (unsent !== null) setLost({ signIn, text: unsent, again: false });
        return router.navigate("/home");
      }
      chooseWorkspace(target.workspaceId);
      router.push({
        pathname: "/chat/[id]",
        params: {
          id: target.threadId,
          thread: "1",
          workspace: target.workspaceId,
          message: target.messageId,
          ...(unsent === null ? {} : { answer: target.messageId }),
        },
      });
    })();
  }, [
    response,
    request,
    unsent,
    signIn,
    alerts,
    alertsState,
    attempt,
    workspaceList,
    chooseWorkspace,
    tappedReplies,
    router,
  ]);

  const again = () => setAttempt((count) => count + 1);

  if (signIn && (held.unsaved !== null || held.unread))
    return (
      <Toast
        message={{
          tone: "failure",
          title: held.unsaved === null ? accountWords.savedUnreadable : chatWords.replyNotKept,
          ...(held.unsaved === null ? {} : { body: held.unsaved }),
          action: { label: noticesWords.tryAgain, onPress: tappedReplies.retry },
        }}
        keyboardHeight={keyboardHeight}
        onClose={() => {
          tappedReplies.dismiss();
          // Or the chat would open by itself once a later try saves them.
          Notifications.clearLastNotificationResponse();
        }}
      />
    );
  if (lost && lost.signIn === signIn)
    return (
      <Toast
        message={{
          tone: "failure",
          title: chatWords.replyNotSent,
          body: lost.text,
          ...(lost.again
            ? {
                action: {
                  label: noticesWords.tryAgain,
                  onPress: again,
                },
              }
            : {}),
        }}
        keyboardHeight={keyboardHeight}
        onClose={() => setLost(null)}
      />
    );
  if (!failed || !signIn) return null;
  return (
    <Toast
      message={{
        tone: "failure",
        title: accountWords.problem(failed, serverName(signIn.origin)),
        action: {
          label: noticesWords.tryAgain,
          onPress: again,
        },
      }}
      keyboardHeight={keyboardHeight}
      onClose={() => setFailed(null)}
    />
  );
}
