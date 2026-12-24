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
import { recoverReply, replyOf } from "./alertReply";
import { openTap, tapData, type AlertsState } from "./alerts";

const UNAVAILABLE: AlertsState = { status: "unavailable" };
const none = { subscribe: () => () => undefined, state: () => UNAVAILABLE };

export function AlertTaps() {
  const router = useRouter();
  const response = Notifications.useLastNotificationResponse();
  const { signIn, alerts, workspaceList, chooseWorkspace, outbox, drafts } = useAccountStores();
  const outboxReady = useSyncExternalStore(
    outbox.subscribe,
    () => outbox.state().status === "ready",
  );
  const alertsState = useSyncExternalStore((alerts ?? none).subscribe, (alerts ?? none).state);
  const handled = useRef<string | null>(null);
  const recovered = useRef<{
    readonly tap: string;
    readonly signIn: SignIn;
    readonly words: Promise<string | null>;
  } | null>(null);
  const [failed, setFailed] = useState<ServerProblemKind | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** The phone couldn't read what says whose reply the alert holds. */
  const [unread, setUnread] = useState(false);
  /** A reply that wasn't sent, whose question this phone can't open, or can't yet. */
  const [lost, setLost] = useState<{
    readonly signIn: SignIn;
    readonly text: string;
    readonly again: boolean;
  } | null>(null);
  const keyboardHeight = useKeyboardCover();

  useEffect(() => {
    if (!response) return;
    // Kept, it would hide a tap on the chat's next alert, which Apple gives the same identifier.
    if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER)
      return Notifications.clearLastNotificationResponse();
    const { request, date } = response.notification;
    const tap = `${request.identifier} ${date}`;
    if (!signIn || handled.current === tap) return;
    const reply = replyOf(request);
    if (reply && !outboxReady) return;
    const data = tapData(request);
    // Kept before anything the server answers, so the words outlast the alert this tap took down, and once, so Try
    // again doesn't bring back what the person has since changed or sent.
    if (recovered.current?.tap !== tap || recovered.current.signIn !== signIn) {
      const generation = async () => (await alerts?.savedGeneration()) ?? null;
      const words = reply
        ? recoverReply({ signIn, outbox, drafts, data, reply, generation })
        : Promise.resolve(null);
      const made = { tap, signIn, words };
      recovered.current = made;
      // Whose words they are isn't known yet, so the next look asks again.
      words.catch(() => {
        if (recovered.current === made) recovered.current = null;
      });
    }
    const { words } = recovered.current;
    if (alertsState.status === "loading") return;
    handled.current = tap;
    setFailed(null);
    setLost(null);
    setUnread(false);
    const generation = () => alerts?.generation() ?? null;
    void (async () => {
      let unsent: string | null;
      try {
        unsent = await words;
      } catch {
        if (handled.current !== tap || !signIn.isCurrent()) return;
        handled.current = null;
        return setUnread(true);
      }
      const target = await openTap(signIn, data, generation, workspaceList);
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
    signIn,
    alerts,
    alertsState,
    attempt,
    workspaceList,
    chooseWorkspace,
    router,
    outbox,
    outboxReady,
    drafts,
  ]);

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
                  onPress: () => setAttempt((count) => count + 1),
                },
              }
            : {}),
        }}
        keyboardHeight={keyboardHeight}
        onClose={() => setLost(null)}
      />
    );
  if (unread && signIn)
    return (
      <Toast
        message={{
          tone: "failure",
          title: accountWords.savedUnreadable,
          action: {
            label: noticesWords.tryAgain,
            onPress: () => setAttempt((count) => count + 1),
          },
        }}
        keyboardHeight={keyboardHeight}
        onClose={() => setUnread(false)}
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
          onPress: () => setAttempt((count) => count + 1),
        },
      }}
      keyboardHeight={keyboardHeight}
      onClose={() => setFailed(null)}
    />
  );
}
