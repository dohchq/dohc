import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createEngineMarkdownReader } from "./engine-markdown-reader.js";
import {
  getDohcProseMirrorSchema,
  formatOneNote,
  yDocToMarkdown,
  markdownToYDoc,
  CURRENT_READING,
} from "./import-export.js";
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { forgedSources } from "./artifact-witness.fixture.js";
import rows from "./engine-markdown-reader.fixture.json";
import { createLiveMarkdownJournalValidator } from "./liveDocumentValidation.js";

const policy = {
  maxStructVisits: 1_000_000,
  maxValueNodeVisits: 5_000_000,
  maxDecodedPayloadByteVisits: 100_000_000,
  maxStructClientGroupVisits: 1_000_000,
  maxDeleteClientGroupVisits: 1_000_000,
  maxDeleteIntervalVisits: 1_000_000,
  maxIndexOperations: 10_000_000,
};
const bytesReader = createEngineMarkdownReader(policy);
// Fixtures stay readable; production accepts bytes only.
const reader = {
  construct(
    input: Omit<Parameters<typeof bytesReader.construct>[0], "source"> & { source: string },
  ) {
    return bytesReader.construct({ ...input, source: new TextEncoder().encode(input.source) });
  },
  prove(input: Omit<Parameters<typeof bytesReader.prove>[0], "source"> & { source: string }) {
    return bytesReader.prove({ ...input, source: new TextEncoder().encode(input.source) });
  },
};
const document = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "lineage",
};
const context = { document, currentPath: "note.md" };

it.each([
  "A **bold** word, an *italic* word, and a [link](https://example.com).\r\n\r\n- parent\r\n  - child\r\n",
])("constructs an exact native outside fold for %j", (source) => {
  const base = formatOneNote("Before\n\n- parent\n  - child"),
    imported = formatOneNote(source);
  try {
    const result = reader.construct({
      ...context,
      source,
      checkpoint: Y.encodeStateAsUpdate(base),
      nativeFold: true,
    });
    expect(result.kind).toBe("accepted");
    if (result.kind !== "accepted") throw Error(JSON.stringify(result));
    Y.applyUpdate(base, result.delta);
    expect(tree(base).eq(tree(imported))).toBe(true);
    expect(yDocToMarkdown(base)).toBe(yDocToMarkdown(imported));
    expect(result.sourceSha256).toBe(sha(source));
    expect(result.sourceByteLength).toBe(Buffer.byteLength(source));
    expect(
      [...base.getMap("meta").keys()].filter((key) => key.startsWith("dohcMarkdownSource")),
    ).toEqual([]);
    if (source.includes("**bold**")) {
      const json = JSON.stringify(tree(base).toJSON());
      for (const mark of ["bold", "italic", "link"]) expect(json).toContain(`"type":"${mark}"`);
    }
  } finally {
    base.destroy();
    imported.destroy();
  }
});

it.each(["* parent\n  * child"])("refuses a non-exact native outside fold for %j", (source) => {
  const base = formatOneNote("Before");
  try {
    expect(
      reader.construct({
        ...context,
        source,
        checkpoint: Y.encodeStateAsUpdate(base),
        nativeFold: true,
      }),
    ).toMatchObject({ kind: "refused", reason: "reading-mismatch" });
  } finally {
    base.destroy();
  }
});

// Two edits can merge into a list with nothing in it, which a reading leaves out.
it("constructs an outside edit beside a list a merge left empty", () => {
  const base = formatOneNote("alpha\n\nbravo\n\ncharlie"),
    source = "ALPHA\n\nbravo\n\ncharlie\n";
  try {
    base.getXmlFragment("body").insert(2, [new Y.XmlElement("taskList")]);
    const result = reader.construct({
      ...context,
      source,
      checkpoint: Y.encodeStateAsUpdate(base),
      nativeFold: true,
    });
    expect(result.kind).toBe("accepted");
    if (result.kind !== "accepted") throw Error(JSON.stringify(result));
    Y.applyUpdate(base, result.delta);
    expect(yDocToMarkdown(base)).toBe(source);
  } finally {
    base.destroy();
  }
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function bind(doc: Y.Doc, source: string) {
  const meta = doc.getMap("meta");
  meta.set("dohcMarkdownSource", source);
  meta.set("dohcMarkdownSourceSha256", sha(source));
  meta.set("dohcMarkdownSourceProjectionSha256", sha(yDocToMarkdown(doc)));
}
it("proves a checkpoint from before image descriptions kept math", () => {
  const source = "![a $x$ b](a.png)\n";
  // Earlier readers left the two spaces around the missing math token.
  for (const doc of [
    markdownToYDoc("![a  b](a.png)\n", { clientID: 7 }),
    markdownToYDoc(source, { clientID: 17, ...CURRENT_READING }),
  ]) {
    try {
      bind(doc, source);
      expect(
        reader.prove({ ...context, source, checkpoint: Y.encodeStateAsUpdate(doc) }).kind,
      ).toBe("accepted");
    } finally {
      doc.destroy();
    }
  }
});

function tree(doc: Y.Doc) {
  return yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment("body"), getDohcProseMirrorSchema());
}

it("positively proves body expiry while metadata-only staleness still refuses", () => {
  const source = "- parent\n  - child\n",
    doc = formatOneNote(source);
  const edited = formatOneNote("- changed\n  - child\n");
  try {
    bind(doc, source);
    doc.getMap("meta").set("dohcMarkdownSourceReader", 1);
    updateYFragment(doc, doc.getXmlFragment("body"), tree(edited), {
      mapping: new Map(),
      isOMark: new Map(),
    });
    const checkpoint = Y.encodeStateAsUpdate(doc);
    expect(reader.prove({ ...context, source, checkpoint })).toMatchObject({
      kind: "expired",
      sourceSha256: sha(source),
      projectionSha256: sha(yDocToMarkdown(doc)),
    });
    doc.getMap("meta").set("dohcMarkdownSourceProjectionSha256", sha("forged"));
    expect(reader.prove({ ...context, source, checkpoint: Y.encodeStateAsUpdate(doc) }).kind).toBe(
      "refused",
    );
  } finally {
    doc.destroy();
    edited.destroy();
  }
});

it("preserves engine epoch metadata, which the ordinary journal keeps", () => {
  const source = "- **parent**\n  - child & text\n",
    doc = formatOneNote(source);
  try {
    bind(doc, source);
    doc.getMap("meta").set("dohcLineageEpoch", "e".repeat(64));
    const checkpoint = Y.encodeStateAsUpdate(doc);
    expect(reader.prove({ ...context, source, checkpoint }).kind).toBe("accepted");
    expect(
      createLiveMarkdownJournalValidator(policy)({
        ...context,
        checkpoint,
        suffix: [],
        candidate: new Uint8Array([0, 0]),
      }).kind,
    ).toBe("accepted");
    const result = reader.construct({ ...context, source, checkpoint });
    expect(result.kind).toBe("accepted");
    if (result.kind === "accepted") Y.applyUpdate(doc, result.delta);
    expect(doc.getMap("meta").get("dohcLineageEpoch")).toBe("e".repeat(64));
  } finally {
    doc.destroy();
  }
});

it("constructs and proves an empty source against a version-1 checkpoint", () => {
  const doc = formatOneNote("Earlier");
  try {
    const result = reader.construct({
      ...context,
      source: "",
      checkpoint: Y.encodeStateAsUpdate(doc),
    });
    expect(result.kind).toBe("accepted");
    if (result.kind !== "accepted") throw Error(JSON.stringify(result));
    Y.applyUpdate(doc, result.delta);
    expect(
      reader.prove({ ...context, source: "", checkpoint: Y.encodeStateAsUpdate(doc) }),
    ).toMatchObject({
      kind: "accepted",
      canonical: "",
      sourceSha256: sha(""),
      sourceByteLength: 0,
    });
  } finally {
    doc.destroy();
  }
});

const readRows = new Set([
  "docs/how-to/self-host.md",
  "reference link",
  "line-start wikilink",
  "code angle brackets",
  "apps/desktop/e2e/document-open-layout.spec.ts:21:DOC",
]);

it.each(rows.filter(({ name }) => readRows.has(name)))(
  "constructs and replays the desktop reading: $name",
  (row) => {
    const base = formatOneNote(row.earlier, { clientID: 1234 });
    const checkpoint = Y.encodeStateAsUpdate(base);
    if (!row.accepted) {
      try {
        expect(reader.construct({ ...context, source: row.source, checkpoint })).toEqual({
          kind: "refused",
          reason: "invalid-schema",
        });
      } finally {
        base.destroy();
      }
      return;
    }
    const result = reader.construct({ ...context, source: row.source, checkpoint });
    {
      expect(result.kind).toBe("accepted");
      if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
      const replay = new Y.Doc({ gc: false }),
        imported = formatOneNote(row.source);
      try {
        Y.applyUpdate(replay, checkpoint);
        Y.applyUpdate(replay, result.delta);
        expect(tree(replay).eq(tree(imported))).toBe(true);
        expect(replay.getMap("frontmatter").toJSON()).toEqual(
          imported.getMap("frontmatter").toJSON(),
        );
        expect(Y.decodeStateVector(result.stateVector).has(1234)).toBe(true);
        expect(Y.encodeStateVector(replay)).toEqual(result.stateVector);
        expect(result.canonical).toBe(yDocToMarkdown(imported));
        expect(result.sourceSha256).toBe(sha(row.source));
        expect(result.sourceByteLength).toBe(new TextEncoder().encode(row.source).length);
        expect(replay.getMap("meta").get("dohcMarkdownSource")).toBe(row.source);
        expect(replay.getMap("meta").get("dohcMarkdownSourceSha256")).toBe(sha(row.source));
        expect(replay.getMap("meta").get("dohcMarkdownSourceProjectionSha256")).toBe(
          sha(result.canonical),
        );
        const proof = reader.prove({
          ...context,
          source: row.source,
          checkpoint: Y.encodeStateAsUpdate(replay),
        });
        expect(proof).toMatchObject({
          kind: "accepted",
          canonical: result.canonical,
          stateSha256: result.stateSha256,
          stateVector: result.stateVector,
        });
      } finally {
        replay.destroy();
        imported.destroy();
      }
    }
    expect(Y.encodeStateAsUpdate(base)).toEqual(checkpoint);
    base.destroy();
  },
);

it.each([new RangeError("Maximum call stack size exceeded")])(
  "keeps resource and unexpected check failures fatal: %s",
  (error) => {
    const doc = formatOneNote("Body");
    bind(doc, "Body");
    const checkpoint = Y.encodeStateAsUpdate(doc);
    const trap = vi.spyOn(Object.getPrototypeOf(tree(doc)), "check").mockImplementation(() => {
      throw error;
    });
    try {
      expect(() => reader.prove({ ...context, source: "Body", checkpoint })).toThrow(error);
      // The relay's journal too: a validator failure retries an owner's edit instead of refusing it.
      for (const engineReader of [true, false]) {
        expect(() =>
          createLiveMarkdownJournalValidator(
            policy,
            engineReader,
          )({ ...context, checkpoint, suffix: [], candidate: new Uint8Array([0, 0]) }),
        ).toThrow(error);
      }
    } finally {
      trap.mockRestore();
      doc.destroy();
    }
  },
);

it.each(forgedSources.slice(0, 5))(
  "requires the actual snapshot for the #2116 vector: %s",
  (source) => {
    const doc = formatOneNote(source);
    try {
      bind(doc, source);
      const checkpoint = Y.encodeStateAsUpdate(doc);
      expect(reader.prove({ ...context, source: "The actual file", checkpoint }).kind).toBe(
        "refused",
      );
      // E may keep these bytes only when the engine actually holds this source.
      expect(reader.prove({ ...context, source, checkpoint }).kind).toBe("accepted");
      const base = formatOneNote("Earlier\n");
      try {
        expect(
          reader.construct({ ...context, source, checkpoint: Y.encodeStateAsUpdate(base) }).kind,
        ).toBe("accepted");
      } finally {
        base.destroy();
      }
    } finally {
      doc.destroy();
    }
  },
);

it.each(["literal", "href", "source digest"])(
  "refuses a forged %s even with matching canonical spelling where possible",
  (kind) => {
    // One byte short of canonical, so only the witness can prove it; a stale witness is ignored.
    const source = "- **bold** and [label](https://example.com)\n  - child";
    const doc = formatOneNote(
      kind === "literal"
        ? "- \\*\\*bold\\*\\* and [label](https://example.com)\n  - child\n"
        : source,
    );
    try {
      if (kind === "href") {
        const first = (doc.getXmlFragment("body").get(0) as Y.XmlElement).get(0) as Y.XmlElement;
        const text = (first.get(0) as Y.XmlElement).get(0) as Y.XmlText;
        expect(text.toString()).toContain("label");
        const at = text
          .toDelta()
          .map((part: { insert: unknown }) => part.insert)
          .join("")
          .indexOf("label");
        expect(at).toBeGreaterThanOrEqual(0);
        text.format(at, 5, {
          link: {
            href: "https://other.example",
            title: null,
            target: null,
            rel: null,
            class: null,
          },
        });
      }
      bind(doc, source);
      if (kind === "source digest")
        doc.getMap("meta").set("dohcMarkdownSourceSha256", "0".repeat(64));
      expect(
        reader.prove({ ...context, source, checkpoint: Y.encodeStateAsUpdate(doc) }).kind,
      ).toBe("refused");
    } finally {
      doc.destroy();
    }
  },
);

it("updates frontmatter styles and values without losing the existing body lineage", () => {
  const base = formatOneNote("---\nz: old\nremove: yes\n---\n\n- a\n  - child\n");
  const source = '---\nz: "new"\na: 12\n---\n\n- a\n  - child\n\n';
  try {
    const checkpoint = Y.encodeStateAsUpdate(base),
      item = base.getXmlFragment("body").get(0);
    const result = reader.construct({ ...context, checkpoint, source });
    expect(result.kind).toBe("accepted");
    if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
    Y.applyUpdate(base, result.delta);
    expect(base.getXmlFragment("body").get(0)).toBe(item);
    expect(base.getMap("frontmatter").toJSON()).toEqual({ z: "new", a: 12 });
    expect(reader.prove({ ...context, checkpoint: Y.encodeStateAsUpdate(base), source }).kind).toBe(
      "accepted",
    );
  } finally {
    base.destroy();
  }
});

it("checks bounds and well-formed source before decoding a checkpoint", () => {
  for (const source of [new Uint8Array(2 * 1024 * 1024 + 1), new Uint8Array([0xed, 0xa0, 0x80])]) {
    expect(
      bytesReader.construct({ ...context, checkpoint: new Uint8Array([255]), source }),
    ).toMatchObject({ kind: "refused", reason: "invalid-source" });
  }
});

it("preserves the boundary block identities when editing the middle block", () => {
  const source = "A\n\nB changed\n\nC";
  const base = formatOneNote("A\n\nB\n\nC");
  try {
    const body = base.getXmlFragment("body"),
      [a, , c] = body.toArray();
    const result = reader.construct({
      ...context,
      source,
      checkpoint: Y.encodeStateAsUpdate(base),
    });
    expect(result.kind).toBe("accepted");
    if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
    Y.applyUpdate(base, result.delta);
    expect(body.get(0)).toBe(a);
    expect(body.get(body.length - 1)).toBe(c);
    expect((body.get(1) as Y.XmlElement).toString()).toContain("B changed");
  } finally {
    base.destroy();
  }
});

it("never seeds a missing lineage", () => {
  const empty = new Y.Doc(),
    missing = formatOneNote("Earlier");
  missing.getMap("meta").delete("schemaVersion");
  try {
    for (const doc of [empty, missing]) {
      expect(
        reader.construct({ ...context, source: "Body", checkpoint: Y.encodeStateAsUpdate(doc) }),
      ).toEqual({ kind: "refused", reason: "invalid-schema" });
    }
  } finally {
    empty.destroy();
    missing.destroy();
  }
});

it("two readers that take in the same outside save write it once, and different saves under different clients", () => {
  const checkpoint = Y.encodeStateAsUpdate(formatOneNote("Before\n\n- parent\n  - child\n"));
  const fold = (source: string) => {
    const result = reader.construct({ ...context, source, checkpoint });
    if (result.kind !== "accepted") throw Error(JSON.stringify(result));
    return result.delta;
  };
  const writers = (update: Uint8Array) => [
    ...Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update)).keys(),
  ];
  const source = "A *changed* line\n\n- parent\n  - child\n";
  const [mine, theirs, other] = [
    fold(source),
    fold(source),
    fold("Another *change*\n\n- parent\n  - child\n"),
  ];
  expect(theirs).toEqual(mine);
  expect(writers(mine)).toHaveLength(1);
  expect(writers(other)).not.toEqual(writers(mine));
  const merged = new Y.Doc({ gc: false });
  for (const update of [checkpoint, mine, theirs]) Y.applyUpdate(merged, update);
  expect(yDocToMarkdown(merged)).toBe(yDocToMarkdown(formatOneNote(source)));
  merged.destroy();
});
