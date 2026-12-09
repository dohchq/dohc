// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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
function renderStatus(props: { syncStatus: SyncStatusResult | null; failedSaves?: number }) {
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
  it("names identity setup while keeping the existing sync state", () => {
    const { rerender } = renderStatus({
      syncStatus: { ...syncState("syncing"), claimingIdentity: true },
    });
    expect(screen.getByTestId("sync-status").textContent).toBe("Setting up sync…");
    expect(screen.getByTestId("sync-status").getAttribute("data-state")).toBe("syncing");
    rerender(
      <WorkspaceSyncStatus
        syncStatus={{ ...syncState("sync-failed"), claimingIdentity: true }}
        failedSaves={0}
      />,
    );
    expect(screen.getByTestId("sync-status").textContent).toBe("Sync failed");
    rerender(<WorkspaceSyncStatus syncStatus={syncState("syncing")} failedSaves={0} />);
    expect(screen.getByTestId("sync-status").textContent).toBe("Syncing…");
  });

  // A pass in flight must not read "Saving…" beside a document that says
  // Saved. The files are on disk; only the sync is under way.
  it("calls a pass in flight syncing, never saving", () => {
    renderStatus({ syncStatus: syncState("syncing") });
    const status = screen.getByTestId("sync-status");
    expect(status.textContent).toBe("Syncing…");
    expect(status.textContent).not.toContain("Sav");
  });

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

  // A busy server needs nothing from the person, so it is a ring with
  // its words kept for the name, and a failed save still shows over it.
  it("shows a busy server as a ring, not a failure", () => {
    const busy = syncState("sync-failed", {
      cause: "server-busy",
      detail: "RelayBusyError: The server is busy.",
      sinceMs: 1,
      attempts: 3,
    });
    const { rerender } = renderStatus({ syncStatus: busy });
    const status = screen.getByRole("status", { name: "Server busy. dohc keeps trying to sync." });
    expect(status.getAttribute("data-state")).toBe("sync-failed");
    expect(status.getAttribute("title")).toBe("Server busy. dohc keeps trying to sync.");
    expect(status.textContent).toBe("Server busy");
    expect(dotOf()).toBe("ring");
    expect(worded()).toBe(false);
    rerender(<WorkspaceSyncStatus syncStatus={busy} failedSaves={1} />);
    expect(status.textContent).toBe("Could not save 1 file");
    expect(dotOf()).toBe("attention");
  });

  it("keeps the pinned testid/data-state and shows no count when clean", () => {
    renderStatus({
      syncStatus: {
        state: "synced",
        pendingChangeCount: 0,
        lastSyncedAtMs: null,
        liveSessionsGeneration: 0,
        historyRecordingUnavailable: false,
        historyShareView: false,
      },
    });
    const status = screen.getByTestId("sync-status");
    expect(status.getAttribute("data-state")).toBe("synced");
    expect(status.textContent).not.toContain("(");
  });

  it("shows a saved workspace as the dot alone, named for screen readers", () => {
    renderStatus({ syncStatus: syncState("synced") });
    const status = screen.getByRole("status", { name: "Saved on this computer" });
    expect(status.getAttribute("title")).toBe("Saved on this computer");
    expect(dotOf()).toBe("saved");
    expect(worded()).toBe(false);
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

  it("says sync is not running, and opens Notices, for a synced workspace whose History could not start", () => {
    const onOpenNotices = vi.fn();
    render(
      <WorkspaceSyncStatus
        syncStatus={{ ...syncState("synced"), syncNotRunning: true }}
        failedSaves={0}
        onOpenNotices={onOpenNotices}
      />,
    );
    const status = screen.getByTestId("sync-status");
    expect(status.getAttribute("data-state")).toBe("not-running");
    expect(status.textContent).toBe("Sync not running");
    expect(status.getAttribute("title")).toBe(
      "Not syncing. Sync needs this workspace's History, which could not start. Restart dohc to try again.",
    );
    expect(dotOf()).toBe("attention");
    expect(worded()).toBe(true);
    const button = screen.getByRole("button", { name: "Sync not running" });
    expect(button.classList.contains("px-1.5")).toBe(true);
    expect(screen.getByText("Sync not running").classList.contains("max-[1100px]:sr-only")).toBe(
      true,
    );
    fireEvent.click(button);
    expect(onOpenNotices).toHaveBeenCalledOnce();
  });

  it("shows a sync pass as a ring", () => {
    renderStatus({ syncStatus: syncState("syncing") });
    expect(dotOf()).toBe("ring");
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

  // Another account signed in syncs nothing, whatever main last reported, so
  // the dot takes the attention mark, as an unconfirmed account does.
  it("takes the attention mark while another account is signed in to a joined workspace", () => {
    const { rerender } = render(
      <WorkspaceSyncStatus syncStatus={syncState("synced")} failedSaves={0} otherAccount />,
    );
    const status = screen.getByTestId("sync-status");
    expect(status.textContent).toBe("Another account signed in");
    expect(status.getAttribute("title")).toBe(
      "Not syncing. This computer is signed in to another account than the one the owner invited.",
    );
    expect(dotOf()).toBe("attention");
    expect(worded()).toBe(true);
    rerender(<WorkspaceSyncStatus syncStatus={syncState("synced")} failedSaves={0} />);
    expect(dotOf()).toBe("saved");
  });

  // An ended copy syncs nothing, whatever main last reported. Its band says
  // why, so the mark carries no words beside it.
  it("takes the off mark, with no words beside it, once a membership ends", () => {
    const { rerender } = render(
      <WorkspaceSyncStatus syncStatus={syncState("synced")} failedSaves={0} ended />,
    );
    const status = screen.getByTestId("sync-status");
    expect(status.getAttribute("title")).toBe("Not syncing. This copy stays on this computer.");
    expect(dotOf()).toBe("off");
    expect(worded()).toBe(false);
    rerender(<WorkspaceSyncStatus syncStatus={syncState("synced")} failedSaves={0} />);
    expect(dotOf()).toBe("saved");
  });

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

  it("leaves conflicts, failed syncs and required updates ahead of a failed save", () => {
    const { rerender } = renderStatus({
      syncStatus: { ...syncState("conflict"), conflictCount: 1 },
      failedSaves: 1,
    });
    const status = screen.getByTestId("sync-status");
    expect(status.textContent).toBe("Conflict (1)");
    expect(status.getAttribute("data-state")).toBe("conflict");
    rerender(<WorkspaceSyncStatus syncStatus={syncState("sync-failed")} failedSaves={1} />);
    expect(status.textContent).toBe("Sync failed");
    rerender(
      <WorkspaceSyncStatus
        syncStatus={{ ...syncState("update-required"), updateRequired: "app" }}
        failedSaves={1}
      />,
    );
    expect(status.textContent).toBe("Update dohc to sync");
    expect(dotOf()).toBe("attention");
  });

  it("appends the conflict COUNT only in the conflict state", () => {
    renderStatus({
      syncStatus: {
        state: "conflict",
        pendingChangeCount: 2,
        lastSyncedAtMs: null,
        liveSessionsGeneration: 0,
        historyRecordingUnavailable: false,
        historyShareView: false,
        conflictCount: 2,
      },
    });
    expect(screen.getByTestId("sync-status").textContent).toContain("Conflict (2)");
  });

  it("names a lost connection as the server, not the cloud", () => {
    renderStatus({
      syncStatus: {
        ...syncState("sync-failed"),
        syncFailure: {
          cause: "server-unreachable",
          detail: "dohc could not reach the server.",
          sinceMs: 1,
          attempts: 1,
        },
      },
    });
    const status = screen.getByTestId("sync-status");
    expect(status.textContent).toBe("Server unreachable");
    expect(status.textContent).not.toMatch(/cloud/i);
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

  it("shows a live retry with no reason as a ring", () => {
    const liveDot = () =>
      screen
        .getByTestId("owner-live-delivery-status")
        .querySelector("[data-dot]")
        ?.getAttribute("data-dot");
    const { rerender } = renderStatus({ syncStatus: liveDeliveryStatus("retrying") });
    expect(liveDot()).toBe("ring");

    rerender(
      <WorkspaceSyncStatus
        syncStatus={liveDeliveryStatus("retrying", "document-unavailable")}
        failedSaves={0}
      />,
    );
    expect(liveDot()).toBeUndefined();
    rerender(
      <WorkspaceSyncStatus
        syncStatus={liveDeliveryStatus("retrying", "server-unreachable")}
        failedSaves={0}
      />,
    );
    expect(liveDot()).toBe("ring");
    rerender(<WorkspaceSyncStatus syncStatus={liveDeliveryStatus("active")} failedSaves={0} />);
    expect(liveDot()).toBeUndefined();
  });

  it.each(["preparing", "active"] as const)(
    "keeps a normal live editing state (%s) neutral",
    (delivery) => {
      renderStatus({ syncStatus: liveDeliveryStatus(delivery) });
      const live = screen.getByTestId("owner-live-delivery-status");
      expect(live.querySelector(".bg-subtle")).not.toBeNull();
      expect(live.querySelector(".bg-success, .bg-warning")).toBeNull();
    },
  );

  it("says nothing about live delivery when the status reports none", () => {
    renderStatus({
      syncStatus: {
        state: "synced",
        pendingChangeCount: 0,
        lastSyncedAtMs: null,
        liveSessionsGeneration: 0,
        historyRecordingUnavailable: false,
        historyShareView: false,
      },
    });
    expect(screen.queryByTestId("owner-live-delivery-status")).toBeNull();
  });

  // Live editing needs the server. While the title bar names the server as
  // the problem, live editing adds nothing, and it comes back by itself.
  it.each([
    {
      label: "Server unreachable",
      server: {
        state: "sync-failed" as const,
        syncFailure: {
          cause: "server-unreachable" as const,
          detail: "dohc could not reach the server.",
          sinceMs: 1,
          attempts: 1,
        },
      },
    },
  ])("hides live editing while the title bar says $label", ({ label, server }) => {
    const { rerender } = renderStatus({
      syncStatus: { ...liveDeliveryStatus("retrying"), ...server },
    });
    expect(screen.getByTestId("sync-status").textContent).toBe(label);
    expect(screen.queryByTestId("owner-live-delivery-status")).toBeNull();

    rerender(<WorkspaceSyncStatus syncStatus={liveDeliveryStatus("preparing")} failedSaves={0} />);
    expect(screen.getByTestId("owner-live-delivery-status").textContent).toBe(
      "Starting live editing",
    );
    rerender(<WorkspaceSyncStatus syncStatus={liveDeliveryStatus("active")} failedSaves={0} />);
    expect(screen.getByTestId("owner-live-delivery-status").textContent).toBe(
      "Live editing active",
    );
  });

  it("keeps live editing beside a sync failure that does not name the server", () => {
    renderStatus({
      syncStatus: {
        ...liveDeliveryStatus("retrying"),
        state: "sync-failed",
        syncFailure: { cause: "unknown", detail: "Error: boom", sinceMs: 1, attempts: 1 },
      },
    });
    expect(screen.getByTestId("sync-status").textContent).toBe("Sync failed");
    expect(screen.getByTestId("owner-live-delivery-status").textContent).toBe(
      "Live editing retrying",
    );
  });

  it.each([
    {
      label: "Connect server to sync",
      status: { state: "not-connected" as const },
      failedSaves: 0,
    },
    {
      label: "Could not confirm account",
      status: { state: "account-unconfirmed" as const },
      failedSaves: 0,
    },
    {
      label: "Sign in again to sync",
      status: { state: "sign-in-expired" as const },
      failedSaves: 0,
    },
    {
      label: "Could not save 1 file",
      status: { state: "account-unconfirmed" as const },
      failedSaves: 1,
    },
    {
      label: "Update dohc to sync",
      status: { state: "update-required" as const, updateRequired: "app" as const },
      failedSaves: 0,
    },
  ])("keeps live editing beside $label", ({ label, status, failedSaves }) => {
    renderStatus({ syncStatus: { ...liveDeliveryStatus("retrying"), ...status }, failedSaves });
    expect(screen.getByTestId("sync-status").textContent).toBe(label);
    expect(screen.getByTestId("owner-live-delivery-status").textContent).toBe(
      "Live editing retrying",
    );
  });

  it.each([
    ["app", "Update dohc to sync"],
    ["server", "Server needs an update"],
  ] as const)(
    "names the side to update when sync stopped on the relay API version (%s)",
    (updateRequired, label) => {
      renderStatus({
        syncStatus: {
          state: "update-required",
          pendingChangeCount: 0,
          lastSyncedAtMs: null,
          liveSessionsGeneration: 0,
          historyRecordingUnavailable: false,
          historyShareView: false,
          updateRequired,
        },
      });
      const status = screen.getByTestId("sync-status");
      expect(status.getAttribute("data-state")).toBe("update-required");
      expect(status.getAttribute("aria-label")).toBe(label);
      expect(status.textContent).toBe(label);
    },
  );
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

  it.each([
    { name: "a failed save", props: { failedSaves: 1 }, dot: "attention" },
    { name: "another account", props: { otherAccount: true }, dot: "attention" },
    { name: "an ended membership", props: { ended: true }, dot: "off" },
  ])("shows $name at once, with no wait before it", ({ props, dot }) => {
    startClock();
    render(<WorkspaceSyncStatus syncStatus={null} failedSaves={0} {...props} />);
    expect(dotOf()).toBe(dot);
    pass(STALL_MS);
    expect(dotOf()).toBe(dot);
  });
});
