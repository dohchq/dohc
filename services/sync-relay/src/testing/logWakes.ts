// Probes for "a committed Workspace log append wakes every held log reader".
// Each probe parks one waiter in a group `wakeLog` answers, so a test pins the
// observable contract without caring which code path delivers the wake.
import { expect, onTestFinished, vi } from "vitest";
import {
  accountFeedGatherGroup,
  accountFeedWaitGroup,
  browserChatWaitGroup,
  linkLogWaitGroup,
  ownerLogWaitGroup,
  type DiscussionActivityHub,
} from "../discussionActivity";

const READERS = [
  { name: "account-feed", group: accountFeedWaitGroup, personal: false },
  { name: "account-feed-gather", group: accountFeedGatherGroup, personal: false },
  { name: "browser-chat", group: browserChatWaitGroup, personal: false },
  { name: "link", group: linkLogWaitGroup, personal: false },
  { name: "owner", group: ownerLogWaitGroup, personal: false },
  { name: "personal", group: ownerLogWaitGroup, personal: true },
] as const;

export interface LogReaderProbes {
  /** Every held log reader answered within `withinMs`. */
  expectAllAnswered(withinMs?: number): Promise<void>;
  /** No held log reader answered, after giving a stray wake a moment to land. */
  expectNoneAnswered(): Promise<void>;
}

/** Parks one held reader per log wait group of `workspaceId`; released when the test ends. */
export function holdLogReaders(
  activity: DiscussionActivityHub,
  workspaceId: string,
): LogReaderProbes {
  const release = new AbortController();
  onTestFinished(() => release.abort());
  const answered = new Set<string>();
  for (const reader of READERS) {
    void activity
      .wait(reader.group(workspaceId), `probe:${reader.name}`, {
        holdMs: 30_000,
        signal: release.signal,
        shouldPark: () => true,
        personal: reader.personal,
      })
      .then(() => {
        if (!release.signal.aborted) answered.add(reader.name);
      });
  }
  return {
    async expectAllAnswered(withinMs = 2_000) {
      await vi.waitFor(
        () => expect([...answered].sort()).toEqual(READERS.map((reader) => reader.name)),
        { timeout: withinMs },
      );
    },
    async expectNoneAnswered() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([...answered]).toEqual([]);
    },
  };
}
