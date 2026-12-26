// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { handleImagePaste, placeImageFiles } from "./imagePaste";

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
        workspaceId: "ws1",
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
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const handled = handleImagePaste(view as never, event, {
      workspaceId: "ws1",
      docPath: "notes/plan.md",
      writeAsset,
    });
    expect(handled).toBe(true);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/huge\.png.*skipping/)),
    );
    expect(writeAsset).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    warn.mockRestore();
  });
});
