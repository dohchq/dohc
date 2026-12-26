import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { settleOwnerLivePauses, type OwnerLivePause, type RelayLivePause } from "./ownerLivePause";

const binding = {
  workspaceId: "ws",
  mainVersionId: "main",
  objectId: "note",
  lineageClaimId: "lineage",
  currentPath: "notes/plan.md",
  restoreFenceGeneration: 0,
  selectorPaths: [],
} as never;
const roomCopy = (() => {
  const doc = new Y.Doc();
  doc.getText("t").insert(0, "Ana");
  return Y.encodeStateAsUpdate(doc);
})();
const sha256 = createHash("sha256").update(roomCopy).digest("hex");
const pause: RelayLivePause = {
  pauseId: "pause",
  objectId: "note",
  lineageClaimId: "lineage",
  savedCursor: 7,
  path: "notes/plan.md",
  cause: "refused",
  refusal: "capacity-refused",
  named: [
    [{ kind: "human", humanId: "h", humanName: "Ana" }],
    [
      { kind: "link", publicPrincipalId: "p", label: "Ben" },
      { kind: "human", humanId: "h", humanName: "Ana" },
    ],
  ],
  copy: { sha256, byteLength: roomCopy.byteLength },
};
const document = { mainVersionId: "main", objectId: "note", currentPath: "notes/plan.md" };

type Stop = { copyPath: string; copyWritten: boolean; leftOut: boolean; appliedCursor?: number };

/** An engine that holds one paused Stop once paused, and a folder of files. */
function fixture() {
  let stop: Stop | null = null;
  const files = new Map<string, string>([["notes/plan (unsaved edits).md", "older"]]);
  const held = () =>
    stop && {
      stop: { document, binding, paused: { ...stop } },
      bytes: Buffer.from("Ana's words and the owner's"),
    };
  const client = {
    ownerYDocPausedCopy: vi.fn(async () => held()),
    ownerYDocPause: vi.fn(
      async (_request: unknown, input: { copyPath: string; roomCopy?: Uint8Array }) => {
        stop = { copyPath: input.copyPath, copyWritten: false, leftOut: true, appliedCursor: 7 };
        return {};
      },
    ),
    ownerYDocPausedCopyWritten: vi.fn(
      async (_request: unknown, _document: unknown, copyPath: string) => {
        stop = { ...stop!, copyPath, copyWritten: true };
        return { paused: { ...stop } };
      },
    ),
    ownerYDocStopList: vi.fn(async () =>
      stop ? [{ document, binding, paused: { ...stop } }] : [],
    ),
    ownerYDocStopClear: vi.fn(async () => {
      stop = null;
      return [];
    }),
  };
  const relay = {
    copy: vi.fn(async () => roomCopy),
    copyWritten: vi.fn(async () => {}),
  };
  const writes = {
    exists: async (path: string) => files.has(path),
    create: vi.fn(async (path: string, text: string) => {
      files.set(path, text);
      return path;
    }),
  };
  const render = vi.fn(async (_state: Uint8Array) => ({
    markdown: "The room's words",
    leftOut: false,
  }));
  const leaveLiveEditing = vi.fn(
    (
      _path: string,
      pause: (unsent: Uint8Array[]) => Promise<unknown>,
      _late: (edits: Uint8Array) => void,
    ) => pause([]),
  );
  const errors: unknown[] = [];
  const tried = new Map<string, { objectId: string; state: Uint8Array | null }>();
  const settle = (
    pauses = [pause],
    options: { listed?: boolean; previous?: OwnerLivePause[] } = {},
  ) =>
    settleOwnerLivePauses({
      pauses,
      previous: options.previous ?? [],
      tried,
      documents: options.listed === false ? [] : [{ binding, relayDatabaseNamespace: "ns" }],
      client: client as never,
      workspaceHandle: "handle",
      keepRefusedEdits: async () => undefined,
      relay,
      writes,
      render,
      leaveLiveEditing: <T>(
        path: string,
        pause: (unsent: Uint8Array[]) => Promise<T>,
        late: (edits: Uint8Array) => void,
      ) => leaveLiveEditing(path, pause, late) as Promise<T>,
      signal: new AbortController().signal,
      onError: (_pause, error) => errors.push(error),
    });
  return {
    client,
    relay,
    files,
    render,
    leaveLiveEditing,
    errors,
    settle,
    setStop: (value: Stop | null) => (stop = value),
  };
}

describe("settleOwnerLivePauses", () => {
  it("continues clearing eligible Stops after one fails and retries the failed Stop later", async () => {
    const f = fixture();
    const paused = { copyPath: "copy.md", copyWritten: true, leftOut: false };
    const first = { document, binding, paused };
    const second = { ...first, document: { ...document, objectId: "next" } };
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      f.client.ownerYDocStopList
        .mockResolvedValueOnce([first, second])
        .mockResolvedValueOnce([first]);
      f.client.ownerYDocStopClear.mockRejectedValueOnce(new Error("busy"));
      await f.settle([]);
      expect(f.client.ownerYDocStopClear).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        second.document,
        expect.anything(),
      );
      expect(report).toHaveBeenCalledOnce();
      await f.settle([]);
      expect(f.client.ownerYDocStopClear).toHaveBeenNthCalledWith(
        3,
        expect.anything(),
        first.document,
        expect.anything(),
      );
    } finally {
      report.mockRestore();
    }
  });

  it("pauses with the room's copy, writes the copy next to the note, then lets the server delete its own", async () => {
    const f = fixture();
    expect(await f.settle()).toEqual([
      {
        pauseId: "pause",
        objectId: "note",
        lineageClaimId: "lineage",
        path: "notes/plan.md",
        cause: "refused",
        names: ["Ana", "Ben"],
        copyPath: "notes/plan (unsaved edits 2).md",
        leftOut: true,
      },
    ]);
    expect(f.client.ownerYDocPause).toHaveBeenCalledWith(
      expect.anything(),
      {
        binding,
        appliedCursor: 7,
        rowCursor: 7,
        copyPath: "notes/plan (unsaved edits 2).md",
        roomCopy,
      },
      expect.anything(),
    );
    expect(f.files.get("notes/plan (unsaved edits 2).md")).toBe("Ana's words and the owner's");
    expect(f.files.get("notes/plan (unsaved edits).md")).toBe("older");
    expect(f.render).not.toHaveBeenCalled();
    expect(f.relay.copyWritten).toHaveBeenCalledWith("pause", sha256, expect.anything());
    // The Stop stays while the server holds the pause.
    expect(f.client.ownerYDocStopClear).not.toHaveBeenCalled();
    expect(f.errors).toEqual([]);
  });

  it("puts the owner's typing during the pause into the copy", async () => {
    const f = fixture();
    const editor = new Y.Doc();
    Y.applyUpdate(editor, roomCopy);
    editor.getText("t").insert(3, " and the owner");
    const unsent = Y.encodeStateAsUpdate(editor, Y.encodeStateVectorFromUpdate(roomCopy));
    f.leaveLiveEditing.mockImplementationOnce(async (_path, run, late) => {
      const left = await run([unsent]);
      editor.getText("t").insert(17, ", still typing");
      late(Y.encodeStateAsUpdate(editor));
      return left;
    });
    f.render.mockImplementationOnce(async (state) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      return { markdown: doc.getText("t").toString(), leftOut: false };
    });
    const [settled] = await f.settle();
    expect(f.files.get("notes/plan (unsaved edits 2).md")).toBe("Ana and the owner, still typing");
    expect(settled).toMatchObject({ copyPath: "notes/plan (unsaved edits 2).md", leftOut: true });
    expect(f.relay.copyWritten).toHaveBeenCalledWith("pause", sha256, expect.anything());
    expect(f.errors).toEqual([]);
  });
});
