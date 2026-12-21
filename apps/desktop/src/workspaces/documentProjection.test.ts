import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { buildRichdocSeed } from "@dohc/workspace-engine-client";
import { createDocumentProjectionWorker, runDocumentProjection } from "./documentProjection";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

it("gives a note's file text with the source its last read recorded", () => {
  const source = "---\npriority: !custom high\n---\n\nText\n";
  const doc = markdownToYDoc(source);
  const meta = doc.getMap("meta");
  meta.set("dohcMarkdownSource", source);
  meta.set("dohcMarkdownSourceSha256", sha(source));
  meta.set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  expect(runDocumentProjection({ kind: "file", state })).toEqual({
    markdown: source,
    leftOut: false,
  });
  expect(runDocumentProjection({ kind: "read", state })).not.toBe(source);
});

it("says the text leaves out an edit that waits for one the state lacks", () => {
  const doc = new Y.Doc();
  doc.getText("t").insert(0, "a");
  const first = Y.encodeStateAsUpdate(doc);
  doc.getText("t").insert(1, "b");
  const second = Y.encodeStateAsUpdate(doc, Y.encodeStateVectorFromUpdate(first));
  doc.destroy();
  expect(runDocumentProjection({ kind: "file", state: second })).toMatchObject({ leftOut: true });
  expect(runDocumentProjection({ kind: "file", state: first })).toMatchObject({ leftOut: false });
});

it("builds byte-identical richdoc seeds across ordinary, reshaped, lossy, CRLF, and error fixtures", () => {
  const clients = { seedClientId: 1001, reshapedSeedClientId: 2002 };
  const fixtures = [
    "# Plain Note\n\nOrdinary paragraph with [a link](https://example.com).\n",
    "Short autolink https://example.com and <https://example.org>.\n",
    "Escaped \\*literal punctuation\\* stays literal.\n",
    "- First item\n\n- Second item\n",
    "---\r\ntitle: CRLF\r\n---\r\n\r\nWindows line endings.\r\n",
    "---\npriority: !custom high\n---\n\nLossy frontmatter note.\n",
  ];
  for (const markdown of fixtures) {
    const projected = runDocumentProjection({ kind: "seed", markdown, clients });
    expect(projected).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(projected as Uint8Array)).toEqual(
      Buffer.from(buildRichdocSeed(markdown, clients)),
    );
  }

  expect(
    runDocumentProjection({
      kind: "seed",
      markdown: "Plain note\n",
      clients: { seedClientId: undefined, reshapedSeedClientId: 2002 },
    }),
  ).toEqual({
    seedError: "response-mismatch",
    message: "The engine returned seed content without a valid seed client id.",
  });

  // Inline code inside a link cannot be represented in format 2, throwing NoteDoesNotFitError.
  expect(
    runDocumentProjection({
      kind: "seed",
      markdown: "[`code`](https://example.com)\n",
      clients,
    }),
  ).toEqual({
    seedError: "note-does-not-fit",
    message: "note-does-not-fit",
  });
});

it("applies queue-aware seed deadlines, seed-specific timeout copy, and no global pollution", async () => {
  const symbol = Symbol.for("dohc.workspaceEngineClient.defaultRichdocSeedBuilder");
  const beforeGlobal = (globalThis as Record<symbol, unknown>)[symbol];
  const slowWorkerUrl = new URL(
    `data:text/javascript,${encodeURIComponent(`
      import { parentPort } from "node:worker_threads";
      parentPort.on("message", ({ id, request }) => {
        if (request.kind === "lossy") {
          setTimeout(() => parentPort.postMessage({ id, ok: true, result: false }), 120);
          return;
        }
        setTimeout(() => parentPort.postMessage({ id, ok: true, result: new Uint8Array([1, 2, 3]) }), 200);
      });
    `)}`,
  );
  const worker = createDocumentProjectionWorker({ workerUrl: slowWorkerUrl, deadlineMs: 80 });
  // Custom workerUrl/deadlineMs must not register globally.
  expect((globalThis as Record<symbol, unknown>)[symbol]).toBe(beforeGlobal);

  const clients = { seedClientId: 3003, reshapedSeedClientId: 4004 };
  await expect(worker.run({ kind: "seed", markdown: "# Slow\n", clients })).rejects.toThrow(
    /dohc stopped preparing the note after 0\.08 s\. Try again\./,
  );
});
