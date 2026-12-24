import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { describe, expect, it, vi } from "vitest";
import { createLiveAdapter } from "../../editor/liveAdapter";
import { createSampleClient } from "../server/sample";
import { createPageLive, liveMark, type PageLive } from "./pageLive";
import { createSampleRelay, LIVE_PAGE, packing, samplePageOps } from "./sample";

// The sample's pages through the shipped page session (pageLive.ts) and the editor's provider, as the Page screen runs
// them: the sample server answers the open, and its relay takes the live connection.

const ORIGIN = "https://sample.dohc.invalid";
const written = yDocToMarkdown(markdownToYDoc(packing));

/** Opens a page as the Page screen does, with the web view's side in memory. */
function open(client: ReturnType<typeof createSampleClient>, path: string) {
  let live: PageLive | undefined;
  const adapter = createLiveAdapter({
    post: (message) => queueMicrotask(() => live?.receive(message)),
    changed: () => undefined,
  });
  live = createPageLive({
    client,
    workspaceId: "sample",
    accountId: "user-1",
    path,
    post: adapter.receive,
  });
  live.start();
  return { live, provider: () => adapter.provider()! };
}

describe("the sample's packing list", () => {
  it("opens live, saves each edit, and keeps the edits for the next open", async () => {
    const client = createSampleClient(ORIGIN, samplePageOps, createSampleRelay("sample"));
    const first = open(client, LIVE_PAGE);
    await vi.waitFor(() => expect(first.live.state().facts?.status).toBe("live"));
    expect(yDocToMarkdown(first.provider().doc)).toBe(written);

    // Saving while the edit is out, then saved once the relay acknowledges it.
    const marks: string[] = [];
    first.live.subscribe(() => marks.push(liveMark(first.live.state())));
    const sequence = first.provider().doc.getText("sequence");
    sequence.insert(sequence.length, "Typed on the phone.", {});
    await vi.waitFor(() =>
      expect([marks.includes("saving"), liveMark(first.live.state())]).toEqual([true, "saved"]),
    );
    const edited = yDocToMarkdown(first.provider().doc);
    expect(edited).not.toBe(written);
    await first.live.end();

    const second = open(client, LIVE_PAGE);
    await vi.waitFor(() => expect(second.live.state().facts?.status).toBe("live"));
    expect(yDocToMarkdown(second.provider().doc)).toBe(edited);
    await second.live.end();
  });
});
