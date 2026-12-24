import { describe, expect, it, vi } from "vitest";
import { replacedShareEdits, unsentShareEdits } from "./shareViewKeptEdits";
import type {
  CaptureTextFileMetadata,
  CaptureVersionedTextStore,
} from "./workspaceEngineCaptureLiveStore";

const file = (
  path: string,
  latestMomentId: string,
  sha256: string,
  contentKind: "text" | "binary" = "text",
): CaptureTextFileMetadata => ({
  path,
  objectId: `object-${path}`,
  contentKind,
  byteLength: 1,
  sha256,
  updatedAtMs: 1,
  latestMomentId,
  hasYdocMarker: false,
});
const mine = (path: string, sha256 = "mine", kind?: "binary") =>
  file(path, `moment-mine-${path}`, sha256, kind);
const theirs = (path: string, sha256 = "theirs", version = "2") =>
  file(path, `moment-share-${path}-${version}`, sha256);

type Status = Awaited<ReturnType<CaptureVersionedTextStore["listUnconfirmedSharePaths"]>>;

// One refresh: what the copy held, what the owner is known not to have, and
// what the copy holds after the pull.
async function kept(input: {
  before: CaptureTextFileMetadata[];
  status?: () => Promise<Status>;
  after: CaptureTextFileMetadata[] | Error;
}) {
  const listUnconfirmedSharePaths = vi.fn(
    input.status ??
      (async () => ({
        paths: input.before.map((entry) => entry.path),
        unchecked: false,
        checked: input.before.length,
      })),
  );
  const store = {
    listUnconfirmedSharePaths,
    listTextFileMetadata: async () => {
      if (input.after instanceof Error) throw input.after;
      return input.after;
    },
  } as unknown as CaptureVersionedTextStore;
  const share = { store, workspaceId: "ws", shareId: "share" };
  const unsent = await unsentShareEdits({
    ...share,
    grantedSelector: { paths: ["docs"], versionId: null, access: "edit" },
    files: input.before,
  });
  const edits = await replacedShareEdits({
    ...share,
    versionId: "main",
    before: input.before,
    unsent,
  });
  return { edits, asked: listUnconfirmedSharePaths.mock.calls.length };
}

describe("unsent edits a pull replaced", () => {
  it("names the edit the owner's version replaced, with the person's own save", async () => {
    const { edits } = await kept({
      before: [mine("plan.md"), theirs("other.md", "old", "1")],
      after: [theirs("plan.md"), theirs("other.md", "new")],
    });
    expect(edits).toEqual([{ path: "plan.md", momentId: "moment-mine-plan.md" }]);
  });

  it("names an edit whose file the owner removed or moved", async () => {
    const { edits } = await kept({ before: [mine("plan.md")], after: [theirs("moved.md")] });
    expect(edits).toEqual([{ path: "plan.md", momentId: "moment-mine-plan.md", removed: true }]);
  });

  it("marks a file History can't show", async () => {
    const { edits } = await kept({
      before: [mine("logo.png", "mine", "binary")],
      after: [theirs("logo.png")],
    });
    expect(edits).toEqual([{ path: "logo.png", momentId: "moment-mine-logo.png", binary: true }]);
  });

  it.each([
    ["the edit is still the newest version", [mine("plan.md")]],
    ["the owner's version has the same text", [theirs("plan.md", "mine")]],
    ["the owner moved the same text", [theirs("moved.md", "mine")]],
  ])("says nothing when %s", async (_when, after) => {
    expect((await kept({ before: [mine("plan.md")], after })).edits).toEqual([]);
  });

  it("does not take text the copy already held for the person's own", async () => {
    const copy = theirs("copy.md", "mine", "1");
    const { edits } = await kept({
      before: [mine("plan.md"), copy],
      after: [theirs("plan.md"), copy],
    });
    expect(edits).toHaveLength(1);
  });

  it("names a replaced edit though another file arrives with the same text", async () => {
    const { edits } = await kept({
      before: [mine("plan.md")],
      after: [theirs("plan.md"), theirs("checklist.md", "mine")],
    });
    expect(edits).toEqual([{ path: "plan.md", momentId: "moment-mine-plan.md" }]);
  });

  it("says nothing about an edit the owner already has", async () => {
    const { edits } = await kept({
      before: [mine("sent.md"), mine("unsent.md")],
      status: async () => ({ paths: ["unsent.md"], unchecked: false, checked: 2 }),
      after: [theirs("sent.md"), theirs("unsent.md")],
    });
    expect(edits.map((edit) => edit.path)).toEqual(["unsent.md"]);
  });

  it.each([
    ["did not finish", async () => ({ paths: [], unchecked: true, checked: 0 })],
    [
      "failed",
      async () => {
        throw new Error("busy");
      },
    ],
  ])("still names the edit when the check for sent edits %s", async (_how, status) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { edits } = await kept({
      before: [mine("plan.md")],
      status,
      after: [theirs("plan.md")],
    });
    expect(edits).toHaveLength(1);
  });

  it("asks nothing when every file came from the owner", async () => {
    const { asked } = await kept({ before: [theirs("plan.md")], after: [theirs("plan.md")] });
    expect(asked).toBe(0);
  });

  it("never fails the refresh it runs in", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { edits } = await kept({ before: [mine("plan.md")], after: new Error("closed") });
    expect(edits).toEqual([]);
  });
});
