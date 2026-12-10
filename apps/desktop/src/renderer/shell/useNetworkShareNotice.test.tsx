// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useShellError } from "./useShellError";
import {
  forgetNetworkShareNoticesForTests,
  networkShareNotice,
  useNetworkShareNotice,
} from "./useNetworkShareNotice";

afterEach(() => {
  cleanup();
  forgetNetworkShareNoticesForTests();
  localStorage.clear();
});

function mountShell(
  workspaceId: string,
  onNetworkShare: boolean,
  platform: NodeJS.Platform = "darwin",
) {
  return renderHook(
    (props: { onNetworkShare: boolean }) => {
      const shell = useShellError(workspaceId);
      const notice = useNetworkShareNotice({
        workspaceId,
        onNetworkShare: props.onNetworkShare,
        platform,
        report: shell.reportNetworkShare,
      });
      return { shell, notice };
    },
    { initialProps: { onNetworkShare } },
  );
}

describe("useNetworkShareNotice", () => {
  it("warns once with a toast and one row, across renders and remounts", () => {
    const first = mountShell("ws-nas", false);
    expect(first.result.current.shell.shellErrors).toHaveLength(0);

    first.rerender({ onNetworkShare: true });
    first.rerender({ onNetworkShare: true });
    const rows = first.result.current.shell.shellErrors;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tone: "warning",
      ...networkShareNotice("darwin"),
      details: [["Detail", "network-share"]],
      kind: "network-share",
      retry: null,
      seen: false,
    });
    first.unmount();

    const second = mountShell("ws-nas", true);
    expect(second.result.current.shell.shellErrors).toMatchObject([
      { kind: "network-share", seen: true },
    ]);
    second.unmount();

    const other = mountShell("ws-team", true);
    expect(other.result.current.shell.shellErrors).toMatchObject([
      { ...networkShareNotice("darwin"), seen: false },
    ]);
  });
});
