import { expect, it, vi } from "vitest";
import { executeCli } from "./index";
import { parseCliArguments } from "./args";

it("parses each version verb and refuses a missing or extra operand before transport", async () => {
  expect(parseCliArguments(["version", "list"], {})).toMatchObject({ verb: "versionList" });
  expect(parseCliArguments(["version", "list", "--archived"], {})).toMatchObject({
    verb: "versionList",
    includeArchived: true,
  });
  expect(parseCliArguments(["version", "compare", "Draft", "--after", "a.md"], {})).toMatchObject({
    verb: "versionCompare",
    version: "Draft",
    afterPath: "a.md",
  });
  expect(parseCliArguments(["version", "conflicts", "--after", "c1"], {})).toMatchObject({
    verb: "versionConflicts",
    afterConflictId: "c1",
  });
  const request = vi.fn();
  for (const argv of [
    ["version", "compare"],
    ["version", "compare", "Draft", "Later"],
    ["version", "list", "extra"],
  ]) {
    expect((await executeCli({ argv, request })).exitCode).toBe(1);
  }
  expect(request).not.toHaveBeenCalled();
});

it("marks binary files and conflicts, and exits 1 with a refusal's reason", async () => {
  const request = vi.fn(async () => ({
    ok: true,
    version: { id: "draft", name: "Draft" },
    files: [{ path: "logo.png", status: "added", binary: true }],
    nextAfterPath: null,
  }));
  expect(await executeCli({ argv: ["version", "compare", "Draft"], request })).toEqual({
    exitCode: 0,
    stdout: "added · logo.png · binary\n",
    stderr: "",
  });
  request.mockResolvedValueOnce({
    ok: true,
    nextAfterConflictId: "c1",
    conflicts: [
      {
        conflictId: "c1",
        path: "logo.png",
        sourceVersionId: "draft",
        targetVersionId: "main",
        origin: "sync",
        contentKind: "binary",
        currentText: null,
        incomingText: null,
        baseText: null,
      },
    ],
  } as never);
  expect((await executeCli({ argv: ["version", "conflicts"], request })).stdout).toBe(
    "c1 · sync · logo.png · binary\nMore conflicts; use --after c1\n",
  );
  request.mockResolvedValueOnce({
    ok: false,
    reason: "Versions belong to the owning workspace. Open it to continue.",
  } as never);
  expect(await executeCli({ argv: ["version", "list"], request })).toEqual({
    exitCode: 1,
    stdout: "",
    stderr: "dohc: Versions belong to the owning workspace. Open it to continue.\n",
  });
});

it("updates a version from Main, and archives or restores one", async () => {
  expect(parseCliArguments(["version", "update", "Draft"], {})).toMatchObject({
    verb: "versionUpdate",
    version: "Draft",
  });
  expect(parseCliArguments(["version", "archive", "Draft"], {})).toMatchObject({
    verb: "versionArchive",
    version: "Draft",
    restore: false,
  });
  expect(parseCliArguments(["version", "restore", "Draft"], {})).toMatchObject({
    verb: "versionArchive",
    version: "Draft",
    restore: true,
  });
  const request = vi.fn(async (_sent: unknown) => ({
    ok: true,
    version: { id: "draft", name: "Draft" },
    mergedFileCount: 2,
    unchangedFileCount: 0,
    conflictCount: 0,
    skippedProtectedFileCount: 1,
    conflicts: [],
    nextAfterConflictId: null,
  }));
  expect((await executeCli({ argv: ["version", "update", "Draft"], request })).stdout).toBe(
    "Updated Draft from Main · 2 files merged · 0 conflicts\n1 protected file changed on both sides kept the version's copy\n",
  );
  request.mockResolvedValueOnce({
    ok: true,
    version: { id: "draft", name: "Draft" },
    archived: false,
  } as never);
  expect((await executeCli({ argv: ["version", "restore", "Draft"], request })).stdout).toBe(
    "Restored Draft · draft\n",
  );
  expect(
    request.mock.calls.map(([sent]) => (sent as { verb: string; args: unknown }).verb),
  ).toEqual(["versionUpdate", "versionArchive"]);
  expect((request.mock.calls[1]![0] as { args: { restore: boolean } }).args.restore).toBe(true);
  request.mockClear();
  for (const argv of [
    ["version", "update"],
    ["version", "archive"],
    ["version", "restore"],
    ["version", "archive", "Draft", "Later"],
    ["version", "restore", "Draft", "Later"],
  ]) {
    expect((await executeCli({ argv, request })).exitCode, argv.join(" ")).toBe(1);
  }
  expect(request).not.toHaveBeenCalled();
});

it("names each computer's save of a joined file, and keeps one from the review it was read in", async () => {
  const conflict = {
    conflictId: "c1",
    path: "notes.md",
    sourceVersionId: "main",
    targetVersionId: "main",
    origin: "sync",
    contentKind: "text",
    currentText: "suitcasesmall bag",
    incomingText: "small bag",
    baseText: "bag",
    review: {
      id: "review-1",
      file: "joined",
      saves: [
        { id: "save-a", thisComputer: true, savedAtMs: 0, text: "suitcase" },
        { id: "save-b", thisComputer: false, savedAtMs: 60_000, text: "small bag" },
      ],
    },
  };
  const request = vi.fn(async (_sent: unknown) => ({
    ok: true,
    conflicts: [conflict],
    nextAfterConflictId: null,
  }));
  expect((await executeCli({ argv: ["version", "conflicts"], request })).stdout).toBe(
    [
      "c1 · sync · notes.md",
      "  dohc joined changes made apart, so the file is not what either computer saved.",
      "  This computer saved it 1970-01-01T00:00:00.000Z · keep it with --save save-a --review review-1",
      "  Another computer saved it 1970-01-01T00:01:00.000Z · keep it with --save save-b --review review-1",
      "",
    ].join("\n"),
  );
  const resolves = async (...flags: string[]) =>
    (await executeCli({ argv: ["version", "resolve", "c1", ...flags], request })).exitCode;
  expect(await resolves("--save", "save-a", "--review", "review-1")).toBe(0);
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({
      args: expect.objectContaining({
        resolution: { keep: "save", save: "save-a", review: "review-1" },
      }),
    }),
  );
  expect(await resolves("--keep", "current", "--review", "review-1")).toBe(0);
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({
      args: expect.objectContaining({ resolution: { keep: "current", review: "review-1" } }),
    }),
  );
  const sent = request.mock.calls.length;
  expect(await resolves("--save", "save-a")).toBe(1);
  expect(await resolves("--save", "save-a", "--review", "review-1", "--keep", "current")).toBe(1);
  expect(request).toHaveBeenCalledTimes(sent);
});
