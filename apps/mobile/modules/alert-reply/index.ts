import { requireNativeModule } from "expo";

/** What an alert says of a reply that wasn't sent, and what a tap on it opens. */
export interface NotSentAlert {
  readonly title: string;
  readonly body: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/**
 * Replies typed in an alert, each held by the identifier of its notification. From the moment one arrives, the app
 * stays awake for up to 30 seconds, and a "Not sent" alert is set to show unless `finish` comes first.
 */
export interface AlertReplyModule {
  /** The title of the "Not sent" alert, kept for a launch that ends before any of this runs. */
  prepare(notSentTitle: string): void;
  /** Milliseconds until the reply's "Not sent" alert shows, or 0 when it has or the reply isn't held. */
  remaining(identifier: string): number;
  /** Cancels the reply's alert, showing `instead` at once if given, and lets the app sleep. */
  finish(identifier: string, instead: NotSentAlert | null): Promise<void>;
}

export const alertReply: AlertReplyModule = requireNativeModule<AlertReplyModule>("AlertReply");
