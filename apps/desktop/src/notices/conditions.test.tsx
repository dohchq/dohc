// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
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

describe("the cloud-sync-folder condition", () => {
  const kind = "cloud-sync-folder";
  const facts = { service: "OneDrive" } as const;
  const row = {
    tone: "warning",
    title: "This workspace is inside OneDrive",
    message:
      "OneDrive can corrupt your workspace data when syncing across computers. Move this workspace to a local folder outside OneDrive.",
    details: [
      ["Detail", "cloud-sync-folder"],
      ["Service", "OneDrive"],
    ],
  };

  it("toasts once and keeps one row with copy details, across renders and remounts", () => {
    const first = mount(`ws-${kind}`, kind, undefined);
    expect(first.result.current.shellErrors).toHaveLength(0);
    first.rerender({ facts });
    first.rerender({ facts: { ...facts } });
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

  it("tells once per computer, not again on a later launch", () => {
    mount(`ws-launch-${kind}`, kind, facts).unmount();
    expect(localStorage.getItem(`dohc:cloud-sync-folder-notice:ws-launch-${kind}`)).not.toBeNull();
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
