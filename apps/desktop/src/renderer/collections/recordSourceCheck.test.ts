// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { useRecordSourceCheck } from "./recordSourceCheck";

afterEach(() => vi.unstubAllGlobals());

function readsAs(read: DohcDesktopBridge["readWorkspaceText"]) {
  const readWorkspaceText = vi.fn(read);
  vi.stubGlobal("dohcDesktop", { readWorkspaceText });
  return readWorkspaceText;
}

const RECORD = "---\nid: rec-1\nstatus: draft\n---\n\nBody\n";

describe("useRecordSourceCheck", () => {
  it("finds a lossy note", async () => {
    readsAs(async () => ({
      text: `${RECORD}\n1. Run this:\n\n   ![step](/docs/step.png)\n\n2. Done\n`,
      contentHash: "5b".repeat(32),
      truncated: false,
    }));
    const { result } = renderHook(() => useRecordSourceCheck("ws-1", "tasks/Plan.md"));
    await waitFor(() => expect(result.current).toEqual({ state: "lossy" }));
  });

  it.each<[string, DohcDesktopBridge["readWorkspaceText"]]>([
    [
      "fails",
      async () => {
        throw new Error("EBUSY");
      },
    ],
    ["is partial", async () => ({ text: RECORD, contentHash: null, truncated: true })],
  ])("can't check a record whose read %s", async (_, read) => {
    readsAs(read);
    const { result } = renderHook(() => useRecordSourceCheck("ws-1", "tasks/Plan.md"));
    await waitFor(() => expect(result.current).toEqual({ state: "unreadable" }));
  });
});
