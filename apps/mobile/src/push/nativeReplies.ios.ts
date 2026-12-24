import { chatWords } from "@dohc/interface-words/notices";
import * as Notifications from "expo-notifications";
import { alertReply } from "../../modules/alert-reply";
import { QUESTION_CATEGORY, REPLY_ACTION } from "./alertReply";
import { tapData } from "./alerts";

/** Gives an open question's alert its Reply field, which needs the phone unlocked and doesn't open the app. */
export function offerReplies(): void {
  alertReply.prepare(chatWords.replyNotSent);
  void Notifications.setNotificationCategoryAsync(QUESTION_CATEGORY, [
    {
      identifier: REPLY_ACTION,
      buttonTitle: chatWords.reply,
      textInput: { submitButtonTitle: chatWords.send, placeholder: "" },
      options: { opensAppToForeground: false, isAuthenticationRequired: true },
    },
  ]).catch(() => undefined);
}

interface AlertReply {
  readonly identifier: string;
  readonly data: unknown;
  readonly body: string;
}

// Collected as the bundle loads, since a reply can start the app, and one by one, since each is sent on its own.
const waiting: AlertReply[] = [];
const seen = new Set<string>();
const listeners = new Set<() => void>();

function collect(response: Notifications.NotificationResponse | null): void {
  if (response?.actionIdentifier !== REPLY_ACTION) return;
  const { request } = response.notification;
  if (seen.has(request.identifier)) return;
  seen.add(request.identifier);
  waiting.push({
    identifier: request.identifier,
    data: tapData(request),
    body: response.userText ?? "",
  });
  for (const listener of listeners) listener();
}
collect(Notifications.getLastNotificationResponse());
Notifications.addNotificationResponseReceivedListener(collect);

/** Hands over each reply once, those already waiting first. Returns a stop. */
export function takeReplies(send: (reply: AlertReply) => void): () => void {
  const take = () => {
    for (const reply of waiting.splice(0)) send(reply);
  };
  listeners.add(take);
  take();
  return () => void listeners.delete(take);
}
