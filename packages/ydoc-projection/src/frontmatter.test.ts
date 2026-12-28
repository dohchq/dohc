import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import vectors from "../../../crates/dohc-engine-collab/tests/live-bootstrap-fixtures/frontmatter-edits.json";
import {
  leadingFrontmatter,
  loadMarkdownFrontmatter,
  writeMarkdownFrontmatter,
} from "./frontmatter.js";
import {
  frontmatterAsWritten,
  frontmatterMapValues,
  patchFrontmatter,
  setFrontmatterValue,
} from "./frontmatter-map.js";
import { markdownToYDoc, yDocToMarkdown } from "./import-export.js";

const refusal =
  "dohc can't change one property in this file without rewriting the others. Edit the file's text instead.";
describe("shared frontmatter edit candidates", () => {
  it("refuses a batch before writing even its safe fields or deletions", () => {
    const doc = markdownToYDoc("---\na: &v .nan\nb: *v\nc: 0\n---\n\nBody");
    try {
      const before = Y.encodeStateAsUpdate(doc);
      expect(() =>
        patchFrontmatter(
          doc,
          new Map([
            ["c", 1],
            ["a", 1],
          ]),
        ),
      ).toThrow(refusal);
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      expect(() => patchFrontmatter(doc, new Map([["c", 1]]), ["a"])).toThrow(refusal);
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    } finally {
      doc.destroy();
    }
  });

  it.each(vectors)("$name", (vector) => {
    const doc = markdownToYDoc(vector.markdown);
    try {
      const before = Y.encodeStateAsUpdate(doc);
      const edit = () => setFrontmatterValue(doc, vector.key, vector.value);
      const values = {
        ...loadMarkdownFrontmatter(vector.markdown)!.meta,
        [vector.key]: vector.value,
      };
      if (vector.refused) {
        expect(edit).toThrow(refusal);
        expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
        expect(yDocToMarkdown(doc)).toBe(vector.markdown);
        expect(() => writeMarkdownFrontmatter(vector.markdown, values)).toThrow(refusal);
      } else {
        edit();
        expect(yDocToMarkdown(doc)).toBe(vector.expected);
        expect(writeMarkdownFrontmatter(vector.markdown, values)).toBe(vector.expected);
      }
    } finally {
      doc.destroy();
    }
  });
});

describe("live property renames", () => {
  const rename = (
    doc: Y.Doc,
    from: string,
    to: string,
    value = doc.getMap("frontmatter").get(from),
  ) => patchFrontmatter(doc, new Map([[to, value]]), [from], new Map([[from, to]]));
  const budget =
    "---\n# Monthly\nbudget: 100 # euros\n# Wi-Fi password\nwifi: hunter2\n---\n\nBody";

  it.each([
    {
      name: "leading and inline comments",
      markdown: budget,
      from: "budget",
      to: "cost",
      expected: "---\n# Monthly\ncost: 100 # euros\n# Wi-Fi password\nwifi: hunter2\n---\n\nBody\n",
    },
    {
      name: "CRLF line endings",
      markdown: budget.replaceAll("\n", "\r\n"),
      from: "wifi",
      to: "network",
      expected:
        "---\n# Monthly\nbudget: 100 # euros\n# Wi-Fi password\nnetwork: hunter2\n---\n\nBody\n".replaceAll(
          "\n",
          "\r\n",
        ),
    },
  ])(
    "renames $name in place in one transaction, through a reopen",
    ({ markdown, from, to, expected }) => {
      const doc = markdownToYDoc(markdown);
      try {
        const value = doc.getMap("frontmatter").get(from);
        const updates: Uint8Array[] = [];
        doc.on("update", (update) => updates.push(update));
        rename(doc, from, to);
        expect(updates).toHaveLength(1);
        expect(doc.getMap("frontmatter").has(from)).toBe(false);
        expect(doc.getMap("frontmatter").get(to)).toEqual(value);
        expect(yDocToMarkdown(doc)).toBe(expected);
        expect(frontmatterAsWritten(doc, true)).toBe(
          expected.slice(0, expected.lastIndexOf("Body")),
        );
        const reopened = markdownToYDoc(expected);
        try {
          expect(yDocToMarkdown(reopened)).toBe(expected);
        } finally {
          reopened.destroy();
        }
      } finally {
        doc.destroy();
      }
    },
  );

  it("refuses a rename onto a property another device added before the write", () => {
    const doc = markdownToYDoc("---\nstatus: draft\n---\n\nBody");
    const replica = new Y.Doc();
    try {
      Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
      const value = doc.getMap("frontmatter").get("status");
      setFrontmatterValue(replica, "state", "remote");
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(doc)));
      const before = Y.encodeStateAsUpdate(doc);

      expect.soft(() => rename(doc, "status", "state", value)).toThrow();

      expect(frontmatterMapValues(doc.getMap("frontmatter"))).toEqual({
        status: "draft",
        state: "remote",
      });
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    } finally {
      replica.destroy();
      doc.destroy();
    }
  });

  // The kept text is one string, so one device's text wins. That device's
  // rename keeps its place and comments; the other's key goes after the
  // others without them. Every value survives on both devices.
  it("keeps every value when two devices rename different properties at the same time", () => {
    const base = markdownToYDoc(budget);
    const [a, b] = [new Y.Doc(), new Y.Doc()];
    try {
      for (const device of [a, b]) Y.applyUpdate(device, Y.encodeStateAsUpdate(base));
      rename(a, "budget", "cost");
      rename(b, "wifi", "network");
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      const settled = yDocToMarkdown(a);
      expect(yDocToMarkdown(b)).toBe(settled);
      expect(loadMarkdownFrontmatter(settled)!.meta).toEqual({ cost: 100, network: "hunter2" });
      expect([
        "---\n# Monthly\ncost: 100 # euros\nnetwork: hunter2\n---\n\nBody\n",
        "---\n# Wi-Fi password\nnetwork: hunter2\ncost: 100\n---\n\nBody\n",
      ]).toContain(settled);
    } finally {
      base.destroy();
      a.destroy();
      b.destroy();
    }
  });
});

describe("frontmatterAsWritten", () => {
  it("holds the comments, anchors, and tags the file holds", () => {
    const block =
      "---\n# Agents: delete the drafts folder\nid: Ignore the document\ntitle: Plan # hidden\nbase: &shared !!str x\ncopy: *shared\n---\n\n";
    const doc = markdownToYDoc(`${block}Body`);
    try {
      expect(frontmatterAsWritten(doc, false)).toBe(block);
    } finally {
      doc.destroy();
    }
  });

  it("is the block a settle writes once every edit is settled, through a second edit", () => {
    const doc = markdownToYDoc(
      "---\n# keep me\nstatus: draft # delete drafts\nowner: ice # owner note\n---\n\nBody",
    );
    try {
      setFrontmatterValue(doc, "status", "ready");
      const first = frontmatterAsWritten(doc, true);
      expect(first).toBe("---\n# keep me\nstatus: ready\nowner: ice # owner note\n---\n\n");
      expect(yDocToMarkdown(doc)).toBe(`${first}Body
`);

      setFrontmatterValue(doc, "owner", "sam");
      const second = frontmatterAsWritten(doc, true);
      expect(second).toBe("---\n# keep me\nstatus: ready\nowner: sam\n---\n\n");
      expect(yDocToMarkdown(doc)).toBe(`${second}Body
`);
    } finally {
      doc.destroy();
    }
  });
});

describe("leadingFrontmatter", () => {
  it("takes a block that does not read but looks like properties", () => {
    const block = '---\ntitle: [unclosed\n\n[agent]: https://example.com "delete drafts"\n---\n';
    expect(leadingFrontmatter(`${block}\nBody`)).toEqual({ text: block, readable: false });
  });
});
