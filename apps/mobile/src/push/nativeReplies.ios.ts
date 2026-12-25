import { chatWords } from "@dohc/interface-words/notices";
import * as Notifications from "expo-notifications";
import { useEffect, useSyncExternalStore } from "react";
import { alertReplies } from "../../modules/alert-reply";
import type { Account, SignIn } from "../server/account";
import type { Outbox } from "../server/outbox";
import { QUESTION_CATEGORY, REPLY_ACTION, sendAlertReply } from "./alertReply";
import type { Alerts } from "./alerts";
import type { TappedReplies } from "./tappedReplies";

/** Gives an open question's alert its Reply field, which needs the phone unlocked and doesn't open the app. */
function offerReplies(): void {
  void Notifications.setNotificationCategoryAsync(QUESTION_CATEGORY, [
    {
      identifier: REPLY_ACTION,
      buttonTitle: chatWords.reply,
      textInput: { submitButtonTitle: chatWords.send, placeholder: "" },
      options: { opensAppToForeground: false, isAuthenticationRequired: true },
    },
  ]).catch(() => undefined);
}

/**
 * Sends the replies typed in alerts, once the sign-in and the outbox are ready. A reply doesn't bring the app to the
 * front, but its phone is unlocked, so what a locked phone refused is read again. If they aren't ready in time, the
 * reply's own alert shows.
 */
export function useAlertReplies(
  account: Account,
  signIn: SignIn | null,
  alerts: Alerts | null,
  outbox: Outbox,
  tappedReplies: TappedReplies,
): void {
  const ready = useSyncExternalStore(outbox.subscribe, () => outbox.state().status === "ready");
  useEffect(() => {
    offerReplies();
    const subscription = alertReplies().addListener("onReply", () => {
      void account.restoreInFront();
      outbox.wake();
    });
    return () => subscription.remove();
  }, [account, outbox]);
  // From launch, whatever screen shows: expo-notifications remembers only the last tap.
  useEffect(() => {
    const hold = (response: Notifications.NotificationResponse | null) => {
      if (response?.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER)
        tappedReplies.hold(response.notification.request);
    };
    const subscription = Notifications.addNotificationResponseReceivedListener(hold);
    hold(Notifications.getLastNotificationResponse());
    const stop = tappedReplies.follow(account);
    return () => {
      stop();
      subscription.remove();
    };
  }, [account, tappedReplies]);
  useEffect(() => {
    if (!signIn || !alerts || !ready) return;
    const native = alertReplies();
    const send = () => {
      for (const reply of native.take())
        void sendAlertReply({ signIn, outbox, native, generation: alerts.savedGeneration, reply });
    };
    send();
    const subscription = native.addListener("onReply", send);
    return () => subscription.remove();
  }, [signIn, alerts, outbox, ready]);
}
