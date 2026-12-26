import { describe, expect, it, vi } from "vitest";
import type { VersionedTextMoment } from "@dohc/workspace-contracts/engine";
import { parseAutomationsFile } from "@dohc/workspace-contracts/automations";
import { definitionHash } from "@dohc/automation-executor/automation-plan";
import {
  restoreDirectWrites,
  type DirectWriteFile,
  type StopAndRestoreDependencies,
} from "./stopAndRestore";
import { restoreRequestId } from "./restoreWriteIdentity";

const KEPT = {
  id: "f".repeat(32),
  path: "trip/Tasks/Untitled.md",
  field: "Finished on",
  recordId: null,
};
const SCHEMA = "name: Packing\nfields:\n  Title:\n    type: text\n";
const SCHEMA_TWO = "name: Packing\nfields:\n  Title:\n    type: text\n  Count:\n    type: number\n";
const STAMP =
  "  - id: stamp\n    name: Stamp\n    when: record-added\n    do:\n      - set:\n          Title: Packed\n";
const WIPE =
  "  - id: wipe\n    name: Wipe\n    when: record-added\n    do:\n      - set:\n          Title: gone\n";
const WIPE_TWO =
  "  - id: wipe\n    name: Wipe\n    when: record-added\n    do:\n      - set:\n          Title: really gone\n";
const automations = (...items: string[]) => `version: 1\nautomations:\n${items.join("")}`;
const RECORD = "---\nTitle: Tent\n---\n";

it("writes no file when the batch intent cannot be saved", async () => {
  const original = moment("one", "object", "notes/one.txt", "old", "new"),
    e = engine([original]);
  expect(
    await restoreDirectWrites(
      {
        ...e.dependencies,
        recordRestoreIntents: async () => {
          throw Error("intent failed");
        },
      },
      [file(original.id, original.objectId, original.path)],
    ),
  ).toMatchObject({ restored: [], unfinished: { message: "intent failed" } });
  expect(e.restored).toEqual([]);
});

it("recovers every restored file after a crash before barrier", async () => {
  const originals = Array.from({ length: 3 }, (_, i) =>
    moment(`m-${i}`, `o-${i}`, `notes/${i}.txt`, "old", "new"),
  );
  originals.forEach((m) => {
    m.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
  });
  const e = engine(originals);
  const requestId = (id: string) => restoreRequestId("saved-session", id);
  const restore = e.dependencies.restore;
  const durable: string[] = [];
  let fail = true;
  const deps = {
    ...e.dependencies,
    restore: async (...args: Parameters<typeof restore>) => {
      const result = await restore(...args);
      if (result.kind === "restored")
        e.all.find((m) => m.id === result.receipt.restoredMomentId)!.metadata = {
          origin: "restore",
          correlationId: requestId(args[0]),
        };
      return result;
    },
    recordRestores: async (receipts: readonly { restoredMomentId: string }[]) => {
      if (fail) throw Error("crash before barrier");
      durable.push(...receipts.map((r) => r.restoredMomentId));
    },
  };
  const files = originals.map((m) => file(m.id, m.objectId, m.path));
  expect(await restoreDirectWrites(deps, files)).toMatchObject({
    restored: [],
    unfinished: { step: "files" },
  });
  expect(e.restored).toHaveLength(3);
  expect(durable).toEqual([]);
  e.all.push(moment("teammate", originals[0]!.objectId, originals[0]!.path, "old", "teammate"));
  fail = false;
  const result = await restoreDirectWrites({ ...deps, replayRequestId: requestId }, files);
  expect(result).toMatchObject({ review: [], unfinished: null });
  expect(result.status === "restored" && result.restored).toHaveLength(3);
  expect(durable).toHaveLength(3);
  expect(e.restored).toHaveLength(3);
  expect(e.all.at(-1)?.payload.after.text).toBe("teammate");
});

it("reports a keyed restore as restored only once its publication is confirmed", async () => {
  const original = moment("theirs", "object", "notes/file.txt", "old", "new");
  const key = restoreRequestId("saved-session", original.id);
  const e = engine([original]);
  e.all.push({
    ...moment("back", "object", "notes/file.txt", "new", "old"),
    metadata: { origin: "restore", correlationId: key },
  });
  const files = [file(original.id, original.objectId, original.path)];
  e.dependencies.publicationApplied.mockResolvedValue(false);
  const refused = await restoreDirectWrites(
    { ...e.dependencies, replayRequestId: () => key },
    files,
  );
  expect(refused).toMatchObject({
    restored: [],
    unfinished: { step: "files", message: expect.stringContaining(original.path) },
  });
  expect(e.dependencies.publicationApplied).toHaveBeenCalledWith("back", key);
  expect(e.restored).toEqual([]);
  e.dependencies.publicationApplied.mockResolvedValue(true);
  expect(
    await restoreDirectWrites({ ...e.dependencies, replayRequestId: () => key }, files),
  ).toMatchObject({
    restored: [{ path: "notes/file.txt", restoredMomentId: "back" }],
    review: [],
    unfinished: null,
  });
  expect(e.restored).toEqual([]);
});

it("saves confirmed receipts but waits for disk before restoring more files or undoing runs", async () => {
  const pending = moment("pending", "one", "notes/a.txt", "old", "new");
  const applied = moment("applied", "two", "notes/b.txt", "old", "new");
  const rules = moment("rules", "three", "trip/automations.yaml", null, automations(STAMP));
  const originals = [pending, applied, rules];
  const replayRequestId = (id: string) => restoreRequestId("saved-session", id);
  const e = engine(originals);
  for (const m of [pending, applied]) {
    e.all.push({
      ...moment(`back-${m.id}`, m.objectId, m.path, "new", "old"),
      metadata: { origin: "restore", correlationId: replayRequestId(m.id) },
    });
  }
  e.all.push({
    ...moment("export", pending.objectId, pending.path, "old", "old"),
    syncRecordOnly: true,
  });
  e.dependencies.publicationApplied.mockImplementation(async (id) => id === "back-applied");
  const recordRestores = vi.fn(async () => undefined);
  const result = await restoreDirectWrites(
    { ...e.dependencies, replayRequestId, recordRestores },
    originals.map((m) => file(m.id, m.objectId, m.path, m.payload.before === null)),
  );
  const receipt = { path: applied.path, restoredMomentId: "back-applied" };
  expect(result).toMatchObject({
    restored: [receipt],
    unfinished: { step: "files", message: expect.stringContaining(pending.path) },
  });
  expect(recordRestores).toHaveBeenCalledWith([receipt], [applied.id]);
  expect(e.dependencies.restore).not.toHaveBeenCalled();
  expect(e.dependencies.undoRuns).not.toHaveBeenCalled();
});

it("keeps a newer edit for review when an unconfirmed restore is superseded", async () => {
  const path = "notes/file.txt";
  const key = restoreRequestId("saved-session", "theirs");
  const e = engine([
    moment("theirs", "object", path, "old", "new"),
    {
      ...moment("back", "object", path, "new", "old"),
      metadata: { origin: "restore", correlationId: key },
    },
    moment("teammate", "object", path, "old", "later"),
  ]);
  e.dependencies.publicationApplied.mockResolvedValue(false);
  expect(
    await restoreDirectWrites({ ...e.dependencies, replayRequestId: () => key }, [
      file("theirs", "object", path),
    ]),
  ).toMatchObject({
    restored: [],
    review: [{ path, reason: "changed-since" }],
    unfinished: null,
  });
  expect(e.dependencies.restore).not.toHaveBeenCalled();
});

function moment(
  id: string,
  objectId: string,
  path: string,
  before: string | null,
  after: string | null,
): VersionedTextMoment {
  return {
    id,
    workspaceId: "workspace",
    versionId: "main",
    objectId,
    path,
    recordedAtMs: 1,
    operation: after === null ? "delete" : "write",
    payload: {
      before: before === null ? null : { path, text: before },
      after: { path, text: after ?? before ?? "" },
    },
    metadata: { origin: "sync" },
  };
}

function engine(moments: VersionedTextMoment[]) {
  const all = [...moments];
  const restored: string[] = [];
  const dependencies = {
    moment: vi.fn(async (id: string) => all.find((item) => item.id === id) ?? null),
    momentsAfter: vi.fn(async (objectId: string, id: string) => {
      const mine = all.filter((item) => item.objectId === objectId);
      return mine
        .slice(mine.findIndex((item) => item.id === id) + 1)
        .map((item) => item.id)
        .reverse();
    }),
    assertCurrent: vi.fn(),
    publicationApplied: vi.fn(async (_momentId: string, _requestId: string) => true),
    restore: vi.fn<StopAndRestoreDependencies["restore"]>(async (id, expectedHead) => {
      const target = all.find((item) => item.id === id)!;
      const heads = all.filter((item) => item.objectId === target.objectId);
      if (heads.at(-1)!.id !== expectedHead) return { kind: "changed" };
      const back = moment(
        `back-${id}`,
        target.objectId,
        target.path,
        heads.at(-1)!.payload.after.text,
        target.payload.before?.text ?? null,
      );
      all.push(back);
      restored.push(id);
      return { kind: "restored", receipt: { path: target.path, restoredMomentId: back.id } };
    }),
    folderEntries: async () => [],
    removeEmptyFolder: async () => undefined,
    undoRuns: vi.fn(
      async (
        _definitions: ReadonlyArray<{ collectionPath: string; id: string; definitionHash: string }>,
      ) => ({
        undone: 2,
        left: 1,
        keptFields: [
          KEPT,
          { ...KEPT, id: "1".repeat(32), field: "Field 1" },
          { ...KEPT, id: "2".repeat(32), field: "Field 2" },
        ],
        missing: 0,
        otherKept: 0,
      }),
    ),
  };
  return { dependencies, restored, all };
}

function file(momentId: string, objectId: string, path: string, created = false): DirectWriteFile {
  return { momentId, objectId, path, created };
}

function definitionOf(text: string, id: string): string {
  const parsed = parseAutomationsFile(text);
  if (parsed.status !== "read") throw new Error("fixture does not read");
  const entry = parsed.entries.find(
    (candidate) => candidate.status === "valid" && candidate.automation.id === id,
  );
  if (entry?.status !== "valid") throw new Error("fixture has no such automation");
  return definitionHash(entry.automation);
}

describe("recipient record restoration", () => {
  it("checks the relay's public participant mapping before restoring other live link edits", async () => {
    const created = moment("created", "record", "trip/One.md", null, RECORD);
    created.authors = [
      { kind: "link", principalId: "internal-ana", grantId: "grant", grantGeneration: 1 },
    ];
    const filled = moment("filled", "record", "trip/One.md", RECORD, "Filled");
    filled.authors = [
      {
        kind: "link",
        publicPrincipalId: "public-bea",
        label: "Ana",
      },
    ];
    const direct = {
      ...file("created", "record", "trip/One.md", true),
      publicPrincipalId: "public-ana",
    };
    const seed = moment(
      "seed",
      "record",
      "trip/One.md",
      created.payload.after.text,
      created.payload.after.text,
    );
    const e = engine([created, seed, filled]);
    const outcome = await restoreDirectWrites(e.dependencies, [direct]);
    expect(outcome).toMatchObject({ restored: [], review: [{ reason: "changed-since" }] });
    expect(e.dependencies.restore).not.toHaveBeenCalled();
  });

  it("removes a record after its creator fills fields through the live session", async () => {
    const created = moment("created", "record", "trip/One.md", null, "---\nid: rec_one\n---\n");
    created.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
    const filled = moment(
      "filled",
      "record",
      "trip/One.md",
      created.payload.after.text,
      "---\nid: rec_one\nTitle: Tent\n---\n",
    );
    filled.metadata.origin = "ydoc";
    filled.authors = [{ kind: "human", humanId: "ana", relayConfirmed: true }];
    const seed = moment(
      "seed",
      "record",
      "trip/One.md",
      created.payload.after.text,
      created.payload.after.text,
    );
    const exported = moment(
      "exported",
      "record",
      "trip/One.md",
      seed.payload.after.text,
      filled.payload.after.text,
    );
    exported.syncRecordOnly = true;
    exported.authors = filled.authors;
    const e = engine([created, seed, filled, exported]);
    const outcome = await restoreDirectWrites(e.dependencies, [
      file("created", "record", "trip/One.md", true),
    ]);
    expect(outcome).toMatchObject({
      restored: [{ path: "trip/One.md", removed: true }],
      review: [],
    });
    expect(e.dependencies.restore).toHaveBeenCalledWith("created", "exported", false);
  });

  it("stops live editing and removes a page with the edits its creator made during Stop", async () => {
    const created = moment("created", "record", "trip/One.md", null, RECORD);
    created.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
    const e = engine([created]);
    e.dependencies.restore.mockResolvedValueOnce({
      kind: "refused",
      detail: "Live editing is on",
      refusal: "live-page-owned",
    });
    const stopLiveEditing = vi.fn(async () => {
      const settled = moment(
        `moment-ydoc-${"d".repeat(64)}`,
        "record",
        created.path,
        RECORD,
        `${RECORD}\nana text`,
      );
      settled.metadata.origin = "ydoc";
      settled.authors = [{ kind: "human", humanId: "ana", relayConfirmed: true }];
      e.all.push(settled);
      return "stopped" as const;
    });
    const files = [file(created.id, "record", created.path, true)];
    const outcome = await restoreDirectWrites({ ...e.dependencies, stopLiveEditing }, files);
    expect(outcome).toMatchObject({
      restored: [{ path: "trip/One.md", removed: true }],
      review: [],
      unfinished: null,
    });
    expect(stopLiveEditing).toHaveBeenCalledWith("trip/One.md", "record");
    expect(e.dependencies.restore).toHaveBeenLastCalledWith(
      "created",
      `moment-ydoc-${"d".repeat(64)}`,
      false,
    );
  });

  it("keeps a record changed by another recipient", async () => {
    const created = moment("created", "record", "trip/One.md", null, RECORD);
    created.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
    const later = moment("later", "record", "trip/One.md", RECORD, "Changed");
    later.metadata.origin = "ydoc";
    later.authors = [{ kind: "named", userId: "bea", grantId: "other", grantGeneration: 1 }];
    const e = engine([created, later]);
    const outcome = await restoreDirectWrites(e.dependencies, [
      file("created", "record", "trip/One.md", true),
    ]);
    expect(outcome).toMatchObject({
      restored: [],
      review: [
        {
          path: "trip/One.md",
          reason: "changed-since",
          changedBy: "Person bea",
        },
      ],
    });
    expect(e.dependencies.restore).not.toHaveBeenCalled();
  });
});

describe("restoring what a person wrote directly", () => {
  it("puts each file back before their first write, automations first, and undoes only the definitions each write added", async () => {
    const schema = moment(
      "m-schema",
      "o-schema",
      "trip/packing/collection.yaml",
      SCHEMA,
      SCHEMA_TWO,
    );
    const autoOne = moment(
      "m-auto-1",
      "o-auto",
      "trip/packing/automations.yaml",
      automations(STAMP),
      automations(STAMP, WIPE),
    );
    const autoTwo = moment(
      "m-auto-2",
      "o-auto",
      "trip/packing/automations.yaml",
      automations(STAMP, WIPE),
      automations(STAMP, WIPE_TWO),
    );
    const { dependencies, restored } = engine([schema, autoOne, autoTwo]);

    const outcome = await restoreDirectWrites(dependencies, [
      file("m-schema", "o-schema", "trip/packing/collection.yaml"),
      file("m-auto-1", "o-auto", "trip/packing/automations.yaml"),
      file("m-auto-2", "o-auto", "trip/packing/automations.yaml"),
    ]);

    expect(restored).toEqual(["m-auto-1", "m-schema"]);
    expect(dependencies.restore.mock.calls).toEqual([
      ["m-auto-1", "m-auto-2", false],
      ["m-schema", "m-schema", false],
    ]);
    expect(outcome).toEqual({
      status: "restored",
      restored: [
        { path: "trip/packing/automations.yaml", restoredMomentId: "back-m-auto-1" },
        { path: "trip/packing/collection.yaml", restoredMomentId: "back-m-schema" },
      ],
      review: [],
      runsUndone: 2,
      runsLeft: 1,
      runChangesKept: 3,
      wroteAutomations: true,
      sendsMessages: false,
      keptFields: [
        KEPT,
        { ...KEPT, id: "1".repeat(32), field: "Field 1" },
        { ...KEPT, id: "2".repeat(32), field: "Field 2" },
      ],
      fieldsMissing: 0,
      unfinished: null,
    });
    const wipe = { collectionPath: "trip/packing", id: "wipe" };
    expect(dependencies.undoRuns.mock.calls[0]![0]).toEqual([
      { ...wipe, definitionHash: definitionOf(automations(WIPE), "wipe") },
      { ...wipe, definitionHash: definitionOf(automations(WIPE_TWO), "wipe") },
    ]);
  });

  it("lists a file someone changed since for review, and passes over one already as it was", async () => {
    const schema = moment(
      "m-schema",
      "o-schema",
      "trip/packing/collection.yaml",
      SCHEMA,
      SCHEMA_TWO,
    );
    const later = moment(
      "m-owner",
      "o-schema",
      "trip/packing/collection.yaml",
      SCHEMA_TWO,
      `${SCHEMA_TWO}# mine\n`,
    );
    const auto = moment(
      "m-auto",
      "o-auto",
      "trip/other/automations.yaml",
      automations(STAMP),
      automations(STAMP, WIPE),
    );
    const putBack = moment(
      "m-back",
      "o-auto",
      "trip/other/automations.yaml",
      automations(STAMP, WIPE),
      automations(STAMP),
    );
    const { dependencies, restored } = engine([schema, later, auto, putBack]);

    const outcome = await restoreDirectWrites(dependencies, [
      file("m-schema", "o-schema", "trip/packing/collection.yaml"),
      file("m-auto", "o-auto", "trip/other/automations.yaml"),
    ]);

    expect(restored).toEqual([]);
    expect(outcome).toMatchObject({
      restored: [],
      review: [{ path: "trip/packing/collection.yaml", reason: "changed-since" }],
    });
  });
});
