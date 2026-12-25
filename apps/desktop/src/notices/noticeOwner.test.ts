import { describe, expect, it, vi } from "vitest";
import { withErrorWords } from "../ipc/errorWords";
import { NoticeOwner } from "./noticeOwner";

type Shown = { words: string; toast: boolean } | { cleared: true };

const CAUSE = new Error("engine went away");
const LAST_CHANGES = "dohc could not read when each version last changed. engine went away";

function opened() {
  const shown: Shown[] = [];
  const row = { dismiss: () => {}, tryAgain: () => {} };
  const notices = new NoticeOwner(
    {
      report(words, cause, retry, _identity, quiet, onDismiss) {
        shown.push({ words: withErrorWords(words, cause), toast: !quiet });
        row.dismiss = onDismiss;
        row.tryAgain = retry;
      },
      clear: () => shown.push({ cleared: true }),
      file: () => {},
      clearKind: () => {},
    },
    "ws-1",
  );
  const retry = vi.fn();
  return { shown, row, retry, notices, notice: notices.open("versions-reads", retry) };
}

describe("NoticeOwner", () => {
  it("files a new toast when the cause fails again after the person dismissed its row", () => {
    const { shown, row, notice } = opened();
    notice.failed();
    notice.show({ read: "last-changes" }, CAUSE);
    row.dismiss();
    notice.failed();
    notice.show({ read: "last-changes" }, CAUSE);
    expect(shown).toEqual([
      { words: LAST_CHANGES, toast: true },
      { words: LAST_CHANGES, toast: true },
    ]);
  });

  it("runs the registered Try again, and takes the row back once the cause works", () => {
    const { shown, row, retry, notice } = opened();
    notice.failed();
    notice.show({ read: "last-changes" }, CAUSE);
    row.tryAgain();
    expect(retry).toHaveBeenCalledOnce();
    // Try again took the row back, so the next failure toasts again.
    notice.failed();
    notice.show({ read: "last-changes" }, CAUSE);
    notice.resolve();
    expect(shown).toEqual([
      { words: LAST_CHANGES, toast: true },
      { words: LAST_CHANGES, toast: true },
      { cleared: true },
    ]);
  });
});
