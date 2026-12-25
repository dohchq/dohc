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
        incomingPath: "brand/logo.png",
        sourceVersionId: "draft",
        targetVersionId: "main",
        origin: "sync",
        contentKind: "binary",
        currentText: null,
        incomingText: null,
        baseText: null,
      },
      {
        conflictId: "c2",
        path: "trip.md",
        sourceVersionId: "main",
        targetVersionId: "main",
        origin: "sync",
        contentKind: "text",
        currentText: "small baglarge",
        incomingText: "large",
        baseText: "big",
        review: { id: "r2", ownTextMomentId: "join-1" },
      },
    ],
  } as never);
  expect((await executeCli({ argv: ["version", "conflicts"], request })).stdout).toBe(
    "c1 · sync · logo.png · binary\n  The incoming side is at brand/logo.png\nc2 · sync · trip.md\n  Your own text from before is in History: dohc history show join-1 --before\nMore conflicts; use --after c1\n",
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

it("answers a sync conflict for the sides its review id names", async () => {
  const request = vi.fn(async (_sent: unknown) => ({
    ok: true,
    conflicts: [],
    nextAfterConflictId: null,
  }));
  for (const answer of [["--keep", "incoming"], ["--text", "both"], []])
    await executeCli({
      argv: ["version", "resolve", "c1", ...answer, "--review", "r1"],
      request,
    });
  expect(
    request.mock.calls.map(([sent]) => (sent as { args: { resolution: unknown } }).args.resolution),
  ).toEqual([
    { keep: "incoming", review: "r1" },
    { keep: "combined", text: "both", review: "r1" },
  ]);
});

it("names each page whose edits a version change kept in Notices", async () => {
  const kept = { ok: true, version: { id: "draft", name: "Draft" }, keptPages: ["trip/plan.md"] };
  const line =
    "“trip/plan.md” has edits that weren't saved to it. They are kept in Notices in dohc.\n";
  const page = { conflicts: [], nextAfterConflictId: null };
  const merged = { mergedFileCount: 0, unchangedFileCount: 0, conflictCount: 0, ...page };
  const resolved = { ok: true, keptPages: kept.keptPages, ...page };
  const print = async (argv: readonly string[], answer: object) =>
    await executeCli({ argv: ["version", ...argv], request: async () => answer });
  for (const [argv, answer, first] of [
    [["switch", "Draft"], { ...kept, changedFileCount: 1 }, "Switched to Draft · 1 file changed\n"],
    [
      ["merge", "Draft"],
      { ...kept, ...merged },
      "Merged Draft into Main · 0 files merged · 0 conflicts\n",
    ],
    [
      ["update", "Draft"],
      { ...kept, ...merged, skippedProtectedFileCount: 0 },
      "Updated Draft from Main · 0 files merged · 0 conflicts\n",
    ],
    [["resolve", "c1", "--keep", "current"], resolved, ""],
  ] as const)
    expect((await print(argv, answer)).stdout).toBe(first + line);
  // Only a change can keep a page's edits, so reading the conflicts names none.
  expect((await print(["conflicts"], resolved)).exitCode).toBe(1);
});
