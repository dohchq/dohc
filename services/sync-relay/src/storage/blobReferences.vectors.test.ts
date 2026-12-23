import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { referencedBlobs } from "./blobReferences";

const vectors = JSON.parse(
  readFileSync(
    new URL(
      "../../../../crates/dohc-engine-sync/tests/blob-references/vectors.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  vectors: {
    name: string;
    opKind: string;
    workspaceId: string;
    recordedAtMs: number;
    payload: unknown;
    blobs: Record<string, ("text" | "binary" | "ydoc")[]>;
    files?: string[];
  }[];
};

it.each(vectors.vectors)(
  "names the same blobs as the engine: $name",
  ({ opKind, workspaceId, recordedAtMs, payload, blobs, files = [] }) => {
    const actual = referencedBlobs(opKind, JSON.stringify(payload), {
      workspaceId,
      recordedAtMs,
    });
    expect([...new Set(actual.map((blob) => blob.sha256))].sort()).toEqual(
      Object.keys(blobs).sort(),
    );
    const whole = new Set(actual.flatMap((blob) => (blob.file ? [] : [blob.sha256])));
    expect(
      [...new Set(actual.map((blob) => blob.sha256))].filter((sha256) => !whole.has(sha256)).sort(),
    ).toEqual(files.sort());
  },
);
