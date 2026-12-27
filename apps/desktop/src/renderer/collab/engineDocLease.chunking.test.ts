// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { resetOrphanedDrafts, useOrphanedDrafts } from "../orphanedDrafts";
import { disposeEngineDocLeasesForTests } from "./engineDocLease";
import { deferred, type Deferred } from "../../testing/deferred";
import { block, retainRichDocument, richInitialUpdate } from "./engineDocLeaseTestHarness";
import { harnessBridge } from "./engineDocSaveStateTestHarness";

let projectionShouldFail = false;
let projectionGate: Deferred | null = null;
vi.mock("@dohc/ydoc-projection", async (importOriginal) => {
  if (projectionGate) await projectionGate.promise;
  if (projectionShouldFail) throw new Error("projection import failed");
  return importOriginal();
});

function editRichDocument(doc: Y.Doc) {
  doc.transact(() => {
    const containers = doc.getMap(BODY_CONTAINERS_FIELD);
    containers.set("list", "bulletList");
    containers.set("item", "listItem");
    containers.set("table", "table");
    containers.set("row", "tableRow");
    containers.set("cell", "tableCell");
    const sequence = doc.getText(BODY_SEQUENCE_FIELD);
    sequence.insertEmbed(sequence.length, block("paragraph", { path: ["list", "item"] }), {});
    sequence.insert(sequence.length, "linked", { link: { href: "https://example.test" } });
    const image = new Y.XmlElement("image");
    image.setAttribute("src", "assets/diagram.png");
    image.setAttribute("alt", "Diagram");
    sequence.insertEmbed(sequence.length, image, {});
    sequence.insertEmbed(
      sequence.length,
      block("paragraph", { path: ["table", "row", "cell"] }),
      {},
    );
    sequence.insert(sequence.length, "Cell", {});
  });
}

function expectRichStructure(recovered: Y.Doc) {
  expect(Object.values(recovered.getMap(BODY_CONTAINERS_FIELD).toJSON())).toEqual(
    expect.arrayContaining(["bulletList", "table"]),
  );
  const delta = recovered.getText(BODY_SEQUENCE_FIELD).toDelta() as {
    insert: unknown;
    attributes?: unknown;
  }[];
  expect(delta).toContainEqual({
    insert: "linked",
    attributes: { link: { href: "https://example.test" } },
  });
  const image = delta.find(
    ({ insert }) => insert instanceof Y.XmlElement && insert.nodeName === "image",
  )?.insert as Y.XmlElement | undefined;
  expect(image?.getAttributes()).toEqual({ alt: "Diagram", src: "assets/diagram.png" });
  expect(delta).toContainEqual({ insert: "Cell" });
}

let observer: ReturnType<typeof retainRichDocument> | null = null;

let harness: ReturnType<typeof harnessBridge>;

beforeEach(() => {
  observer = null;
  harness = harnessBridge();
  projectionGate = null;
  projectionShouldFail = false;
  vi.stubGlobal("dohcDesktop", harness.api);
  resetOrphanedDrafts();
});

afterEach(async () => {
  projectionGate?.resolve();
  cleanup();
  observer?.release();
  await disposeEngineDocLeasesForTests();
  await observer?.lease.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOrphanedDrafts();
  projectionGate = null;
  projectionShouldFail = false;
});

it("persists a lossless rich snapshot when delivery and projection fail", async () => {
  projectionShouldFail = true;
  harness = harnessBridge(richInitialUpdate());
  harness.rejectUpdates();
  vi.stubGlobal("dohcDesktop", harness.api);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const retained = retainRichDocument();
  observer = retained;
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));
  act(() => {
    editRichDocument(retained.boundDoc());
  });
  await waitFor(() => expect(harness.applyAttempts.length).toBeGreaterThan(0));
  const doc = retained.boundDoc();
  retained.release();
  await waitFor(() => expect(doc.isDestroyed).toBe(true));
  await retained.lease.dispose();

  // The live mirror is destroyed. Read the raw durable row, as the next
  // renderer process would, instead of consulting this run's in-memory store.
  let storedText = "";
  await waitFor(() => {
    const rows = harness.drafts.rows();
    expect(rows).toHaveLength(1);
    storedText = (rows[0] as { text: string }).text;
    expect(storedText).toMatch(/<!-- dohc-ydoc-recovery-v1:[A-Za-z0-9+/=]+ -->/u);
  });

  const encoded = storedText.match(/<!-- dohc-ydoc-recovery-v1:([A-Za-z0-9+/=]+) -->/u)![1]!;
  const binary = atob(encoded);
  const snapshot = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const recovered = new Y.Doc();
  Y.applyUpdate(recovered, snapshot);
  expectRichStructure(recovered);
  expect(consoleError).toHaveBeenCalledWith(
    expect.stringContaining("could not refine the recovery draft"),
    expect.any(Error),
  );
  consoleError.mockRestore();
});

// Must run before any test that lets a real projection load complete:
// `recoverySnapshot.ts`'s `loadProjectionModule` caches the promise at
// module scope, for the lifetime of this whole test FILE — once resolved by
// an earlier test, a later "held" gate has nothing left to hold.
it("persists a crude-text draft synchronously, before the held projection import resolves", async () => {
  projectionGate = deferred();
  harness = harnessBridge(richInitialUpdate());
  vi.stubGlobal("dohcDesktop", harness.api);

  const drafts = renderHook(() => useOrphanedDrafts("ws-1", "notes/rich.md"));
  const retained = retainRichDocument();
  observer = retained;
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));

  act(() => {
    const text = retained.boundDoc().getText("plainText");
    text.insert(text.length, "!");
  });
  harness.emitNow("deleted", 0);

  await waitFor(() => expect(drafts.result.current).toHaveLength(1));
  expect(drafts.result.current.at(-1)?.text).toContain("My Heading");

  projectionGate.resolve();
  await waitFor(() => {
    expect(drafts.result.current.length).toBe(1);
    expect(drafts.result.current.at(-1)?.text).toBe("# My Heading\n");
  });
});
