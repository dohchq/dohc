import { describe, expect, it } from "vitest";
import {
  accumulatorFromCurrentFiles,
  filesFromAccumulator,
  filesFromLog,
  foldLogOps,
  mergeDiscussionMessages,
  parseDiscussionAppendResult,
  parseDiscussionPage,
  type RelayOp,
  type SharedFile,
} from "./model";

const PATH = "notes.txt";
const ORIGINAL_SHA = "0".repeat(64);
const FAST_FORWARD_SHA = "1".repeat(64);
const DIVERGENT_SHA = "2".repeat(64);

function snapshotOp(file: SharedFile): RelayOp {
  return {
    relaySeq: 1,
    opKind: "version.create",
    payload: { forkSnapshots: [file] },
    recordedAtMs: 1,
  };
}

function writeOp(relaySeq: number, beforeBlobSha256: string, afterBlobSha256: string): RelayOp {
  return {
    relaySeq,
    opKind: "moment.append",
    payload: {
      operation: "write",
      path: PATH,
      payloadBeforePath: PATH,
      payloadBeforeBlobSha256: beforeBlobSha256,
      payloadAfterPath: PATH,
      payloadAfterBlobSha256: afterBlobSha256,
      payloadAfterContentKind: "text",
    },
    recordedAtMs: relaySeq,
  };
}

it("preserves received tokens in current, snapshots and renamed log files, without real-id fallback", () => {
  const objectId = "share-object:v1:" + "a".repeat(64);
  const file: SharedFile = { path: PATH, objectId, blobSha256: ORIGINAL_SHA, contentKind: "text" };
  expect(filesFromAccumulator(accumulatorFromCurrentFiles([file])!)).toEqual([file]);
  const rename = writeOp(2, ORIGINAL_SHA, ORIGINAL_SHA);
  Object.assign(rename.payload as Record<string, unknown>, {
    operation: "rename",
    objectId,
    payloadAfterPath: "renamed.txt",
  });
  expect(filesFromLog([snapshotOp(file), rename])).toEqual([{ ...file, path: "renamed.txt" }]);
  const raw = { ...file, objectId: "real-source-object" };
  expect(filesFromAccumulator(accumulatorFromCurrentFiles([raw])!)[0]).not.toHaveProperty(
    "objectId",
  );
});

describe("filesFromLog", () => {
  it("ignores a later divergent append instead of letting relay arrival order win", () => {
    const original: SharedFile = {
      path: PATH,
      blobSha256: ORIGINAL_SHA,
      contentKind: "text",
    };

    expect(
      filesFromLog([
        snapshotOp(original),
        writeOp(2, ORIGINAL_SHA, FAST_FORWARD_SHA),
        writeOp(3, ORIGINAL_SHA, DIVERGENT_SHA),
      ]),
    ).toEqual([
      {
        path: PATH,
        blobSha256: FAST_FORWARD_SHA,
        contentKind: "text",
      },
    ]);
  });
});

describe("public discussion projection", () => {
  const named = {
    messageId: "message-named",
    createdAtMs: 1_000,
    deleted: false as const,
    body: "Named body",
    author: { kind: "named" as const, displayName: "Named Person" },
  };
  const link = {
    messageId: "message-link",
    createdAtMs: 2_000,
    deleted: false as const,
    body: "Link body",
    author: {
      kind: "link" as const,
      displayName: "Link Person",
      unverified: true as const,
    },
  };
  const tombstone = {
    messageId: "message-deleted",
    createdAtMs: 3_000,
    deleted: true as const,
  };

  it("parses only the exact public page and append unions", () => {
    expect(
      parseDiscussionPage({
        ok: true,
        activityRevision: 7,
        messages: [named, link, tombstone],
        nextCursor: "cursor_1",
        profileName: null,
      }),
    ).toEqual({
      messages: [named, link, tombstone],
      nextCursor: "cursor_1",
      activityRevision: 7,
      profileName: null,
    });
    expect(parseDiscussionAppendResult({ ok: true, message: link })).toEqual({
      kind: "live",
      message: link,
    });
  });

  it("parses only the committed name without accepting profile identifiers", () => {
    expect(
      parseDiscussionPage({
        ok: true,
        activityRevision: 7,
        messages: [],
        nextCursor: null,
        profileName: "Stable Name",
      }),
    ).toEqual({
      messages: [],
      nextCursor: null,
      activityRevision: 7,
      profileName: "Stable Name",
    });
    expect(
      parseDiscussionPage({
        ok: true,
        activityRevision: 7,
        messages: [],
        nextCursor: null,
        profileName: null,
      }),
    ).toEqual({
      messages: [],
      nextCursor: null,
      activityRevision: 7,
      profileName: null,
    });
    for (const internal of [
      { principalId: "principal-sentinel" },
      { profileTokenHash: "profile-sentinel" },
    ]) {
      expect(
        parseDiscussionPage({
          ok: true,
          activityRevision: 7,
          messages: [],
          nextCursor: null,
          profileName: "Stable Name",
          ...internal,
        }),
      ).toBeNull();
    }
  });

  it.each([
    [
      "a missing profile name",
      {
        ok: true,
        activityRevision: 7,
        messages: [],
        nextCursor: null,
      },
    ],
    [
      "an empty profile name",
      {
        ok: true,
        activityRevision: 7,
        messages: [],
        nextCursor: null,
        profileName: "",
      },
    ],
    [
      "an internal page field",
      {
        ok: true,
        activityRevision: 7,
        messages: [],
        nextCursor: null,
        profileName: null,
        shareId: "secret",
      },
    ],
    [
      "an internal message field",
      {
        ok: true,
        activityRevision: 7,
        messages: [{ ...named, linkPrincipalId: "secret" }],
        nextCursor: null,
        profileName: null,
      },
    ],
    [
      "a tombstone body",
      {
        ok: true,
        activityRevision: 7,
        messages: [{ ...tombstone, body: "deleted body" }],
        nextCursor: null,
        profileName: null,
      },
    ],
    [
      "a tombstone author",
      {
        ok: true,
        activityRevision: 7,
        messages: [{ ...tombstone, author: named.author }],
        nextCursor: null,
        profileName: null,
      },
    ],
    [
      "a live row without an exact author",
      {
        ok: true,
        activityRevision: 7,
        messages: [{ ...link, author: { ...link.author, unverified: false } }],
        nextCursor: null,
        profileName: null,
      },
    ],
    [
      "an out-of-order page",
      {
        ok: true,
        activityRevision: 7,
        messages: [link, named],
        nextCursor: null,
        profileName: null,
      },
    ],
    [
      "a malformed cursor",
      {
        ok: true,
        activityRevision: 7,
        messages: [],
        nextCursor: "cursor/value",
        profileName: null,
      },
    ],
  ])("refuses %s", (_case, value) => {
    expect(parseDiscussionPage(value)).toBeNull();
  });

  it("refuses every conflicting message-id reuse", () => {
    expect(mergeDiscussionMessages([link], [{ ...link, body: "forged" }])).toBeNull();
    expect(mergeDiscussionMessages([tombstone], [{ ...tombstone, createdAtMs: 4_000 }])).toBeNull();
  });
});

it("folds current notifications across renames, path reuse, and deletion without removing a new occupant", () => {
  const first = "share-object:v1:" + "a".repeat(64),
    second = "share-object:v1:" + "b".repeat(64);
  const file = (objectId: string, path: string): SharedFile => ({
    objectId,
    path,
    blobSha256: ORIGINAL_SHA,
    contentKind: "text",
  });
  const files = accumulatorFromCurrentFiles([file(first, "old.md"), file(second, "other.md")])!;
  foldLogOps(files, [
    {
      relaySeq: 1,
      opKind: "file.current",
      payload: { objectId: second, file: file(second, "old.md") },
    },
    {
      relaySeq: 2,
      opKind: "file.current",
      payload: { objectId: first, file: file(first, "renamed.md") },
    },
    {
      relaySeq: 3,
      opKind: "file.current",
      payload: { objectId: first, file: null },
    },
  ]);
  expect(filesFromAccumulator(files)).toEqual([file(second, "old.md")]);
});
