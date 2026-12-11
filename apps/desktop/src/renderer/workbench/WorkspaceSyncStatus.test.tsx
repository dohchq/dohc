// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceSyncStatus } from "./WorkspaceSyncStatus";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import { formatChatTime } from "../time";
import { REVEAL_MS, STALL_MS } from "../ui/useShownAfter";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function renderStatus(props: {
  syncStatus: SyncStatusResult | null;
  failedSaves?: number;
  ended?: boolean;
}) {
  return render(<WorkspaceSyncStatus failedSaves={0} {...props} />);
}

const dotOf = () =>
  screen.getByTestId("sync-status").querySelector("[data-dot]")?.getAttribute("data-dot");
const worded = () =>
  !screen
    .getByTestId("sync-status")
    .querySelector("span:not([data-dot])")
    ?.classList.contains("sr-only");

// A clean workspace whose only news is owner live delivery. A fresh object
// every call, so a rerender models a new status read rather than the same
// snapshot handed back.
function liveDeliveryStatus(
  ownerLiveDelivery: NonNullable<SyncStatusResult["ownerLiveDelivery"]>,
  ownerLiveDeliveryReason?: SyncStatusResult["ownerLiveDeliveryReason"],
): SyncStatusResult {
  return {
    state: "synced",
    pendingChangeCount: 0,
    lastSyncedAtMs: null,
    liveSessionsGeneration: 0,
    historyRecordingUnavailable: false,
    historyShareView: false,
    ownerLiveDelivery,
    ...(ownerLiveDeliveryReason ? { ownerLiveDeliveryReason } : {}),
  };
}

function syncState(
  state: SyncStatusResult["state"],
  syncFailure?: SyncStatusResult["syncFailure"],
): SyncStatusResult {
  return {
    state,
    pendingChangeCount: 1,
    lastSyncedAtMs: null,
    liveSessionsGeneration: 0,
    historyRecordingUnavailable: false,
    historyShareView: false,
    ...(syncFailure ? { syncFailure } : {}),
  };
}

describe("sync status surface", () => {
  it("names the server when the server is what failed", () => {
    const { rerender } = renderStatus({
      syncStatus: syncState("sync-failed", {
        cause: "server-unreachable",
        detail: "RelayUnreachableError: dohc could not reach the server.",
        sinceMs: 1,
        attempts: 1,
      }),
    });
    const status = screen.getByTestId("sync-status");
    expect(status.getAttribute("data-state")).toBe("sync-failed");
    expect(status.textContent).toBe("Server unreachable");
    rerender(
      <WorkspaceSyncStatus
        syncStatus={syncState("sync-failed", {
          cause: "unknown",
          detail: "Error: refused",
          sinceMs: 1,
          attempts: 1,
        })}
        failedSaves={0}
      />,
    );
    expect(screen.getByTestId("sync-status").textContent).toBe("Sync failed");
  });

  it("says the folder is missing instead of saved, even with failed saves", () => {
    renderStatus({
      syncStatus: { ...syncState("synced"), workspaceFolderMissing: true },
      failedSaves: 2,
    });
    expect(screen.getByTestId("sync-status").textContent).toBe("Folder missing");
    expect(dotOf()).toBe("attention");
    expect(worded()).toBe(true);
  });

  it("says the folder is missing over a share that ended", () => {
    renderStatus({
      syncStatus: { ...syncState("synced"), workspaceFolderMissing: true },
      ended: true,
    });
    expect(screen.getByTestId("sync-status").textContent).toBe("Folder missing");
    expect(dotOf()).toBe("attention");
    expect(worded()).toBe(true);
  });

  it("never shows the settled mark for a workspace that has not synced with a server", () => {
    const { rerender } = renderStatus({ syncStatus: syncState("synced") });
    const status = screen.getByTestId("sync-status");
    expect(dotOf()).toBe("saved");
    expect(status.getAttribute("title")).toBe("Saved on this computer");
    expect(status.querySelector(".text-success")).toBeNull();

    const syncedAtMs = Date.UTC(2026, 11, 4, 6, 45);
    rerender(
      <WorkspaceSyncStatus
        syncStatus={{ ...syncState("synced"), lastSyncedAtMs: syncedAtMs }}
        failedSaves={0}
      />,
    );
    expect(dotOf()).toBe("synced");
    expect(status.querySelector(".text-success")).not.toBeNull();
    expect(status.getAttribute("data-state")).toBe("synced");
    expect(status.getAttribute("title")).toBe(`Synced as of ${formatChatTime(syncedAtMs).label}.`);
    expect(status.textContent).toBe("Synced");
    expect(worded()).toBe(false);
  });

  // The server isn't the cause, so the title bar never names it. Signed out
  // is a choice, so it shows sync off, not a fault; an account dohc can't
  // confirm, or an expired sign-in, needs the person, so it takes the
  // attention mark. None borrows another's words.
  const BLOCKED_TITLE_BAR = {
    "not-connected": {
      words: "Connect server to sync",
      description: "Not syncing. Connect your server to sync this workspace.",
      dot: "off",
    },
    "account-unconfirmed": {
      words: "Could not confirm account",
      description: "Not syncing. dohc could not confirm this workspace's account.",
      dot: "attention",
    },
    "sign-in-expired": {
      words: "Sign in again to sync",
      description: "Not syncing. Your sign-in expired.",
      dot: "attention",
    },
  } as const;
  it.each(Object.keys(BLOCKED_TITLE_BAR) as Array<keyof typeof BLOCKED_TITLE_BAR>)(
    "says why a synced workspace isn't syncing (%s), and reads saved again once it can",
    (state) => {
      const expected = BLOCKED_TITLE_BAR[state];
      const { rerender } = renderStatus({ syncStatus: syncState(state) });
      const status = screen.getByRole("status", { name: expected.description });
      expect(status.getAttribute("data-state")).toBe(state);
      expect(status.textContent).toBe(expected.words);
      expect(status.getAttribute("title")).toBe(expected.description);
      expect(status.textContent).not.toMatch(/server unreachable/i);
      expect(`${status.textContent} ${status.getAttribute("title")}`).not.toMatch(
        /could not reach/i,
      );
      for (const other of Object.values(BLOCKED_TITLE_BAR)) {
        if (other !== expected) expect(status.textContent).not.toBe(other.words);
      }
      expect(dotOf()).toBe(expected.dot);
      expect(worded()).toBe(true);

      rerender(<WorkspaceSyncStatus syncStatus={syncState("synced")} failedSaves={0} />);
      expect(status.getAttribute("data-state")).toBe("synced");
      expect(status.getAttribute("aria-label")).toBe("Saved on this computer");
      expect(dotOf()).toBe("saved");
    },
  );

  // A file whose save failed: the title bar must not say saved over it.
  it("names the files that couldn't save instead of saved, and says saved again once they clear", () => {
    const { rerender } = renderStatus({ syncStatus: syncState("synced"), failedSaves: 1 });
    const status = screen.getByTestId("sync-status");
    expect(status.textContent).toBe("Could not save 1 file");
    expect(status.classList.contains("max-[1100px]:px-1.5")).toBe(true);
    expect(
      screen.getByText("Could not save 1 file").classList.contains("max-[1100px]:sr-only"),
    ).toBe(true);
    expect(status.getAttribute("aria-label")).toBe("Could not save 1 file");
    expect(status.getAttribute("data-state")).toBe("save-failed");
    expect(dotOf()).toBe("attention");
    expect(worded()).toBe(true);
    expect(status.textContent).not.toContain("saved");

    // It stays through a sync pass, so the mark does not flicker to Syncing.
    rerender(<WorkspaceSyncStatus syncStatus={syncState("syncing")} failedSaves={2} />);
    expect(status.textContent).toBe("Could not save 2 files");

    rerender(<WorkspaceSyncStatus syncStatus={syncState("synced")} failedSaves={0} />);
    expect(status.textContent).toBe("Saved on this computer");
    expect(status.getAttribute("data-state")).toBe("synced");
    expect(dotOf()).toBe("saved");
    expect(worded()).toBe(false);
  });

  it.each([
    { delivery: "preparing" as const, reason: undefined, label: "Starting live editing" },
    { delivery: "active" as const, reason: undefined, label: "Live editing active" },
    { delivery: "retrying" as const, reason: undefined, label: "Live editing retrying" },
    {
      delivery: "retrying" as const,
      reason: "document-unavailable" as const,
      label: "Live editing paused",
    },
    {
      delivery: "retrying" as const,
      reason: "restart-required" as const,
      label: "Live editing paused",
    },
    {
      delivery: "retrying" as const,
      reason: "session-host-refused" as const,
      label: "Live editing stopped",
    },
    {
      delivery: "retrying" as const,
      reason: "session-host-diverged" as const,
      label: "Live editing stopped",
    },
    {
      delivery: "retrying" as const,
      reason: "note-format-old" as const,
      label: "Live editing stopped",
    },
    {
      delivery: "retrying" as const,
      reason: "live-document-without-lineage" as const,
      label: "Live editing cannot start",
    },
    {
      delivery: "retrying" as const,
      reason: "live-edit-unadmitted" as const,
      label: "Live editing stopped",
    },
    {
      delivery: "retrying" as const,
      reason: "conflict-parent-withheld" as const,
      label: "Live editing cannot resume",
    },
    {
      delivery: "retrying" as const,
      reason: "live-history-over-budget" as const,
      label: "Live editing cannot start",
    },
    {
      delivery: "retrying" as const,
      reason: "live-start-failing" as const,
      label: "Live editing cannot start",
    },
    {
      delivery: "retrying" as const,
      reason: "server-unreachable" as const,
      label: "Live editing retrying",
    },
    {
      delivery: "retrying" as const,
      reason: "live-hosting-unavailable" as const,
      label: "Live editing unavailable",
    },
  ])("labels $delivery owner live delivery as $label", ({ delivery, reason, label }) => {
    renderStatus({ syncStatus: liveDeliveryStatus(delivery, reason) });
    const live = screen.getByTestId("owner-live-delivery-status");
    expect(live.textContent).toBe(label);
    expect(live.title).toBe(label);
    expect(screen.getByRole("status", { name: label })).toBe(live);
    expect(live.classList.contains("max-[1100px]:px-1.5")).toBe(true);
    expect(screen.getByText(label).classList.contains("max-[1100px]:sr-only")).toBe(true);
    expect(live.getAttribute("data-state")).toBe(delivery);
    if (reason === "conflict-parent-withheld") {
      expect(live.querySelector(".bg-warning")).not.toBeNull();
      expect(live.querySelector(".animate-spin")).toBeNull();
    }
    const status = screen.getByTestId("sync-status");
    expect(status.textContent).toContain("Saved on this computer");
    expect(status.contains(live)).toBe(false);
    expect(live.textContent).not.toMatch(/synced|up to date/i);
  });
});

describe("the first status read", () => {
  let now = 0;
  function pass(ms: number) {
    act(() => {
      now += ms;
      vi.advanceTimersByTime(ms);
    });
  }
  function startClock() {
    now = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(performance, "now").mockImplementation(() => now);
  }

  it("draws nothing for a quick read, a ring once it lasts, and says the status is unavailable once it stalls", () => {
    startClock();
    const { rerender } = renderStatus({ syncStatus: null });
    const slot = screen.getByTestId("sync-status");
    expect(slot.getAttribute("data-state")).toBe("unknown");
    expect(slot.getAttribute("role")).toBeNull();
    expect(slot.textContent).toBe("");
    expect(dotOf()).toBeUndefined();

    pass(REVEAL_MS);
    screen.getByRole("status", { name: "Checking sync status…" });
    expect(dotOf()).toBe("waiting");
    expect(worded()).toBe(false);

    pass(STALL_MS - REVEAL_MS);
    expect(dotOf()).toBe("stalled");
    expect(worded()).toBe(true);
    expect(screen.getByTestId("sync-status").textContent).toBe("Sync status unavailable");
    expect(screen.getByTestId("sync-status").getAttribute("title")).toBe(
      "Sync status unavailable. dohc shows it once this workspace opens.",
    );

    rerender(<WorkspaceSyncStatus syncStatus={syncState("synced")} failedSaves={0} />);
    expect(dotOf()).toBe("saved");
    expect(worded()).toBe(false);
  });
});
