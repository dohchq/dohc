import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createLiveAdapter } from "../../editor/liveAdapter";
import { createSampleClient } from "../server/sample";
import { fromBase64, toBase64 } from "./liveBridge";
import { createPageLive, liveMark, type PageLive } from "./pageLive";
import { sampleFiles } from "../canvas/sample";
import { resolvePageLink } from "./pageLinks";
import {
  createSampleRelay,
  LIVE_PAGE,
  PACKING_DOC,
  packing,
  samplePageOps,
  samplePageReads,
} from "./sample";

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
  live = createPageLive({ client, workspaceId: "sample", path, post: adapter.receive });
  live.start();
  return { live, provider: () => adapter.provider()! };
}

describe("the sample's packing list", () => {
  it("starts from the document its text describes", () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, fromBase64(PACKING_DOC));
    const fresh = toBase64(Y.encodeStateAsUpdate(markdownToYDoc(packing)));
    expect(yDocToMarkdown(doc), `PACKING_DOC should be ${fresh}`).toBe(written);
  });

  it("opens live, saves each edit, and keeps the edits for the next open", async () => {
    const client = createSampleClient(ORIGIN, samplePageOps(null), createSampleRelay("sample"));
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

  it("is the only page that opens live, and only outside the read-only sample", async () => {
    for (const [demo, path, mark] of [
      [null, "trip/budget.md", "readOnlyNeedsComputer"],
      ["read-only", LIVE_PAGE, "readOnlyShared"],
    ] as const) {
      const client = createSampleClient(ORIGIN, samplePageOps(demo), createSampleRelay("sample"));
      const { live } = open(client, path);
      await vi.waitFor(() => expect(live.state().phase).toBe("refused"));
      expect(liveMark(live.state())).toBe(mark);
    }
  });
});

describe("the sample's budget", () => {
  // The iOS and Android sample checks tap this link (uitests/PageLinkTests.swift, scripts/verification/android-ui.mjs).
  it("links to the packing list by its name alone", () => {
    const budget = samplePageReads.get("page:trip/budget.md");
    expect(budget?.kind === "page" && budget.markdown).toContain(
      "[[packing-list|The packing list]]",
    );
    expect(
      resolvePageLink("packing-list", "trip/budget.md", sampleFiles, false, "wikilink"),
    ).toEqual({
      kind: "page",
      path: LIVE_PAGE,
    });
  });
});
