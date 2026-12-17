// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { BODY_SEQUENCE_FIELD } from "@dohc/ydoc-projection/body-sequence-yjs";
import { checkLossyNote, knownLossyNoteVerdict, useBoundNoteCheck } from "./lossyNote";

// An edit in the note, as typing at its end makes one.
function type(doc: Y.Doc): void {
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  sequence.insert(sequence.length, " Typed.", {});
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("gives up on a check past its deadline, and remembers no verdict", async () => {
  vi.useFakeTimers();
  const terminate = vi.fn();
  vi.stubGlobal(
    "Worker",
    class {
      onmessage = null;
      onerror = null;
      postMessage() {}
      terminate = terminate;
    },
  );
  const check = checkLossyNote("e".repeat(64), "# Note\n");
  const refused = expect(check).rejects.toThrow("The note check took too long.");
  await vi.advanceTimersByTimeAsync(30_000);
  await refused;
  expect(terminate).toHaveBeenCalled();
  expect(knownLossyNoteVerdict("e".repeat(64))).toBeUndefined();
});

describe("useBoundNoteCheck", () => {
  const LOSSY = "# Note\n\n1. Run this:\n\n   ![step](/docs/step.png)\n\n2. Done\n";
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  // A session seeded from LOSSY, with the witness the desktop records.
  function seeded(): Y.Doc {
    const doc = markdownToYDoc(LOSSY);
    doc.getMap("meta").set("dohcMarkdownSource", LOSSY);
    doc.getMap("meta").set("dohcMarkdownSourceSha256", sha(LOSSY));
    doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
    return doc;
  }

  it.each(["before the new head arrives", "after the new source is answered"])(
    "waits for the head of a new lossy source, and ignores an older answer that lands %s",
    async (when) => {
      const posted: Array<{ id: number; headSha256: string | null }> = [];
      let reply!: (id: number, lossy: boolean) => void;
      vi.stubGlobal(
        "Worker",
        class {
          onmessage: ((event: { data: { id: number; lossy: boolean } }) => void) | null = null;
          onerror = null;
          constructor() {
            reply = (id, lossy) => this.onmessage?.({ data: { id, lossy } });
          }
          postMessage(message: { id: number; headSha256: string | null }) {
            posted.push(message);
          }
          terminate() {}
        },
      );
      const source = "Title\n=====\n\n* one\n";
      const doc = markdownToYDoc(source);
      doc.getMap("meta").set("dohcMarkdownSource", source);
      doc.getMap("meta").set("dohcMarkdownSourceSha256", sha(source));
      doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
      const initialProps: { headSha256?: string | null } = { headSha256: sha(source) };
      const view = renderHook(
        (props: { headSha256?: string | null }) =>
          useBoundNoteCheck({ open: "a", doc, headSha256: props.headSha256 }),
        { initialProps },
      );
      expect(posted).toEqual([expect.objectContaining({ headSha256: sha(source) })]);
      expect(view.result.current).toBe("checking");

      act(() => {
        doc.getMap("meta").set("dohcMarkdownSource", LOSSY);
        doc.getMap("meta").set("dohcMarkdownSourceSha256", sha(LOSSY));
        doc
          .getMap("meta")
          .set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(markdownToYDoc(LOSSY))));
        view.rerender({ headSha256: undefined });
      });
      expect(view.result.current).toBe("checking");
      expect(posted).toHaveLength(1);
      if (when === "before the new head arrives") {
        await act(async () => reply(posted[0]!.id, false));
        expect(view.result.current).toBe("checking");
      }

      view.rerender({ headSha256: sha(LOSSY) });
      expect(view.result.current).toBe("checking");
      expect(posted.at(-1)).toMatchObject({ headSha256: sha(LOSSY) });
      await act(async () => reply(posted.at(-1)!.id, true));
      expect(view.result.current).toBe("lossy");
      if (when === "after the new source is answered") {
        await act(async () => reply(posted[0]!.id, false));
      }
      expect(view.result.current).toBe("lossy");
    },
  );

  // Renaming a property rewrites the note's kept frontmatter text in `meta`. A
  // check started for it took the editor away under the person typing.
  it("keeps a clear note clear, with no new check, when an edit changes only its frontmatter text", async () => {
    const posted: Array<{ id: number }> = [];
    let reply!: (id: number, verdict: string) => void;
    vi.stubGlobal(
      "Worker",
      class {
        onmessage: ((event: { data: { id: number; verdict: string } }) => void) | null = null;
        onerror = null;
        constructor() {
          reply = (id, verdict) => this.onmessage?.({ data: { id, verdict } });
        }
        postMessage(message: { id: number }) {
          posted.push(message);
        }
        terminate() {}
      },
    );
    const source = "---\n# Monthly\nbudget: 100\n---\n\n# Trip\n";
    const doc = markdownToYDoc(source);
    doc.getMap("meta").set("dohcMarkdownSource", source);
    doc.getMap("meta").set("dohcMarkdownSourceSha256", sha(source));
    doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
    const { result } = renderHook(() =>
      useBoundNoteCheck({ open: "a", doc, headSha256: sha(source) }),
    );
    await act(async () => reply(posted[0]!.id, "clear"));
    expect(result.current).toBe("clear");

    act(() => doc.getMap("meta").set("dohcFrontmatterSource", "# Monthly\ncost: 100\n"));
    expect(result.current).toBe("clear");
    expect(posted).toHaveLength(1);
  });

  it("holds an expired lossy witness until the authoritative file head changes", async () => {
    const doc = seeded();
    type(doc);
    const { result, rerender } = renderHook(
      ({ headSha256 }) => useBoundNoteCheck({ open: "a", doc, headSha256 }),
      {
        initialProps: { headSha256: sha(LOSSY) },
      },
    );
    await waitFor(() => expect(result.current).toBe("lossy"));
    rerender({ headSha256: sha("converted file") });
    await waitFor(() => expect(result.current).toBe("clear"));
  });
});
