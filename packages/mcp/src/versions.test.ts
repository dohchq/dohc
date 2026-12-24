import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { advertisedCapabilityTools } from "./capabilityExposure.fixture";
import { createDohcMcpServer } from "./server";
import { listVersionConflicts, resolveVersionConflict, type ToolContext } from "./tools";
import { versionResolutionSchema } from "@dohc/cli/protocol";

const tools = [
  "dohc_list_versions",
  "dohc_compare_version",
  "dohc_list_version_conflicts",
  "dohc_create_version",
  "dohc_switch_version",
  "dohc_merge_version",
  "dohc_update_version",
  "dohc_archive_version",
  "dohc_resolve_version_conflict",
];

it("offers the version tools to the owner only and sends them as the agent", async () => {
  expect((await advertisedCapabilityTools(undefined)).map((tool) => tool.name)).toEqual(
    expect.arrayContaining(tools),
  );
  for (const shareAccess of ["view", "comment", "edit"] as const) {
    const names = (await advertisedCapabilityTools(shareAccess)).map((tool) => tool.name);
    for (const tool of tools) expect(names).not.toContain(tool);
  }
  const request = vi.fn<NonNullable<ToolContext["request"]>>(async () => ({
    ok: false,
    reason: "Versions belong to the owning workspace. Open it to continue.",
  }));
  const server = createDohcMcpServer({ root: process.cwd(), home: process.cwd(), request });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await client.callTool({ name: "dohc_list_versions", arguments: {} });
    await client.callTool({ name: "dohc_list_versions", arguments: { includeArchived: true } });
    await client.callTool({
      name: "dohc_compare_version",
      arguments: { version: "Draft", afterPath: "a.md" },
    });
    await client.callTool({
      name: "dohc_list_version_conflicts",
      arguments: { afterConflictId: "c1" },
    });
    await client.callTool({ name: "dohc_create_version", arguments: { name: "Ideas" } });
    await client.callTool({ name: "dohc_switch_version", arguments: { version: "Draft" } });
    await client.callTool({ name: "dohc_merge_version", arguments: { version: "Draft" } });
    await client.callTool({ name: "dohc_update_version", arguments: { version: "Draft" } });
    await client.callTool({ name: "dohc_archive_version", arguments: { version: "Draft" } });
    await client.callTool({
      name: "dohc_archive_version",
      arguments: { version: "Draft", restore: true },
    });
    await client.callTool({
      name: "dohc_resolve_version_conflict",
      arguments: { conflictId: "c1", resolution: { keep: "combined", text: "both" } },
    });
  } finally {
    await client.close();
    await server.close();
  }
  expect(request.mock.calls.map(([sent]) => sent)).toEqual([
    expect.objectContaining({
      verb: "versionList",
      args: expect.objectContaining({ actor: "agent" }),
    }),
    expect.objectContaining({
      verb: "versionList",
      args: expect.objectContaining({ actor: "agent", includeArchived: true }),
    }),
    expect.objectContaining({
      verb: "versionCompare",
      args: expect.objectContaining({ actor: "agent", version: "Draft", afterPath: "a.md" }),
    }),
    expect.objectContaining({
      verb: "versionConflicts",
      args: expect.objectContaining({ actor: "agent", afterConflictId: "c1" }),
    }),
    expect.objectContaining({
      verb: "versionCreate",
      args: expect.objectContaining({ actor: "agent", name: "Ideas" }),
    }),
    expect.objectContaining({
      verb: "versionSwitch",
      args: expect.objectContaining({ actor: "agent", version: "Draft" }),
    }),
    expect.objectContaining({
      verb: "versionMerge",
      args: expect.objectContaining({ actor: "agent", version: "Draft" }),
    }),
    expect.objectContaining({
      verb: "versionUpdate",
      args: expect.objectContaining({ actor: "agent", version: "Draft" }),
    }),
    expect.objectContaining({
      verb: "versionArchive",
      args: expect.objectContaining({ actor: "agent", version: "Draft", restore: false }),
    }),
    expect.objectContaining({
      verb: "versionArchive",
      args: expect.objectContaining({ actor: "agent", version: "Draft", restore: true }),
    }),
    expect.objectContaining({
      verb: "versionResolve",
      args: expect.objectContaining({
        actor: "agent",
        conflictId: "c1",
        resolution: { keep: "combined", text: "both" },
      }),
    }),
  ]);
});

it("lists a newer version waiting behind a conflict, and refuses a malformed one", async () => {
  const listed = {
    conflictId: "c1",
    path: "notes.md",
    sourceVersionId: "main",
    targetVersionId: "main",
    origin: "sync",
    contentKind: "text",
    currentText: "mine",
    incomingText: "theirs",
    baseText: "base",
  };
  const waiting = {
    code: "resolve-existing-conflict",
    objectId: "notes-object",
    originId: "computer-d",
    originSeq: 4,
    message:
      "A newer version of notes.md from another computer is waiting. It comes in after this conflict is resolved.",
  };
  let answer: unknown = {
    ok: true,
    conflicts: [{ ...listed, waiting }, listed],
    nextAfterConflictId: null,
  };
  const request = vi.fn<NonNullable<ToolContext["request"]>>(async () => answer as never);
  const ctx = { root: process.cwd(), home: process.cwd(), request };
  await expect(listVersionConflicts(ctx, {})).resolves.toEqual(answer);
  for (const malformed of [
    { ...waiting, code: "conflict-wait-limit" },
    { ...waiting, message: "" },
    { ...waiting, originSeq: -1 },
    { ...waiting, path: "notes.md" },
  ]) {
    answer = {
      ok: true,
      conflicts: [{ ...listed, waiting: malformed }],
      nextAfterConflictId: null,
    };
    await expect(listVersionConflicts(ctx, {})).resolves.toMatchObject({ ok: false });
  }
});

it("names both saves of a joined file, and keeps either from the review it read", async () => {
  const review = {
    id: "review-1",
    file: "joined",
    saves: [
      { id: "save-a", thisComputer: true, savedAtMs: 100, text: "suitcase" },
      { id: "save-b", thisComputer: false, savedAtMs: 200, text: "small bag" },
    ],
  };
  const answer = {
    ok: true,
    conflicts: [
      {
        conflictId: "c1",
        path: "notes.md",
        sourceVersionId: "main",
        targetVersionId: "main",
        origin: "sync",
        contentKind: "text",
        currentText: "suitcasesmall bag",
        incomingText: "small bag",
        baseText: "bag",
        review,
      },
    ],
    nextAfterConflictId: null,
  };
  const request = vi.fn<NonNullable<ToolContext["request"]>>(async () => answer as never);
  const ctx = { root: process.cwd(), home: process.cwd(), request };
  await expect(listVersionConflicts(ctx, {})).resolves.toEqual(answer);
  for (const save of ["save-a", "save-b"]) {
    const resolution = { keep: "save" as const, save, review: "review-1" };
    await resolveVersionConflict(ctx, { conflictId: "c1", resolution });
    expect(request.mock.lastCall?.[0]).toMatchObject({ args: { resolution } });
  }
  // A save is only kept against the texts it was read beside.
  expect(versionResolutionSchema.safeParse({ keep: "save", save: "save-a" }).success).toBe(false);
});
