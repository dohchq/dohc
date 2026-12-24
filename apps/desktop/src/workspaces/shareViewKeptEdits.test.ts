import { describe, expect, it } from "vitest";
import { replacedShareEdits, unsentShareEdits } from "./shareViewKeptEdits";
import type {
  CaptureTextFileMetadata,
  CaptureVersionedTextStore,
} from "./workspaceEngineCaptureLiveStore";

const file = (path: string, latestMomentId: string, sha256: string): CaptureTextFileMetadata => ({
  path,
  objectId: `object-${path}`,
  contentKind: "text",
  byteLength: 1,
  sha256,
  updatedAtMs: 1,
  latestMomentId,
  hasYdocMarker: false,
});
const mine = (path: string) => file(path, `moment-mine-${path}`, "mine");
const theirs = (path: string) => file(path, `moment-share-${path}-2`, "theirs");

type Status = Awaited<ReturnType<CaptureVersionedTextStore["listUnconfirmedSharePaths"]>>;

// One refresh: what the copy held, what the owner is known not to have, and
// what the copy holds after the pull.
async function kept(input: {
  before: CaptureTextFileMetadata[];
  status?: () => Promise<Status>;
  after: CaptureTextFileMetadata[];
}) {
  const store = {
    listUnconfirmedSharePaths:
      input.status ??
      (async () => ({
        paths: input.before.map((entry) => entry.path),
        unchecked: false,
        checked: input.before.length,
      })),
    listTextFileMetadata: async () => input.after,
  } as unknown as CaptureVersionedTextStore;
  const share = { store, workspaceId: "ws", shareId: "share" };
  const unsent = await unsentShareEdits({
    ...share,
    grantedSelector: { paths: ["docs"], versionId: null, access: "edit" },
    files: input.before,
  });
  return replacedShareEdits({
    ...share,
    versionId: "main",
    before: input.before,
    unsent,
  });
}

describe("unsent edits a pull replaced", () => {
  it("names an edit whose file the owner removed or moved", async () => {
    const edits = await kept({ before: [mine("plan.md")], after: [theirs("moved.md")] });
    expect(edits).toEqual([{ path: "plan.md", momentId: "moment-mine-plan.md", removed: true }]);
  });

  it("says nothing about an edit the owner already has", async () => {
    const edits = await kept({
      before: [mine("sent.md"), mine("unsent.md")],
      status: async () => ({ paths: ["unsent.md"], unchecked: false, checked: 2 }),
      after: [theirs("sent.md"), theirs("unsent.md")],
    });
    expect(edits.map((edit) => edit.path)).toEqual(["unsent.md"]);
  });
});
