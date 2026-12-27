// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useOutgrownFileNotices } from "./useOutgrownFileNotices";
import { useShellError } from "./useShellError";

afterEach(cleanup);

it("names each file that grew too large to sync, until it is small again or gone", () => {
  const revealExplorerPath = vi.fn(async () => undefined);
  Object.assign(window, { dohcDesktop: { platform: "win32", revealExplorerPath } });
  const { result, rerender } = renderHook(
    ({ paths, workspaceId }: { paths: string[] | undefined; workspaceId: string }) => {
      const shell = useShellError(workspaceId);
      useOutgrownFileNotices({
        workspaceId,
        paths,
        reportShellFailure: shell.reportShellFailure,
        clearIdentity: shell.clearIdentity,
      });
      return shell;
    },
    { initialProps: { paths: ["logs/run.log", "film.mov"], workspaceId: "workspace" } as never },
  );
  const titles = () => result.current.shellErrors.map((row) => row.title).toSorted();
  expect(titles()).toEqual(["Too large to sync: film.mov", "Too large to sync: logs/run.log"]);
  const row = result.current.shellErrors.find(({ title }) => title?.endsWith("film.mov"))!;
  expect(row).toMatchObject({ tone: "warning", target: { to: "file", path: "film.mov" } });
  expect(row.action?.label).toBe("Show in File Explorer");
  act(() => row.action!.run());
  expect(revealExplorerPath).toHaveBeenCalledWith({ workspaceId: "workspace", path: "film.mov" });

  // Closing a row lasts while the file stays too large.
  act(() => result.current.dismissShellError(row.id));
  rerender({ paths: ["film.mov", "logs/run.log"], workspaceId: "workspace" });
  expect(titles()).toEqual(["Too large to sync: logs/run.log"]);
  rerender({ paths: undefined, workspaceId: "workspace" });
  expect(titles()).toEqual(["Too large to sync: logs/run.log"]);
  rerender({ paths: [], workspaceId: "workspace" });
  expect(titles()).toEqual([]);
  rerender({ paths: ["film.mov"], workspaceId: "workspace" });
  expect(titles()).toEqual(["Too large to sync: film.mov"]);

  // dohc keeps less of a protected file.
  rerender({ paths: ["film.mov", ".env"], workspaceId: "workspace" });
  const limits = result.current.shellErrors.map(({ message }) => /over \d+ MB/u.exec(message)?.[0]);
  expect(limits.toSorted()).toEqual(["over 1 MB", "over 10 MB"]);
});
