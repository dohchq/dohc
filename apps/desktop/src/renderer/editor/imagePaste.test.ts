// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { handleImagePaste, placeImageFiles, pickAndInsertImages } from "./imagePaste";

// jsdom's File does not implement arrayBuffer() in this environment, so tests
// use a minimal File-like carrying the fields the paste path reads.
function fakeImageFile(name: string, type: string, bytes: Uint8Array, sizeOverride?: number): File {
  return {
    name,
    type,
    size: sizeOverride ?? bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer,
  } as unknown as File;
}

type MockNode = { nodeSize: number; attrs: Record<string, unknown> };

function makeMockView(docSize = 8, coordsPos: number | null = 5) {
  const dispatched: Array<{ pos: number; node: MockNode }> = [];
  const imageType = {
    create: (attrs: Record<string, unknown>): MockNode => ({
      nodeSize: 1,
      attrs,
    }),
  };
  const view = {
    state: {
      selection: { from: 3 },
      schema: { nodes: { image: imageType } },
      doc: { content: { size: docSize } },
      tr: {
        insert(pos: number, node: MockNode) {
          return {
            pos,
            node,
            docChanged: true,
            mapping: { map: (mappedPos: number) => mappedPos + node.nodeSize },
          };
        },
      },
    },
    dispatch(tr: { pos: number; node: MockNode }) {
      dispatched.push(tr);
    },
    posAtCoords: (_coords: { left: number; top: number }) =>
      coordsPos === null ? null : { pos: coordsPos },
  };
  return { view, dispatched };
}

describe("placeImageFiles", () => {
  it("preserves a literal percent in the attachment folder through Markdown", async () => {
    const { view, dispatched } = makeMockView();
    const writeAsset = vi.fn(async () => {});
    const source = {
      name: "My image.png",
      mimeType: "image/png",
      size: 1,
      read: async () => new Uint8Array([1]),
    };
    await placeImageFiles(
      view as never,
      [source],
      {
        docPath: "notes/plan.md",
        writeAsset,
        readAttachments: async () => ({ location: "per-document", folderName: "100%20" }),
      },
      3,
    );
    expect(writeAsset).toHaveBeenCalledWith(
      expect.stringMatching(/^notes\/100%20\//),
      expect.any(Uint8Array),
    );
    expect(dispatched[0]?.node.attrs.src).toMatch(/^100%2520\//);
  });

  it("keeps animated PNGs as PNG files", async () => {
    const { view, dispatched } = makeMockView();
    await placeImageFiles(
      view as never,
      [
        {
          name: "wave.apng",
          mimeType: "image/apng",
          size: 1,
          read: async () => new Uint8Array([1]),
        },
      ],
      { docPath: "notes/plan.md", writeAsset: vi.fn() },
      3,
    );
    expect(dispatched[0]?.node.attrs.src).toMatch(/\.png$/);
  });

  it("reports unreadable and empty files without saving either", async () => {
    const { view, dispatched } = makeMockView();
    const reportFailure = vi.fn();
    const writeAsset = vi.fn();
    const error = new Error("read failed");
    const file = {
      name: "empty.png",
      mimeType: "image/png",
      size: 1,
      read: async () => new Uint8Array(),
    };
    await placeImageFiles(
      view as never,
      [
        file,
        {
          ...file,
          name: "missing.png",
          read: async () => {
            throw error;
          },
        },
      ],
      { docPath: "notes/plan.md", writeAsset, reportFailure },
      3,
    );
    expect(reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("0 bytes") }),
    );
    expect(reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("missing.png"), cause: error }),
    );
    expect(writeAsset).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
  });

  it("reports failed writes and unsupported images, then inserts the remaining image", async () => {
    const { view, dispatched } = makeMockView();
    const reportFailure = vi.fn();
    const failure = new Error("No space left");
    const writeAsset = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const source = {
      name: "first.png",
      mimeType: "image/png",
      size: 1,
      read: async () => new Uint8Array([1]),
    };
    await placeImageFiles(
      view as never,
      [
        source,
        { ...source, name: "photo.heic", mimeType: "image/heic" },
        { ...source, name: "third.png" },
      ],
      { docPath: "notes/plan.md", writeAsset, reportFailure },
      3,
    );
    expect(reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("first.png"), cause: failure }),
    );
    expect(reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("photo.heic") }),
    );
    expect(writeAsset).toHaveBeenCalledTimes(2);
    expect(dispatched.map((row) => row.node.attrs.alt)).toEqual(["third"]);
  });

  it("drops a late picker answer and stops the batch if the editor changes during a write", async () => {
    const { view, dispatched } = makeMockView();
    let current = true;
    const file = { name: "image.png", mediaType: "image/png", bytes: new Uint8Array([1]) };
    const writeAsset = vi.fn(async () => {
      current = false;
    });
    const context = {
      docPath: "notes/plan.md",
      writeAsset,
      isCurrent: () => current,
      pickImages: vi.fn(async () => [file, file]),
    };
    const picking = pickAndInsertImages(view as never, 3, context);
    current = false;
    await picking;
    expect(writeAsset).not.toHaveBeenCalled();
    current = true;
    await pickAndInsertImages(view as never, 3, context);
    expect(writeAsset).toHaveBeenCalledOnce();
    expect(dispatched).toHaveLength(0);
  });

  it("rebases the insertion position when peer content lands during the asset write", async () => {
    const schema = new Schema({
      nodes: {
        doc: { content: "block+" },
        paragraph: { content: "inline*", group: "block" },
        text: { group: "inline" },
        image: {
          inline: true,
          group: "inline",
          atom: true,
          attrs: { src: {}, alt: { default: "" } },
        },
      },
    });
    const paragraph = (text: string) =>
      schema.node("paragraph", null, text ? schema.text(text) : undefined);
    let state = EditorState.create({
      schema,
      doc: schema.node("doc", null, [paragraph("Target")]),
    });
    const startPos = state.doc.content.size - 1;
    const view = {
      get state() {
        return state;
      },
      dispatch(transaction: Parameters<typeof state.apply>[0]) {
        state = state.apply(transaction);
      },
    };

    await placeImageFiles(
      view as never,
      [
        {
          name: "photo.png",
          mimeType: "image/png",
          size: 1,
          read: async () => new Uint8Array([1]),
        },
      ],
      {
        docPath: "notes/plan.md",
        writeAsset: async () => {
          state = EditorState.create({
            schema,
            doc: schema.node("doc", null, [paragraph("Peer"), paragraph("Target")]),
          });
        },
      },
      startPos,
    );

    expect(state.doc.child(0).textContent).toBe("Peer");
    const target = state.doc.child(1);
    expect(target.textContent).toBe("Target");
    expect(target.lastChild?.type.name).toBe("image");
  });
});

describe("handleImagePaste", () => {
  it("skips an oversized image without writing it", async () => {
    const { view, dispatched } = makeMockView();
    const writeAsset = vi.fn().mockResolvedValue(undefined);
    // Force the size check without allocating 20MB.
    const bigFile = fakeImageFile(
      "huge.png",
      "image/png",
      new Uint8Array([1]),
      20 * 1024 * 1024 + 1,
    );
    const event = {
      clipboardData: { files: [bigFile] },
      preventDefault: vi.fn(),
    } as unknown as ClipboardEvent;
    const reportFailure = vi.fn();

    const handled = handleImagePaste(view as never, event, {
      docPath: "notes/plan.md",
      writeAsset,
      reportFailure,
    });
    expect(handled).toBe(true);
    await vi.waitFor(() =>
      expect(reportFailure).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("huge.png") }),
      ),
    );
    expect(writeAsset).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    const message = reportFailure.mock.calls[0]![0].message;
    expect(message).toContain("20971521 bytes");
    expect(message).toContain("20971520 bytes");
  });
});
