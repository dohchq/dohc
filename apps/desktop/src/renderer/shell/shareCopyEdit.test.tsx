// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GetRelayReceivedShareResult, ShareAccess } from "../../ipc/bridgeContract";
import type { MountedShare } from "../OpenSharedView";
import { addedShareNotice, useOpenShareToEdit } from "./shareCopyEdit";

const bridgeMock = { getRelayReceivedShare: vi.fn() };
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

beforeEach(() => {
  vi.resetAllMocks();
});

function mounted(access: ShareAccess | null, alreadyAdded = false, files = 2): MountedShare {
  return {
    shareId: "share-1",
    label: "ana",
    name: "Trip plan.md",
    files,
    access,
    alreadyAdded,
    left: false,
  };
}

function received(access: ShareAccess): GetRelayReceivedShareResult {
  return {
    found: true,
    share: {
      shareId: "share-1",
      granterEmail: "granter@dohc.test",
      genericChatWritable: false,
      grantId: "grant-1",
      generation: 1,
      createdAtMs: 1,
      shareCode: "dohc-share:share-1:http://localhost:1788",
      selector: { paths: ["docs"], versionId: null },
      access,
    },
  };
}

describe("the notice after adding a share", () => {
  it("says an Edit share was added and opens to edit, and its Open to edit runs the open", () => {
    const openToEdit = vi.fn();
    const notice = addedShareNotice(mounted("edit"), openToEdit);

    expect(notice.message).toBe("Added Trip plan.md to shared-with-me. Open it to edit.");
    expect(notice.action?.label).toBe("Open to edit");
    expect(openToEdit).not.toHaveBeenCalled();
    notice.action?.run();
    expect(openToEdit).toHaveBeenCalledOnce();
  });
});

describe("Open to edit", () => {
  function setup() {
    const onOpenShare = vi.fn();
    const reportError = vi.fn();
    const { result } = renderHook(() =>
      useOpenShareToEdit({ workspaceId: "ws-1", onOpenShare, reportError }),
    );
    return { open: result.current, onOpenShare, reportError };
  }

  it("opens the share at Edit with the file the person was reading", async () => {
    bridgeMock.getRelayReceivedShare.mockResolvedValue(received("edit"));
    const { open, onOpenShare, reportError } = setup();

    await open({ shareId: "share-1", path: "docs/plan.md" });

    expect(bridgeMock.getRelayReceivedShare).toHaveBeenCalledExactlyOnceWith({
      shareId: "share-1",
    });
    expect(onOpenShare).toHaveBeenCalledExactlyOnceWith({
      resolvedShare: {
        shareId: "share-1",
        shareCode: "dohc-share:share-1:http://localhost:1788",
        share: expect.objectContaining({ shareId: "share-1", access: "edit" }),
      },
      level: "edit",
      path: "docs/plan.md",
    });
    expect(reportError).not.toHaveBeenCalled();
  });
});
