// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderAppAnswer } from "../../ipc/bridgeContract";
import { siteTabPath } from "../workbench/workbenchState";
import { useFolderAppOffers } from "./useFolderAppOffers";

type Read = { workspaceId: string; folder: string };
let reads: Array<Read & { resolve(answer: FolderAppAnswer): void; reject(error: unknown): void }>;
let listeners: Set<(answer: FolderAppAnswer) => void>;

beforeEach(() => {
  reads = [];
  listeners = new Set();
  vi.stubGlobal("dohcDesktop", {
    getFolderApp: vi.fn(
      (payload: Read) =>
        new Promise<FolderAppAnswer>((resolve, reject) => {
          reads.push({ ...payload, resolve, reject });
        }),
    ),
    onFolderAppChanged: vi.fn((listener: (answer: FolderAppAnswer) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function app(workspaceId: string, folder: string): FolderAppAnswer {
  return {
    workspaceId,
    folder,
    isApp: true,
    run: { path: folder, entryPath: `${folder}/index.html`, previewMode: "static" },
  };
}

type Props = {
  workspaceId: string;
  enabled: boolean;
  expandedFolders: string[];
  activePath: string | null;
};
function setup(initial: Partial<Props> = {}) {
  const onError = vi.fn();
  const hook = renderHook((props: Props) => useFolderAppOffers({ ...props, onError }), {
    initialProps: {
      workspaceId: "one",
      enabled: true,
      expandedFolders: [],
      activePath: null,
      ...initial,
    },
  });
  return { ...hook, onError };
}

async function answer(index: number, value: FolderAppAnswer) {
  await act(async () => reads[index]!.resolve(value));
}

describe("folder app offers", () => {
  it("asks nothing for tree rows; only an expansion asks, once", async () => {
    const { result, rerender } = setup();
    expect(reads).toEqual([]);
    rerender({ workspaceId: "one", enabled: true, expandedFolders: ["site"], activePath: null });
    expect(reads.map((read) => read.folder)).toEqual(["site"]);
    await answer(0, app("one", "site"));
    expect(result.current.get("site")?.run?.entryPath).toBe("site/index.html");
    rerender({ workspaceId: "one", enabled: true, expandedFolders: ["site"], activePath: null });
    expect(reads).toHaveLength(1);
  });

  it("asks for the active file's folder on each navigation, never the root or a virtual tab", () => {
    const { rerender } = setup({ activePath: "site/index.html" });
    rerender({
      workspaceId: "one",
      enabled: true,
      expandedFolders: [],
      activePath: "site/about.html",
    });
    rerender({ workspaceId: "one", enabled: true, expandedFolders: [], activePath: "readme.md" });
    rerender({
      workspaceId: "one",
      enabled: true,
      expandedFolders: [],
      activePath: siteTabPath("site"),
    });
    expect(reads.map((read) => read.folder)).toEqual(["site", "site"]);
  });

  it("drops an answer for A that lands after A -> B -> A", async () => {
    const { result, rerender } = setup({ expandedFolders: ["site"] });
    rerender({ workspaceId: "two", enabled: true, expandedFolders: ["site"], activePath: null });
    rerender({ workspaceId: "one", enabled: true, expandedFolders: ["site"], activePath: null });
    expect(reads.map((read) => read.workspaceId)).toEqual(["one", "two", "one"]);
    await answer(0, app("one", "site"));
    await answer(1, app("two", "site"));
    expect(result.current.size).toBe(0);
    await answer(2, app("one", "site"));
    expect([...result.current.keys()]).toEqual(["site"]);
  });

  it("reports every failure of a folder, quietly after the first, until it reads or Try again", async () => {
    const { onError } = setup({ expandedFolders: ["site"] });
    const quiet = () => onError.mock.calls.map((call) => call[3]);
    await act(async () => reads[0]!.reject(new Error("listing failed")));
    expect(quiet()).toEqual([false]);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => reads[1]!.reject(new Error("listing failed")));
    expect(quiet()).toEqual([false, true]);

    act(() => onError.mock.calls[0]![2]());
    await act(async () => reads[2]!.reject(new Error("listing failed")));
    expect(quiet()).toEqual([false, true, false]);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await answer(3, { workspaceId: "one", folder: "site", isApp: false, run: null });
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => reads[4]!.reject(new Error("listing failed")));
    expect(quiet()).toEqual([false, true, false, false]);
  });
});
