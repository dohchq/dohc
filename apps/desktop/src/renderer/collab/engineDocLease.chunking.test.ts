// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  BLOCK_ELEMENT,
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  BODY_SEQUENCE_SCHEMA_VERSION,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { resetOrphanedDrafts, useOrphanedDrafts } from "../orphanedDrafts";
import { disposeEngineDocLeasesForTests } from "./engineDocLease";
import { retainObservedEngineDocLease } from "./engineDocLeaseTestHarness";
import { harnessBridge } from "./engineDocChunkingTestHarness";

let projectionShouldFail = false;
let projectionGate: { promise: Promise<void>; release: () => void } | null = null;
vi.mock("@dohc/ydoc-projection", async (importOriginal) => {
  if (projectionGate) await projectionGate.promise;
  if (projectionShouldFail) throw new Error("projection import failed");
  return importOriginal();
});

function armProjectionGate(): () => void {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  projectionGate = { promise, release };
  return release;
}

function block(attributes: Record<string, unknown>): Y.XmlElement {
  const boundary = new Y.XmlElement(BLOCK_ELEMENT);
  for (const [key, value] of Object.entries(attributes))
    boundary.setAttribute(key, value as string);
  return boundary;
}

// A rich-text doc, so the crude walk (raw text, no markdown syntax) and the
// faithful projection (real heading syntax) visibly differ — the only way to
// prove an upgrade happened rather than the same value read twice.
function richTextInitialUpdate(): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap("meta").set("schemaVersion", BODY_SEQUENCE_SCHEMA_VERSION);
  const sequence = doc.getText(BODY_SEQUENCE_FIELD);
  sequence.insertEmbed(0, block({ type: "heading", level: 1, path: [] }), {});
  sequence.insert(1, "My Heading", {});
  return Y.encodeStateAsUpdate(doc);
}

function editRichDocument(doc: Y.Doc) {
  doc.transact(() => {
    const containers = doc.getMap(BODY_CONTAINERS_FIELD);
    containers.set("list", "bulletList");
    containers.set("item", "listItem");
    containers.set("table", "table");
    containers.set("row", "tableRow");
    containers.set("cell", "tableCell");
    const sequence = doc.getText(BODY_SEQUENCE_FIELD);
    sequence.insertEmbed(sequence.length, block({ type: "paragraph", path: ["list", "item"] }), {});
    sequence.insert(sequence.length, "linked", { link: { href: "https://example.test" } });
    const image = new Y.XmlElement("image");
    image.setAttribute("src", "assets/diagram.png");
    image.setAttribute("alt", "Diagram");
    sequence.insertEmbed(sequence.length, image, {});
    sequence.insertEmbed(
      sequence.length,
      block({ type: "paragraph", path: ["table", "row", "cell"] }),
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

let observer: ReturnType<typeof retainObservedEngineDocLease> | null = null;

function retainDocument() {
  const retained = retainObservedEngineDocLease({
    workspaceId: "ws-1",
    path: "notes/rich.md",
    enabled: true,
  });
  observer = retained;
  return retained;
}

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
  projectionGate?.release();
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
  harness = harnessBridge(richTextInitialUpdate());
  harness.rejectUpdates();
  vi.stubGlobal("dohcDesktop", harness.api);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const retained = retainDocument();
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));
  act(() => {
    editRichDocument(retained.boundDoc());
  });
  await waitFor(() => expect(harness.applied.length).toBeGreaterThan(0));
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

it("persists a lossless rich snapshot when a deletion's projection fails", async () => {
  // The deletion boundary is the sibling of the delivery boundary above, and
  // it loses the same way: the synchronous write is the only copy when the
  // projection never answers, so it has to carry the document structure, not
  // the crude walk's flattened text.
  projectionShouldFail = true;
  harness = harnessBridge(richTextInitialUpdate());
  vi.stubGlobal("dohcDesktop", harness.api);
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

  const drafts = renderHook(() => useOrphanedDrafts("ws-1", "notes/rich.md"));
  const retained = retainDocument();
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));
  act(() => {
    editRichDocument(retained.boundDoc());
  });
  harness.emitNow("deleted", 0);
  await waitFor(() => expect(drafts.result.current.length).toBe(1));
  drafts.unmount();
  const doc = retained.boundDoc();
  retained.release();
  await waitFor(() => expect(doc.isDestroyed).toBe(true));
  await retained.lease.dispose();

  // The file is gone and the live mirror is destroyed. Read the raw durable
  // row, as the next renderer process would.
  let storedText = "";
  await waitFor(() => {
    const rows = harness.drafts.rows();
    expect(rows).toHaveLength(1);
    storedText = (rows[0] as { text: string }).text;
    expect(storedText).toMatch(/<!-- dohc-ydoc-recovery-v1:[A-Za-z0-9+/=]+ -->/u);
  });

  const encoded = storedText.match(/<!-- dohc-ydoc-recovery-v1:([A-Za-z0-9+/=]+) -->/u)![1]!;
  const snapshot = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const recovered = new Y.Doc();
  Y.applyUpdate(recovered, snapshot);
  expectRichStructure(recovered);
  expect(consoleError).toHaveBeenCalledWith(
    expect.stringContaining("could not write a recovery draft"),
    expect.any(Error),
  );
  consoleError.mockRestore();
});

// Must run before any test that lets a real projection load complete:
// `recoverySnapshot.ts`'s `loadProjectionModule` caches the promise at
// module scope, for the lifetime of this whole test FILE — once resolved by
// an earlier test, a later "held" gate has nothing left to hold.
it("persists a crude-text draft synchronously, before the held projection import resolves", async () => {
  const release = armProjectionGate();
  harness = harnessBridge(richTextInitialUpdate());
  vi.stubGlobal("dohcDesktop", harness.api);

  const drafts = renderHook(() => useOrphanedDrafts("ws-1", "notes/rich.md"));
  const retained = retainDocument();
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));

  act(() => {
    const text = retained.boundDoc().getText("plainText");
    text.insert(text.length, "!");
  });
  harness.emitNow("deleted", 0);

  await waitFor(() =>
    expect(
      drafts.result.current.length,
      "skip the synchronous captureOrphanedDraft call in captureDeletion -> this reads 'none' because nothing is durable yet; the only route to a draft would be the still-held projection import.",
    ).toBe(1),
  );
  expect(drafts.result.current.at(-1)?.text).toContain("My Heading");

  release();
  await waitFor(() => {
    expect(drafts.result.current.length).toBe(1);
    expect(drafts.result.current.at(-1)?.text).toBe("# My Heading\n");
  });
  expect(drafts.result.current.length).toBe(1);
});

it("declares a format-2 note's sequence and container records before its first update", async () => {
  const seed = new Y.Doc();
  seed.getMap("meta").set("schemaVersion", 2);
  seed.getText("sequence").insert(0, "Pack");
  seed.getMap("containers").set("list1", "bulletList");
  harness = harnessBridge(Y.encodeStateAsUpdate(seed));
  vi.stubGlobal("dohcDesktop", harness.api);

  const retained = retainDocument();
  await waitFor(() => expect(retained.snapshot.outcome?.kind).toBe("bound"));
  const doc = retained.boundDoc();
  expect(doc.share.get("sequence")).toBeInstanceOf(Y.Text);
  expect(doc.share.get("containers")).toBeInstanceOf(Y.Map);
  expect(doc.getText("sequence").toString()).toBe("Pack");
});
