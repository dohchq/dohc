import { accountWords, type ServerProblemKind } from "@dohc/interface-words/account";
import { noticesWords } from "@dohc/interface-words/notices";
import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { alertReply } from "../../modules/alert-reply";
import { useAccountStores } from "../account/AccountProvider";
import { draftPlace } from "../conversation/drafts";
import { Toast } from "../notices/Toast";
import { isFields, text } from "../server/api";
import { serverName } from "../server/origin";
import { sendAlertReply } from "./alertReply";
import { openTap, tapData, type AlertsState } from "./alerts";
import { offerReplies, takeReplies } from "./nativeReplies.ios";

const UNAVAILABLE: AlertsState = { status: "unavailable" };
const none = { subscribe: () => () => undefined, state: () => UNAVAILABLE };

export function AlertTaps() {
  const router = useRouter();
  const response = Notifications.useLastNotificationResponse();
  const { signIn, alerts, workspaceList, chooseWorkspace, outbox, drafts } = useAccountStores();
  const alertsState = useSyncExternalStore((alerts ?? none).subscribe, (alerts ?? none).state);
  const handled = useRef<string | null>(null);
  const [failed, setFailed] = useState<ServerProblemKind | null>(null);
  const [attempt, setAttempt] = useState(0);
  const outboxReady = useSyncExternalStore(
    outbox.subscribe,
    () => outbox.state().status === "ready",
  );

  useEffect(offerReplies, []);
  // A reply waits here for the sign-in and the outbox. If they don't come in time, its "Not sent" alert shows.
  useEffect(() => {
    if (!signIn || !alerts || !outboxReady) return;
    return takeReplies((reply) => {
      const generation = alerts.savedGeneration;
      void sendAlertReply({ signIn, outbox, native: alertReply, generation, ...reply });
    });
  }, [signIn, alerts, outbox, outboxReady]);

  useEffect(() => {
    if (!response || response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const { request } = response.notification;
    if (!signIn || handled.current === request.identifier || alertsState.status === "loading")
      return;
    handled.current = request.identifier;
    setFailed(null);
    const generation = () => alerts?.generation() ?? null;
    const data = tapData(request);
    void openTap(signIn, data, generation, workspaceList).then((target) => {
      if (handled.current !== request.identifier) return;
      if (target === null || target === "offline" || target === "server-busy") {
        handled.current = null;
        return setFailed(target);
      }
      Notifications.clearLastNotificationResponse();
      if (target === "home") return router.navigate("/home");
      // A "Not sent" alert brings its reply back, to send from the chat as the question's answer.
      const reply = isFields(data) && text(data.reply) ? data.reply : null;
      if (reply !== null) {
        const place = draftPlace(signIn, target.workspaceId, target.threadId, "reply");
        const holder = { place, epoch: drafts.epoch() };
        drafts.edit(holder, reply);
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
          ...(reply === null ? {} : { answer: target.messageId }),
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
    drafts,
  ]);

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
