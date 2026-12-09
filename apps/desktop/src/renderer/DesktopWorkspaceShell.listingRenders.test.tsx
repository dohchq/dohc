// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { appendFileSync } from "node:fs";
import { act, render, screen, waitFor } from "@testing-library/react";
import { memo, Profiler, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import {
  DesktopWorkspaceShell,
  makeBridge,
  shellBootstrapProps,
  WORKSPACE,
} from "./DesktopWorkspaceShell.testHarness";

// A benchmark run sets POTATO_BENCH_OUT to collect the counts.
function benchRecord(values: Record<string, number>): void {
  const out = process.env.POTATO_BENCH_OUT;
  if (out) appendFileSync(out, `${JSON.stringify({ test: "listing", ...values })}\n`);
}

const renders = vi.hoisted(() => ({ explorer: 0, shell: 0 }));

vi.mock("./workbench/Explorer", async (importOriginal) => {
  const original = await importOriginal<typeof import("./workbench/Explorer")>();
  const Inner = original.Explorer;
  return {
    ...original,
    Explorer: memo(function CountedExplorer(props: ComponentProps<typeof Inner>) {
      renders.explorer += 1;
      return <Inner {...props} />;
    }),
  };
});

const LISTING = {
  visibility: { status: "ready" as const, rules: [] },
  files: [
    { path: "a.md", kind: "file" as const },
    { path: "notes/b.md", kind: "file" as const },
  ],
  folders: ["notes"],
};

describe("an activity refresh whose listing changed nothing", () => {
  it("leaves the Explorer alone", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listWorkspaceFiles.mockImplementation(async () => ({
      ...LISTING,
      files: LISTING.files.map((file) => ({ ...file })),
      folders: [...LISTING.folders],
    }));
    let inFlight = 0;
    for (const value of Object.values(bridge)) {
      if (typeof value === "function" && "getMockImplementation" in value) {
        const fn = value as ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>;
        const original = fn.getMockImplementation();
        if (!original) continue;
        fn.mockImplementation((...args: unknown[]) => {
          const result = original(...args);
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            inFlight += 1;
            return Promise.resolve(result).finally(() => {
              inFlight -= 1;
            });
          }
          return result;
        });
      }
    }
    vi.stubGlobal("dohcDesktop", bridge);
    render(
      <Profiler id="shell" onRender={() => (renders.shell += 1)}>
        <CollectionFieldWriteHost />
        <DesktopWorkspaceShell
          workspace={WORKSPACE}
          workspaces={[WORKSPACE]}
          {...shellBootstrapProps(bridge)}
          onSwitchWorkspace={() => {}}
        />
      </Profiler>,
    );
    const shell = await screen.findByTestId("workspace-shell");
    await waitFor(() => expect(shell.dataset.ready).toBe("true"));
    await screen.findAllByTestId("tree-row");
    // Wait for every initial workspace query to resolve and commit.
    await waitFor(() => {
      expect(bridge.listWorkspaceFiles).toHaveBeenCalled();
      expect(bridge.listSites).toHaveBeenCalled();
      expect(bridge.listCollections).toHaveBeenCalled();
      expect(inFlight).toBe(0);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const before = renders.explorer;
    const shellBefore = renders.shell;
    const listings = bridge.listWorkspaceFiles.mock.calls.length;
    const sites = bridge.listSites.mock.calls.length;
    // A note being typed in settles into its file about once a second.
    for (let tick = 1; tick <= 5; tick += 1) {
      act(() =>
        bridge.emitWorkspaceActivity({
          workspaceId: WORKSPACE.workspaceId,
          paths: ["a.md"],
          pathSetChanged: false,
        }),
      );
      await waitFor(() => {
        expect(bridge.listWorkspaceFiles).toHaveBeenCalledTimes(listings + tick);
        expect(bridge.listSites).toHaveBeenCalledTimes(sites + tick);
        expect(inFlight).toBe(0);
      });
      await act(async () => {
        await Promise.resolve();
      });
    }
    const perTick = (renders.explorer - before) / 5;
    benchRecord({
      explorerRendersPerRefresh: perTick,
      shellCommitsPerRefresh: (renders.shell - shellBefore) / 5,
    });
    expect(perTick).toBe(0);
  });
});
