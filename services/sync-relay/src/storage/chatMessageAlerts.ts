import {
  chatMessageCandidates,
  chatMessageInterest,
  readPushMessage,
} from "../chatMessageInterest";
import type { StorageContext } from "./context";
import { noticeChatMessage } from "./notices";
import { firstAppendSeq, recordPushArrival, recordPushDeliveries } from "./pushDeliveries";

/**
 * Alerts the people a new message is for: a push to their devices when the
 * relay sends pushes, and a Notice for a person's mention or reply. Both use
 * one candidate list. Runs inside the message append transaction, once per
 * message; no network work may enter here.
 */
export function recordChatMessageAlerts(
  storage: StorageContext,
  relaySeq: number,
  nowMs = Date.now(),
): void {
  const message = readPushMessage(storage, relaySeq);
  if (!message) return;
  if (
    Number(firstAppendSeq(storage, message.workspaceId, message.threadId, message.messageId)) !==
    relaySeq
  )
    return;
  recordPushArrival(storage, message, nowMs);
  const { pushConfigured, apnsConfigured } = storage.options;
  for (const candidate of chatMessageCandidates(storage, message)) {
    const interest = chatMessageInterest(storage, message, candidate);
    if (!interest) continue;
    if (pushConfigured || apnsConfigured)
      recordPushDeliveries(storage, message, candidate.userId, interest.reason, nowMs);
    // An agent's message to its owner reaches only the owner's phone.
    if (interest.reason !== "dm" && interest.reason !== "agent") {
      noticeChatMessage(storage, {
        message,
        recipientUserId: candidate.userId,
        reason: interest.reason,
        access: interest.access,
        nowMs,
      });
    }
  }
}
