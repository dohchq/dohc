// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState, type Dispatch, type SetStateAction } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { NoticeRow } from "../../ipc/bridgeContract";
import { noticeKey } from "../shell/useSentNotices";
import {
  NoticeCenter,
  WorkspaceErrorToast,
  type SentNotice,
  type WorkspaceErrorNotice,
} from "./NoticeCenter";

type Exit = { onfinish: (() => void) | null; cancel: Mock };
let exits: Exit[];
let animated: Mock;

beforeEach(() => {
  vi.useFakeTimers();
  exits = [];
  animated = vi.fn(() => {
    const exit: Exit = { onfinish: null, cancel: vi.fn() };
    exits.push(exit);
    return exit;
  });
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value: animated });
  hiddenErrors = [];
  hiddenSent = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(Element.prototype, "animate");
  delete document.documentElement.dataset.systemReducedMotion;
});

const later = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const finish = (exit: Exit | undefined) => act(() => exit?.onfinish?.());
const toggleNotices = () => fireEvent.click(screen.getByTestId("notice-center-toggle"));
const noop = () => undefined;

function success(
  id: string,
  atMs = 1,
  extra: Partial<WorkspaceErrorNotice> = {},
): WorkspaceErrorNotice {
  return {
    id,
    tone: "success",
    message: `Moved ${id}`,
    atMs,
    canRetry: false,
    seen: false,
    ...extra,
  };
}

function sent(noticeId: string, overrides: Partial<NoticeRow> = {}): SentNotice {
  return {
    notice: {
      store: "account",
      noticeId,
      kind: "mention",
      workspaceId: "ws",
      recipientShareId: null,
      senderKind: "person",
      senderLabel: "Ana",
      title: `Ana mentioned you in Trip ${noticeId}`,
      body: "Can you check day 2?",
      target: { path: "Trip/day-2.md" },
      createdAtMs: 1_700_000_000_000,
      readAtMs: null,
      postedHere: false,
      ...overrides,
    },
    folder: null,
    openable: true,
    retryable: false,
  };
}

const refusal = (reason: string) =>
  sent("refusal", {
    kind: "sync-refusal",
    refusalCoordinates: [{ originId: "peer", originSeq: 1, reasonSha256: reason.repeat(64) }],
  });

type Shown = { errors: WorkspaceErrorNotice[]; sent: SentNotice | null };
let hiddenErrors: string[] = [];
let hiddenSent: NoticeRow[] = [];
let show: Dispatch<SetStateAction<Shown>> = noop;

function Center(props: Partial<Shown>) {
  const [shown, setShown] = useState<Shown>({
    errors: props.errors ?? [],
    sent: props.sent ?? null,
  });
  useLayoutEffect(() => {
    show = setShown;
  }, []);
  return (
    <NoticeCenter
      workspaceId="ws"
      syncStatus={null}
      activeAgentRun={null}
      conflictSummaries={[]}
      onOpenHistory={noop}
      onOpenSettings={noop}
      onOpenConflicts={noop}
      onRefreshShareView={noop}
      onRebuildEngineStore={noop}
      workspaceErrors={shown.errors}
      onHideWorkspaceError={(id) => {
        hiddenErrors.push(id);
        setShown((current) => ({
          ...current,
          errors: current.errors.map((error) =>
            error.id === id ? { ...error, seen: true } : error,
          ),
        }));
      }}
      sentNoticeToast={shown.sent}
      onHideSentNoticeToast={(notice) => {
        hiddenSent.push(notice);
        setShown((current) =>
          current.sent && noticeKey(null, current.sent.notice) === noticeKey(null, notice)
            ? { ...current, sent: null }
            : current,
        );
      }}
    />
  );
}

const toasts = () => [
  ...screen.queryAllByTestId("workspace-shell-notice"),
  ...screen.queryAllByTestId("sent-notice-toast"),
];

describe("a toast that fades", () => {
  it("starts its exit 6 s after it shows and hides when the exit ends", () => {
    const onHide = vi.fn();
    render(<WorkspaceErrorToast error={success("a")} onHide={onHide} />);
    later(5_999);
    expect(animated).not.toHaveBeenCalled();
    later(1);
    expect(animated).toHaveBeenCalledExactlyOnceWith([{ opacity: 0 }], {
      duration: 120,
      easing: "cubic-bezier(0.4, 0, 1, 1)",
      fill: "forwards",
    });
    expect(onHide).not.toHaveBeenCalled();
    finish(exits[0]);
    expect(onHide).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("stops for the pointer and for focus, and starts its 6 s again once both leave", () => {
    const onHide = vi.fn();
    render(<WorkspaceErrorToast error={success("a")} onHide={onHide} />);
    const toast = screen.getByTestId("workspace-shell-notice");
    later(6_000);
    fireEvent.pointerEnter(toast);
    expect(exits[0]?.cancel).toHaveBeenCalled();
    finish(exits[0]);
    fireEvent.pointerLeave(toast);
    later(5_999);
    expect(exits).toHaveLength(1);
    later(1);
    expect(exits).toHaveLength(2);
    act(() => screen.getByRole("button", { name: "Dismiss workspace notice" }).focus());
    expect(exits[1]?.cancel).toHaveBeenCalled();
    fireEvent.pointerEnter(toast);
    fireEvent.pointerLeave(toast);
    later(60_000);
    expect(exits).toHaveLength(2);
    expect(onHide).not.toHaveBeenCalled();
  });

  it("stays while Show more has it open, and fades 6 s after it closes", () => {
    const onHide = vi.fn();
    const rows = ["a.md", "b.md", "c.md", "d.md"];
    render(
      <WorkspaceErrorToast
        error={success("a", 1, { title: "Moved 4 files", rows })}
        onHide={onHide}
      />,
    );
    const toast = screen.getByTestId("workspace-shell-notice");
    fireEvent.pointerEnter(toast);
    fireEvent.click(screen.getByTestId("workspace-shell-toast-more"));
    fireEvent.pointerLeave(toast);
    later(60_000);
    expect(animated).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("workspace-shell-toast-more"));
    later(5_999);
    expect(animated).not.toHaveBeenCalled();
    later(1);
    finish(exits[0]);
    expect(onHide).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("never fades with nothing to hide it", () => {
    render(<WorkspaceErrorToast error={success("a")} />);
    later(60_000);
    expect(animated).not.toHaveBeenCalled();
    expect(screen.getByTestId("workspace-shell-notice")).toBeTruthy();
  });

  it("hides at once when motion is reduced", () => {
    document.documentElement.dataset.systemReducedMotion = "true";
    const onHide = vi.fn();
    render(<WorkspaceErrorToast error={success("a")} onHide={onHide} />);
    later(6_000);
    expect(animated).not.toHaveBeenCalled();
    expect(onHide).toHaveBeenCalledExactlyOnceWith("a");
  });
});

describe("toasts in the notice center", () => {
  it("does not let a replaced sent toast's exit hide the one after it", () => {
    render(<Center sent={sent("a")} />);
    later(6_000);
    act(() => show((current) => ({ ...current, sent: sent("b") })));
    expect(exits[0]?.cancel).toHaveBeenCalled();
    finish(exits[0]);
    expect(hiddenSent).toEqual([]);
    expect(screen.getByTestId("sent-notice-toast").textContent).toContain("Trip b");
    later(6_000);
    finish(exits[1]);
    expect(hiddenSent.map((notice) => notice.noticeId)).toEqual(["b"]);
  });

  it("gives a refusal revised under the same id its own 6 s, safe from the old exit", () => {
    render(<Center sent={refusal("a")} />);
    later(6_000);
    act(() => show((current) => ({ ...current, sent: refusal("b") })));
    expect(exits[0]?.cancel).toHaveBeenCalled();
    finish(exits[0]);
    expect(hiddenSent).toEqual([]);
    later(5_999);
    expect(exits).toHaveLength(1);
    later(1);
    finish(exits[1]);
    expect(hiddenSent.map((notice) => notice.refusalCoordinates?.[0])).toEqual([
      { originId: "peer", originSeq: 1, reasonSha256: "b".repeat(64) },
    ]);
  });

  it("ends every fading toast when Notices opens mid-fade, queued ones too, and shows none on close", () => {
    render(<Center errors={[success("a", 1), success("b", 2)]} sent={sent("s")} />);
    expect(screen.getByTestId("workspace-shell-notice").textContent).toContain("Moved b");
    later(6_000);
    toggleNotices();
    expect(hiddenErrors.toSorted()).toEqual(["a", "b"]);
    expect(hiddenSent.map((notice) => notice.noticeId)).toEqual(["s"]);
    toggleNotices();
    expect(toasts()).toEqual([]);
    for (let visit = 0; visit < 3; visit += 1) {
      toggleNotices();
      later(1_000);
      toggleNotices();
    }
    later(60_000);
    expect(toasts()).toEqual([]);
  });

  it("ends a fading toast when Notices opens before its fade, and shows none after a long visit", () => {
    render(<Center errors={[success("a")]} sent={sent("s")} />);
    later(2_000);
    toggleNotices();
    later(60_000);
    toggleNotices();
    expect(toasts()).toEqual([]);
    expect(animated).not.toHaveBeenCalled();
  });

  it("shows a staying toast again when Notices closes", () => {
    const failure = {
      id: "d",
      message: "dohc could not sync.",
      atMs: 1,
      canRetry: false,
      seen: false,
    };
    render(<Center errors={[failure, success("k", 2, { stays: true })]} />);
    toggleNotices();
    toggleNotices();
    expect(screen.getByTestId("workspace-shell-notice").textContent).toContain("Moved k");
    expect(hiddenErrors).toEqual([]);
  });

  it("does not let an exit that ends after Notices opened hide a newer toast", () => {
    render(<Center errors={[success("a", 1)]} />);
    later(6_000);
    toggleNotices();
    toggleNotices();
    act(() => show((current) => ({ ...current, errors: [...current.errors, success("b", 2)] })));
    finish(exits[0]);
    expect(hiddenErrors).toEqual(["a"]);
    expect(screen.getByTestId("workspace-shell-notice").textContent).toContain("Moved b");
  });

  it("fades a sent notice that arrived while Notices was open 6 s after it closes", () => {
    render(<Center />);
    toggleNotices();
    act(() => show((current) => ({ ...current, sent: sent("s") })));
    later(30_000);
    toggleNotices();
    expect(screen.getByTestId("sent-notice-toast")).toBeTruthy();
    later(5_999);
    expect(animated).not.toHaveBeenCalled();
    later(1);
    finish(exits[0]);
    expect(hiddenSent.map((notice) => notice.noticeId)).toEqual(["s"]);
  });
});
