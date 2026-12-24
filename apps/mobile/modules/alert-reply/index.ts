import { requireNativeModule, type EventSubscription } from "expo";

/** A reply typed in an alert. */
export interface AlertReply {
  /** Unique to this reply. Apple gives every alert of one chat the same identifier, so that can't name it. */
  readonly id: string;
  readonly text: string;
  /** The alert's own fields, as the relay sent them. They prove nothing. */
  readonly data: Readonly<Record<string, unknown>>;
}

/** The words of an alert about a reply. It never shows the reply's own words: a tap gives them back. */
export interface ReplyAlert {
  readonly title: string;
  readonly body?: string;
  /** The outbox keeps the reply, so a tap opens its chat without giving the words back. */
  readonly kept?: true;
  /** A kept reply still to send, which opening the app does, so that takes the alert down. */
  readonly waiting?: true;
  /** The account that sent it, so a tap gives the words back to no other. */
  readonly owner?: string;
}

/**
 * Replies typed in an alert. From the moment one arrives, iOS keeps the app awake for up to 30 seconds, and has a
 * "Not sent" alert to show unless `finish` comes first, whatever happens to the app.
 */
export interface AlertReplyModule {
  /** The replies not taken yet, each once. */
  take(): AlertReply[];
  addListener(event: "onReply", listener: () => void): EventSubscription;
  /** Milliseconds until the reply's alert shows, or 0 when it has or the reply isn't held. */
  remaining(id: string): number;
  /** Changes what the reply's alert will say. False when it didn't, as when the alert has shown or iOS refused. */
  reword(id: string, alert: ReplyAlert): Promise<boolean>;
  /** Ends the reply: cancels its alert, or shows `alert` now, and lets the app sleep. Nothing for a reply not held. */
  finish(id: string, alert: ReplyAlert | null): Promise<void>;
  /**
   * Forgets every reply at once and takes down every alert, as when a sign-in ends. `alert`, with its own body, shows
   * if a reply was still being sent.
   */
  clear(alert: ReplyAlert | null): Promise<void>;
}

let native: AlertReplyModule | null = null;
export const alertReplies = (): AlertReplyModule =>
  (native ??= requireNativeModule<AlertReplyModule>("AlertReply"));
