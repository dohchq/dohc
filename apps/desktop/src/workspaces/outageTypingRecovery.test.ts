import { readFile, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { hasRetainedLiveDraft } from "./liveDraftRecovery";
import {
  writeTypingCheckpoint,
  readTypingCheckpoints,
  importTypingCheckpoints,
  registerTypingCheckpoint,
  type OutageTypingCheckpoint,
} from "./outageTypingRecovery";
const checkpoint: OutageTypingCheckpoint = {
  version: 2,
  checkpointId: "session-checkpoint",
  workspaceId: "workspace",
  versionId: "main",
  objectId: "object",
  path: "note.md",
  expectedClaimId: "claim",
  expectedStateVectorSha256: "a".repeat(64),
  expectedDiskSha256: "b".repeat(64),
  text: "typing",
  updateBase64: "AAA=",
  admittedBaseBase64: "AAA=",
  updates: [
    {
      requestId: "original",
      updateBase64: "AAA=",
      actorOriginId: "person",
      attribution: { actorKind: "human", onBehalfOf: "person", depth: 0 },
    },
  ],
};
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});
it("logs retirement failure after a committed import without reporting recovery failure", async () => {
  const directory = await createTestScratch("typing-cleanup-failure-");
  await writeTypingCheckpoint(directory, checkpoint);
  const failure = vi.fn(),
    refresh = vi.fn();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const locked = Object.assign(Error("checkpoint is locked"), { code: "EPERM" });
  vi.mocked(rmSync).mockImplementationOnce(() => {
    throw locked;
  });
  try {
    await importTypingCheckpoints(
      directory,
      "workspace",
      async () => ({ committed: true, outcome: "replayed", momentId: null }),
      failure,
      refresh,
    );
    expect(refresh).toHaveBeenCalledExactlyOnceWith("note.md", checkpoint.checkpointId, {
      committed: true,
      outcome: "replayed",
      momentId: null,
    });
    expect(failure).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "[desktop] typing recovery checkpoint cleanup failed",
      "note.md",
      locked,
    );
    expect(await readTypingCheckpoints(directory, "workspace")).toHaveLength(1);
    await importTypingCheckpoints(
      directory,
      "workspace",
      async () => ({ committed: true, outcome: "covered", momentId: null }),
      failure,
      refresh,
    );
    expect(await readTypingCheckpoints(directory, "workspace")).toEqual([]);
    expect(failure).not.toHaveBeenCalled();
  } finally {
    warning.mockRestore();
  }
});
it.each(["replayed", "covered", "imported"] as const)(
  "retires only the exact committed checkpoint (%s), refreshing recovery status",
  async (outcome) => {
    const directory = await createTestScratch("typing-retire-");
    await writeTypingCheckpoint(directory, checkpoint);
    const refresh = vi.fn();
    const failure = vi.fn();
    await importTypingCheckpoints(
      directory,
      "workspace",
      async (input) => {
        expect(input.updates).toEqual(checkpoint.updates);
        return { committed: true, outcome, momentId: outcome === "imported" ? "moment" : null };
      },
      failure,
      refresh,
    );
    expect(await readTypingCheckpoints(directory, "workspace")).toEqual([]);
    expect(refresh).toHaveBeenCalledExactlyOnceWith("note.md", checkpoint.checkpointId, {
      committed: true,
      outcome,
      momentId: outcome === "imported" ? "moment" : null,
    });
    expect(failure).not.toHaveBeenCalled();
    expect(await hasRetainedLiveDraft(directory, "workspace", "note.md", "object")).toBe(false);
  },
);
it("keeps a refused import for retry and reports one failure without failing workspace launch", async () => {
  const directory = await createTestScratch("typing-refused-");
  await writeTypingCheckpoint(directory, checkpoint);
  const failure = vi.fn();
  const refresh = vi.fn();
  await importTypingCheckpoints(
    directory,
    "workspace",
    async () => {
      throw Error("capture-recovery-refused:remote-human-author");
    },
    failure,
    refresh,
  );
  expect(failure).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "import", path: "note.md" }),
  );
  expect(refresh).not.toHaveBeenCalled();
  expect(await readTypingCheckpoints(directory, "workspace")).toHaveLength(1);
});
it("keeps the run an agent typed in through the checkpoint and its import", async () => {
  const directory = await createTestScratch("typing-agent-run-");
  const updates = [
    {
      requestId: "agent",
      updateBase64: "AAA=",
      actorOriginId: "codex",
      attribution: { actorKind: "agent" as const, onBehalfOf: "person", agentRunId: "run-1" },
    },
  ];
  await writeTypingCheckpoint(directory, { ...checkpoint, updates });
  expect((await readTypingCheckpoints(directory, "workspace"))[0]!.checkpoint.updates).toEqual(
    updates,
  );
  const importer = vi.fn(async (input: { updates: unknown }) => {
    expect(input.updates).toEqual(updates);
    return { committed: true as const, outcome: "replayed" as const, momentId: null };
  });
  await importTypingCheckpoints(directory, "workspace", importer, vi.fn(), vi.fn());
  expect(importer).toHaveBeenCalledOnce();
});
it("rejects tampered authors and does not send a malformed record to the engine", async () => {
  const directory = await createTestScratch("typing-invalid-");
  await writeTypingCheckpoint(directory, checkpoint);
  const row = (await readTypingCheckpoints(directory, "workspace"))[0]!;
  const raw = JSON.parse(await readFile(row.file, "utf8"));
  raw.updates[0].attribution.actorKind = "remote-person";
  await writeFile(row.file, JSON.stringify(raw));
  await expect(readTypingCheckpoints(directory, "workspace")).rejects.toThrow();
});

it("a later session never overwrites typing whose import was refused", async () => {
  const directory = await createTestScratch("typing-retained-");
  await writeTypingCheckpoint(directory, checkpoint);
  await importTypingCheckpoints(
    directory,
    "workspace",
    async () => {
      throw Error("capture-recovery-refused:remote-human-author");
    },
    () => {},
    () => {},
  );
  await writeTypingCheckpoint(directory, {
    ...checkpoint,
    checkpointId: "next-session",
    text: "later typing",
  });
  expect(
    (await readTypingCheckpoints(directory, "workspace")).map((r) => r.checkpoint.text).sort(),
  ).toEqual(["later typing", "typing"]);
});

it("imports a crash-left checkpoint while a new session owns the same open file", async () => {
  const directory = await createTestScratch("typing-crash-reopen-");
  await writeTypingCheckpoint(directory, checkpoint);
  const unregister = registerTypingCheckpoint(
    "workspace",
    async () => {},
    () => true,
    { checkpointId: "new-process-session", path: checkpoint.path },
  );
  const importer = vi.fn(async () => ({
    committed: true as const,
    outcome: "replayed" as const,
    momentId: null,
  }));
  try {
    await importTypingCheckpoints(directory, "workspace", importer, vi.fn(), vi.fn());
    expect(importer).toHaveBeenCalledOnce();
    expect(await readTypingCheckpoints(directory, "workspace")).toEqual([]);
  } finally {
    unregister();
  }
});
it("an oversized checkpoint fails alone and stays for Copy while other files recover", async () => {
  const directory = await createTestScratch("typing-oversized-");
  await writeTypingCheckpoint(directory, checkpoint);
  await writeTypingCheckpoint(directory, {
    ...checkpoint,
    checkpointId: "drawing-checkpoint",
    objectId: "drawing",
    path: "plan.excalidraw",
    text: "x".repeat(16 * 1024 * 1024 + 1),
  });
  const importer = vi.fn(async () => ({
    committed: true as const,
    outcome: "imported" as const,
    momentId: "moment",
  }));
  const failure = vi.fn();
  await importTypingCheckpoints(directory, "workspace", importer, failure, vi.fn());
  expect(importer).toHaveBeenCalledOnce();
  expect(importer).toHaveBeenCalledWith(expect.objectContaining({ path: "note.md" }));
  expect(failure).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "import",
      path: "plan.excalidraw",
      checkpointId: "drawing-checkpoint",
    }),
  );
  expect(
    (await readTypingCheckpoints(directory, "workspace")).map((row) => row.checkpoint.path),
  ).toEqual(["plan.excalidraw"]);
});
