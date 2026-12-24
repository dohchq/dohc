import { describe, expect, it } from "vitest";
import {
  accumulatorFromCurrentFiles,
  filesFromAccumulator,
  filesFromLog,
  foldLogOps,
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
