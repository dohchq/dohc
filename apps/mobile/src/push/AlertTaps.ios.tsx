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
import { recoverReply, replyOf, type RecoveredReply } from "./alertReply";
import { openTap, tapData, type AlertsState } from "./alerts";

const UNAVAILABLE: AlertsState = { status: "unavailable" };
const none = { subscribe: () => () => undefined, state: () => UNAVAILABLE };

interface TappedReply {
  readonly data: unknown;
  readonly reply: { readonly id: string; readonly text: string };
  /** Its words in a sign-in's drafts, added once however often it is looked at. */
  recovered: {
    readonly signIn: SignIn;
    readonly words: Promise<RecoveredReply | null>;
  } | null;
}

export function AlertTaps() {
  const router = useRouter();
  const response = Notifications.useLastNotificationResponse();
  const { account, signIn, alerts, workspaceList, chooseWorkspace, outbox, drafts } =
    useAccountStores();
  const outboxStatus = useSyncExternalStore(outbox.subscribe, () => outbox.state().status);
  const signedOut = useSyncExternalStore(
    account.subscribe,
    () => account.state().status === "signed-out",
  );
  const alertsState = useSyncExternalStore((alerts ?? none).subscribe, (alerts ?? none).state);
  const handled = useRef<string | null>(null);
  /** The unsent replies whose alerts were tapped, which iOS then took down, until their words are on disk. */
  const tapped = useRef(new Map<string, TappedReply>());
  const [failed, setFailed] = useState<ServerProblemKind | null>(null);
  const [attempt, setAttempt] = useState(0);
  const keyboardHeight = useKeyboardCover();
  /** The phone couldn't read what says whose reply an alert holds, or what it keeps. */
  const [unread, setUnread] = useState(false);
  /** A reply that wasn't sent, whose question this phone can't open, or can't yet, or whose words it can't save. */
  const [lost, setLost] = useState<{
    readonly signIn: SignIn;
    readonly text: string;
    readonly again: boolean;
    readonly kept: boolean;
  } | null>(null);

  useEffect(() => {
    // Sign out forgets them, as it does the drafts.
    if (signedOut) tapped.current.clear();
    const taken = response && response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER;
    // Kept, it would hide a tap on the chat's next alert, which Apple gives the same identifier.
    if (taken) Notifications.clearLastNotificationResponse();
    const request = response && !taken ? response.notification.request : null;
    const tap = request && response ? `${request.identifier} ${response.notification.date}` : null;
    const data = request && tapData(request);
    const reply = request && replyOf(request);
    // Held before anything here can wait, since the next tap replaces this one.
    if (reply && !signedOut && handled.current !== tap && !tapped.current.has(reply.id))
      tapped.current.set(reply.id, { data, reply, recovered: null });
    if (!signIn) return;
    if (outboxStatus !== "ready") {
      if (outboxStatus === "failed" && tapped.current.size > 0) setUnread(true);
      if (reply) return;
    }
    const recover = (each: TappedReply) => {
      if (each.recovered?.signIn === signIn) return each.recovered.words;
      const generation = async () => (await alerts?.savedGeneration()) ?? null;
      const words = recoverReply({ signIn, outbox, drafts, generation, ...each });
      const made = { signIn, words };
      each.recovered = made;
      // Whose words they are isn't known yet, so the next look asks again.
      words.catch(() => {
        if (each.recovered === made) each.recovered = null;
      });
      return words;
    };
    if (outboxStatus === "ready")
      for (const [id, each] of tapped.current) {
        if (id === reply?.id) continue;
        void (async () => {
          const words = await recover(each);
          if (!signIn.isCurrent()) return;
          if (!words || (await words.save())) return void tapped.current.delete(id);
          setLost({ signIn, text: words.text, again: true, kept: false });
        })().catch(() => {
          if (signIn.isCurrent()) setUnread(true);
        });
      }
    if (!tap || handled.current === tap) return;
    // Kept before anything the server answers, so the words outlast the alert this tap took down, and once, so Try
    // again doesn't bring back what the person has since changed or sent.
    const mine = reply && tapped.current.get(reply.id);
    const words = mine ? recover(mine) : Promise.resolve(null);
    if (alertsState.status === "loading") return;
    handled.current = tap;
    setFailed(null);
    setLost(null);
    setUnread(false);
    void (async () => {
      let unsent: RecoveredReply | null;
      try {
        unsent = await words;
      } catch {
        if (handled.current !== tap || !signIn.isCurrent()) return;
        handled.current = null;
        return setUnread(true);
      }
      const kept = unsent === null || (await unsent.save());
      // Alerts doesn't read it again by itself after a read that failed.
      const saved = (await alerts?.savedGeneration().catch(() => null)) ?? null;
      if (handled.current !== tap || !signIn.isCurrent()) return;
      if (unsent && !kept) {
        handled.current = null;
        return setLost({ signIn, text: unsent.text, again: true, kept });
      }
      const text = unsent?.text ?? null;
      const generation = () => alerts?.generation() ?? saved;
      const target = await openTap(signIn, data, generation, workspaceList);
      if (handled.current !== tap || !signIn.isCurrent()) return;
      if (target === null || target === "offline" || target === "server-busy") {
        handled.current = null;
        return text === null
          ? setFailed(target)
          : setLost({ signIn, text, again: true, kept: true });
      }
      Notifications.clearLastNotificationResponse();
      if (reply) tapped.current.delete(reply.id);
      if (target === "home") {
        if (text !== null) setLost({ signIn, text, again: false, kept: true });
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
          ...(text === null ? {} : { answer: target.messageId }),
        },
      });
    })();
  }, [
    response,
    signedOut,
    signIn,
    alerts,
    alertsState,
    attempt,
    workspaceList,
    chooseWorkspace,
    router,
    outbox,
    outboxStatus,
    drafts,
  ]);

  const again = () => {
    setFailed(null);
    setLost(null);
    setUnread(false);
    outbox.wake();
    setAttempt((count) => count + 1);
  };

  if (lost && lost.signIn === signIn)
    return (
      <Toast
        message={{
          tone: "failure",
          title: lost.kept ? chatWords.replyNotSent : chatWords.replyNotKept,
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
  if (unread && signIn)
    return (
      <Toast
        message={{
          tone: "failure",
          title: accountWords.savedUnreadable,
          action: {
            label: noticesWords.tryAgain,
            onPress: again,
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
          onPress: again,
        },
      }}
      keyboardHeight={keyboardHeight}
      onClose={() => setFailed(null)}
    />
  );
}
