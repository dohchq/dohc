import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type DeclaredReadHandlers, windowReads } from "./declaredReads";
import { declaredRows, registerOperations } from "./operationTable";

type Operation = { readonly workspaceId: string };
type Sender = { readonly id: string };
type Readers = DeclaredReadHandlers<Operation, Sender>;

describe("windowReads", () => {
  it("runs a window row through the table's reader for its verb, as the sending window", async () => {
    const listeners = new Map<string, (event: { sender: Sender }, payload: unknown) => unknown>();
    const operation: Operation = { workspaceId: "workspace-a" };
    const page = { entries: [] } as unknown as Awaited<ReturnType<Readers["chatFileMentions"]>>;
    const readers = {
      chatLinks: vi.fn<Readers["chatLinks"]>(),
      chatFileMentions: vi.fn<Readers["chatFileMentions"]>(async () => page),
    };
    registerOperations(
      {
        handle: (channel, listener) => listeners.set(channel, listener),
        assertTrustedSender: () => undefined,
        withActiveWorkspace: (_event, _workspaceId, _inactive, work) => work(operation),
      },
      declaredRows("chat", z.string()),
      // Only the verbs these rows read.
      windowReads<"chat", Operation, Sender>("chat", readers as Partial<Readers> as Readers),
    );
    const sender = { id: "window-1" };

    // The row is chatFileMentionsPage; its socket verb, and so its reader, is chatFileMentions.
    await expect(
      listeners.get("desktop:chat-file-mentions-page")!(
        { sender },
        { workspaceId: "workspace-a", cursor: "next" },
      ),
    ).resolves.toBe(page);
    expect(readers.chatFileMentions).toHaveBeenCalledExactlyOnceWith(
      operation,
      { cursor: "next" },
      { door: "window", sender },
    );
    expect(readers.chatLinks).not.toHaveBeenCalled();
  });

  it("gives a read with no window door no row and no window reader", () => {
    // canvasRead is the canvas family's only read, and it is read in the socket.
    expect(declaredRows("canvas", z.string())).toEqual({});
    expect(windowReads<"canvas", Operation, Sender>("canvas", {} as Readers)).toEqual({});
  });
});
