import { threadRoute } from "../workspace/threadRoute";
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

type Tap = Notifications.NotificationRequest;

export function AlertTaps() {
  const router = useRouter();
  const response = Notifications.useLastNotificationResponse();
  const { signIn, alerts, workspaceList, chooseWorkspace, tappedReplies } = useAccountStores();
  const alertsState = useSyncExternalStore((alerts ?? none).subscribe, (alerts ?? none).state);
  const held = useSyncExternalStore(tappedReplies.subscribe, tappedReplies.state);
  const keyboardHeight = useKeyboardCover();
  /** The last tap, taken from expo-notifications as it comes, and until its chat opens. */
  const [tap, setTap] = useState<Tap | null>(null);
  const seen = useRef<string | null>(null);
  /** The same, at once, so an earlier tap whose chat is still being looked up can't open over it. */
  const wanted = useRef<Tap | null>(null);
  /** What is being opened, or was and couldn't be. Only Try again opens that one now. */
  const tried = useRef<{ readonly tap: Tap; readonly signIn: SignIn } | null>(null);
  /** A tapped reply something was said about before its words were on disk. */
  const stalled = useRef<Tap | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState<ServerProblemKind | null>(null);
  /** A reply that wasn't sent, whose question this phone can't open, or can't yet. Its words are on disk. */
  const [lost, setLost] = useState<{
    readonly signIn: SignIn;
    readonly text: string;
    readonly action?: "retry" | "drafts";
  } | null>(null);
  const replyId = tap && (replyOf(tap)?.id ?? null);
  const unsent = replyId !== null && signIn ? tappedReplies.words(replyId, signIn) : null;

  useEffect(() => {
    if (!response) return;
    // Kept there, it would hide a tap on the chat's next alert, which Apple gives the same identifier.
    Notifications.clearLastNotificationResponse();
    if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const { request, date } = response.notification;
    const key = `${request.identifier} ${date}`;
    if (seen.current === key) return;
    const last = wanted.current && replyOf(wanted.current);
    if (last && last.id === replyOf(request)?.id) return;
    if (!tappedReplies.hold(request, signIn)) return;
    seen.current = key;
    if (last) tappedReplies.release(last.id);
    wanted.current = request;
    setTap(request);
    setFailed(null);
    setLost(null);
  }, [response, tappedReplies, signIn]);

  useEffect(() => {
    if (!tap || wanted.current !== tap || !signIn) return;
    // A reply's chat opens once its words are on disk, whatever the server answers.
    if (unsent === undefined) {
      if (replyId !== null && tappedReplies.stuck(replyId)) stalled.current = tap;
      return;
    }
    if (tried.current?.tap === tap && tried.current.signIn === signIn) return;
    if (unsent !== null && typeof unsent === "object") {
      // This alert is safe on disk, but opening its question would offer a different answer.
      wanted.current = null;
      setTap(null);
      if (replyId !== null) tappedReplies.release(replyId);
      if (unsent.copy !== null) setLost({ signIn, text: unsent.copy, action: "drafts" });
      return;
    }
    if (stalled.current === tap) {
      // Saved by itself since, perhaps much later, so the person says whether to open it.
      tried.current = { tap, signIn };
      if (unsent !== null) setLost({ signIn, text: unsent, action: "retry" });
      return;
    }
    if (alertsState.status === "loading") return;
    tried.current = { tap, signIn };
    void (async () => {
      const data = tapData(tap);
      // Alerts doesn't read it again by itself after a read that failed.
      const saved = (await alerts?.savedGeneration().catch(() => null)) ?? null;
      const generation = () => alerts?.generation() ?? saved;
      const target = await openTap(signIn, data, generation, workspaceList);
      if (wanted.current !== tap || !signIn.isCurrent()) return;
      // Cut short, so the next change here looks again.
      if (target === null) return void (tried.current = null);
      if (target === "offline" || target === "server-busy")
        return unsent === null
          ? setFailed(target)
          : setLost({ signIn, text: unsent, action: "retry" });
      wanted.current = null;
      setTap(null);
      if (replyId !== null) tappedReplies.release(replyId);
      if (target === "home") {
        if (unsent !== null) setLost({ signIn, text: unsent });
        return router.navigate("/home");
      }
      chooseWorkspace(target.workspaceId);
      router.push(
        threadRoute(target.workspaceId, target.threadId, {
          message: target.messageId,
          ...(unsent === null ? {} : { answer: target.messageId }),
        }),
      );
    })();
  }, [
    tap,
    replyId,
    unsent,
    held,
    signIn,
    alerts,
    alertsState,
    attempt,
    workspaceList,
    chooseWorkspace,
    tappedReplies,
    router,
  ]);

  // A pop-up closes before its action runs, so closing one never forgets the tap.
  const again = () => {
    tried.current = null;
    stalled.current = null;
    setAttempt((count) => count + 1);
  };

  // Of one reply it can't save, or else of all it can't read. Try again and closing act on those alone.
  const said = held.unsaved ? [held.unsaved.id] : held.unread;
  if (signIn && said.length > 0)
    return (
      <Toast
        message={{
          tone: "failure",
          title: held.unsaved ? chatWords.replyNotKept : accountWords.savedUnreadable,
          ...(held.unsaved ? { body: held.unsaved.text } : {}),
          action: {
            label: noticesWords.tryAgain,
            onPress: () => {
              tappedReplies.dismiss(said, false);
              tappedReplies.retry(said);
              if (replyId !== null && said.includes(replyId)) again();
            },
          },
        }}
        keyboardHeight={keyboardHeight}
        onClose={() => tappedReplies.dismiss(said)}
      />
    );
  if (lost && lost.signIn === signIn)
    return (
      <Toast
        message={{
          tone: "failure",
          title: chatWords.replyNotSent,
          body: lost.text,
          ...(lost.action === "retry"
            ? { action: { label: noticesWords.tryAgain, onPress: again } }
            : {}),
          ...(lost.action === "drafts"
            ? {
                action: {
                  label: noticesWords.needsYou,
                  onPress: () => {
                    if (signIn.isCurrent()) router.push("/needs-you");
                  },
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
        action: { label: noticesWords.tryAgain, onPress: again },
      }}
      keyboardHeight={keyboardHeight}
      onClose={() => setFailed(null)}
    />
  );
}
