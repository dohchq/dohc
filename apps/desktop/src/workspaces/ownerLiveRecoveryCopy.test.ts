import { createHash } from "node:crypto";
import { access, lstat, open as openFile, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { oldFormatNote } from "@dohc/ydoc-projection/body-sequence-testing";
import type { OwnerYDocOutboxEntry, OwnerYDocOutboxRecovery } from "@dohc/workspace-engine-client";
import {
  existsInWorkspace,
  keepOnThisComputer,
  listKeptRecoveryPackages,
  liveRecoveryPackage,
  parseLiveRecoveryPackage,
  saveLiveRecoveryCopy,
} from "./ownerLiveRecoveryCopy";
import { directDocumentProjection, type DocumentProjection } from "./documentProjection";
import { createDurableFile } from "./workspaceFiles";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";

const KEPT = ".dohc/local/live-recovery";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const binding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
  currentPath: "notes/plan.md",
  selectorPaths: ["notes/plan.md"],
  restoreFenceGeneration: 0,
};
const source = {
  path: "notes/plan.md",
  reason: "capacity-refused",
  storedOn: "this-computer" as const,
};

function queue(
  count: number,
  accepted = 0,
  attribution: (sequence: number) => Partial<OwnerYDocOutboxEntry> = () => ({}),
): { recovery: OwnerYDocOutboxRecovery; markdown: string } {
  const doc = markdownToYDoc("# Plan\n\nStart here.");
  const baseUpdate = Y.encodeStateAsUpdate(doc);
  let checkpoint: Uint8Array | null = null;
  const entries = [];
  for (let sequence = 1; sequence <= count; sequence++) {
    const before = Y.encodeStateVector(doc);
    doc.getMap("frontmatter").set("status", `edit ${sequence} ${"x".repeat(200)}`);
    const update = Y.encodeStateAsUpdate(doc, before);
    if (sequence <= accepted) {
      checkpoint = Y.encodeStateAsUpdate(doc);
      continue;
    }
    entries.push({
      sequence,
      appendKey: `append-${sequence}`,
      deliveryId: `delivery-${sequence}`,
      updateDigest: sha256(update),
      update,
      byteLength: update.byteLength,
      createdAtMs: 1_000 + sequence,
      ...attribution(sequence),
    });
  }
  const markdown = yDocToMarkdown(doc);
  doc.destroy();
  return {
    markdown,
    recovery: {
      outboxId: "outbox",
      binding,
      baseUpdateDigest: sha256(baseUpdate),
      baseUpdate,
      checkpoint,
      checkpointDigest: checkpoint === null ? null : sha256(checkpoint),
      state: "quarantined",
      pendingBytes: entries.reduce((sum, entry) => sum + entry.byteLength, 0),
      oldestEntryAtMs: 1_001,
      entries,
      quarantineReason: "capacity-refused",
      observedBinding: null,
      retryDeliveryId: null,
    },
  };
}

async function workspace() {
  const root = await createTestScratch("dohc-live-recovery-");
  const local = { workspaceId: "live-recovery", rootPath: root };
  await openedLocalState(local);
  // Every path Save recovery copy looks at in the workspace.
  const looked: string[] = [];
  const writes = {
    create: (relative: string, text: string) => createDurableFile(root, relative, text),
    keep: keepOnThisComputer(local),
    exists: existsInWorkspace(local, {
      lstat: (async (path: string) => {
        looked.push(relative(root, path).replaceAll("\\", "/"));
        return lstat(path);
      }) as typeof lstat,
    }),
  };
  return { root, writes, looked };
}

/** Follows the package's own `open` field with nothing but its bytes. */
function reopen(recovery: {
  checkpoint: { base64: string; sha256: string } | null;
  base: { base64: string; sha256: string };
  updates: { base64: string; sha256: string }[];
}) {
  const rebuilt = new Y.Doc();
  try {
    for (const part of [
      ...(recovery.checkpoint ? [recovery.checkpoint] : []),
      recovery.base,
      ...recovery.updates,
    ]) {
      const bytes = Buffer.from(part.base64, "base64");
      expect(sha256(bytes)).toBe(part.sha256);
      Y.applyUpdate(rebuilt, bytes);
    }
    expect(rebuilt.store.pendingStructs).toBeNull();
    return yDocToMarkdown(rebuilt);
  } finally {
    rebuilt.destroy();
  }
}

it("rebuilds the kept edits from the package alone after the server accepted the edits they build on", async () => {
  const { root, writes } = await workspace(),
    { recovery, markdown } = queue(5, 2);
  expect(recovery.entries.map((entry) => entry.sequence)).toEqual([3, 4, 5]);
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(recovery, source),
    writes,
    directDocumentProjection,
  );
  expect(saved).toEqual({
    copyPath: "notes/plan (recovered).md",
    packagePath: `${KEPT}/notes/plan (recovered).dohc-recovery.json`,
    notInNote: 0,
    storedOn: "this-computer",
  });
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(markdown);
  const written = JSON.parse(await readFile(join(root, saved.packagePath), "utf8"));
  expect(written.open).toMatch(
    /^Apply checkpoint when present, then base, then each update in order/,
  );
  expect(written.updates.map((update: { sequence: number }) => update.sequence)).toEqual([3, 4, 5]);
  expect(reopen(written)).toBe(markdown);
});

it("saves a 40-edit queue as a readable copy and a package that rebuilds it", async () => {
  const { root, writes } = await workspace(),
    { recovery, markdown } = queue(40);
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(recovery, source),
    writes,
    directDocumentProjection,
    Date.UTC(2026, 9, 24),
  );
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(markdown);
  const written = JSON.parse(await readFile(join(root, saved.packagePath), "utf8"));
  expect(written).toMatchObject({
    format: "dohc.live-recovery",
    version: 1,
    path: "notes/plan.md",
    reason: "capacity-refused",
    storedOn: "this-computer",
    outboxId: "outbox",
    binding,
    savedAt: "2026-10-24T00:00:00.000Z",
    checkpoint: null,
  });
  expect(written.updates).toHaveLength(40);
  expect(reopen(written)).toBe(markdown);
});

it("keeps the original bytes in a package when the edits cannot be read as a document", async () => {
  const { root, writes } = await workspace(),
    { recovery } = queue(5, 2);
  // Without the checkpoint, the kept edits wait on the accepted ones they build on.
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage({ ...recovery, checkpoint: null }, source),
    writes,
    directDocumentProjection,
  );
  expect(saved).toEqual({
    copyPath: null,
    packagePath: `${KEPT}/notes/plan (recovered).dohc-recovery.json`,
    notInNote: 0,
    storedOn: "this-computer",
  });
  const written = JSON.parse(await readFile(join(root, saved.packagePath), "utf8"));
  expect(
    written.updates.map((update: { base64: string }) => Buffer.from(update.base64, "base64")),
  ).toEqual(recovery.entries.map((entry) => Buffer.from(entry.update)));
});

it("makes the copy when the projection fails once and works when run again", async () => {
  const { root, writes } = await workspace(),
    { recovery } = queue(3);
  let runs = 0;
  const projection: DocumentProjection = {
    async run(request) {
      runs += 1;
      if (runs === 1) throw new Error("dohc could not prepare the document in time.");
      return directDocumentProjection.run(request);
    },
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const saved = await saveLiveRecoveryCopy(
      liveRecoveryPackage(recovery, source),
      writes,
      projection,
    );
    expect(runs).toBe(2);
    expect(saved.copyPath).toBe("notes/plan (recovered).md");
    await expect(access(join(root, saved.copyPath!))).resolves.toBeUndefined();
  } finally {
    vi.restoreAllMocks();
  }
});

it("writes the package before the copy is projected, and keeps it when the projection fails twice", async () => {
  const { root, writes } = await workspace(),
    { recovery } = queue(3);
  const packaged = join(root, KEPT, "notes/plan (recovered).dohc-recovery.json");
  const projection: DocumentProjection = {
    run: vi.fn(async () => {
      await expect(access(packaged)).resolves.toBeUndefined();
      throw new Error("dohc could not prepare the document (its worker exited with 1).");
    }),
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const saved = await saveLiveRecoveryCopy(
      liveRecoveryPackage(recovery, source),
      writes,
      projection,
    );
    expect(saved).toEqual({
      copyPath: null,
      packagePath: `${KEPT}/notes/plan (recovered).dohc-recovery.json`,
      notInNote: 0,
      storedOn: "this-computer",
    });
    expect(projection.run).toHaveBeenCalledTimes(2);
    expect(reopen(JSON.parse(await readFile(packaged, "utf8")))).toBeTruthy();
  } finally {
    vi.restoreAllMocks();
  }
});

it("fails, keeping the package, when the readable copy can't be written", async () => {
  const { root, writes } = await workspace(),
    { recovery } = queue(3);
  const failing = {
    ...writes,
    create: vi.fn(async () => {
      throw new Error("The disk is full.");
    }),
  };
  await expect(
    saveLiveRecoveryCopy(liveRecoveryPackage(recovery, source), failing, directDocumentProjection),
  ).rejects.toThrow("The disk is full.");
  expect(failing.create).toHaveBeenCalledOnce();
  const packaged = join(root, KEPT, "notes/plan (recovered).dohc-recovery.json");
  expect(reopen(JSON.parse(await readFile(packaged, "utf8")))).toBeTruthy();
});

it("never replaces a file, and gives the copy and its package the same free number", async () => {
  const { root, writes } = await workspace(),
    { recovery } = queue(2);
  await writes.create("notes/plan (recovered).md", "older copy");
  await writes.keep("notes/plan (recovered 2).dohc-recovery.json", "older package");
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(recovery, source),
    writes,
    directDocumentProjection,
  );
  expect(saved).toEqual({
    copyPath: "notes/plan (recovered 3).md",
    packagePath: `${KEPT}/notes/plan (recovered 3).dohc-recovery.json`,
    notInNote: 0,
    storedOn: "this-computer",
  });
  expect(await readFile(join(root, "notes/plan (recovered).md"), "utf8")).toBe("older copy");
  expect(
    await readFile(join(root, KEPT, "notes/plan (recovered 2).dohc-recovery.json"), "utf8"),
  ).toBe("older package");
  await writeFile(join(root, "untouched.md"), "x");
  await expect(writes.create("untouched.md", "y")).rejects.toMatchObject({ code: "EEXIST" });
});

it("refuses a queue whose bytes do not match their digests, and writes nothing", async () => {
  const { root, writes } = await workspace(),
    { recovery } = queue(2);
  const tampered = {
    ...recovery,
    entries: [recovery.entries[0]!, { ...recovery.entries[1]!, update: Uint8Array.of(1, 2, 3) }],
  };
  expect(() => liveRecoveryPackage(tampered, source)).toThrow("could not read your kept edits");
  const text = JSON.stringify(liveRecoveryPackage(recovery, source));
  expect(() =>
    parseLiveRecoveryPackage(
      text.replace(/"base64":"[^"]+"/, `"base64":"${Buffer.from("other").toString("base64")}"`),
    ),
  ).toThrow("could not read your kept edits");
  await expect(
    saveLiveRecoveryCopy(
      parseLiveRecoveryPackage(text),
      {
        ...writes,
        keep: async () => {
          throw new Error("disk full");
        },
      },
      directDocumentProjection,
    ),
  ).rejects.toThrow("disk full");
  await expect(access(join(root, "notes"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps who wrote each edit: a declaration, a person, and the author a native update's journal recorded", async () => {
  const native = (actorKind: string | null, actorOriginId: string | null) => ({
    nativeSource: {
      binding,
      adoptionId: "adoption",
      nativeSequence: 7,
      updateDigest: "",
      origin: {
        kind: "nativeUpdate" as const,
        actorOriginId,
        actorKind,
        onBehalfOf: actorKind === "human" ? null : "local-person",
        chainDepth: actorKind === "human" ? 0 : 1,
        recordedAtMs: 5,
      },
    },
  });
  const kinds: Record<number, Partial<OwnerYDocOutboxEntry>> = {
    1: { agentDeclaration: { agentId: "trip-agent", onBehalfOf: "local-person", depth: 1 } },
    2: { personEdit: true },
    3: native("human", "local-person"),
    4: native("agent", "trip-agent"),
    5: native("automation", "automation-1"),
    6: {
      nativeSource: {
        binding,
        adoptionId: "adoption",
        nativeSequence: 0,
        updateDigest: "",
        origin: { kind: "adoptionSeed" },
      },
    },
    7: {
      nativeSource: {
        ...native("agent", "trip-agent").nativeSource,
        origin: { ...native("agent", "trip-agent").nativeSource.origin, agentRunId: "run-1" },
      },
    },
    8: {
      agentDeclaration: { agentId: "trip-agent", onBehalfOf: "local-person", depth: 1 },
      agentRunId: "run-2",
    },
  };
  const { recovery } = queue(8, 0, (sequence) => kinds[sequence]!);
  const written = parseLiveRecoveryPackage(JSON.stringify(liveRecoveryPackage(recovery, source)));
  expect(written.updates.map((update) => update.author)).toEqual([
    { kind: "agent", declaration: { agentId: "trip-agent", onBehalfOf: "local-person", depth: 1 } },
    { kind: "person" },
    { kind: "person", actorOriginId: "local-person", onBehalfOf: null, chainDepth: 0 },
    { kind: "agent", actorOriginId: "trip-agent", onBehalfOf: "local-person", chainDepth: 1 },
    {
      kind: "automation",
      actorOriginId: "automation-1",
      onBehalfOf: "local-person",
      chainDepth: 1,
    },
    null,
    {
      kind: "agent",
      actorOriginId: "trip-agent",
      onBehalfOf: "local-person",
      chainDepth: 1,
      agentRunId: "run-1",
    },
    {
      kind: "agent",
      declaration: { agentId: "trip-agent", onBehalfOf: "local-person", depth: 1 },
      agentRunId: "run-2",
    },
  ]);
  expect(written.updates.map((update) => update.nativeSource?.origin)).toEqual([
    undefined,
    undefined,
    ...[3, 4, 5, 6, 7].map((sequence) => kinds[sequence]!.nativeSource!.origin),
    undefined,
  ]);
});

/**
 * A kept edit that conflicts with a change the server already accepted from
 * someone else. The person (client 1) and the other editor (client 2) both
 * start from the same note; the other editor's change is in the checkpoint.
 * Each of `mine` is one kept update. With `seen`, the other editor has the
 * kept updates before making its change, and keeps what it deletes, as an
 * editor with undo history does, or lets Yjs collect it.
 */
function conflict(
  mine: ((doc: Y.Doc) => void) | readonly ((doc: Y.Doc) => void)[],
  theirs: (doc: Y.Doc) => void,
  seen?: "kept" | "collected",
): OwnerYDocOutboxRecovery {
  const start = markdownToYDoc("# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me");
  const baseUpdate = Y.encodeStateAsUpdate(start);
  start.destroy();
  const editor = (clientID: number, gc = false) => {
    const doc = new Y.Doc({ gc });
    doc.clientID = clientID;
    Y.applyUpdate(doc, baseUpdate);
    return doc;
  };
  const person = editor(1),
    other = editor(2, seen === "collected");
  const updates = (typeof mine === "function" ? [mine] : mine).map((edit) => {
    const before = Y.encodeStateVector(person);
    edit(person);
    return Y.encodeStateAsUpdate(person, before);
  });
  if (seen !== undefined) for (const update of updates) Y.applyUpdate(other, update);
  theirs(other);
  const checkpoint = Y.encodeStateAsUpdate(other);
  person.destroy();
  other.destroy();
  return {
    outboxId: "outbox",
    binding,
    baseUpdateDigest: sha256(baseUpdate),
    baseUpdate,
    checkpoint,
    checkpointDigest: sha256(checkpoint),
    state: "quarantined",
    pendingBytes: updates.reduce((total, update) => total + update.byteLength, 0),
    oldestEntryAtMs: 1_001,
    entries: updates.map((update, index) => ({
      sequence: index + 1,
      appendKey: `append-${index + 1}`,
      deliveryId: `delivery-${index + 1}`,
      updateDigest: sha256(update),
      update,
      byteLength: update.byteLength,
      createdAtMs: 1_001 + index,
    })),
    quarantineReason: "invalid-update",
    observedBinding: null,
    retryDeliveryId: null,
  };
}

const sequence = (doc: Y.Doc) => doc.getText(BODY_SEQUENCE_FIELD);

/** Each line's place in the sequence: the index of its boundary, and its letters. */
function lines(doc: Y.Doc): { at: number; text: string }[] {
  const found: { at: number; text: string }[] = [];
  let at = 0;
  for (const { insert } of sequence(doc).toDelta() as { insert: unknown }[]) {
    if (typeof insert === "string") found.at(-1)!.text += insert;
    else if (insert instanceof Y.XmlElement && insert.nodeName === "block")
      found.push({ at, text: "" });
    at += typeof insert === "string" ? insert.length : 1;
  }
  return found;
}

/** The sequence index of the letter at `offset` in "Start here.". */
const paragraph = (doc: Y.Doc, offset: number) => lines(doc)[1]!.at + 1 + offset;
const typeIn = (offset: number, text: string) => (doc: Y.Doc) =>
  sequence(doc).insert(paragraph(doc, offset), text);
const cut = (offset: number, length: number) => (doc: Y.Doc) =>
  sequence(doc).delete(paragraph(doc, offset), length);
const removeParagraph = (doc: Y.Doc) => {
  const [, line, next] = lines(doc);
  sequence(doc).delete(line!.at, next!.at - line!.at);
};
const tick = (checked: boolean) => (doc: Y.Doc) => {
  const containers = doc.getMap(BODY_CONTAINERS_FIELD);
  const [item] = [...containers.entries()].find(([, type]) => type === "taskItem")!;
  containers.set(`${item}.checked`, checked);
};
const LISTED =
  "***\n\n## Kept edits that aren't in this copy\n\nThese edits were kept on the computer that made them. A change saved at the same moment removed or replaced the place they were made, so the note above doesn't have them.\n\n";

type Edit = (doc: Y.Doc) => void;

it.each<[string, Edit | readonly Edit[], Edit, string, string, seen?: "kept"]>([
  [
    "a field someone else set at the same moment",
    (doc: Y.Doc) => doc.getMap("frontmatter").set("status", "mine"),
    (doc: Y.Doc) => doc.getMap("frontmatter").set("status", "theirs"),
    "---\nstatus: theirs\n---\n\n# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
    'Set status to "mine". The note has "theirs".\n',
  ],
  [
    "a whole number too large for a float, in a field someone else set at the same moment",
    (doc: Y.Doc) => doc.getMap("frontmatter").set("count", 9007199254740993n),
    (doc: Y.Doc) => doc.getMap("frontmatter").set("count", 9007199254740995n),
    "---\ncount: 9007199254740995\n---\n\n# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
    "Set count to 9007199254740993. The note has 9007199254740995.\n",
  ],
  [
    "a whole number too large for a float, in a field someone else set to text with the same digits",
    (doc: Y.Doc) => doc.getMap("frontmatter").set("count", 9007199254740993n),
    (doc: Y.Doc) => doc.getMap("frontmatter").set("count", "9007199254740993"),
    "---\ncount: '9007199254740993'\n---\n\n# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
    'Set count to 9007199254740993. The note has "9007199254740993".\n',
  ],
  [
    "a list holding a whole number too large for a float, in a field someone else set to text",
    (doc: Y.Doc) => doc.getMap("frontmatter").set("counts", [9007199254740993n]),
    (doc: Y.Doc) => doc.getMap("frontmatter").set("counts", ["9007199254740993"]),
    "---\ncounts:\n  - '9007199254740993'\n---\n\n# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
    "Set counts to [9007199254740993]. The note has ['9007199254740993'].\n",
  ],
  [
    "a field named like a built-in property, which someone else set and then removed",
    (doc: Y.Doc) => doc.getMap("frontmatter").set("constructor", "kept"),
    (doc: Y.Doc) => {
      doc.getMap("frontmatter").set("constructor", "theirs");
      doc.getMap("frontmatter").delete("constructor");
    },
    "# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
    'Set constructor to "kept". The note has no constructor.\n',
  ],
  [
    "bytes in a field someone else set at the same moment",
    (doc: Y.Doc) => doc.getMap("frontmatter").set("count", Uint8Array.of(1, 2)),
    (doc: Y.Doc) => doc.getMap("frontmatter").set("count", true),
    "---\ncount: true\n---\n\n# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
    'Set count to {"0":1,"1":2}. The note has true.\n',
  ],
  [
    "a to-do someone else set at the same moment",
    tick(true),
    tick(false),
    "# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
    'Ticked "tick me". The note has it unticked.\n',
  ],
  [
    "the words a later kept edit left, of text typed into a paragraph someone else saw and deleted",
    [typeIn("Start here.".length, " Kept words."), cut("Start here.".length, " Kept".length)],
    removeParagraph,
    "# Plan\n\nKeep this.\n\n- [ ] tick me\n",
    "Text added to a part that was deleted:\n\n> words.\n",
    "kept",
  ],
  [
    "the words a later kept edit left at the start, of text typed into a paragraph someone else saw and deleted",
    [
      typeIn("Start here.".length, " Kept words."),
      cut("Start here. Kept".length, " words.".length),
    ],
    removeParagraph,
    "# Plan\n\nKeep this.\n\n- [ ] tick me\n",
    "Text added to a part that was deleted:\n\n> Kept\n",
    "kept",
  ],
])("lists %s at the end of the readable copy", async (_case, mine, theirs, note, listed, seen) => {
  const { root, writes } = await workspace();
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(conflict(mine, theirs, seen), source),
    writes,
    directDocumentProjection,
  );
  expect(saved).toMatchObject({ copyPath: "notes/plan (recovered).md", notInNote: 1 });
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(`${note}\n${LISTED}${listed}`);
});

it("counts each kept edit someone else saw and then collected with a deleted paragraph", async () => {
  const { root, writes } = await workspace();
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(
      conflict([typeIn(0, "AB"), typeIn(2, "CD")], removeParagraph, "collected"),
      source,
    ),
    writes,
    directDocumentProjection,
  );
  expect(saved.notInNote).toBe(2);
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(
    `# Plan\n\nKeep this.\n\n- [ ] tick me\n\n${LISTED}2 more kept edits, such as images, can't be shown as text.\n`,
  );
});

it("counts a bold kept edit someone else saw and collected as one edit, not its formatting", async () => {
  const { root, writes } = await workspace();
  const bold = (doc: Y.Doc) => sequence(doc).insert(paragraph(doc, 0), "AB", { bold: true });
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(conflict(bold, removeParagraph, "collected"), source),
    writes,
    directDocumentProjection,
  );
  expect(saved.notInNote).toBe(1);
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(
    `# Plan

Keep this.

- [ ] tick me

${LISTED}1 more kept edit, such as an image, can't be shown as text.
`,
  );
});

it("keeps only the package for an old-format note, whose kept edits a copy can't list", async () => {
  const { writes } = await workspace();
  const start = oldFormatNote("Start here.");
  const baseUpdate = Y.encodeStateAsUpdate(start);
  const other = new Y.Doc();
  Y.applyUpdate(other, baseUpdate);
  const person = new Y.Doc();
  Y.applyUpdate(person, baseUpdate);
  const before = Y.encodeStateVector(person);
  const text = (person.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlText;
  text.insert(0, "Mine. ");
  const update = Y.encodeStateAsUpdate(person, before);
  other.getXmlFragment("body").delete(0, 1);
  const recovery = conflict(
    () => {},
    () => {},
  );
  const checkpoint = Y.encodeStateAsUpdate(other);
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(
      {
        ...recovery,
        baseUpdate,
        baseUpdateDigest: sha256(baseUpdate),
        checkpoint,
        checkpointDigest: sha256(checkpoint),
        pendingBytes: update.byteLength,
        entries: [
          {
            ...recovery.entries[0]!,
            update,
            updateDigest: sha256(update),
            byteLength: update.byteLength,
          },
        ],
      },
      source,
    ),
    writes,
    directDocumentProjection,
  );
  for (const doc of [start, other, person]) doc.destroy();
  expect(saved).toMatchObject({ copyPath: null, notInNote: 0 });
  expect(saved.packagePath).not.toBeNull();
});

it("lists nothing when a kept edit's own later edit removed it", async () => {
  const { root, writes } = await workspace();
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(
      conflict(
        (doc) => {
          typeIn(0, "Gone ")(doc);
          cut(0, "Gone ".length)(doc);
          doc.getMap("frontmatter").set("status", "first");
          doc.getMap("frontmatter").set("status", "second");
        },
        (doc) => doc.getMap("frontmatter").set("owner", "Sam"),
      ),
      source,
    ),
    writes,
    directDocumentProjection,
  );
  expect(saved.notInNote).toBe(0);
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(
    "---\nowner: Sam\nstatus: second\n---\n\n# Plan\n\nStart here.\n\nKeep this.\n\n- [ ] tick me\n",
  );
});

it("quotes text once when a later kept update repeats an earlier one", async () => {
  const { root, writes } = await workspace();
  const recovery = conflict(
    [typeIn("Start here.".length, " Kept"), typeIn("Start here. Kept".length, " words.")],
    removeParagraph,
    "kept",
  );
  const [first, second] = recovery.entries;
  const both = Y.mergeUpdates([first!.update, second!.update]);
  const repeated = {
    ...recovery,
    pendingBytes: first!.byteLength + both.byteLength,
    entries: [
      first!,
      { ...second!, update: both, updateDigest: sha256(both), byteLength: both.byteLength },
    ],
  };
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(repeated, source),
    writes,
    directDocumentProjection,
  );
  expect(saved.notInNote).toBe(1);
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(
    `# Plan\n\nKeep this.\n\n- [ ] tick me\n\n${LISTED}Text added to a part that was deleted:\n\n> Kept words.\n`,
  );
});

it("lists nothing when someone else set the same value at the same moment", async () => {
  const { root, writes } = await workspace();
  const same = (doc: Y.Doc) => {
    tick(true)(doc);
    doc.getMap("frontmatter").set("status", "done");
    doc.getMap("frontmatter").set("count", 9007199254740993n);
  };
  const saved = await saveLiveRecoveryCopy(
    liveRecoveryPackage(conflict(same, same), source),
    writes,
    directDocumentProjection,
  );
  expect(saved.notInNote).toBe(0);
  expect(await readFile(join(root, saved.copyPath!), "utf8")).toBe(
    "---\ncount: 9007199254740993\nstatus: done\n---\n\n# Plan\n\nStart here.\n\nKeep this.\n\n- [x] tick me\n",
  );
});

it("flushes the entry of every folder a kept package sits in", async () => {
  const root = await createTestScratch("dohc-live-recovery-");
  const local = { workspaceId: "live-recovery", rootPath: root };
  await openedLocalState(local);
  // Only a folder is opened read-only; its flush is recorded, not made.
  const flushed: string[] = [];
  const open = async (path: string, flags: string, mode?: number) => {
    if (flags !== "r") return openFile(path, flags, mode);
    flushed.push(relative(root, path).replaceAll("\\", "/"));
    return { sync: async () => {}, close: async () => {}, writeFile: async () => {} };
  };
  const keep = keepOnThisComputer(local, { open, platform: "linux" });
  expect(await keep("notes/plan (recovered).dohc-recovery.json", "{}")).toBe(
    `${KEPT}/notes/plan (recovered).dohc-recovery.json`,
  );
  expect(flushed.toSorted()).toEqual([".dohc/local", KEPT, `${KEPT}/notes`]);
});

it.each([
  ['a relative path with ".."', "../../../notes/plan (recovered).dohc-recovery.json"],
  ["an absolute path", "/notes/plan (recovered).dohc-recovery.json"],
])(
  "validates a kept package's path, %s, and writes nothing for an invalid one",
  async (_case, path) => {
    const { root, writes } = await workspace();
    await expect(writes.keep(path, "{}")).rejects.toThrow("Invalid file path");
    await expect(access(join(root, "notes"))).rejects.toThrow();
  },
);

it("checks the note's path before looking on disk or saving its package", async () => {
  const { root, writes, looked } = await workspace(),
    { recovery } = queue(5, 2);
  await expect(
    saveLiveRecoveryCopy(
      liveRecoveryPackage(recovery, { ...source, path: "../../../notes/plan.md" }),
      writes,
      directDocumentProjection,
    ),
  ).rejects.toThrow("Invalid file path");
  expect(looked).toEqual([]);
  await expect(access(join(root, "notes"))).rejects.toThrow();
});

it("lists a package saved without a readable copy for as long as it is there, and no package with one", async () => {
  const { root, writes } = await workspace();
  const failing: DocumentProjection = {
    run: async () => {
      throw new Error("dohc could not prepare the document.");
    },
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await saveLiveRecoveryCopy(liveRecoveryPackage(queue(2).recovery, source), writes, failing);
  } finally {
    vi.restoreAllMocks();
  }
  await saveLiveRecoveryCopy(
    liveRecoveryPackage(queue(2).recovery, { ...source, path: "todo.md" }),
    writes,
    directDocumentProjection,
  );
  const kept = `${KEPT}/notes/plan (recovered).dohc-recovery.json`;
  expect(await listKeptRecoveryPackages({ rootPath: root })).toEqual([
    { path: "notes/plan.md", packagePath: kept },
  ]);
  await writeFile(join(root, KEPT, "broken (recovered).dohc-recovery.json"), "{");
  expect(await listKeptRecoveryPackages({ rootPath: root })).toEqual([
    { path: null, packagePath: `${KEPT}/broken (recovered).dohc-recovery.json` },
    { path: "notes/plan.md", packagePath: kept },
  ]);
  await rm(join(root, kept));
  await rm(join(root, KEPT, "broken (recovered).dohc-recovery.json"));
  expect(await listKeptRecoveryPackages({ rootPath: root })).toEqual([]);
});

it("lists nothing when no package was ever kept", async () => {
  const { root } = await workspace();
  expect(await listKeptRecoveryPackages({ rootPath: root })).toEqual([]);
});
