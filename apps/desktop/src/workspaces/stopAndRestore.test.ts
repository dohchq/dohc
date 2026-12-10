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

it.each(["before barrier", "before receipts"])(
  "recovers every restored file after a crash %s",
  async (boundary) => {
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
        if (fail && boundary === "before barrier") throw Error("crash before barrier");
        if (fail) throw Error("crash before receipts");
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
  },
);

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
  expect(refused.status === "restored" && refused.restored).toEqual([]);
  expect(e.dependencies.publicationApplied).toHaveBeenCalledWith("back", key);
  expect(e.restored).toEqual([]);
  e.dependencies.publicationApplied.mockResolvedValue(true);
  expect(
    await restoreDirectWrites({ ...e.dependencies, replayRequestId: () => key }, files),
  ).toMatchObject({ restored: [{ path: "notes/file.txt", restoredMomentId: "back" }], review: [] });
  expect(e.restored).toEqual([]);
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

function engine(moments: VersionedTextMoment[], folders: Record<string, string[]> = {}) {
  const all = [...moments];
  const restored: string[] = [];
  const refused = new Set<string>();
  const changedAtRestore = new Set<string>();
  const failing = new Map<string, Error>();
  const addedAtRestore = new Map<string, string>();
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
    restore: vi.fn<StopAndRestoreDependencies["restore"]>(
      async (id, expectedHead, aloneInFolder) => {
        const target = all.find((item) => item.id === id)!;
        if (failing.has(id)) throw failing.get(id)!;
        if (refused.has(id))
          return { kind: "refused", detail: "This action is unavailable for shared live files." };
        const heads = all.filter((item) => item.objectId === target.objectId);
        if (changedAtRestore.has(id) || heads.at(-1)!.id !== expectedHead)
          return { kind: "changed" };
        const targetFolder = target.path.slice(0, target.path.lastIndexOf("/"));
        const added = addedAtRestore.get(id);
        if (added) folders[targetFolder] = [...(folders[targetFolder] ?? []), added];
        if (
          aloneInFolder &&
          (folders[targetFolder] ?? []).some((entry) => !target.path.endsWith(`/${entry}`))
        ) {
          return { kind: "folder-in-use" };
        }
        const back = moment(
          `back-${id}`,
          target.objectId,
          target.path,
          heads.at(-1)!.payload.after.text,
          target.payload.before?.text ?? null,
        );
        all.push(back);
        restored.push(id);
        const folder = target.path.slice(0, target.path.lastIndexOf("/"));
        const name = target.path.slice(target.path.lastIndexOf("/") + 1);
        if (target.payload.before === null)
          folders[folder] = (folders[folder] ?? []).filter((entry) => entry !== name);
        return { kind: "restored", receipt: { path: target.path, restoredMomentId: back.id } };
      },
    ),
    folderEntries: vi.fn(async (path: string) => folders[path] ?? []),
    removeEmptyFolder: vi.fn(async (path: string) => {
      if (folders[path]?.length) return;
      const parent = path.slice(0, path.lastIndexOf("/"));
      const name = path.slice(path.lastIndexOf("/") + 1);
      if (folders[parent]) folders[parent] = folders[parent].filter((entry) => entry !== name);
    }),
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
        errorMessage: null as string | null,
      }),
    ),
  };
  return { dependencies, restored, refused, changedAtRestore, failing, addedAtRestore, all };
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
  it("keeps a record-only settlement with a coverage gap even when its content matches", async () => {
    const created = moment("created", "record", "trip/One.md", null, RECORD);
    created.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
    const filled = moment(
      `moment-ydoc-apply-${"c".repeat(64)}`,
      "record",
      created.path,
      RECORD,
      `${RECORD}\nOwner and recipient text`,
    );
    filled.metadata.origin = "ydoc";
    filled.authors = [{ kind: "human", humanId: "ana" }];
    const exported = {
      ...filled,
      id: "owner-settlement",
      syncRecordOnly: true,
      authors: [{ kind: "human", humanId: "ana" }, { kind: "unattributed" }],
    } as VersionedTextMoment;
    const e = engine([created, filled, exported]);
    expect(
      await restoreDirectWrites(e.dependencies, [file(created.id, "record", created.path, true)]),
    ).toMatchObject({
      restored: [],
      review: [{ path: created.path, reason: "changed-since", changedBy: "An unrecorded author" }],
    });
    expect(e.dependencies.restore).not.toHaveBeenCalled();
  });

  it.each(["same", "other", "unmapped", "mixed"])(
    "checks the relay's public participant mapping before restoring %s live link edits",
    async (participant) => {
      const created = moment("created", "record", "trip/One.md", null, RECORD);
      created.authors = [
        { kind: "link", principalId: "internal-ana", grantId: "grant", grantGeneration: 1 },
      ];
      const filled = moment("filled", "record", "trip/One.md", RECORD, "Filled");
      filled.authors = [
        {
          kind: "link",
          publicPrincipalId: participant === "other" ? "public-bea" : "public-ana",
          label: "Ana",
        },
      ];
      if (participant === "mixed")
        filled.authors.push({ kind: "human", humanId: "owner", humanName: "Owner" });
      const direct = {
        ...file("created", "record", "trip/One.md", true),
        ...(participant === "unmapped" ? {} : { publicPrincipalId: "public-ana" }),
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
      if (participant === "same") {
        expect(outcome).toMatchObject({
          restored: [{ path: "trip/One.md", removed: true }],
          review: [],
        });
        expect(e.dependencies.restore).toHaveBeenCalledWith("created", "filled", false);
      } else {
        expect(outcome).toMatchObject({ restored: [], review: [{ reason: "changed-since" }] });
        expect(e.dependencies.restore).not.toHaveBeenCalled();
      }
    },
  );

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

  describe("a page they created that has live editing on", () => {
    const LIVE =
      'dohc can\'t restore "trip/One.md" while it has live editing on\nIn Live documents, stop live editing for this page, then restore it again.';
    // The engine refuses while live editing is on; the Stop's release may settle a last edit by `settledBy`.
    // A `deferred` release leaves the engine refusing after the Stop.
    function livePage(
      stop: () => Promise<"stopped" | "kept" | "waiting">,
      settledBy?: "ana" | "owner",
      deferred = false,
    ) {
      const created = moment("created", "record", "trip/One.md", null, RECORD);
      created.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
      const e = engine([created]);
      let live = true;
      const restore = e.dependencies.restore.getMockImplementation()!;
      e.dependencies.restore.mockImplementation(async (...args) =>
        live ? { kind: "refused", detail: LIVE, refusal: "live-page-owned" } : restore(...args),
      );
      const stopLiveEditing = vi.fn(async () => {
        const answer = await stop();
        if (answer === "waiting") return answer;
        live = deferred;
        if (settledBy) {
          const settled = moment(
            `moment-ydoc-${"d".repeat(64)}`,
            "record",
            created.path,
            RECORD,
            `${RECORD}\n${settledBy} text`,
          );
          settled.metadata.origin = "ydoc";
          settled.authors = [{ kind: "human", humanId: settledBy, relayConfirmed: true }];
          e.all.push(settled);
        }
        return answer;
      });
      return { e, stopLiveEditing, files: [file(created.id, "record", created.path, true)] };
    }

    it("stops live editing for it and removes it, with the edits the Stop wrote", async () => {
      const { e, stopLiveEditing, files } = livePage(async () => "stopped", "ana");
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
  });

  it.each([
    { id: "edit", origin: "ydoc", removes: true },
    { id: "edit", origin: "sync", removes: false },
    { id: "edit", origin: "local-file", removes: false },
    { id: `moment-ydoc-${"a".repeat(64)}`, origin: "local-file", removes: true },
    { id: `moment-ydoc-apply-${"b".repeat(64)}`, origin: "local-file", removes: true },
    { id: "moment-ydoc-invalid", origin: "local-file", removes: false },
    { id: `moment-ydoc-${"a".repeat(64)}`, origin: "api", removes: false },
  ] as const)(
    "matches recipient human edit $id with origin $origin",
    async ({ id, origin, removes }) => {
      const created = moment("created", "record", "trip/One.md", null, RECORD);
      created.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
      const edit = moment(id, "record", "trip/One.md", RECORD, "Changed");
      edit.metadata.origin = origin;
      edit.authors = [{ kind: "human", humanId: "ana", relayConfirmed: true }];
      const e = engine([created, edit]);
      const outcome = await restoreDirectWrites(e.dependencies, [
        file("created", "record", "trip/One.md", true),
      ]);
      if (removes) {
        expect(outcome).toMatchObject({
          restored: [{ path: "trip/One.md", removed: true }],
          review: [],
        });
        expect(e.dependencies.restore).toHaveBeenCalledWith("created", id, false);
      } else {
        expect(outcome).toMatchObject({
          restored: [],
          review: [{ path: "trip/One.md", reason: "changed-since", changedBy: "Person ana" }],
        });
        expect(e.dependencies.restore).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["owner", "automation", "recipient", "agent", "unattributed", "mixed"] as const)(
    "keeps a record changed by another %s",
    async (kind) => {
      const created = moment("created", "record", "trip/One.md", null, RECORD);
      created.authors = [{ kind: "named", userId: "ana", grantId: "grant", grantGeneration: 1 }];
      const later = moment("later", "record", "trip/One.md", RECORD, "Changed");
      later.metadata.origin = "ydoc";
      later.authors =
        kind === "owner"
          ? [{ kind: "human", humanId: "owner" }]
          : kind === "automation"
            ? [{ kind: "automation", automationId: "stamp", depth: 1 }]
            : kind === "agent"
              ? [{ kind: "agent", agentId: "helper" }]
              : kind === "unattributed"
                ? undefined
                : kind === "mixed"
                  ? [
                      { kind: "human", humanId: "ana" },
                      { kind: "human", humanId: "owner" },
                    ]
                  : [{ kind: "named", userId: "bea", grantId: "other", grantGeneration: 1 }];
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
            changedBy:
              kind === "automation"
                ? "An automation"
                : kind === "owner"
                  ? "Person owner"
                  : kind === "agent"
                    ? "Agent helper"
                    : kind === "recipient"
                      ? "Person bea"
                      : "Another author",
          },
        ],
      });
      expect(e.dependencies.restore).not.toHaveBeenCalled();
    },
  );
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

  it("waits, changing nothing, until every change the person wrote is here", async () => {
    const schema = moment(
      "m-schema",
      "o-schema",
      "trip/packing/collection.yaml",
      SCHEMA,
      SCHEMA_TWO,
    );
    const { dependencies } = engine([schema]);

    const outcome = await restoreDirectWrites(dependencies, [
      file("m-schema", "o-schema", "trip/packing/collection.yaml"),
      file("m-record", "o-record", "trip/ideas/a.md", true),
    ]);

    expect(outcome).toEqual({ status: "waiting" });
    expect(dependencies.momentsAfter).not.toHaveBeenCalled();
    expect(dependencies.restore).not.toHaveBeenCalled();
  });

  it("stops, removing nothing, when it cannot read a created Collection's folder", async () => {
    const schema = moment(
      "m-new-schema",
      "o-new-schema",
      "trip/ideas/collection.yaml",
      null,
      SCHEMA,
    );
    const { dependencies, restored } = engine([schema]);
    dependencies.folderEntries.mockRejectedValueOnce(
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
    );

    await expect(
      restoreDirectWrites(dependencies, [
        file("m-new-schema", "o-new-schema", "trip/ideas/collection.yaml", true),
      ]),
    ).resolves.toMatchObject({
      restored: [],
      review: [],
      unfinished: { step: "files", message: "EACCES: permission denied" },
    });
    expect(restored).toEqual([]);
  });
});
