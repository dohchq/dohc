import { accountWords, type ServerProblemKind } from "@dohc/interface-words/account";
import { chatWords, noticesWords } from "@dohc/interface-words/notices";
import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAccountStores } from "../account/AccountProvider";
import { draftPlace } from "../conversation/drafts";
import { Toast } from "../notices/Toast";
import { serverName } from "../server/origin";
import { replyOf } from "./alertReply";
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
  const [failed, setFailed] = useState<ServerProblemKind | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** A reply that wasn't sent, whose question this phone can't open. */
  const [lost, setLost] = useState<string | null>(null);

  useEffect(() => {
    if (!response || response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const { request } = response.notification;
    if (!signIn || handled.current === request.identifier || alertsState.status === "loading")
      return;
    const reply = replyOf(request);
    if (reply && !outboxReady) return;
    handled.current = request.identifier;
    setFailed(null);
    const generation = () => alerts?.generation() ?? null;
    void openTap(signIn, tapData(request), generation, workspaceList).then((target) => {
      if (handled.current !== request.identifier || !signIn.isCurrent()) return;
      if (target === null || target === "offline" || target === "server-busy") {
        handled.current = null;
        return setFailed(target);
      }
      Notifications.clearLastNotificationResponse();
      // The outbox shows a reply it keeps in its chat. Any other comes back to the composer, to send as the answer.
      const kept = outbox.state().records.some((record) => record.operationId === reply?.id);
      const unsent = reply && !kept ? reply.text : null;
      if (target === "home") {
        setLost(unsent);
        return router.navigate("/home");
      }
      if (unsent !== null) {
        const place = draftPlace(signIn, target.workspaceId, target.threadId, "reply");
        const holder = { place, epoch: drafts.epoch() };
        drafts.edit(holder, unsent);
        drafts.leave(holder);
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
    });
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

  if (signIn && lost !== null)
    return (
      <Toast
        message={{ tone: "failure", title: chatWords.replyNotSent, body: lost }}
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
          onPress: () => setAttempt((count) => count + 1),
        },
      }}
      onClose={() => setFailed(null)}
    />
  );
}
