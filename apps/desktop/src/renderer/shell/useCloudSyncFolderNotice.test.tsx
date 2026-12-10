// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useShellError } from "./useShellError";
import {
  type CloudSyncFolderNoticeState,
  cloudSyncFolderNotice,
  forgetCloudSyncFolderNoticesForTests,
  useCloudSyncFolderNotice,
} from "./useCloudSyncFolderNotice";

afterEach(() => {
  cleanup();
  forgetCloudSyncFolderNoticesForTests();
  localStorage.clear();
});

function mountShell(
  workspaceId: string,
  cloudSyncFolder: CloudSyncFolderNoticeState | null | undefined,
) {
  return renderHook(
    (props: { cloudSyncFolder: CloudSyncFolderNoticeState | null | undefined }) => {
      const shell = useShellError(workspaceId);
      const notice = useCloudSyncFolderNotice({
        workspaceId,
        cloudSyncFolder: props.cloudSyncFolder,
        report: shell.reportCloudSyncFolder,
      });
      return { shell, notice };
    },
    { initialProps: { cloudSyncFolder } },
  );
}

function relaunch(): void {
  forgetCloudSyncFolderNoticesForTests();
}

describe("useCloudSyncFolderNotice", () => {
  it("warns once with a toast and one row, across renders and remounts", () => {
    const first = mountShell("ws-od", undefined);
    expect(first.result.current.shell.shellErrors).toHaveLength(0);

    first.rerender({ cloudSyncFolder: { service: "OneDrive" } });
    first.rerender({ cloudSyncFolder: { service: "OneDrive" } });
    const rows = first.result.current.shell.shellErrors;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tone: "warning",
      ...cloudSyncFolderNotice("OneDrive"),
      details: [
        ["Detail", "cloud-sync-folder"],
        ["Service", "OneDrive"],
      ],
      kind: "cloud-sync-folder",
      retry: null,
      seen: false,
    });
    first.unmount();

    const second = mountShell("ws-od", { service: "OneDrive" });
    expect(second.result.current.shell.shellErrors).toMatchObject([
      { kind: "cloud-sync-folder", seen: true },
    ]);
    second.unmount();

    const other = mountShell("ws-gd", { service: null });
    expect(other.result.current.shell.shellErrors).toMatchObject([
      {
        ...cloudSyncFolderNotice(null),
        details: [["Detail", "cloud-sync-folder"]],
        seen: false,
      },
    ]);
  });

  it("suppresses the notice on open and future launches when the user already confirmed the folder", () => {
    mountShell("ws-confirmed", { service: "OneDrive", acknowledged: true }).unmount();
    relaunch();
    expect(
      mountShell("ws-confirmed", { service: "OneDrive" }).result.current.shell.shellErrors,
    ).toHaveLength(0);
  });
});
