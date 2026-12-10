// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode, useEffect, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShellError } from "../renderer/shell/useShellError";
import { forgetConditionsForTests, type ConditionFacts, type ConditionKind } from "./conditions";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const strict = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>;

// The shell, declaring one condition from an effect on every render, as the
// workspace shell declares from each status.
function mount<K extends ConditionKind>(
  workspaceId: string,
  kind: K,
  facts: ConditionFacts[K] | null | undefined,
) {
  return renderHook(
    (props: { facts: ConditionFacts[K] | null | undefined }) => {
      const shell = useShellError(workspaceId);
      useEffect(() => shell.noticeOwner.declare(kind, props.facts));
      return shell;
    },
    { initialProps: { facts }, wrapper: strict },
  );
}

// A later launch: this window's memory is gone, the profile's storage stays.
const relaunch = forgetConditionsForTests;

const openFolder = vi.fn();
const COPY = ".dohc/engine/displaced/6a6f62.0";
const SHARE_WORDS =
  "Anyone who can read this network share can read its History, including deleted text. To keep History private, move the workspace";

function condition<K extends ConditionKind>(
  kind: K,
  facts: ConditionFacts[K],
  row: Record<string, unknown>,
  storageKey?: string,
) {
  return { kind, facts, row, storageKey };
}

const CONDITIONS = [
  condition("drive-no-atomic-placement", true, {
    message:
      "This drive cannot protect a file if another program changes it while dohc saves it. Keep this workspace on your computer's main drive to avoid data loss.",
    details: [["Detail", "no-atomic-placement"]],
  }),
  condition(
    "network-share",
    { platform: "darwin" },
    {
      tone: "warning",
      title: "This workspace is on a network share",
      message: `${SHARE_WORDS} to this computer's drive.`,
      details: [["Detail", "network-share"]],
    },
    "dohc:network-share-notice:",
  ),
  condition(
    "cloud-sync-folder",
    { service: "OneDrive" },
    {
      tone: "warning",
      title: "This workspace is inside OneDrive",
      message:
        "OneDrive can corrupt your workspace data when syncing across computers. Move this workspace to a local folder outside OneDrive.",
      details: [
        ["Detail", "cloud-sync-folder"],
        ["Service", "OneDrive"],
      ],
    },
    "dohc:cloud-sync-folder-notice:",
  ),
  condition(
    "kept-files",
    { paths: [["", COPY]], openFolder },
    {
      message:
        "dohc kept recovery copies of files. Review the copies in .dohc/engine/displaced inside your workspace folder.",
      details: [["Copy", COPY]],
      action: { label: "Show recovery folder", run: openFolder },
    },
  ),
];

describe.each(CONDITIONS)("the $kind condition", ({ kind, facts, row, storageKey }) => {
  it("toasts once and keeps one row with copy details, across renders and remounts", () => {
    const first = mount(`ws-${kind}`, kind, undefined);
    expect(first.result.current.shellErrors).toHaveLength(0);
    first.rerender({ facts });
    first.rerender({ facts: JSON.parse(JSON.stringify(facts)) });
    const [filed] = first.result.current.shellErrors;
    expect(first.result.current.shellErrors).toEqual([
      {
        ...row,
        kind,
        retry: null,
        onDismiss: expect.any(Function),
        seen: false,
        id: filed!.id,
        atMs: filed!.atMs,
      },
    ]);
    first.unmount();

    expect(mount(`ws-${kind}`, kind, facts).result.current.shellErrors).toMatchObject([
      { ...row, seen: true },
    ]);
    expect(mount(`ws-other-${kind}`, kind, facts).result.current.shellErrors).toMatchObject([
      { ...row, seen: false },
    ]);
  });

  it("stays away once the row is dismissed, across remounts", () => {
    const first = mount(`ws-${kind}`, kind, facts);
    act(() => first.result.current.dismissShellError(first.result.current.shellErrors[0]!.id));
    first.rerender({ facts });
    expect(first.result.current.shellErrors).toHaveLength(0);
    first.unmount();
    expect(mount(`ws-${kind}`, kind, facts).result.current.shellErrors).toHaveLength(0);
  });

  it.runIf(storageKey)("tells each workspace once per computer, not once per launch", () => {
    mount(`ws-${kind}`, kind, facts).unmount();
    expect(localStorage.getItem(`${storageKey}ws-${kind}`)).not.toBeNull();
    relaunch();
    expect(mount(`ws-${kind}`, kind, facts).result.current.shellErrors).toHaveLength(0);
  });

  it.runIf(storageKey)(
    "tells again next launch when this computer's storage refuses to keep the fact",
    () => {
      const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
      try {
        mount(`ws-${kind}`, kind, facts).unmount();
        expect(mount(`ws-${kind}`, kind, facts).result.current.shellErrors).toMatchObject([
          { seen: true },
        ]);
        relaunch();
        expect(mount(`ws-${kind}`, kind, facts).result.current.shellErrors).toMatchObject([
          { seen: false },
        ]);
      } finally {
        setItem.mockRestore();
      }
    },
  );

  it.runIf(!storageKey)("tells again each launch", () => {
    mount(`ws-${kind}`, kind, facts).unmount();
    relaunch();
    expect(mount(`ws-${kind}`, kind, facts).result.current.shellErrors).toMatchObject([
      { seen: false },
    ]);
  });
});

describe("the network-share condition", () => {
  it("names the place that keeps History private on this computer", () => {
    for (const [platform, destination] of [
      ["darwin", "to this computer's drive"],
      ["linux", "to this computer's drive"],
      ["win32", "to your user folder on this computer"],
    ] as const) {
      const shell = mount(`ws-${platform}`, "network-share", { platform });
      expect(shell.result.current.shellErrors).toMatchObject([
        { message: `${SHARE_WORDS} ${destination}.` },
      ]);
      shell.unmount();
    }
  });
});

describe("the cloud-sync-folder condition", () => {
  it("names no service it does not know", () => {
    expect(
      mount("ws-cloud", "cloud-sync-folder", { service: null }).result.current.shellErrors,
    ).toMatchObject([
      {
        title: "This workspace is in a cloud-synced folder",
        message:
          "Cloud sync can corrupt your workspace data across computers. Move this workspace to a local folder outside cloud sync.",
        details: [["Detail", "cloud-sync-folder"]],
      },
    ]);
  });
});

describe("the kept-files condition", () => {
  const paths = [["a.md", ".dohc/engine/displaced/6a31.0"]] as const;

  it("names each original and runs the folder step from its row", () => {
    const open = vi.fn();
    const shell = mount("ws-kept", "kept-files", { paths, openFolder: open });
    const [row] = shell.result.current.shellErrors;
    expect(row!.details).toEqual([["a.md", paths[0][1]]]);
    act(() => shell.result.current.runShellErrorAction(row!.id));
    expect(open).toHaveBeenCalledOnce();
  });

  it("clears the row when the copies are gone, and toasts when copies come back", () => {
    const shell = mount("ws-kept", "kept-files", { paths, openFolder });
    shell.rerender({ facts: null });
    expect(shell.result.current.shellErrors).toHaveLength(0);
    shell.rerender({ facts: { paths, openFolder } });
    expect(shell.result.current.shellErrors).toMatchObject([{ seen: false }]);
  });

  it("toasts newly kept copies after the person dismissed the earlier ones", () => {
    const first = mount("ws-kept", "kept-files", { paths, openFolder });
    act(() => first.result.current.dismissShellError(first.result.current.shellErrors[0]!.id));
    first.unmount();
    const again = mount("ws-kept", "kept-files", { paths, openFolder });
    expect(again.result.current.shellErrors).toHaveLength(0);
    again.rerender({
      facts: { paths: [...paths, ["b.md", ".dohc/engine/displaced/6a32.0"]], openFolder },
    });
    expect(again.result.current.shellErrors).toMatchObject([{ seen: false }]);
  });
});
