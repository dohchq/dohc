// @vitest-environment jsdom
import type { SetAsideFiles } from "@dohc/workspace-contracts/relay";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useSetAsideFileNotices } from "./useSetAsideFileNotices";
import { useShellError } from "./useShellError";

afterEach(cleanup);

it("names the files missing from this computer and why, until they arrive", () => {
  const name = { reason: "name", count: 1, paths: ["What?.md"] } satisfies SetAsideFiles;
  const rules = {
    reason: "rules",
    count: 3,
    paths: ["renders/a.png", "renders/b.png"],
  } satisfies SetAsideFiles;
  const { result, rerender } = renderHook(
    ({ files }: { files: SetAsideFiles[] | undefined }) => {
      const shell = useShellError("workspace");
      useSetAsideFileNotices({
        workspaceId: "workspace",
        files,
        reportShellFailure: shell.reportShellFailure,
        clearIdentity: shell.clearIdentity,
      });
      return shell;
    },
    { initialProps: { files: [name, rules] as SetAsideFiles[] | undefined } },
  );
  const row = (start: string) =>
    result.current.shellErrors.find(({ title }) => title?.startsWith(start));
  expect(row("Not on this computer: What?.md")).toMatchObject({
    tone: "warning",
    message: expect.stringContaining("rename it on another device"),
  });
  expect(row("3 files are excluded from sync here")).toMatchObject({
    message: expect.stringContaining(".dohc/files.toml"),
    paths: rules.paths,
    lastLine: "And 1 more.",
  });

  // Closing a row lasts until its files change.
  act(() => result.current.dismissShellError(row("3 files")!.id));
  rerender({ files: [{ ...name }, { ...rules }] });
  expect(row("3 files")).toBeUndefined();
  rerender({ files: undefined });
  expect(row("Not on this computer")).toBeDefined();
  rerender({ files: [{ ...rules, count: 4 }] });
  expect(row("Not on this computer")).toBeUndefined();
  expect(row("4 files")).toBeDefined();
  rerender({ files: [{ reason: "storage", paths: [".env"], count: 1 }] });
  expect(row("Not on this computer: .env")?.message).toContain("local NTFS drive");
  rerender({ files: [] });
  expect(result.current.shellErrors).toEqual([]);
});
