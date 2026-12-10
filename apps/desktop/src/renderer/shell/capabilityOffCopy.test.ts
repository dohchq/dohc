import { describe, expect, it } from "vitest";
import type { SyncStatusResult } from "../../ipc/bridgeContract";
import {
  chatsOffCopy,
  historyOffPlaceholderCopy,
  versionCompareOffCopy,
} from "./capabilityOffCopy";

describe("refused data store copy", () => {
  it.each([
    ["foreign-database", "dohc cannot read this workspace's data store."],
    ["state-corrupt", "This workspace's data store is damaged."],
    [
      "unsupported-fingerprint",
      "This workspace's data store is not in the format this version of dohc uses.",
    ],
  ] as const)("directs every unavailable surface to recovery for %s", (cause, sentence) => {
    const status: SyncStatusResult = {
      state: "synced",
      pendingChangeCount: 0,
      lastSyncedAtMs: null,
      liveSessionsGeneration: 0,
      historyRecordingUnavailable: false,
      historyShareView: false,
      historyCaptureFailed: true,
      engineStoreRefused: cause,
    };
    for (const copy of [
      historyOffPlaceholderCopy(status),
      historyOffPlaceholderCopy({ ...status, historyShareView: true }),
      versionCompareOffCopy(status),
      chatsOffCopy(status),
    ]) {
      expect(copy).toBe(`${sentence} Open Notices and choose Rebuild to review recovery options.`);
    }
  });
});

describe("version-compare off copy", () => {
  const base = {
    state: "synced" as const,
    pendingChangeCount: 0,
    lastSyncedAtMs: null,
    liveSessionsGeneration: 0,
    historyRecordingUnavailable: false,
    historyShareView: false,
  };

  it("calls a failed capture build unavailable, never empty", () => {
    const copy = versionCompareOffCopy({
      ...base,
      historyRecordingUnavailable: true,
    });
    expect(copy).toBe(
      "dohc could not open versions for this workspace. Your files still save normally. Restart dohc to try again.",
    );
    expect(copy).not.toContain("no versions");
  });
});
