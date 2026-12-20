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
  condition(
    "drive-no-atomic-placement",
    true,
    {
      message:
        "This drive cannot protect a file if another program changes it while dohc saves it. Keep this workspace on your computer's main drive to avoid data loss.",
      details: [["Detail", "no-atomic-placement"]],
    },
    "dohc:drive-no-atomic-placement-notice:",
  ),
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

  it.runIf(storageKey)("tells once per computer, not again on a later launch", () => {
    mount(`ws-launch-${kind}`, kind, facts).unmount();
    expect(localStorage.getItem(`${storageKey}ws-launch-${kind}`)).not.toBeNull();
    relaunch();
    expect(mount(`ws-launch-${kind}`, kind, facts).result.current.shellErrors).toHaveLength(0);
  });
});

describe("recovery copies", () => {
  const OTHER = ".dohc/engine/displaced/6b.1";
  const copies = (...paths: string[]) => ({
    paths: paths.map((copy) => ["", copy] as const),
    openFolder,
  });
  // A later launch that finds these copies: whether their row toasts.
  const toasts = (...paths: string[]) => {
    relaunch();
    const shell = mount("ws-copies", "kept-files", copies(...paths));
    const rows = shell.result.current.shellErrors;
    shell.unmount();
    expect(rows).toHaveLength(1);
    return !rows[0]!.seen;
  };

  it("toasts only for a copy this computer has not told of, and files the rest quietly", () => {
    expect(toasts(COPY)).toBe(true);
    expect(toasts(COPY)).toBe(false);
    expect(toasts(COPY, OTHER)).toBe(true);
    // A deleted copy is no news.
    expect(toasts(OTHER)).toBe(false);
  });
});
